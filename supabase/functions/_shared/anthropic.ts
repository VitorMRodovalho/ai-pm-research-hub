// Chamada única à Messages API da Anthropic para as EFs de IA da seleção.
//
// Sem Deno nem estado de módulo: a chave, o fetch e o sleep entram por parâmetro, para a EF e para o teste
// (tests/contracts/analise-ia-claude.test.mjs exercita a função com um fetch falso).
//
// Mesmo caminho que a triagem (pmi-ai-triage) já usa: POST cru em /v1/messages, segredo ANTHROPIC_API_KEY,
// cabeçalhos x-api-key + anthropic-version 2023-06-01, saída estruturada por output_config.format json_schema.
//
// O que este módulo garante a quem chama (docs lidas em 10/12/2026):
//   - o modelo de cada tarefa sai de UM lugar (TAREFAS_LLM), nunca de string solta na EF;
//   - cada tentativa tem timeout, e o conjunto cabe abaixo do idle timeout de 150 s da EF
//     (https://supabase.com/docs/guides/functions/limits);
//   - retry só no que a API manda repetir: x-should-retry, ou 408/409/429/5xx; espera o retry-after
//     quando vem, com teto (https://platform.claude.com/docs/en/api/errors#retries);
//   - stop_reason "max_tokens" (saída cortada) e "refusal" são ERRO, nunca sucesso parcial
//     (https://platform.claude.com/docs/en/build-with-claude/structured-outputs#invalid-outputs);
//   - devolve o modelo que a API diz ter respondido (campo `model` da resposta) e os tokens de usage.

export const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
export const ANTHROPIC_VERSION = "2023-06-01";
// Fallback do lado do servidor quando o modelo recusa (beta; só Claude API):
// https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback#server-side-fallback
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface TarefaLlm {
  model: string;
  effort: Effort;
  // Teto de saída: thinking + texto (Opus 5.5 pensa sempre, e o thinking conta aqui).
  maxTokens: number;
  fallbacks?: "default";
}

/**
 * Fonte única do modelo por tarefa. Trocar de modelo = mudar AQUI e reimplantar as EFs que importam a tarefa.
 *
 * analise_qualitativa (pmi-ai-analyze e pmi-ai-analyze-research, que precisam do MESMO modelo para a validação
 * de concordância valer): claude-opus-5-5, decisão do GP de 10/12/2026 (um fornecedor só para dado de candidato).
 * Effort `medium` é o padrão do Opus 5.5, escrito explícito; max_tokens 16000 dá folga ao thinking sobre um JSON
 * de ~1.500 tokens.
 */
export const TAREFAS_LLM = {
  analise_qualitativa: {
    model: "claude-opus-5-5",
    effort: "medium",
    maxTokens: 16000,
  },
  // briefing_entrevista (pmi-ai-briefing, #3389): sai do claude-haiku-4-5 cravado na EF. Mesmo modelo da análise,
  // pela decisão de um fornecedor só para dado de candidato (GP 10/12/2026); a saída é um JSON curto (3 perguntas,
  // 3 a 5 focos, notas), então 8000 dão folga ao thinking.
  briefing_entrevista: {
    model: "claude-opus-5-5",
    effort: "medium",
    maxTokens: 8000,
  },
} as const satisfies Record<string, TarefaLlm>;

// Orçamento de tempo: a EF tem 150 s para responder; sobra margem para as escritas no banco.
export const ORCAMENTO_TOTAL_MS = 120_000;
export const TIMEOUT_TENTATIVA_MS = 100_000;
export const TETO_RETRY_AFTER_MS = 20_000;
export const MAX_TENTATIVAS = 3;
const MIN_TENTATIVA_MS = 10_000;
const BACKOFF_MS = [1000, 2000, 4000];

export type TipoErroLlm =
  | "truncado"
  | "recusa"
  | "http"
  | "timeout"
  | "rede"
  | "sem_texto"
  | "json_invalido"
  | "fora_do_esquema";

export interface UsoLlm {
  input_tokens: number | null;
  output_tokens: number | null;
  cache_creation_input_tokens: number | null;
  cache_read_input_tokens: number | null;
  thinking_tokens: number | null;
}

export class ErroLlm extends Error {
  tipo: TipoErroLlm;
  status: number | null;
  modeloServido: string | null;
  uso: UsoLlm | null;
  constructor(tipo: TipoErroLlm, mensagem: string, extra: { status?: number | null; modeloServido?: string | null; uso?: UsoLlm | null } = {}) {
    super(`[${tipo}] ${mensagem}`);
    this.name = "ErroLlm";
    this.tipo = tipo;
    this.status = extra.status ?? null;
    this.modeloServido = extra.modeloServido ?? null;
    this.uso = extra.uso ?? null;
  }
}

export interface ResultadoLlm {
  json: Record<string, unknown>;
  modeloPedido: string;
  modeloServido: string;
  stopReason: string;
  uso: UsoLlm;
  tentativas: number;
}

export interface ChamadaLlm {
  apiKey: string;
  tarefa: TarefaLlm;
  system: string;
  user: string;
  // Esquema JSON no formato de origem (pode ter minimum/maximum/maxItems). É convertido para o subconjunto que a
  // API aceita, e a resposta é conferida contra o ORIGINAL.
  schema: Record<string, unknown>;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  agoraFn?: () => number;
  aleatorioFn?: () => number;
  orcamentoMs?: number;
  timeoutTentativaMs?: number;
}

// ── Esquema ────────────────────────────────────────────────────────────────────────────────────────────────

// A saída estruturada não aceita restrição numérica, de tamanho de string nem maxItems, e exige
// additionalProperties:false em todo objeto (lido em 10/12/2026:
// https://platform.claude.com/docs/en/build-with-claude/structured-outputs#json-schema-limitations).
// As restrições retiradas vão para a description, e ajustarAoEsquema as confere na volta.
const RESTRICOES_FORA = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "maxItems"];

export function paraEsquemaAnthropic(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(paraEsquemaAnthropic);
  if (!schema || typeof schema !== "object") return schema;
  const origem = schema as Record<string, unknown>;
  const saida: Record<string, unknown> = {};
  const notas: string[] = [];
  for (const [k, v] of Object.entries(origem)) {
    if (RESTRICOES_FORA.includes(k)) { notas.push(`${k}: ${JSON.stringify(v)}`); continue; }
    if (k === "minItems" && typeof v === "number" && v > 1) { notas.push(`minItems: ${v}`); continue; }
    if (k === "properties" && v && typeof v === "object") {
      saida.properties = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([p, s]) => [p, paraEsquemaAnthropic(s)]));
      continue;
    }
    saida[k] = (k === "items") ? paraEsquemaAnthropic(v) : v;
  }
  if (origem.type === "object") saida.additionalProperties = false;
  if (notas.length) {
    const d = typeof saida.description === "string" ? `${saida.description} ` : "";
    saida.description = `${d}{${notas.join(", ")}}`;
  }
  return saida;
}

/**
 * Confere a resposta contra o esquema ORIGINAL e a normaliza: enum comparado sem caixa (a API não garante a
 * caixa), array acima de maxItems é cortado no limite, chave fora do esquema sai. Campo obrigatório ausente,
 * tipo errado, enum desconhecido ou número fora de minimum/maximum é erro.
 */
export function ajustarAoEsquema(valor: unknown, schema: Record<string, unknown>, caminho = "$"): unknown {
  const tipo = schema.type;
  if (tipo === "object") {
    if (!valor || typeof valor !== "object" || Array.isArray(valor)) throw new ErroLlm("fora_do_esquema", `${caminho} não é objeto`);
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const obrig = (schema.required ?? []) as string[];
    const fonte = valor as Record<string, unknown>;
    for (const r of obrig) {
      if (!(r in fonte)) throw new ErroLlm("fora_do_esquema", `${caminho}.${r} obrigatório ausente`);
    }
    const saida: Record<string, unknown> = {};
    for (const [p, s] of Object.entries(props)) {
      if (p in fonte) saida[p] = ajustarAoEsquema(fonte[p], s, `${caminho}.${p}`);
    }
    return saida;
  }
  if (tipo === "array") {
    if (!Array.isArray(valor)) throw new ErroLlm("fora_do_esquema", `${caminho} não é array`);
    const itens = (schema.items ?? {}) as Record<string, unknown>;
    const lista = valor.map((v, i) => ajustarAoEsquema(v, itens, `${caminho}[${i}]`));
    return typeof schema.maxItems === "number" ? lista.slice(0, schema.maxItems) : lista;
  }
  if (tipo === "string") {
    if (typeof valor !== "string") throw new ErroLlm("fora_do_esquema", `${caminho} não é string`);
    if (Array.isArray(schema.enum)) {
      const achado = (schema.enum as string[]).find((e) => e.toLowerCase() === valor.toLowerCase());
      if (achado === undefined) throw new ErroLlm("fora_do_esquema", `${caminho} fora do enum: ${JSON.stringify(valor)}`);
      return achado;
    }
    return valor;
  }
  if (tipo === "integer" || tipo === "number") {
    if (typeof valor !== "number" || !Number.isFinite(valor) || (tipo === "integer" && !Number.isInteger(valor))) {
      throw new ErroLlm("fora_do_esquema", `${caminho} não é ${tipo}: ${JSON.stringify(valor)}`);
    }
    if (typeof schema.minimum === "number" && valor < schema.minimum) throw new ErroLlm("fora_do_esquema", `${caminho} abaixo de ${schema.minimum}`);
    if (typeof schema.maximum === "number" && valor > schema.maximum) throw new ErroLlm("fora_do_esquema", `${caminho} acima de ${schema.maximum}`);
    return valor;
  }
  return valor;
}

// ── Retry ──────────────────────────────────────────────────────────────────────────────────────────────────

/** retry-after em segundos ou data HTTP; null se ausente ou ilegível. */
export function lerRetryAfterMs(valor: string | null, agora: number): number | null {
  if (!valor) return null;
  const s = Number(valor);
  if (Number.isFinite(s) && s >= 0) return s * 1000;
  const data = Date.parse(valor);
  return Number.isFinite(data) ? Math.max(0, data - agora) : null;
}

/** Regra de https://platform.claude.com/docs/en/api/errors#retries: x-should-retry manda; sem ele, 408, 409, 429 e 5xx. */
export function deveRepetir(status: number, xShouldRetry: string | null): boolean {
  if (xShouldRetry === "true") return true;
  if (xShouldRetry === "false") return false;
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

function lerUso(u: Record<string, unknown> | undefined): UsoLlm {
  const n = (x: unknown) => (typeof x === "number" ? x : null);
  const det = (u?.output_tokens_details ?? {}) as Record<string, unknown>;
  return {
    input_tokens: n(u?.input_tokens),
    output_tokens: n(u?.output_tokens),
    cache_creation_input_tokens: n(u?.cache_creation_input_tokens),
    cache_read_input_tokens: n(u?.cache_read_input_tokens),
    thinking_tokens: n(det.thinking_tokens),
  };
}

/** Entrada total cobrada: sem cache + escrita + leitura de cache. */
export function tokensDeEntrada(uso: UsoLlm): number | null {
  if (uso.input_tokens === null) return null;
  return uso.input_tokens + (uso.cache_creation_input_tokens ?? 0) + (uso.cache_read_input_tokens ?? 0);
}

// ── Chamada ────────────────────────────────────────────────────────────────────────────────────────────────

export async function chamarAnthropicJson(c: ChamadaLlm): Promise<ResultadoLlm> {
  const fetchFn = c.fetchFn ?? fetch;
  const sleepFn = c.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const agora = c.agoraFn ?? Date.now;
  const aleatorio = c.aleatorioFn ?? Math.random;
  const prazo = agora() + (c.orcamentoMs ?? ORCAMENTO_TOTAL_MS);
  const timeoutTentativa = c.timeoutTentativaMs ?? TIMEOUT_TENTATIVA_MS;

  const headers: Record<string, string> = {
    "x-api-key": c.apiKey,
    "anthropic-version": ANTHROPIC_VERSION,
    "Content-Type": "application/json",
  };
  const corpo: Record<string, unknown> = {
    model: c.tarefa.model,
    max_tokens: c.tarefa.maxTokens,
    system: c.system,
    messages: [{ role: "user", content: c.user }],
    output_config: {
      effort: c.tarefa.effort,
      format: { type: "json_schema", schema: paraEsquemaAnthropic(c.schema) },
    },
  };
  if (c.tarefa.fallbacks) {
    headers["anthropic-beta"] = FALLBACK_BETA;
    corpo.fallbacks = c.tarefa.fallbacks;
  }
  const body = JSON.stringify(corpo);

  let ultimo: ErroLlm | null = null;
  for (let tentativa = 1; tentativa <= MAX_TENTATIVAS; tentativa++) {
    const resta = prazo - agora();
    if (resta < MIN_TENTATIVA_MS) break;

    let res: Response;
    try {
      res = await fetchFn(ANTHROPIC_MESSAGES_URL, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(Math.min(timeoutTentativa, resta)),
      });
    } catch (e) {
      const nome = (e as { name?: string })?.name;
      const tipo: TipoErroLlm = nome === "TimeoutError" || nome === "AbortError" ? "timeout" : "rede";
      ultimo = new ErroLlm(tipo, `tentativa ${tentativa}: ${String(e).slice(0, 200)}`);
      const espera = BACKOFF_MS[Math.min(tentativa - 1, BACKOFF_MS.length - 1)] * (0.5 + aleatorio() / 2);
      if (agora() + espera + MIN_TENTATIVA_MS > prazo) break;
      await sleepFn(espera);
      continue;
    }

    if (!res.ok) {
      const texto = (await res.text().catch(() => "")).slice(0, 300);
      ultimo = new ErroLlm("http", `${res.status} ${texto}`, { status: res.status });
      if (!deveRepetir(res.status, res.headers.get("x-should-retry"))) throw ultimo;
      const ra = lerRetryAfterMs(res.headers.get("retry-after"), agora());
      const espera = ra !== null
        ? Math.min(ra, TETO_RETRY_AFTER_MS)
        : BACKOFF_MS[Math.min(tentativa - 1, BACKOFF_MS.length - 1)] * (0.5 + aleatorio() / 2);
      if (ra !== null && ra > TETO_RETRY_AFTER_MS) break; // o servidor pediu mais do que cabe: não insistir
      if (agora() + espera + MIN_TENTATIVA_MS > prazo) break;
      await sleepFn(espera);
      continue;
    }

    const msg = await res.json() as {
      model?: string;
      stop_reason?: string;
      content?: Array<{ type: string; text?: string }>;
      usage?: Record<string, unknown>;
    };
    const modeloServido = typeof msg.model === "string" && msg.model ? msg.model : null;
    const uso = lerUso(msg.usage);
    const stop = msg.stop_reason ?? "";
    if (stop === "max_tokens" || stop === "model_context_window_exceeded") {
      throw new ErroLlm("truncado", `stop_reason=${stop}: saída cortada em max_tokens=${c.tarefa.maxTokens}`, { modeloServido, uso });
    }
    if (stop === "refusal") {
      throw new ErroLlm("recusa", `stop_reason=refusal`, { modeloServido, uso });
    }
    if (stop !== "end_turn" && stop !== "stop_sequence") {
      throw new ErroLlm("sem_texto", `stop_reason inesperado: ${JSON.stringify(stop)}`, { modeloServido, uso });
    }
    if (!modeloServido) throw new ErroLlm("sem_texto", "resposta sem o campo model", { uso });
    const texto = (msg.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
    if (!texto.trim()) throw new ErroLlm("sem_texto", "resposta sem bloco de texto", { modeloServido, uso });
    let bruto: unknown;
    try {
      bruto = JSON.parse(texto);
    } catch (e) {
      throw new ErroLlm("json_invalido", `${String(e).slice(0, 200)}`, { modeloServido, uso });
    }
    let json: Record<string, unknown>;
    try {
      json = ajustarAoEsquema(bruto, c.schema) as Record<string, unknown>;
    } catch (e) {
      if (e instanceof ErroLlm) { e.modeloServido = modeloServido; e.uso = uso; }
      throw e;
    }
    return { json, modeloPedido: c.tarefa.model, modeloServido, stopReason: stop, uso, tentativas: tentativa };
  }
  throw ultimo ?? new ErroLlm("timeout", "orçamento de tempo esgotado antes da primeira tentativa");
}
