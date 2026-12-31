/**
 * pmi-ai-briefing — Interview briefing generator (ARM-5 Onda 4 Fase 1, ADR-0074).
 *
 * Workflow:
 *   1. Receive { application_id } (POST, user JWT with view_pii OR service_role)
 *   2. Verify auth (members + can_by_member 'view_pii')
 *   3. INSERT row in ai_processing_log (purpose='briefing', status='running')
 *   4. Build prompt: applicant data + ai_analysis snapshot (Gemini) + ai_triage_* (if present)
 *   5. Call Anthropic (model from TAREFAS_LLM.briefing_entrevista in _shared/anthropic.ts) with structured output.
 *      Support postings (vep_opportunities.triage_profile = 'apoio', #3389) get the posting block and the support
 *      frame instead of role_applied, which says 'researcher' on every general posting (#3343).
 *   6. Parse briefing { personalized_questions[3], interview_focus_areas[3-5], preparation_notes }
 *   7. UPDATE selection_applications.last_briefing_*
 *   8. UPDATE ai_processing_log (completed + tokens)
 *
 * Auth: user JWT with view_pii (committee + admin) OR service_role.
 * Env: ANTHROPIC_API_KEY required.
 *
 * LGPD note: prompt_hash + response_hash logged (SHA-256), NUNCA conteúdo.
 *
 * Onda 4 difference vs MCP tool: persists last_briefing_* (PM revisita sem nova chamada ao modelo).
 * MCP tool was on-demand only; aqui persistimos para Tab Entrevista renderizar cache.
 * last_briefing_model and ai_processing_log.model_id record the model the API says answered, not the one asked for.
 */

import { createClient } from "jsr:@supabase/supabase-js@2";
import { isServiceRoleToken } from "../_shared/service-auth.ts";
import { linhaDaPergunta, razaoSemCopiaDaCarta } from "../_shared/vaga-apoio.ts";
import { chamarAnthropicJson, ErroLlm, TAREFAS_LLM, tokensDeEntrada } from "../_shared/anthropic.ts";

const TAREFA = TAREFAS_LLM.briefing_entrevista;

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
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

const SYSTEM_PROMPT = `Você assiste entrevistadores do programa Núcleo IA & GP do PMI Brasil. Gere briefing de entrevista para o candidato:
- 3 perguntas personalizadas que probam pontos específicos do perfil (1 técnica, 1 sobre liderança/contribuição, 1 aberta sobre fit cultural)
- Áreas de atenção para o entrevistador focar (3-5 bullets curtos)
- Notas de preparação (3-4 frases sobre como abordar a conversa)

Critério: ajude o entrevistador a calibrar conforme o critério "raises the bar" — produção, leadership, expertise técnica, commitment. Não invente; ancorada em evidências do payload.

Retorne APENAS JSON válido conforme schema. Idioma: português brasileiro.`;

// #3389: support postings. role_applied says 'researcher' on every general posting (#3343), so without this the
// briefing would ask research questions of a curation, communication or onboarding candidate. Same fix #3387 made
// in pmi-ai-analyze; the output schema does not change.
const SYSTEM_PROMPT_APOIO = `${SYSTEM_PROMPT}

VAGA DE APOIO (vale acima de tudo o que foi dito acima):
- Esta candidatura é para uma VAGA DE APOIO, descrita no bloco "Vaga" no início dos dados (título, horas pedidas e as perguntas que a vaga fez). Não é uma vaga de pesquisa.
- As 3 perguntas são sobre ESTA função: 1 sobre a experiência prática no que a vaga pede, 1 sobre contribuição e colaboração na função, 1 aberta sobre fit cultural e disponibilidade frente às horas pedidas.
- "Raises the bar", numa vaga de apoio, é elevar o padrão DESTA função (por exemplo: portfólio de comunicação com papel claro, experiência real integrando pessoas, rigor editorial demonstrado). Não pergunte sobre pesquisa, artigos ou publicações.
- Conhecimento de IA e de gerenciamento de projetos é contexto do Núcleo e soma, mas não é o centro da entrevista numa vaga de apoio.`;

// NOTE: Anthropic structured outputs don't support `minItems`/`maxItems` on array types
// (returns 400 invalid_request_error). Counts (3 questions, 3-5 focus areas) are enforced
// in the system prompt + validated client-side after parsing (see validateBriefing below).
const BRIEFING_SCHEMA = {
  type: "object",
  required: ["personalized_questions", "interview_focus_areas", "preparation_notes"],
  additionalProperties: false,
  properties: {
    personalized_questions: {
      type: "array",
      items: {
        type: "object",
        required: ["question", "rationale"],
        additionalProperties: false,
        properties: {
          question: { type: "string" },
          rationale: { type: "string" },
        },
      },
    },
    interview_focus_areas: { type: "array", items: { type: "string" } },
    preparation_notes: { type: "string" },
  },
};

interface AppRow {
  id: string;
  applicant_name: string;
  role_applied: string;
  motivation_letter: string | null;
  leadership_experience: string | null;
  academic_background: string | null;
  proposed_theme: string | null;
  reason_for_applying: string | null;
  certifications: string | null;
  areas_of_interest: string | null;
  availability_declared: string | null;
  non_pmi_experience: string | null;
  chapter_affiliation: string | null;
  ai_analysis: Record<string, unknown> | null;
  ai_triage_score: number | null;
  ai_triage_reasoning: string | null;
  ai_triage_confidence: string | null;
  consent_ai_analysis_at: string | null;
  consent_ai_analysis_revoked_at: string | null;
  vep_opportunity_id: string | null;
}

// The posting of the application: only what the posting asks for, nothing about the person (same shape as
// pmi-ai-analyze's lerVaga, #3387).
interface VagaBriefing {
  title: string | null;
  time_commitment: string | null;
  essay_mapping: Record<string, { field?: string; question?: string }> | null;
  triage_profile: string | null;
}

async function lerVaga(sb: any, opportunityId: string | null): Promise<VagaBriefing | null> {
  if (!opportunityId) return null;
  const { data, error } = await sb
    .from("vep_opportunities")
    .select("title, time_commitment, essay_mapping, triage_profile")
    .eq("opportunity_id", opportunityId)
    .maybeSingle();
  // An unreadable posting must not silently fall back to the research frame: fail the run instead.
  if (error) throw new Error(`vaga_ilegivel: ${error.message}`);
  return (data as VagaBriefing | null) ?? null;
}

function blocoDaVaga(vaga: VagaBriefing): string {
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

function buildUserPrompt(app: AppRow, vagaApoio: VagaBriefing | null = null): string {
  const parts: string[] = [];
  parts.push(`# Candidato: ${app.applicant_name}`);
  if (vagaApoio) parts.push(blocoDaVaga(vagaApoio)); else parts.push(`# Função aplicada: ${app.role_applied}`);
  // #3474: the posting asks these; only in a support posting, so the research prompt stays as it was.
  if (vagaApoio && app.chapter_affiliation) parts.push(`\n## Filiação ao PMI e a capítulo [chapter_affiliation]\n${app.chapter_affiliation}`);
  if (vagaApoio && app.availability_declared) parts.push(`\n## Disponibilidade\n${app.availability_declared}`);
  if (vagaApoio && app.non_pmi_experience) parts.push(`\n## Experiência fora do PMI\n${app.non_pmi_experience}`);
  if (app.certifications) parts.push(`\n## Certificações\n${app.certifications}`);
  if (app.academic_background) parts.push(`\n## Formação\n${app.academic_background}`);
  if (app.motivation_letter) parts.push(`\n## Carta de motivação\n${app.motivation_letter}`);
  if (app.leadership_experience) parts.push(`\n## Liderança\n${app.leadership_experience}`);
  if (app.proposed_theme) parts.push(`\n## Tema proposto\n${app.proposed_theme}`);
  const razao = vagaApoio ? razaoSemCopiaDaCarta(app.reason_for_applying, app.motivation_letter) : app.reason_for_applying;
  if (razao) parts.push(`\n## Razão da aplicação\n${razao}`);
  if (app.areas_of_interest) parts.push(`\n## Áreas de interesse\n${app.areas_of_interest}`);
  if (app.ai_analysis) {
    parts.push(`\n## Análise qualitativa prévia\n${JSON.stringify(app.ai_analysis).slice(0, 1500)}`);
  }
  if (app.ai_triage_score !== null && app.ai_triage_score !== undefined) {
    parts.push(`\n## Triagem por IA\nScore ${app.ai_triage_score}/10 (confidence: ${app.ai_triage_confidence ?? "n/a"}). Reasoning: ${app.ai_triage_reasoning ?? "-"}`);
  }
  parts.push(`\nGere briefing JSON conforme schema.`);
  return parts.join("\n");
}

async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface BriefingShape {
  personalized_questions: Array<{ question: string; rationale: string }>;
  interview_focus_areas: string[];
  preparation_notes: string;
}

function validateBriefing(b: unknown): asserts b is BriefingShape {
  const obj = b as Record<string, unknown>;
  if (!Array.isArray(obj.personalized_questions) || obj.personalized_questions.length !== 3) {
    throw new Error("invalid briefing: personalized_questions must be exactly 3");
  }
  if (!Array.isArray(obj.interview_focus_areas) || obj.interview_focus_areas.length < 3 || obj.interview_focus_areas.length > 5) {
    throw new Error("invalid briefing: interview_focus_areas must be 3-5");
  }
  if (typeof obj.preparation_notes !== "string" || obj.preparation_notes.length < 10) {
    throw new Error("invalid briefing: preparation_notes must be a non-trivial string");
  }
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

  let callerMemberId: string | null = null;
  if (!isServiceRole) {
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
      p_action: "view_pii",
    });
    if (canRes !== true) return json({ error: "forbidden", message: "view_pii required" }, 403);
    callerMemberId = memberRow.id;
  }

  if (!ANTHROPIC_API_KEY) return json({ error: "ANTHROPIC_API_KEY not configured" }, 503);

  const body = await req.json().catch(() => ({}));
  const { application_id } = body ?? {};
  if (!application_id) return json({ error: "missing application_id" }, 400);

  const sb = createClient<any, "public", any>(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  const t0 = Date.now();
  let logId: string | null = null;

  try {
    const { data: app, error: appErr } = await sb
      .from("selection_applications")
      .select(
        "id, applicant_name, role_applied, motivation_letter, leadership_experience, academic_background, proposed_theme, reason_for_applying, certifications, areas_of_interest, availability_declared, non_pmi_experience, chapter_affiliation, ai_analysis, ai_triage_score, ai_triage_reasoning, ai_triage_confidence, consent_ai_analysis_at, consent_ai_analysis_revoked_at, vep_opportunity_id",
      )
      .eq("id", application_id)
      .single<AppRow>();
    if (appErr || !app) {
      return json({ error: "application_not_found", detail: appErr?.message }, 404);
    }
    if (!app.consent_ai_analysis_at || app.consent_ai_analysis_revoked_at) {
      return json(
        { error: "consent_required", message: "Candidato não deu consent ou revogou. Briefing AI não roda." },
        403,
      );
    }

    // #3389: the posting decides the frame. No posting, or a research posting, keeps the research frame.
    const vaga = await lerVaga(sb, app.vep_opportunity_id);
    const ehApoio = vaga?.triage_profile === "apoio";
    const system = ehApoio ? SYSTEM_PROMPT_APOIO : SYSTEM_PROMPT;
    const userPrompt = buildUserPrompt(app, ehApoio ? vaga : null);
    const promptHash = await sha256Hex(system + "\n---\n" + userPrompt);

    const { data: logRow, error: logErr } = await sb
      .from("ai_processing_log")
      .insert({
        application_id,
        model_provider: "anthropic",
        model_id: TAREFA.model,
        purpose: "briefing",
        triggered_by: "admin_request",
        caller_member_id: callerMemberId,
        prompt_hash: promptHash,
        status: "running",
      })
      .select("id")
      .single();
    if (logErr) {
      console.warn("[pmi-ai-briefing] ai_processing_log INSERT failed:", logErr.message);
    } else {
      logId = logRow?.id ?? null;
    }

    const llm = await chamarAnthropicJson({ apiKey: ANTHROPIC_API_KEY, tarefa: TAREFA, system, user: userPrompt, schema: BRIEFING_SCHEMA });
    const parsed: unknown = llm.json;
    validateBriefing(parsed);
    const briefing = { ...parsed, briefing_profile: ehApoio ? "apoio" : "research" };

    const responseHash = await sha256Hex(JSON.stringify(briefing));

    const { error: updErr } = await sb
      .from("selection_applications")
      .update({
        last_briefing_jsonb: briefing,
        last_briefing_at: new Date().toISOString(),
        last_briefing_model: llm.modeloServido,
        updated_at: new Date().toISOString(),
      })
      .eq("id", application_id);
    if (updErr) throw new Error(`db_update_failed: ${updErr.message}`);

    if (logId) {
      const { error: logUpdErr } = await sb
        .from("ai_processing_log")
        .update({
          model_id: llm.modeloServido,
          response_hash: responseHash,
          input_tokens: tokensDeEntrada(llm.uso),
          output_tokens: llm.uso.output_tokens ?? null,
          cache_creation_tokens: 0,
          cache_read_tokens: 0,
          duration_ms: Date.now() - t0,
          status: "completed",
          completed_at: new Date().toISOString(),
        })
        .eq("id", logId);
      if (logUpdErr) console.warn("[pmi-ai-briefing] log UPDATE failed:", logUpdErr.message);
    }

    return json({
      success: true,
      application_id,
      log_id: logId,
      model: llm.modeloServido,
      briefing_profile: briefing.briefing_profile,
      duration_ms: Date.now() - t0,
      briefing,
    });
  } catch (e) {
    if (logId) {
      await sb.from("ai_processing_log").update({
        ...(e instanceof ErroLlm && e.modeloServido ? { model_id: e.modeloServido } : {}),
        error_message: String(e).substring(0, 1000),
        duration_ms: Date.now() - t0,
        status: "failed",
        completed_at: new Date().toISOString(),
      }).eq("id", logId);
    }
    return json({ error: "briefing_failed", detail: String(e) }, 500);
  }
});
