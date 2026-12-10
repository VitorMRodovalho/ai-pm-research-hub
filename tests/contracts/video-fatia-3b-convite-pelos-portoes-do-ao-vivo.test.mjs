/**
 * Vídeo no lugar da entrevista, fatia 3b: o convite em vídeo passa pelos MESMOS portões do convite ao vivo.
 *
 * Defeito achado no exercício da fatia 3: _convidar_para_video só exigia nota objetiva, e o convite ao vivo passa pelos
 * portões de _issue_interview_booking_token_core (revisão por pares, nota, piloto). Uma regra, duas implementações.
 *
 *   P1. paridade: os dois caminhos chamam a mesma função de portão. O ao vivo chega a ela por
 *       _dispatch_interview_booking_link, e o vídeo chama direto com p_gate_only. A regra (P0002, P0003, P0030) vive
 *       uma vez só, no core;
 *   P2. o modo só-portão registra a tentativa e volta ANTES de emitir o token de agenda; o padrão é o de sempre;
 *   P3. no vídeo, o portão vem antes de qualquer link, e-mail ou carimbo, e a recusa volta por RETORNO com o envelope
 *       que o cron conta como recusa;
 *   P4. a assinatura nova mantém o ACL fechado (só service_role);
 *   P5. o ao vivo devolve à pessoa anônima só códigos estáveis, e o portal tem texto para eles nos 3 idiomas.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIGRATIONS = resolve(ROOT, 'supabase/migrations');
const norm = (s) => maskLineComments(s).replace(/\s+/g, ' ');
const corpo = (n) => norm(latestFunctionCapture(ROOT, n).block);
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('_video_fatia_3b_convite_pelos_portoes_do_ao_vivo.sql'));
const MIG = files.length === 1 ? norm(readFileSync(join(MIGRATIONS, files[0]), 'utf8')) : '';
const PORTAL = maskJsComments(readFileSync(resolve(ROOT, 'src/components/pmi-onboarding/PMIOnboardingPortal.tsx'), 'utf8')).replace(/\s+/g, ' ');
const at = (s, f) => s.indexOf(f);

test('P1. paridade: os dois caminhos passam pela mesma função de portão, e a regra vive só nela', () => {
  assert.equal(files.length, 1);
  const vivo = corpo('_dispatch_interview_booking_link');
  const video = corpo('_convidar_para_video');
  assert.match(vivo, /v_token_result := public\._issue_interview_booking_token_core\( p_application_id, false, p_caller_id, false \);/);
  assert.match(video, /v_portao := public\._issue_interview_booking_token_core\(v_app\.id, false, p_actor_id, false, true\);/);
  for (const regra of ["'GATE_NO_PEER_REVIEW'", "'GATE_NO_SCORE'", 'v_eval_count < 2']) {
    assert.ok(at(corpo('_issue_interview_booking_token_core'), regra) > 0, `a regra ${regra} saiu do core`);
    assert.equal(at(video, regra), -1, `o vídeo voltou a ter cópia própria de ${regra}`);
  }
});

test('P2. o modo só-portão registra e volta antes do token; o padrão é o de sempre', () => {
  const core = corpo('_issue_interview_booking_token_core');
  assert.match(core, /p_bypass_requested boolean DEFAULT false, p_gate_only boolean DEFAULT false\)/);
  const saida = at(core, "IF p_gate_only THEN PERFORM public._log_gate_attempt( p_application_id, '_issue_interview_booking_token_core', p_caller_id, true,");
  const ultimoPortao = core.lastIndexOf("'GATE_NO_SCORE'");
  const token = at(core, 'v_token := encode(extensions.gen_random_bytes(32)');
  assert.ok(saida > ultimoPortao && saida < token, 'a saída só-portão vem depois dos portões e antes do token');
  assert.match(core, /IF p_gate_only THEN .*? RETURN jsonb_build_object\( 'success', true, 'gate_only', true,/);
  assert.match(core, /'gate_only', p_gate_only \);/, 'a tentativa registra que foi só portão');
});

test('P3. no vídeo, o portão vem antes de link, e-mail e carimbo, e recusa por retorno', () => {
  const c = corpo('_convidar_para_video');
  const portao = at(c, 'v_portao := public._issue_interview_booking_token_core(');
  const recusa = at(c, "IF COALESCE((v_portao->>'success')::boolean, false) IS NOT TRUE THEN RETURN jsonb_build_object( 'success', false, 'application_id', v_app.id, 'email_sent', false, 'reason', 'gate_refused',");
  assert.ok(portao > 0 && recusa > portao, 'portão e recusa');
  for (const depois of ['UPDATE public.onboarding_tokens t', 'INSERT INTO public.onboarding_tokens', 'PERFORM public.campaign_send_one_off(', 'cutoff_approved_email_sent_at = now()']) {
    assert.ok(at(c, depois) > recusa, `${depois} vem antes do portão`);
  }
  const bloco = c.slice(recusa, c.indexOf('END IF;', recusa));
  assert.ok(bloco.length > 50, 'bloco da recusa achado');
  assert.doesNotMatch(bloco, /RAISE/, 'um RAISE desfaria o registro em gate_attempts (#1594)');
});

test('P4. a assinatura nova mantém o ACL fechado', () => {
  assert.match(MIG, /DROP FUNCTION public\._issue_interview_booking_token_core\(uuid, boolean, uuid, boolean\);/);
  assert.match(MIG, /REVOKE ALL ON FUNCTION public\._issue_interview_booking_token_core\(uuid, boolean, uuid, boolean, boolean\) FROM PUBLIC, anon, authenticated; GRANT EXECUTE ON FUNCTION public\._issue_interview_booking_token_core\(uuid, boolean, uuid, boolean, boolean\) TO service_role;/);
  assert.doesNotMatch(MIG, /GRANT[^;]*_issue_interview_booking_token_core[^;]*(anon|authenticated)/);
});

test('P5. o ao vivo devolve só códigos estáveis, e o portal tem texto para eles', () => {
  assert.match(PORTAL, /code === 'GATE_REFUSED' \? 'pmi\.onboarding\.liveChooseGateRefused' : code === 'ALREADY_SUBMITTED' \? 'pmi\.onboarding\.liveChooseAlreadySubmitted'/);
  for (const f of ['pt-BR', 'en-US', 'es-LATAM']) {
    const d = readFileSync(resolve(ROOT, `src/i18n/${f}.ts`), 'utf8');
    for (const k of ['liveChooseGateRefused', 'liveChooseAlreadySubmitted']) assert.match(d, new RegExp(`'pmi\\.onboarding\\.${k}': '`), `${f} sem ${k}`);
  }
});
