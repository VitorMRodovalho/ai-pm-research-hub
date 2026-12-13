/**
 * #1573 (decisão do GP, 13/12/2026): a extração do texto do currículo (leitor de PDF, sem IA) não espera mais o
 * consentimento de análise por IA. Sem consentimento, só candidatura de ciclo aberto; quem revogou continua fora,
 * porque a revogação apaga o texto (#3037) e o cron não pode desfazê-la. O lote, o painel de saúde e a Edge Function
 * aplicam o mesmo critério. Quem usa o texto com IA confere o consentimento na própria função (último teste).
 * Invariante CORRENTE: lê a captura mais nova (latestFunctionCapture, #1932).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const cap = (n) => {
  const c = latestFunctionCapture(ROOT, n);
  return { ...c, body: maskLineComments(c.body) };
};
const crit = (alias, rowRef) => new RegExp(
  String.raw`WHERE ${alias}consent_ai_analysis_revoked_at IS NULL\s+` +
  String.raw`AND \(${alias}consent_ai_analysis_at IS NOT NULL\s+` +
  String.raw`OR EXISTS \(SELECT 1 FROM public\.selection_cycles c\s+WHERE c\.id = ${rowRef}\.cycle_id AND c\.status = 'open'\)\)\s+` +
  String.raw`AND \(${alias}resume_storage_path IS NOT NULL OR ${alias}resume_url IS NOT NULL\)`);

test('#1573: o lote extrai sem consentimento só no ciclo aberto, e nunca quem revogou', () => {
  const { file, body } = cap('extract_cv_text_batch');
  const loop = body.match(/FOR v_app IN\s+SELECT id\s+FROM public\.selection_applications\s+(WHERE[\s\S]*?)ORDER BY created_at DESC/);
  assert.ok(loop, `${file}: consulta do lote encontrada`);
  assert.match(loop[1], crit('', 'selection_applications'), `${file}: critério de consentimento na consulta que escolhe`);
});

test('#1573: o painel de saúde conta o backlog pelo mesmo critério do lote', () => {
  const { file, body } = cap('get_extraction_health');
  const q = body.match(/INTO v_backlog, v_exhausted([\s\S]*?);/);
  assert.ok(q, `${file}: contagem do backlog encontrada`);
  assert.match(q[1], crit(String.raw`a\.`, 'a'), `${file}: mesmo critério do lote`);
});

test('#1573: a Edge Function aplica o mesmo critério', () => {
  const ef = readFileSync(resolve(ROOT, 'supabase/functions/extract-cv-text/index.ts'), 'utf8');
  assert.match(ef, /\.select\("[^"]*consent_ai_analysis_at, consent_ai_analysis_revoked_at, selection_cycles\(status\)"\)/,
    'a EF lê o status do ciclo da candidatura');
  assert.match(ef,
    /if \(app\.consent_ai_analysis_revoked_at\) \{\s+return json\(\{ application_id, noop_reason: "consent_revoked" \}, 200\);\s+\}\s+if \(!app\.consent_ai_analysis_at && app\.selection_cycles\?\.status !== "open"\) \{\s+return json\(\{ application_id, noop_reason: "consent_missing_closed_cycle" \}, 200\);\s+\}/,
    'revogou => para; sem consentimento fora do ciclo aberto => para');
});

test('#1573: quem leva o texto à IA continua exigindo o consentimento', () => {
  for (const f of ['pmi-ai-triage', 'pmi-ai-analyze', 'pmi-ai-briefing', 'analyze-application-video']) {
    const src = readFileSync(resolve(ROOT, `supabase/functions/${f}/index.ts`), 'utf8');
    assert.match(src, /if \(!app\.consent_ai_analysis_at \|\| app\.consent_ai_analysis_revoked_at\) \{\s+(?:return json\(\s*\{ error: "consent_required"|console\.log\("consent_pending_or_revoked)/,
      `${f}: sem consentimento, não roda`);
  }
});
