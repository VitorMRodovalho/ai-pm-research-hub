/**
 * Contract: #3261, emenda à D2 (a) de 01/11/2026 (GP, 16/12/2026; ADR-0134 §6) — a aba Entrevistas do dono da vaga.
 *
 * get_opening_interview_panel dá ao dono de uma vaga de linha piloto, por candidatura, as notas (objetiva e fit), a
 * análise por IA consentida e a proposta de decisão, só DEPOIS que ele enviou o próprio fit dela. Quem avaliou não
 * sai: "self" para quem lê, "other" com número para os demais.
 *
 * Camada S (estática, na captura vigente):
 *   P1 o portão da leitura por vaga, na ordem, antes de ler qualquer candidatura;
 *   P2 a condição do próprio fit decide o ramo fechado, e o ramo fechado não leva nota, IA nem proposta;
 *   P3 o registro de acesso vem antes de cada linha, nos dois ramos;
 *   P4 a IA só com consentimento dado e não revogado;
 *   P5 o id de quem avaliou nunca sai;
 *   P6 o cálculo da proposta é interno (sem grant ao cliente) e a gestão segue com o próprio portão.
 * Camada L (banco vivo): anon recebe 42501 e o cálculo interno não é executável por authenticated.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const norm = (s) => maskLineComments(s).replace(/\s+/g, ' ');
const corpo = (n) => norm(latestFunctionCapture(ROOT, n).block);
const PAINEL = corpo('get_opening_interview_panel');
const MIG_DIR = resolve(ROOT, 'supabase/migrations');
const MIG = readdirSync(MIG_DIR).filter((f) => /^(\d{14}_)?3261b_aba_entrevistas\.sql$/.test(f));
const ordem = (txt, marcos, rotulo) => {
  let antes = -1;
  for (const m of marcos) {
    const i = typeof m === 'string' ? txt.indexOf(m, antes + 1) : txt.slice(antes + 1).search(m) + antes + 1;
    assert.ok(i > antes, `${rotulo}: fora de ordem ou ausente: ${String(m).slice(0, 100)}`);
    antes = i;
  }
};

test('P1. o portão da leitura por vaga, na ordem, antes de ler candidatura', () => {
  ordem(PAINEL, [
    "IF v_caller IS NULL OR v_org IS NULL THEN RETURN jsonb_build_object('error', 'Unauthorized'); END IF;",
    "IF v_opp.opportunity_id IS NULL OR v_opp.organization_id IS DISTINCT FROM v_org THEN RETURN jsonb_build_object('error', 'Unauthorized'); END IF;",
    "IF v_opp.initiative_id IS NULL THEN RETURN jsonb_build_object('error', 'Unauthorized'); END IF;",
    "IF NOT public.can_by_member(v_caller, 'view_opening_applications', 'initiative', v_opp.initiative_id) OR NOT public.rls_can_see_initiative(v_opp.initiative_id) THEN RETURN jsonb_build_object('error', 'Unauthorized'); END IF;",
    "IF public.selection_coi_recused(v_caller, v_opp.cycle_id) THEN RETURN jsonb_build_object('error', 'recused_conflict_of_interest',",
    "IF v_opp.evaluation_track IS DISTINCT FROM 'line_pilot' THEN RETURN jsonb_build_object('error', 'not_line_pilot'); END IF;",
    'v_prop := public._pilot_decision_proposal(v_opp.opportunity_id);',
    'FROM public.selection_applications sa',
  ], 'portão');
  assert.match(PAINEL, /WHERE sa\.vep_opportunity_id = v_opp\.opportunity_id AND sa\.cycle_id = v_opp\.cycle_id AND sa\.organization_id = v_org AND sa\.anonymized_at IS NULL/,
    'a varredura saiu da vaga, do ciclo ou da organização, ou passou a ler candidatura anonimizada');
});

test('P2. sem o próprio fit enviado, a linha volta fechada e sem nota, IA nem proposta', () => {
  const m = PAINEL.match(/IF NOT EXISTS \(SELECT 1 FROM public\.selection_evaluations e WHERE e\.application_id = v_app\.id AND e\.evaluator_id = v_caller AND e\.evaluation_type = 'fit' AND e\.submitted_at IS NOT NULL\) THEN (.*?) CONTINUE; END IF;/);
  assert.ok(m, 'a condição deixou de ser o fit ENVIADO de quem lê, nesta candidatura');
  const fechado = m[1];
  assert.match(fechado, /'unlocked', false/, 'o ramo fechado não diz que está fechado');
  for (const k of ['evaluations', 'ai_analysis', 'final_score', 'proposal', 'objective_average', 'scores']) {
    assert.ok(!fechado.includes(`'${k}'`), `o ramo fechado leva ${k}`);
  }
  const depois = PAINEL.slice(PAINEL.indexOf(m[0]) + m[0].length);
  assert.match(depois, /'unlocked', true, 'evaluations'/, 'o ramo aberto não vem depois da condição');
});

test('P3. o registro de acesso vem antes de cada linha, nos dois ramos', () => {
  ordem(PAINEL, [
    "PERFORM public._log_opening_application_access(v_app.id, v_caller, ARRAY['applicant_name', 'status'], 'get_opening_interview_panel');",
    "'unlocked', false",
    "PERFORM public._log_opening_application_access(v_app.id, v_caller, ARRAY['applicant_name', 'status', 'evaluations', 'ai_analysis', 'decision_proposal'], 'get_opening_interview_panel');",
    "'unlocked', true",
  ], 'registro');
  assert.doesNotMatch(PAINEL, /EXCEPTION WHEN/, 'o painel engole falha (o registro deixaria de ser obrigatório)');
});

test('P4. a IA só com consentimento dado e não revogado', () => {
  assert.match(PAINEL,
    /'ai_analysis', CASE WHEN v_app\.consent_ai_analysis_at IS NOT NULL AND v_app\.consent_ai_analysis_revoked_at IS NULL AND jsonb_typeof\(v_app\.ai_analysis\) = 'object' THEN jsonb_build_object\(/,
    'a IA sai sem o consentimento, ou com o consentimento revogado');
  assert.equal((PAINEL.match(/v_app\.ai_analysis/g) || []).length, 6, 'a IA é lida fora do CASE do consentimento');
});

test('P5. quem avaliou não sai', () => {
  assert.doesNotMatch(PAINEL, /'evaluator_id'|'evaluator_member_id'|applicant_email|'email'/, 'o painel devolve id de avaliador ou e-mail');
  assert.match(PAINEL, /'evaluator', CASE WHEN q\.proprio THEN 'self' ELSE 'other' END/, 'o rótulo de quem avaliou mudou');
  assert.match(PAINEL, /e\.evaluator_id = v_caller AS proprio/, '"self" deixou de ser quem lê');
});

test('P6. o cálculo é interno e a gestão segue com o próprio portão', () => {
  assert.equal(MIG.length, 1, 'a migration da aba existe uma vez');
  const sql = norm(readFileSync(resolve(MIG_DIR, MIG[0]), 'utf8'));
  assert.ok(sql.includes('REVOKE ALL ON FUNCTION public._pilot_decision_proposal(text) FROM PUBLIC, anon, authenticated;'), 'o cálculo ficou exposto ao cliente');
  assert.doesNotMatch(sql, /GRANT EXECUTE ON FUNCTION public\._pilot_decision_proposal/, 'o cálculo ganhou grant');
  assert.ok(sql.includes('REVOKE ALL ON FUNCTION public.get_opening_interview_panel(text) FROM PUBLIC, anon; GRANT EXECUTE ON FUNCTION public.get_opening_interview_panel(text) TO authenticated;'),
    'o painel perdeu o REVOKE de anon ou o GRANT a authenticated');
  const nucleo = corpo('_pilot_decision_proposal');
  assert.doesNotMatch(nucleo, /auth\.uid\(\)/, 'o cálculo passou a depender de quem chama');
  ordem(corpo('get_pilot_decision_proposal'), [
    "IF v_caller IS NULL OR NOT public.can_by_member(v_caller, 'manage_platform') THEN RETURN jsonb_build_object('error', 'Unauthorized'); END IF;",
    'RETURN public._pilot_decision_proposal(p_opportunity_id);',
  ], 'gestão');
});

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ANON = process.env.PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
const live = SUPABASE_URL && SERVICE && ANON ? false : 'Skipped: SUPABASE_URL + chaves anon e service necessárias';

test('L. anon recebe 42501 no painel; o cálculo interno não sai pela API', { skip: live }, async () => {
  const { createClient } = await import('@supabase/supabase-js');
  const anon = createClient(SUPABASE_URL, ANON, { auth: { persistSession: false } });
  const p = await anon.rpc('get_opening_interview_panel', { p_opportunity_id: '0' });
  assert.equal(p.error?.code, '42501', `painel para anon: ${JSON.stringify(p.error ?? p.data)}`);
  const c = await anon.rpc('_pilot_decision_proposal', { p_opportunity_id: '0' });
  assert.ok(c.error && ['42501', 'PGRST202'].includes(c.error.code), `cálculo para anon: ${JSON.stringify(c.error ?? c.data)}`);
});
