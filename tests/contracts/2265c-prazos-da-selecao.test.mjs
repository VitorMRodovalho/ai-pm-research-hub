/**
 * Contract: #2265 — prazos da seleção na central de alertas.
 *
 *   P  pendente tem UMA definição, e a nota enviada, a retirada ou a candidatura encerrada a encerram;
 *   L  o lembrete sai uma vez por prazo, antes dele, sem nome de candidato;
 *   F  a varredura lê _prazos_alertas() antes de fechar o que não foi revisto;
 *   V  (vivo) as funções rodam, não são públicas, e o alerta não lista o que não venceu.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const corpo = (n) => maskLineComments(latestFunctionCapture(process.cwd(), n).block).replace(/\s+/g, ' ');
const PEND = corpo('_avaliacoes_pendentes');
const LEMB = corpo('_lembrar_avaliacoes_cron');
const ALER = corpo('_prazos_alertas');

test('#2265 P: o que encerra uma avaliação pendente', () => {
  assert.match(PEND, /WHERE s\.withdrawn_at IS NULL AND s\.due_at IS NOT NULL AND sa\.status NOT IN \('approved', 'rejected', 'converted', 'withdrawn', 'cancelled'\) AND \(s\.part <> 'fit' OR public\._fit_aberto\(s\.application_id\)\) AND NOT EXISTS \(SELECT 1 FROM public\.selection_evaluations e WHERE e\.application_id = s\.application_id AND e\.evaluator_id = s\.evaluator_member_id AND e\.evaluation_type = s\.part AND e\.submitted_at IS NOT NULL\);/);
  for (const [n, c] of [['lembrete', LEMB], ['alerta', ALER]]) {
    assert.match(c, /FROM public\._avaliacoes_pendentes\(\) p/, `${n} deixou de ler a definição única`);
    assert.doesNotMatch(c, /FROM public\.selection_evaluation_assignments/, `${n} criou uma segunda definição`);
  }
});

test('#2265 L: um lembrete por prazo, antes dele, e o marcador na mesma volta', () => {
  assert.match(LEMB, /WHERE p\.due_at > now\(\) AND \(p\.due_at AT TIME ZONE 'America\/Sao_Paulo'\)::date <= \(\(now\(\) \+ v_lead\) AT TIME ZONE 'America\/Sao_Paulo'\)::date AND p\.reminded_for_due_at IS DISTINCT FROM p\.due_at GROUP BY 1, 2, 3/);
  assert.match(LEMB, /PERFORM public\.create_notification\( v_g\.member_id, 'selection_evaluation_reminder',[^;]*'\/minhas-avaliacoes', 'selection_evaluation_assignment', v_g\.ids\[1\]\); UPDATE public\.selection_evaluation_assignments SET reminded_for_due_at = due_at WHERE id = ANY\(v_g\.ids\);/);
  assert.match(LEMB, /WHERE policy_key = 'selection_evaluation_reminder_lead'; IF v_lead IS NULL THEN RAISE EXCEPTION/);
  assert.doesNotMatch(LEMB, /applicant_name|first_name|selection_applications/, 'o lembrete não lê dado de candidato');
});

test('#2265 F: vencida é depois do prazo; a varredura lê a fonte antes de fechar', () => {
  assert.match(ALER, /'avaliacao_vencida'::text[^;]*WHERE p\.due_at < now\(\) GROUP BY p\.vaga, p\.part UNION ALL/);
  assert.match(ALER, /< now\(\) - \(SELECT s\.value_interval FROM public\.sla_policies s WHERE s\.policy_key = 'vep_import_stale'\);/);
  assert.doesNotMatch(ALER, /applicant_name|m\.name/, 'o alerta não leva nome');
  const c = corpo('_alert_sweep_cron');
  const m = c.match(/FOR v_rec IN SELECT \* FROM public\._prazos_alertas\(\) LOOP INSERT INTO _alert_seen VALUES \(v_rec\.kind, v_rec\.key\); IF public\._alert_upsert\(/);
  assert.ok(m, 'a Fonte F sumiu da varredura');
  assert.ok(m.index < c.indexOf('UPDATE public.alert_deliveries a SET resolved_at'), 'a Fonte F roda depois da resolução');
});

test('#2725: a candidatura sem resposta no VEP avisa antes de vencer, pela política, uma linha por vaga', () => {
  assert.match(ALER, /'candidatura_vence_no_vep'::text, COALESCE\(sa\.vep_opportunity_id, '\?'\), 'warning'::text,[^;]*JOIN public\.selection_cycles c ON c\.id = sa\.cycle_id AND c\.status = 'open' WHERE sa\.vep_status_raw = 'Submitted' AND sa\.anonymized_at IS NULL AND sa\.vep_offer_expires_at < now\(\) \+ \(SELECT s\.value_interval FROM public\.sla_policies s WHERE s\.policy_key = 'vep_application_expiry_lead'\) GROUP BY sa\.vep_opportunity_id UNION ALL/);
});

const URL = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ANON = process.env.PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
const skip = URL && KEY ? false : 'requer SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY';

test('#2265 V: alerta vivo só lista prazo vencido, e o que ele lista está pendente', { skip }, async () => {
  const sb = createClient(URL, KEY, { auth: { persistSession: false } });
  const [p, a] = [await sb.rpc('_avaliacoes_pendentes'), await sb.rpc('_prazos_alertas')];
  assert.ifError(p.error); assert.ifError(a.error);
  const venc = new Set(p.data.filter((x) => new Date(x.due_at) < new Date()).map((x) => x.assignment_id));
  for (const r of a.data.filter((x) => x.kind === 'avaliacao_vencida'))
    for (const id of r.detail.atribuicoes) assert.ok(venc.has(id), `${id} no alerta sem estar vencida e pendente`);
  const pol = await sb.from('sla_policies').select('policy_key').in('policy_key', ['selection_evaluation_reminder_lead', 'vep_import_stale', 'vep_application_expiry_lead']);
  assert.ifError(pol.error); assert.equal(pol.data.length, 3);
  // O lembrete notifica gente: aqui só se prova que ele está vigiado, sem chamá-lo.
  const w = await sb.from('cron_vitality_watch').select('enabled, effect_action').eq('job_name', 'selection-evaluation-reminder-daily').single();
  assert.ifError(w.error); assert.equal(w.data.enabled, true); assert.equal(w.data.effect_action, 'selection.evaluation_reminder_cron_run');
});

test('#2265 V: anon não executa nenhuma das três', { skip: skip || (ANON ? false : 'requer a chave anon') }, async () => {
  const an = createClient(URL, ANON, { auth: { persistSession: false } });
  for (const f of ['_avaliacoes_pendentes', '_prazos_alertas', '_lembrar_avaliacoes_cron']) {
    const { error } = await an.rpc(f);
    assert.equal(error?.code, '42501', `${f}: esperava permissão negada a anon, veio ${error?.code ?? 'resposta'}`);
  }
});
