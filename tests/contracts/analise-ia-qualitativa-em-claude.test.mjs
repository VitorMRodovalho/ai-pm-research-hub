/**
 * Contract: análise qualitativa de candidato passa do Gemini para a Anthropic (decisão do GP, 10/12/2026).
 *
 * gemini-2.5-flash foi desligado em 01/12/2026 e o Google passou a rotear as chamadas para outro modelo, enquanto a
 * plataforma seguia gravando "gemini-2.5-flash" como o modelo que opinou. As EFs pmi-ai-analyze e
 * pmi-ai-analyze-research passam por _shared/anthropic.ts, e este guard prende o que a troca precisa manter:
 *
 *   C  comportamento do helper, com fetch falso: o modelo registrado é o que a RESPOSTA diz; saída cortada
 *      (stop_reason max_tokens) e recusa são erro; retry honra retry-after com teto; não repete 4xx.
 *   E  esquema: o que vai à API não tem restrição que ela recusa; a volta é conferida contra o original.
 *   S  EFs: o modelo vem de TAREFAS_LLM (nenhum id de modelo solto no código das EFs); a linha concluída de
 *      ai_analysis_runs e o ai_analysis gravam o modelo servido; o gate de consentimento fica ANTES da chamada.
 *
 * Hermético: não fala com banco nem com a API.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { maskJsComments } from '../helpers/guard-pin-staleness.mjs';
import {
  TAREFAS_LLM,
  ErroLlm,
  chamarAnthropicJson,
  paraEsquemaAnthropic,
  ajustarAoEsquema,
} from '../../supabase/functions/_shared/anthropic.ts';

const ROOT = process.cwd();
const FUNCS = resolve(ROOT, 'supabase/functions');
const codigo = (rel) => maskJsComments(readFileSync(resolve(FUNCS, rel), 'utf8'))
  .replace(/\s\/\/[^\n]*/g, '')
  .replace(/\s+/g, ' ');

const TAREFA = TAREFAS_LLM.analise_qualitativa;

const ESQUEMA = {
  type: 'object',
  required: ['nota', 'veredito', 'lista'],
  properties: {
    nota: { type: 'integer', minimum: 1, maximum: 5 },
    veredito: { type: 'string', enum: ['yes', 'no', 'uncertain'] },
    lista: { type: 'array', maxItems: 2, items: { type: 'string' } },
    sub: { type: 'object', required: ['x'], properties: { x: { type: 'string' } } },
  },
};

function resposta(status, corpo, headers = {}) {
  return new Response(typeof corpo === 'string' ? corpo : JSON.stringify(corpo), {
    status, headers: { 'content-type': 'application/json', ...headers },
  });
}

function mensagem({ model = 'claude-opus-5-5', stop_reason = 'end_turn', json = { nota: 4, veredito: 'Yes', lista: ['a', 'b', 'c'] } } = {}) {
  return {
    id: 'msg_x', type: 'message', role: 'assistant', model, stop_reason,
    content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(json) }],
    usage: { input_tokens: 1200, output_tokens: 900, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens_details: { thinking_tokens: 600 } },
  };
}

function montar(respostas) {
  const pedidos = [];
  const esperas = [];
  let t = 0;
  const fila = [...respostas];
  return {
    pedidos, esperas,
    opcoes: {
      apiKey: 'k', tarefa: TAREFA, system: 's', user: 'u', schema: ESQUEMA,
      fetchFn: async (url, init) => { pedidos.push({ url, init, corpo: JSON.parse(init.body) }); const r = fila.shift(); if (r instanceof Error) throw r; return r(); },
      sleepFn: async (ms) => { esperas.push(ms); t += ms; },
      agoraFn: () => t,
      aleatorioFn: () => 1,
    },
  };
}

// ── C: comportamento ───────────────────────────────────────────────────────────────────────────────────────

test('C1: pede o modelo de TAREFAS_LLM e registra o modelo que a RESPOSTA devolve', async () => {
  const m = montar([() => resposta(200, mensagem({ model: 'claude-modelo-servido-de-fato' }))]);
  const r = await chamarAnthropicJson(m.opcoes);
  assert.equal(m.pedidos[0].corpo.model, TAREFA.model, 'o corpo do pedido não leva o modelo da tarefa');
  assert.equal(m.pedidos[0].corpo.max_tokens, TAREFA.maxTokens);
  assert.equal(m.pedidos[0].corpo.output_config.effort, TAREFA.effort);
  assert.equal(r.modeloPedido, TAREFA.model);
  assert.equal(r.modeloServido, 'claude-modelo-servido-de-fato', 'o resultado não carrega o campo model da resposta');
  assert.equal(r.uso.input_tokens, 1200);
  assert.equal(r.uso.output_tokens, 900);
  assert.equal(r.uso.thinking_tokens, 600);
  assert.ok(m.pedidos[0].init.signal instanceof AbortSignal, 'a tentativa saiu sem timeout');
  assert.deepEqual(r.json, { nota: 4, veredito: 'yes', lista: ['a', 'b'] }, 'enum sem caixa e maxItems não foram normalizados');
});

test('C2: stop_reason max_tokens é ERRO "truncado", com o modelo servido, e não repete', async () => {
  const m = montar([() => resposta(200, mensagem({ stop_reason: 'max_tokens', json: { nota: 4 } }))]);
  await assert.rejects(chamarAnthropicJson(m.opcoes), (e) => {
    assert.ok(e instanceof ErroLlm);
    assert.equal(e.tipo, 'truncado');
    assert.equal(e.modeloServido, 'claude-opus-5-5');
    assert.equal(e.uso.output_tokens, 900);
    return true;
  });
  assert.equal(m.pedidos.length, 1);
});

test('C3: stop_reason refusal é ERRO "recusa"', async () => {
  const m = montar([() => resposta(200, mensagem({ stop_reason: 'refusal' }))]);
  await assert.rejects(chamarAnthropicJson(m.opcoes), (e) => e instanceof ErroLlm && e.tipo === 'recusa');
});

test('C4: 429 com retry-after espera o que o servidor pediu e repete', async () => {
  const m = montar([
    () => resposta(429, { type: 'error' }, { 'retry-after': '3' }),
    () => resposta(200, mensagem()),
  ]);
  const r = await chamarAnthropicJson(m.opcoes);
  assert.deepEqual(m.esperas, [3000], 'não esperou o retry-after');
  assert.equal(r.tentativas, 2);
});

test('C5: retry-after acima do teto não é obedecido às cegas: desiste com o erro HTTP', async () => {
  const m = montar([
    () => resposta(429, { type: 'error' }, { 'retry-after': '600' }),
    () => resposta(200, mensagem()),
  ]);
  await assert.rejects(chamarAnthropicJson(m.opcoes), (e) => e instanceof ErroLlm && e.tipo === 'http' && e.status === 429);
  assert.equal(m.pedidos.length, 1);
  assert.deepEqual(m.esperas, []);
});

test('C6: 400 e 500 com x-should-retry:false não repetem; 529 sem retry-after repete com backoff', async () => {
  const a = montar([() => resposta(400, { type: 'error' }), () => resposta(200, mensagem())]);
  await assert.rejects(chamarAnthropicJson(a.opcoes), (e) => e.tipo === 'http' && e.status === 400);
  assert.equal(a.pedidos.length, 1);

  const b = montar([() => resposta(500, { type: 'error' }, { 'x-should-retry': 'false' }), () => resposta(200, mensagem())]);
  await assert.rejects(chamarAnthropicJson(b.opcoes), (e) => e.tipo === 'http' && e.status === 500);
  assert.equal(b.pedidos.length, 1);

  const c = montar([() => resposta(529, { type: 'error' }), () => resposta(200, mensagem())]);
  await chamarAnthropicJson(c.opcoes);
  assert.equal(c.pedidos.length, 2);
  assert.equal(c.esperas.length, 1);
});

test('C7: o orçamento total limita as tentativas (nada passa do prazo da EF)', async () => {
  const m = montar([
    () => resposta(529, { type: 'error' }),
    () => resposta(529, { type: 'error' }),
    () => resposta(200, mensagem()),
  ]);
  await assert.rejects(chamarAnthropicJson({ ...m.opcoes, orcamentoMs: 10_500 }), (e) => e.tipo === 'http' && e.status === 529);
  assert.equal(m.pedidos.length, 1, 'repetiu sem caber no orçamento');
  assert.deepEqual(m.esperas, [], 'dormiu sabendo que a próxima tentativa não caberia no orçamento');
});

// ── E: esquema ─────────────────────────────────────────────────────────────────────────────────────────────

test('E1: o esquema enviado não leva restrição que a API recusa, e todo objeto fecha additionalProperties', async () => {
  const m = montar([() => resposta(200, mensagem())]);
  await chamarAnthropicJson(m.opcoes);
  const enviado = m.pedidos[0].corpo.output_config.format.schema;
  assert.equal(m.pedidos[0].corpo.output_config.format.type, 'json_schema');
  const visitar = (s, caminho) => {
    if (!s || typeof s !== 'object') return;
    for (const k of ['minimum', 'maximum', 'maxItems', 'minLength', 'maxLength', 'multipleOf']) {
      assert.ok(!(k in s), `${caminho} ainda leva ${k}`);
    }
    if (s.type === 'object') assert.equal(s.additionalProperties, false, `${caminho} sem additionalProperties:false`);
    for (const [p, v] of Object.entries(s.properties ?? {})) visitar(v, `${caminho}.${p}`);
    if (s.items) visitar(s.items, `${caminho}[]`);
  };
  visitar(enviado, '$');
  assert.match(enviado.properties.nota.description, /minimum: 1, maximum: 5/, 'a restrição retirada não foi para a description');
});

test('E2: a volta é conferida contra o esquema ORIGINAL (nota fora da faixa é erro)', () => {
  assert.throws(() => ajustarAoEsquema({ nota: 9, veredito: 'no', lista: [] }, ESQUEMA), (e) => e.tipo === 'fora_do_esquema');
  assert.throws(() => ajustarAoEsquema({ nota: 3, veredito: 'talvez', lista: [] }, ESQUEMA), (e) => e.tipo === 'fora_do_esquema');
  assert.throws(() => ajustarAoEsquema({ nota: 3, lista: [] }, ESQUEMA), (e) => e.tipo === 'fora_do_esquema');
  assert.deepEqual(paraEsquemaAnthropic({ type: 'string', enum: ['a'] }), { type: 'string', enum: ['a'] });
});

// ── S: as EFs ──────────────────────────────────────────────────────────────────────────────────────────────

const EFS = ['pmi-ai-analyze/index.ts', 'pmi-ai-analyze-research/index.ts'];

test('S1: o id do modelo da análise mora só em _shared/anthropic.ts; as EFs leem TAREFAS_LLM.analise_qualitativa', () => {
  const helper = codigo('_shared/anthropic.ts');
  assert.match(helper, /analise_qualitativa: \{ model: "claude-[a-z0-9-]+",/, 'a tarefa não declara o modelo no helper');
  assert.match(helper, /const corpo: Record<string, unknown> = \{ model: c\.tarefa\.model, max_tokens: c\.tarefa\.maxTokens,/,
    'o corpo do pedido não usa o modelo da tarefa');
  for (const ef of EFS) {
    const src = codigo(ef);
    assert.match(src, /const TAREFA = TAREFAS_LLM\.analise_qualitativa;/, `${ef}: não lê a tarefa da fonte única`);
    assert.match(src, /chamarAnthropicJson\(\{ apiKey: ANTHROPIC_API_KEY, tarefa: TAREFA,/, `${ef}: a chamada não passa a tarefa`);
    assert.doesNotMatch(src, /["'`](?:claude|gemini)-[a-z0-9.-]+["'`]/, `${ef}: id de modelo solto no código`);
    assert.doesNotMatch(src, /generativelanguage\.googleapis\.com|GEMINI_API_KEY/, `${ef}: ainda fala com o Gemini`);
  }
  // Fora do helper, nenhuma EF pode repetir o id da tarefa (esquecer uma é silencioso).
  const id = TAREFA.model;
  const achados = [];
  for (const dir of readdirSync(FUNCS)) {
    const pasta = join(FUNCS, dir);
    if (!statSync(pasta).isDirectory()) { continue; }
    for (const f of readdirSync(pasta).filter((n) => n.endsWith('.ts'))) {
      const rel = `${dir}/${f}`;
      if (rel === '_shared/anthropic.ts') continue;
      if (codigo(rel).includes(`"${id}"`)) achados.push(rel);
    }
  }
  assert.deepEqual(achados, [], `id ${id} repetido fora da fonte única`);
});

test('S2: ai_analysis e a linha concluída de ai_analysis_runs gravam o modelo SERVIDO e os tokens', () => {
  for (const ef of EFS) {
    const src = codigo(ef);
    assert.match(src, /const aiAnalysisPayload = \{ \.\.\.analysis, model: llm\.modeloServido, analyzed_at: new Date\(\)\.toISOString\(\), input_token_estimate: inputTokens, output_token_estimate: outputTokens,/,
      `${ef}: ai_analysis não grava o modelo servido e os tokens`);
    assert.match(src, /status: "completed", ai_analysis_snapshot: aiAnalysisPayload, model_version: llm\.modeloServido, input_token_estimate: inputTokens, output_token_estimate: outputTokens,/,
      `${ef}: a linha concluída de ai_analysis_runs não grava o modelo servido`);
    assert.match(src, /const inputTokens = tokensDeEntrada\(llm\.uso\); const outputTokens = llm\.uso\.output_tokens;/,
      `${ef}: tokens não saem do usage da resposta`);
  }
});

test('S3: falha da chamada (inclusive saída cortada) fecha a linha como failed, com o modelo que respondeu', () => {
  for (const ef of EFS) {
    const src = codigo(ef);
    assert.match(src,
      /\} catch \(e\) \{ if \(runId\) \{ const falha: Record<string, unknown> = \{ status: "failed", error_message: String\(e\)\.substring\(0, 1000\),.*?if \(e instanceof ErroLlm && e\.modeloServido\) \{ falha\.model_version = e\.modeloServido;.*?await sb\.from\("ai_analysis_runs"\)\.update\(falha\)\.eq\("id", runId\);/,
      `${ef}: o catch não fecha a linha como failed com o modelo servido`);
  }
});

test('S4: pmi-ai-analyze mantém o gate de consentimento ANTES de registrar e de chamar o modelo', () => {
  const src = codigo('pmi-ai-analyze/index.ts');
  const gate = /if \(!app\.consent_ai_analysis_at \|\| app\.consent_ai_analysis_revoked_at\) \{ return json\(\{ error: "consent_required", [^}]*\}, 403\); \}/;
  const m = src.match(gate);
  assert.ok(m, 'o gate de consentimento sumiu ou mudou');
  assert.match(src, /\.select\("id, [^"]*consent_ai_analysis_at, consent_ai_analysis_revoked_at[^"]*"\)/, 'o SELECT não lê as colunas de consentimento');
  const iGate = src.indexOf(m[0]);
  const iInsert = src.indexOf('.from("ai_analysis_runs") .insert(');
  // #3063c: the call now also passes the posting (callAnalyze(app, ehApoio ? vaga : null)).
  const iChamada = src.indexOf('await callAnalyze(app, ');
  assert.ok(iInsert > 0 && iChamada > 0, 'registro ou chamada não encontrados');
  assert.ok(iGate < iInsert && iGate < iChamada, 'o gate não vem antes do registro e da chamada ao modelo');
});

test('S5: pmi-ai-analyze-research só manda ao modelo o payload anonimizado', () => {
  const src = codigo('pmi-ai-analyze-research/index.ts');
  assert.match(src, /const \{ data: anonData, error: anonErr \} = await sb\.rpc\("anonymize_application_for_ai_training", \{ p_application_id: application_id \}\);/);
  assert.match(src, /const anonPayload = anonData as AnonymizedAppPayload;/);
  assert.match(src, /const llm = await callAnalyze\(anonPayload\);/, 'a chamada não recebe o payload anonimizado');
});
