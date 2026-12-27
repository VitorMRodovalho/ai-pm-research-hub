/**
 * #2179: a pessoa candidata que escolhe o ao vivo ou pede o link no portal deixa rastro, aceita ou recusada, e o
 * portal só oferece o ao vivo quando o portão o aceitaria.
 *
 *   A1. a recusa grava selection.live_interview_refused DENTRO do ramo de recusa, antes do retorno;
 *   A2. o pedido de link grava selection.booking_link_requested depois do despacho, nos dois desfechos;
 *   B1. _bloqueio_do_ao_vivo repete a ordem e os limites do portão, só leitura e fechada a anon;
 *   B2. o payload do portal leva o bloqueio só na vaga em vídeo com convite;
 *   B3. o botão do ao vivo só existe sem bloqueio, e o bloqueio mostra o motivo.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const norm = (s) => maskLineComments(s).replace(/\s+/g, ' ');
const corpo = (n) => norm(latestFunctionCapture(ROOT, n).block);
const PORTAL = maskJsComments(readFileSync('src/components/pmi-onboarding/PMIOnboardingPortal.tsx', 'utf8')).replace(/\s+/g, ' ');

test('A1. a recusa do ao vivo deixa rastro no próprio ramo, com a candidatura como alvo', () => {
  assert.match(corpo('choose_live_interview_via_token'),
    /IF COALESCE\(\(v_dispatch->>'success'\)::boolean, false\) IS NOT TRUE THEN INSERT INTO public\.admin_audit_log \(actor_id, action, target_type, target_id, metadata\) VALUES \( NULL, 'selection\.live_interview_refused', 'selection_application', v_app\.id, [^;]*'gate_failed_reason', v_dispatch->>'gate_failed_reason'\) \); RETURN jsonb_build_object\('success', false, 'failure_code',/);
});

test('A2. o pedido de link deixa rastro nos dois desfechos', () => {
  assert.match(corpo('request_interview_booking_link_via_token'),
    /v_dispatch := public\._dispatch_interview_booking_link\(v_app\.id, NULL, 'pmi_onboarding_portal'\); INSERT INTO public\.admin_audit_log \(actor_id, action, target_type, target_id, metadata\) VALUES \( NULL, 'selection\.booking_link_requested', 'selection_application', v_app\.id, [^;]*'success', COALESCE\(\(v_dispatch->>'success'\)::boolean, false\),[^;]*; RETURN \(v_dispatch - 'resolved_url' - 'token' - 'resolved_evaluator_id'\);/);
});

test('B1. o bloqueio segue a ordem e os limites do portão', () => {
  const b = corpo('_bloqueio_do_ao_vivo');
  assert.match(b, /STABLE SECURITY DEFINER/);
  assert.match(b, /SELECT CASE WHEN r\.url IS NULL THEN 'NO_BOOKING_URL' WHEN NOT public\._na_avaliacao_geral\(sa\.id\) THEN CASE WHEN r\.path IS DISTINCT FROM 'opportunity_owner' THEN 'NO_BOOKING_URL' END WHEN EXISTS \(SELECT 1 FROM public\.selection_interviews si WHERE si\.application_id = sa\.id\) THEN NULL WHEN \(SELECT count\(\*\) FROM public\.selection_evaluations e WHERE e\.application_id = sa\.id\) < 2 THEN 'GATE_REFUSED' WHEN sa\.objective_score_avg IS NULL THEN 'GATE_REFUSED' END/);
  // O portão que ele espelha: se o limite mudar lá, este teste cobra a mudança aqui.
  const core = corpo('_issue_interview_booking_token_core');
  assert.match(core, /WHEN v_has_interview THEN 'reuse_prior' ELSE 'full' END/);
  assert.match(core, /IF v_gate_mode = 'full' THEN IF v_eval_count < 2 THEN/);
  assert.match(core, /IF v_app\.objective_score_avg IS NULL THEN/);
  const mig = norm(readFileSync(join(ROOT, 'supabase/migrations', latestFunctionCapture(ROOT, '_bloqueio_do_ao_vivo').file), 'utf8'));
  assert.match(mig, /REVOKE ALL ON FUNCTION public\._bloqueio_do_ao_vivo\(uuid\) FROM PUBLIC, anon, authenticated;/);
});

test('B2. o payload leva o bloqueio só na vaga em vídeo com convite', () => {
  assert.match(corpo('consume_onboarding_token'),
    /'live_choice_block', CASE WHEN v_app\.video_due_at IS NOT NULL AND public\._formato_da_entrevista\(v_app\.id\) = 'video' THEN public\._bloqueio_do_ao_vivo\(v_app\.id\) END/);
});

test('B3. o botão do ao vivo só existe sem bloqueio', () => {
  assert.match(PORTAL, /const liveChoiceBlock = isVideoFormat \? \(app\.live_choice_block \?\? null\) : null;/);
  assert.match(PORTAL, /\{liveChoiceBlock \? \( <p data-testid="live-choice-blocked"[^>]*> \{liveRefusalText\(liveChoiceBlock\)\} <\/p> \) : \( <button type="button" onClick=\{\(\) => setOptInterviewConfirm\(true\)\}/);
  assert.equal(PORTAL.split('setOptInterviewConfirm(true)').length - 1, 1, 'há outro caminho para o ao vivo sem passar pelo bloqueio');
  assert.match(PORTAL, /code === 'GATE_REFUSED' \? 'pmi\.onboarding\.liveChooseGateRefused'/);
});
