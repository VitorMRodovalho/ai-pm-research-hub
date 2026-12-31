/**
 * pmi-ai-triage — AI triage scoring worker (ARM-3 Triage, ARM Onda 3, ADR-0074).
 *
 * Workflow:
 *   1. Receive { application_id, triggered_by? } (POST, service-role only)
 *   2. Validate consent (consent_ai_analysis_at NOT NULL AND consent_ai_analysis_revoked_at IS NULL)
 *   3. INSERT row in ai_processing_log (purpose='triage', status='running')
 *   4. Build prompt: cached system rubric (~5K tokens) + per-candidate user data
 *   5. Call Anthropic Sonnet 4.6 with structured output (output_config.format json_schema)
 *   6. Parse score 0-10 + reasoning + confidence
 *   7. UPDATE selection_applications.ai_triage_*
 *   8. UPDATE ai_processing_log (completed + tokens incl cache_read_tokens)
 *
 * Auth: service-role only.
 * Env: ANTHROPIC_API_KEY required (Supabase secret).
 *
 * LGPD note: prompt_hash + response_hash logged (SHA-256), NUNCA conteúdo.
 *
 * Score is NON-BINDING per ADR-0074 (LGPD Art. 20 §1). Decisão humana é autoritária.
 *
 * Cost: ~$0.01/call after cache warm-up (5K rubric × $3/1M = $0.015 write 1x;
 * $0.30/1M cache reads = ~$0.0015 per subsequent + $0.005-0.01 user prompt + $0.0075 output).
 * Per ciclo de 80 candidatos: ~$0.79 total amortizado.
 */

import { createClient } from "jsr:@supabase/supabase-js@2";
import { isServiceRoleToken } from "../_shared/service-auth.ts";
import { linhaDaPergunta, razaoSemCopiaDaCarta } from "../_shared/vaga-apoio.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (d: unknown, s = 200) =>
  new Response(JSON.stringify(d), {
    status: s,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });

// Cached rubric — load-bearing for prompt cache (~5K tokens, identical across all calls in window)
const TRIAGE_RUBRIC = `# Rubrica de Triage — Núcleo IA & GP do PMI Brasil

Você é um avaliador de triage para o programa voluntário Núcleo IA & GP do PMI Brasil. Sua função é gerar um SCORE NUMÉRICO 0-10 sobre fit do candidato para o programa.

## Critério-chave (Vitor Maia Rodovalho, GP, 2026-05-01)

"Does this candidate raise the bar of the team?" Mindset: a pessoa demonstra capacidade ou potencial de fazer pesquisa, publicar artigo, liderar webinar, liderar tribos, representar o núcleo? Avaliar não é punir nem aprovar generosamente — é calibrar conforme evidência.

## Rubric de scoring (0-10, valores inteiros)

- **0-2**: Aplicação genérica, sem evidência de produção/contribuição. Texto curto/vago. Sem certificações relevantes. Sem clarity de motivação além de "quero aprender". Aplicação parece template ou esforço mínimo.
- **3-4**: Aplicação básica completa. Tem certificação PMI ou IA mas sem track record de contribuição. Texto mostra interesse mas sem plano concreto de contribuição. Cumpridor mas sem sinais de elevar a barra.
- **5-6**: Aplicação sólida. Track record moderado (alguma liderança ou voluntariado prévio). Certificações relevantes (PMP/PMI-ACP/CPMAI ou equivalente IA). Plano de contribuição articulado mas conventional. Confiável mas não excepcional.
- **7-8**: Aplicação forte. Track record de produção (artigos, palestras, comunidade ativa) OU formação acadêmica robusta + commitment claro. Plano de contribuição específico ao Núcleo (e.g. menciona tribo específica + área de pesquisa). Liderança exercida com escopo concreto.
- **9-10**: Aplicação excepcional. Track record extenso (publicações, leadership reconhecida, expertise técnica com proof externo) E commitment articulado E plano de contribuição ambicioso (e.g. propõe mentorar tribo, liderar projeto cross-tribe, representar Núcleo em evento externo). Pessoa eleva claramente a barra do time.

## Caminhos para score alto

(a) **TRACK RECORD**: evidências factuais de contribuições acima da média (rigor de pesquisa, artigos publicados, leadership exercida, expertise técnica com proof externo).
(b) **POTENCIAL CONVERGENTE**: formação acadêmica sólida (mestrado/MBA + área PM/IA) + commitment evidente (voluntariado ativo, certificações em progresso, articulação clara de plano de contribuição). Mesmo sem track record extensivo articulado no texto, candidato com convergência forte de sinais de potencial PODE pontuar 7+.

Validation cycle3-2026 (n=14) mostrou que aplicação genérica/concisa NEM SEMPRE indica candidato fraco — comissão humana frequentemente aprova baseada em LinkedIn/contexto chapter/conhecimento prévio (data NÃO disponível ao AI). Calibração: se candidato exibe convergência forte de (formação_relevante + commitment + experiência_relevante) mesmo com aplicação concisa, considere score 6-7 via path (b) e confidence=low (não high) para sinalizar que decisão humana é load-bearing.

## Confidence calibration

- **high**: dados thick (texto detalhado + LinkedIn + certificações + experiência prévia descrita). Avaliação confiante; recomendação de score é precisa.
- **medium**: dados moderados. Algumas inferências necessárias mas evidência aponta direção clara.
- **low**: dados thin. Texto curto, poucas evidências externas. Score com alta variância — requer revisão humana cuidadosa antes de decidir.

## Regras de output

- Retorne APENAS JSON válido conforme schema. Não use markdown fences nem texto fora.
- Idioma do reasoning: português brasileiro.
- Reasoning conciso (máx 500 caracteres), ancorado em evidências do texto. Não invente.
- Score é UM NÚMERO INTEIRO 0-10. Não fracionar.
- Confidence: high|medium|low — calibrar conforme volume e qualidade dos dados.
- Não avalie características pessoais (gênero, etnia, idade, religião) — apenas competências profissionais demonstradas.

## Importante (LGPD Art. 20 §1)

Este score é NON-BINDING. Decisão humana é autoritária — o score serve só como signal de pre-screen para priorização visual da equipe de avaliação. Comitê humano valida (ou rejeita) cada conclusão.`;

// #3063 (decisão do GP, 14/11/2026; vale como o memorando da ADR-0076 para o ciclo 4): rubrica própria para as
// vagas de APOIO (vep_opportunities.triage_profile = 'apoio'). Mede a aderência à vaga lida no prompt (título,
// horas, perguntas), não o perfil de pesquisador. A TRIAGE_RUBRIC de pesquisa acima NÃO muda.
const TRIAGE_RUBRIC_APOIO = `# Rubrica de Triage para vagas de apoio, Núcleo IA & GP do PMI Brasil

Você é um avaliador de triage para o programa voluntário Núcleo IA & GP do PMI Brasil. Esta candidatura é para uma VAGA DE APOIO (por exemplo comunicação, onboarding e engajamento de voluntários, curadoria editorial, coordenação de publicações ou apoio a grupo de estudos), e não para pesquisa. Sua função é gerar um SCORE NUMÉRICO 0-10 sobre a aderência da pessoa a ESTA vaga.

## Como ler a vaga

A mensagem do usuário traz, antes dos dados da pessoa, o bloco "Vaga": o título, as horas que a vaga pede e as perguntas que a vaga fez. As respostas da pessoa a essas perguntas vêm nas seções seguintes.

- Avalie contra o que a VAGA pede, não contra um perfil de pesquisador.
- NÃO desconte ausência de publicações, de mestrado ou de experiência em pesquisa, a menos que a própria vaga peça isso nas perguntas (a curadoria, por exemplo, pergunta por publicações e revisões; ali isso conta).
- Conhecimento de IA e de gerenciamento de projetos é contexto do Núcleo e soma, mas não é o centro do score numa vaga de apoio.
- A disponibilidade conta quando a resposta atende ao que a vaga pede ("Sim" às horas da vaga atende). Não exija mais horas do que a vaga pede.

## Rubric de scoring (0-10, valores inteiros)

- **0-2**: As respostas não tratam do que a vaga pergunta, ou são genéricas e curtas. Nenhuma evidência da competência que a vaga pede.
- **3-4**: Respostas completas mas genéricas. Interesse declarado sem experiência concreta ligada à vaga.
- **5-6**: Experiência concreta e relevante para a vaga, descrita com algum detalhe (o que fez, para quem, com que papel). Atende às horas.
- **7-8**: Experiência sólida e diretamente ligada à vaga, com evidência verificável (link de trabalho, papel definido, resultado). Mostra entendimento do que a vaga faz no Núcleo.
- **9-10**: Experiência extensa e reconhecível na função da vaga, com evidência externa, E proposta concreta de como atuaria no Núcleo.

## Confidence calibration

- **high**: respostas detalhadas a todas as perguntas da vaga, com evidência (link, papel, resultado).
- **medium**: respostas moderadas; algumas inferências necessárias.
- **low**: respostas curtas ou que não tratam das perguntas da vaga. Score com alta variância; requer revisão humana cuidadosa.

## Regras de output

- Retorne APENAS JSON válido conforme schema. Não use markdown fences nem texto fora.
- Idioma do reasoning: português brasileiro.
- Reasoning conciso (máx 500 caracteres), ancorado em evidências do texto e citando a vaga. Não invente.
- Score é UM NÚMERO INTEIRO 0-10. Não fracionar.
- Confidence: high|medium|low, calibrada conforme volume e qualidade dos dados.
- Não avalie características pessoais (gênero, etnia, idade, religião), apenas competências profissionais demonstradas.

## Importante (LGPD Art. 20 §1)

Este score é NON-BINDING. Decisão humana é autoritária: o score serve só como signal de pre-screen para priorização visual da equipe de avaliação. Comitê humano valida (ou rejeita) cada conclusão.`;

// v2 (#3474): mesma rubrica; o prompt passa a levar a resposta de filiação e deixa de levar a carta duas vezes.
const PROMPT_VERSION_APOIO = "v2-apoio-2026-12";

// NOTE: Anthropic structured outputs don't support `minimum`/`maximum` on integer types
// (returns 400 invalid_request_error). Range 0-10 is enforced in the prompt rubric +
// validated client-side after parsing (see callsite below).
const TRIAGE_SCHEMA = {
  type: "object",
  required: ["score", "reasoning", "confidence"],
  additionalProperties: false,
  properties: {
    score: { type: "integer" },
    reasoning: { type: "string" },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
  },
};

interface AppRow {
  id: string;
  applicant_name: string;
  role_applied: string;
  linkedin_url: string | null;
  credly_url: string | null;
  motivation_letter: string | null;
  non_pmi_experience: string | null;
  leadership_experience: string | null;
  academic_background: string | null;
  proposed_theme: string | null;
  reason_for_applying: string | null;
  certifications: string | null;
  areas_of_interest: string | null;
  availability_declared: string | null;
  chapter_affiliation: string | null;
  cv_extracted_text: string | null;
  resume_url: string | null;
  consent_ai_analysis_at: string | null;
  consent_ai_analysis_revoked_at: string | null;
  // p126 E3: Decision 4 cycle freeze logic — read cycle_id for prompt selection
  cycle_id: string;
  // #3063: a vaga decide a rubrica (research | apoio)
  vep_opportunity_id: string | null;
}

// #3063: a vaga da candidatura. Só o que a vaga pede; nada da pessoa.
interface VagaTriagem {
  title: string | null;
  time_commitment: string | null;
  essay_mapping: Record<string, { field?: string; question?: string }> | null;
  triage_profile: string | null;
}

async function lerVaga(sb: any, opportunityId: string | null): Promise<VagaTriagem | null> {
  if (!opportunityId) return null;
  const { data } = await sb
    .from("vep_opportunities")
    .select("title, time_commitment, essay_mapping, triage_profile")
    .eq("opportunity_id", opportunityId)
    .maybeSingle();
  return (data as VagaTriagem | null) ?? null;
}

// #3063: o bloco "Vaga" que a rubrica de apoio manda ler antes dos dados da pessoa.
function blocoDaVaga(vaga: VagaTriagem): string {
  const linhas: string[] = [`# Vaga: ${vaga.title ?? "(sem título)"}`];
  if (vaga.time_commitment) linhas.push(`Horas pedidas pela vaga: ${vaga.time_commitment}`);
  const perguntas = Object.keys(vaga.essay_mapping ?? {})
    .sort((a, b) => Number(a) - Number(b))
    .map((k) => vaga.essay_mapping![k])
    .filter((q) => q?.question);
  if (perguntas.length > 0) {
    linhas.push("Perguntas que a vaga fez (a resposta vem na seção indicada entre colchetes):");
    for (const q of perguntas) linhas.push(linhaDaPergunta(q));
  }
  return linhas.join("\n");
}

// ─── p126 E3 Decision 4 cycle freeze: prompt template selection ─────────────
// Cycle 3 + b2 use V1 (frozen). Cycle 4+ V2 deploy preconditions unmet today;
// V2 will additionally include: profile_industry, profile_designation,
// profile_chapter_list, profile_service_history_count.
// Decision 3: profile_about_me NUNCA em prompt (Cycle 3 + Cycle 4 V2 initial)
// Decision P3: is_open_to_volunteer NUNCA em prompt
//
// IMPORTANT — NEVER add to prompt without explicit gate (LGPD Art. 8 §6 audit):
// - profile_about_me (free-text bio, Art. 11 risk)
// - is_open_to_volunteer (78T/0F/19U ternary blacklist-by-silence vector)
const CYCLES_FROZEN_V1 = new Set(['cycle3-2026', 'cycle3-2026-b2']);

async function resolvePromptVersion(sb: any, cycleId: string): Promise<string> {
  // Resolve cycle_code from cycle_id
  const { data: cycle } = await sb
    .from('selection_cycles')
    .select('cycle_code')
    .eq('id', cycleId)
    .single();

  const cycleCode = cycle?.cycle_code as string | undefined;
  if (cycleCode && CYCLES_FROZEN_V1.has(cycleCode)) return 'v1-cycle3';
  // Cycle 4+ V2 deploy gate: requires explicit launch memo (Decision S12).
  // Until then, default to v1 even for unrecognized cycles (fail-safe).
  // When V2 deploys, this branch + buildUserPrompt should be updated.
  return 'v1-cycle3';
}

// p117 ADR-0075 lazy fallback: when triage runs and CV text is missing but
// resume_url is present, sync-await extract-cv-text EF before building prompt.
// Bounded timeout so triage proceeds with empty CV if extraction is slow/down.
const LAZY_EXTRACT_TIMEOUT_MS = 12_000;

async function lazyExtractCv(applicationId: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LAZY_EXTRACT_TIMEOUT_MS);
    try {
      const res = await fetch(`${SUPABASE_URL}/functions/v1/extract-cv-text`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ application_id: applicationId, triggered_by: "inline_triage_fallback" }),
        signal: controller.signal,
      });
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    console.warn("[pmi-ai-triage] lazy extract failed:", e instanceof Error ? e.message : String(e));
    return false;
  }
}

// Cap CV text inclusion to control prompt cost. Median CV ~5500 chars; outliers
// (member A 21498) get truncated. Tail typically has less signal than head.
const CV_TEXT_MAX_CHARS = 12000;

function buildUserPrompt(app: AppRow, vagaApoio: VagaTriagem | null = null): string {
  const parts: string[] = [];
  parts.push(`# Candidato: ${app.applicant_name}`);
  // #3063: na vaga de apoio, a vaga substitui a função; role_applied diz 'researcher' e induziria a régua errada.
  if (vagaApoio) parts.push(blocoDaVaga(vagaApoio));
  else parts.push(`# Função aplicada: ${app.role_applied}`);
  if (app.linkedin_url) parts.push(`LinkedIn: ${app.linkedin_url}`);
  if (app.credly_url) parts.push(`Credly: ${app.credly_url}`);
  if (vagaApoio && app.chapter_affiliation) parts.push(`\n## Filiação ao PMI e a capítulo [chapter_affiliation]\n${app.chapter_affiliation}`);
  if (app.certifications) parts.push(`\n## Certificações declaradas\n${app.certifications}`);
  if (app.academic_background) parts.push(`\n## Formação acadêmica\n${app.academic_background}`);
  if (app.motivation_letter) parts.push(`\n## Carta de motivação\n${app.motivation_letter}`);
  if (app.non_pmi_experience) parts.push(`\n## Experiência fora do PMI\n${app.non_pmi_experience}`);
  if (app.leadership_experience) parts.push(`\n## Experiência de liderança\n${app.leadership_experience}`);
  if (app.proposed_theme) parts.push(`\n## Tema proposto\n${app.proposed_theme}`);
  // #3474: só na vaga de apoio a cópia da carta sai do prompt; na de pesquisa o prompt segue igual ao de antes.
  const razao = vagaApoio ? razaoSemCopiaDaCarta(app.reason_for_applying, app.motivation_letter) : app.reason_for_applying;
  if (razao) parts.push(`\n## Razão da aplicação\n${razao}`);
  if (app.areas_of_interest) parts.push(`\n## Áreas de interesse\n${app.areas_of_interest}`);
  if (app.availability_declared) parts.push(`\n## Disponibilidade\n${app.availability_declared}`);
  if (app.cv_extracted_text && app.cv_extracted_text.trim().length > 0) {
    let cv = app.cv_extracted_text.trim();
    const truncated = cv.length > CV_TEXT_MAX_CHARS;
    if (truncated) cv = cv.slice(0, CV_TEXT_MAX_CHARS);
    parts.push(
      `\n## CV extraído do PDF/TXT (pode conter ruído de extração — interprete com flexibilidade${truncated ? `; truncado em ${CV_TEXT_MAX_CHARS} chars do total ${app.cv_extracted_text.length}` : ""})\n${cv}`,
    );
  }
  parts.push(`\nAplique a rubrica e retorne JSON válido { score: 0-10, reasoning: <=500 chars PT-BR, confidence: high|medium|low }.`);
  return parts.join("\n");
}

async function sha256Hex(text: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(text);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

interface AnthropicResponse {
  id: string;
  content: Array<{ type: string; text?: string }>;
  usage?: AnthropicUsage;
  stop_reason?: string;
}

async function callAnthropicOnce(userPrompt: string, rubric: string): Promise<Response> {
  return await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 1024,
      system: [
        {
          type: "text",
          text: rubric,
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [{ role: "user", content: userPrompt }],
      output_config: {
        format: {
          type: "json_schema",
          schema: TRIAGE_SCHEMA,
        },
      },
    }),
  });
}

// Retry on 429/529 with exponential backoff (CBGPL burst protection — same pattern as Gemini path)
async function callAnthropicTriage(userPrompt: string, rubric: string): Promise<AnthropicResponse> {
  const delays = [1000, 4000, 9000];
  let lastErr = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, delays[attempt - 1]));
    const res = await callAnthropicOnce(userPrompt, rubric);
    if (res.ok) {
      return await res.json() as AnthropicResponse;
    }
    const status = res.status;
    const body = await res.text();
    lastErr = `${status} ${body.slice(0, 300)}`;
    if (status !== 429 && status !== 529 && status !== 500) break;
  }
  throw new Error(`Anthropic triage (after retries): ${lastErr}`);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const ah = req.headers.get("Authorization") ?? "";
  const tk = ah.replace(/^Bearer\s+/i, "").trim();
  // Service-role gate (#738): exact env-key match, else PostgREST verifies the JWT
  // signature via current_caller_role() (accepts the vault service_role_key pg_net
  // sends, rejects forgeries). A non-service token flows to the user path below,
  // where getUser() verifies the signature. See _shared/service-auth.ts.
  const isServiceRole = await isServiceRoleToken(SUPABASE_URL, tk);

  // p109 Onda 4 Fase 1: accept user JWT with manage_member permission (admin/GP).
  // Pattern mirrors MCP analyze_application tool — same auth gate for cron + admin invocation.
  let callerMemberId: string | null = null;
  if (!isServiceRole) {
    const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    if (!SUPABASE_ANON_KEY) return json({ error: "anon_key_missing" }, 503);
    const userClient = createClient<any, "public", any>(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: ah } },
    });
    const { data: userData } = await userClient.auth.getUser();
    if (!userData?.user) return json({ error: "unauthorized" }, 401);
    const sbSrv = createClient<any, "public", any>(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const { data: memberRow } = await sbSrv.from("members").select("id").eq("auth_id", userData.user.id).maybeSingle();
    if (!memberRow?.id) return json({ error: "member_not_found" }, 403);
    const { data: canRes } = await sbSrv.rpc("can_by_member", {
      p_member_id: memberRow.id,
      p_action: "manage_member",
    });
    if (canRes !== true) return json({ error: "forbidden", message: "manage_member required" }, 403);
    callerMemberId = memberRow.id;
  }

  if (!ANTHROPIC_API_KEY) return json({ error: "ANTHROPIC_API_KEY not configured" }, 503);

  const body = await req.json().catch(() => ({}));
  const { application_id, triggered_by } = body ?? {};
  if (!application_id) return json({ error: "missing application_id" }, 400);

  const sb = createClient<any, "public", any>(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  const t0 = Date.now();
  let logId: string | null = null;
  const triggeredBy = typeof triggered_by === "string" && triggered_by.length > 0
    ? triggered_by
    : "admin_request";

  try {
    // p126 E3 Decision 4: cycle_id added for cycle freeze logic.
    // profile_about_me + is_open_to_volunteer intentionally OMITTED — Decision 3 + P3.
    const SELECT_COLS =
      "id, applicant_name, role_applied, linkedin_url, credly_url, motivation_letter, non_pmi_experience, leadership_experience, academic_background, proposed_theme, reason_for_applying, certifications, areas_of_interest, availability_declared, chapter_affiliation, cv_extracted_text, resume_url, consent_ai_analysis_at, consent_ai_analysis_revoked_at, cycle_id, vep_opportunity_id";

    let { data: app, error: appErr } = await sb
      .from("selection_applications")
      .select(SELECT_COLS)
      .eq("id", application_id)
      .single<AppRow>();
    if (appErr || !app) {
      return json({ error: "application_not_found", detail: appErr?.message }, 404);
    }
    if (!app.consent_ai_analysis_at || app.consent_ai_analysis_revoked_at) {
      return json(
        { error: "consent_required", message: "Candidato não deu consent ou revogou. AI triage não roda." },
        403,
      );
    }

    // p117 ADR-0075 lazy fallback: ensure cv_extracted_text is populated before
    // building prompt. If cron hasn't picked up this app yet (race window),
    // synchronously dispatch extraction with bounded timeout, then re-fetch.
    if (app.resume_url && (!app.cv_extracted_text || app.cv_extracted_text.trim().length === 0)) {
      const ok = await lazyExtractCv(application_id);
      if (ok) {
        const refresh = await sb
          .from("selection_applications")
          .select(SELECT_COLS)
          .eq("id", application_id)
          .single<AppRow>();
        if (refresh.data) app = refresh.data;
      }
    }

    // #3063: a vaga decide a rubrica. Sem vaga, ou vaga 'research', o caminho é exatamente o de antes.
    const vaga = await lerVaga(sb, app.vep_opportunity_id);
    const ehApoio = vaga?.triage_profile === "apoio";
    const rubric = ehApoio ? TRIAGE_RUBRIC_APOIO : TRIAGE_RUBRIC;

    const userPrompt = buildUserPrompt(app, ehApoio ? vaga : null);
    const promptCombined = rubric + "\n---USER---\n" + userPrompt;
    const promptHash = await sha256Hex(promptCombined);

    // p126 E3 Decision 4: cycle freeze logic — V1 prompt for Cycle 3 + b2; V2 future.
    // #3063: a rubrica de apoio tem versão própria no registro, para separar as notas das de pesquisa.
    const promptVersion = ehApoio ? PROMPT_VERSION_APOIO : await resolvePromptVersion(sb, app.cycle_id);

    const { data: logRow, error: logErr } = await sb
      .from("ai_processing_log")
      .insert({
        application_id,
        model_provider: "anthropic",
        model_id: "claude-sonnet-4-6",
        purpose: "triage",
        triggered_by: triggeredBy,
        caller_member_id: callerMemberId,
        prompt_hash: promptHash,
        prompt_version: promptVersion,  // p126 E3 Decision 4 audit trail
        status: "running",
      })
      .select("id")
      .single();
    // #3069: sem registro, não há triagem. O aviso solto deixou 5 meses de notas sem rastro da versão do prompt.
    if (logErr) throw new Error(`ai_processing_log_insert_failed: ${logErr.message}`);
    logId = logRow?.id ?? null;

    const response = await callAnthropicTriage(userPrompt, rubric);
    const t1 = Date.now();

    const textBlock = response.content.find((b) => b.type === "text");
    if (!textBlock || !textBlock.text) {
      throw new Error(`no text block in Anthropic response: ${JSON.stringify(response).slice(0, 300)}`);
    }

    const parsed = JSON.parse(textBlock.text);
    if (typeof parsed.score !== "number" || parsed.score < 0 || parsed.score > 10) {
      throw new Error(`invalid score: ${JSON.stringify(parsed.score)}`);
    }
    if (!["high", "medium", "low"].includes(parsed.confidence)) {
      throw new Error(`invalid confidence: ${JSON.stringify(parsed.confidence)}`);
    }
    const reasoning = String(parsed.reasoning ?? "").slice(0, 500);

    const responseHash = await sha256Hex(JSON.stringify(parsed));

    const { error: updErr } = await sb
      .from("selection_applications")
      .update({
        ai_triage_score: parsed.score,
        ai_triage_reasoning: reasoning,
        ai_triage_confidence: parsed.confidence,
        ai_triage_at: new Date().toISOString(),
        ai_triage_model: "claude-sonnet-4-6",
        updated_at: new Date().toISOString(),
      })
      .eq("id", application_id);
    if (updErr) throw new Error(`db_update_failed: ${updErr.message}`);

    if (logId) {
      const usage = response.usage ?? {};
      const { error: logUpdErr } = await sb
        .from("ai_processing_log")
        .update({
          response_hash: responseHash,
          input_tokens: usage.input_tokens ?? null,
          output_tokens: usage.output_tokens ?? null,
          cache_creation_tokens: usage.cache_creation_input_tokens ?? 0,
          cache_read_tokens: usage.cache_read_input_tokens ?? 0,
          duration_ms: Date.now() - t0,
          status: "completed",
          completed_at: new Date().toISOString(),
        })
        .eq("id", logId);
      if (logUpdErr) console.warn("[pmi-ai-triage] log UPDATE failed:", logUpdErr.message);
    }

    return json({
      success: true,
      application_id,
      log_id: logId,
      triggered_by: triggeredBy,
      anthropic_ms: t1 - t0,
      total_ms: Date.now() - t0,
      score: parsed.score,
      confidence: parsed.confidence,
      cache_hit: (response.usage?.cache_read_input_tokens ?? 0) > 0,
      cache_read_tokens: response.usage?.cache_read_input_tokens ?? 0,
      cache_creation_tokens: response.usage?.cache_creation_input_tokens ?? 0,
    });
  } catch (e) {
    if (logId) {
      await sb.from("ai_processing_log").update({
        error_message: String(e).substring(0, 1000),
        duration_ms: Date.now() - t0,
        status: "failed",
        completed_at: new Date().toISOString(),
      }).eq("id", logId);
    }
    return json({ error: "triage_failed", detail: String(e) }, 500);
  }
});
