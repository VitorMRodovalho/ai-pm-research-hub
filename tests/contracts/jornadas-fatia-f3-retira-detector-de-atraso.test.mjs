/**
 * Jornadas, fatia F3: sai o detector de atraso por passo (decisão do GP em 09/12, D5: o prazo é por ETAPA da pessoa,
 * em sla_policies). Fecha a #2692.
 *
 *   R0. a migration existe e é uma só; os 3 DROPs (cron por nome, função, coluna) vêm DEPOIS das recapturas, e não há
 *       DELETE nem mexida no CHECK de status ('overdue' fica: 7 funções o comparam, entre elas a fila de filiação);
 *   R1. nenhum leitor vigente cita onboarding_progress.sla_deadline (os 4 que citavam foram recapturados);
 *   R2. a lista bloqueada ordena por pending_since, e next_sla saiu;
 *   R3. get_selection_health deixa de monitorar o cron que sai (senão o sinal fica vermelho para sempre);
 *   R4. a ferramenta do MCP saiu, e as telas não declaram mais o campo.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIG_DIR = resolve(ROOT, 'supabase/migrations');
const ALL = readdirSync(MIG_DIR).filter((f) => f.endsWith('.sql')).sort();
const migFiles = ALL.filter((f) => f.endsWith('_jornadas_f3_retira_detector_de_atraso.sql'));
const RAW = migFiles.length === 1 ? readFileSync(join(MIG_DIR, migFiles[0]), 'utf8') : '';
const MIG = maskLineComments(RAW);
const cap = (n) => maskLineComments(latestFunctionCapture(ROOT, n).block);
const LEITORES = ['consume_onboarding_token', 'get_candidate_onboarding_progress', 'get_onboarding_journey_admin', 'get_onboarding_blocked_cohort'];

test('R0. uma migration; os DROPs vêm depois das recapturas; nada de DELETE nem de CHECK', () => {
  assert.equal(migFiles.length, 1, `uma migration *_jornadas_f3_retira_detector_de_atraso.sql (achadas: ${migFiles.length})`);
  const unsched = MIG.indexOf("SELECT cron.unschedule('detect-onboarding-overdue-daily');");
  const dropFn = MIG.indexOf('DROP FUNCTION public.detect_onboarding_overdue();');
  const dropCol = MIG.indexOf('ALTER TABLE public.onboarding_progress DROP COLUMN sla_deadline;');
  assert.ok(unsched > 0 && dropFn > unsched && dropCol > dropFn, 'cron por nome, depois a função, depois a coluna');
  for (const n of [...LEITORES, 'get_selection_health']) {
    const i = MIG.indexOf(`CREATE OR REPLACE FUNCTION public.${n}(`);
    assert.ok(i > 0 && i < unsched, `${n} é recapturada antes dos DROPs`);
  }
  assert.equal((MIG.match(/\bDROP\b/g) || []).length, 2, 'só os 2 DROPs (função e coluna)');
  assert.equal((MIG.match(/cron\.unschedule\(/g) || []).length, 1);
  assert.doesNotMatch(MIG, /\bDELETE\b|\bTRUNCATE\b|\bUPDATE\s+public\.onboarding_progress\b/i, 'nenhuma linha é apagada nem reescrita');
  assert.doesNotMatch(MIG, /CONSTRAINT|status_check/i, "o CHECK de status fica como está ('overdue' incluso)");
});

test('R1. nenhum leitor vigente cita sla_deadline de onboarding_progress', () => {
  for (const n of LEITORES) {
    // A captura vigente é a da F3 ou uma posterior (a fatia 3 do vídeo recapturou consume_onboarding_token); o que
    // vale é a ausência de sla_deadline nela, afirmada logo abaixo.
    const vigente = latestFunctionCapture(ROOT, n).file?.split('/').pop() ?? '';
    assert.ok(vigente >= migFiles[0], `${n}: a captura vigente (${vigente}) é anterior à F3`);
    assert.doesNotMatch(cap(n), /sla_deadline/, `${n} voltou a citar sla_deadline`);
  }
  assert.match(cap('consume_onboarding_token'), /'notes', op\.notes\s+\) ORDER BY op\.created_at\)/);
  assert.match(cap('get_onboarding_journey_admin'), /op\.status, op\.completed_at, op\.metadata, op\.application_id,/);
});

test('R2. a lista bloqueada ordena por quem espera há mais tempo', () => {
  const b = cap('get_onboarding_blocked_cohort');
  assert.match(b, /jsonb_agg\(t ORDER BY t\.pending_since NULLS LAST, t\.name\)/);
  assert.match(b, /min\(op\.created_at\) FILTER \(WHERE op\.status IN \('pending', 'in_progress'\)\)\s+AS pending_since,/);
  assert.doesNotMatch(b, /next_sla/);
});

test('R3. a saúde da seleção não monitora o cron que saiu, e segue monitorando os outros 3', () => {
  const h = cap('get_selection_health');
  const lista = h.match(/v_cron_names text\[\] := ARRAY\[([\s\S]*?)\];/);
  assert.ok(lista, 'lista de crons monitorados');
  const nomes = [...lista[1].matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]);
  assert.deepEqual(nomes, ['send-notification-emails', 'retry-pending-ai-analyses', 'nudge-reschedule-pending-daily']);
  assert.match(h, /IF v_cron_data IS NULL THEN[\s\S]{0,300}v_critical_cron_down := true;/, 'um cron monitorado que some continua derrubando o sinal');
});

test('R4. a ferramenta do MCP saiu e as telas não declaram o campo', () => {
  const idx = readFileSync(resolve(ROOT, 'supabase/functions/nucleo-mcp/index.ts'), 'utf8');
  assert.doesNotMatch(idx, /detect_onboarding_overdue|detect-onboarding-overdue-daily/);
  const manifest = readFileSync(resolve(ROOT, 'src/lib/mcp-manifest.json'), 'utf8');
  assert.doesNotMatch(manifest, /detect_onboarding_overdue/);
  for (const f of ['src/components/pmi-onboarding/PMIOnboardingPortal.tsx', 'src/components/admin/OnboardingJourneyIsland.tsx']) {
    assert.doesNotMatch(readFileSync(resolve(ROOT, f), 'utf8'), /sla_deadline/, `${f} ainda declara sla_deadline`);
  }
  const types = readFileSync(resolve(ROOT, 'src/lib/database.gen.ts'), 'utf8');
  const op = types.slice(types.indexOf('      onboarding_progress: {'), types.indexOf('Relationships:', types.indexOf('      onboarding_progress: {')));
  assert.ok(op.length > 100, 'bloco de onboarding_progress nos tipos');
  assert.doesNotMatch(op, /sla_deadline/, 'os tipos ainda declaram a coluna');
  assert.doesNotMatch(types, /\n      detect_onboarding_overdue: \{/, 'os tipos ainda declaram a RPC');
});
