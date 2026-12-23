/**
 * Contract: #3415 — o dono da vaga registra a conversa ao vivo marcada na agenda dele.
 *   R  só o dono da vaga de linha registra, em candidatura em andamento e no formato ao vivo, e fica na auditoria;
 *   E  a conversa registrada não vira evento da liderança nem lembrete automático ao candidato;
 *   A  a escolha ao vivo com agenda lida fechada avisa o dono, pela regra da #2188;
 *   T  a tela grava no horário de Brasília e só mostra o campo onde a conversa é ao vivo.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { latestFunctionCapture, maskJsComments, maskLineComments } from '../helpers/guard-pin-staleness.mjs';
import { dbFetch } from '../helpers/db-fetch.mjs';

const f = (n) => maskLineComments(latestFunctionCapture(process.cwd(), n).block).replace(/\s+/g, ' ');
const S = f('set_opening_interview_time');
const TELA = maskJsComments(readFileSync('src/pages/minhas-vagas.astro', 'utf8')).replace(/\s+/g, ' ');

test('#3415 R: cada condição leva à sua recusa, antes de gravar', () => {
  assert.match(S, /AND vo\.evaluation_track = 'line_pilot'; IF v_opp\.opportunity_id IS NULL OR v_opp\.initiative_id IS NULL OR NOT \(v_opp\.interview_owner_member_id IS NOT DISTINCT FROM v_caller OR EXISTS \(SELECT 1 FROM public\.engagements e WHERE e\.person_id = v_person AND e\.initiative_id = v_opp\.initiative_id AND e\.role = 'leader' AND e\.status = 'active'\)\) OR NOT public\.rls_can_see_initiative\(v_opp\.initiative_id\) THEN RETURN jsonb_build_object\('ok', false, 'reason', 'not_authorized'\); END IF; IF public\.selection_coi_recused\(v_caller, v_app\.cycle_id\) THEN RETURN jsonb_build_object\('ok', false, 'reason', 'recused_conflict_of_interest'\); END IF; IF v_app\.status IN \('approved', 'rejected', 'converted', 'withdrawn', 'cancelled', 'waitlist'\) THEN RETURN jsonb_build_object\('ok', false, 'reason', 'application_closed'\); END IF; IF public\._formato_da_entrevista\(v_app\.id\) <> 'live' THEN RETURN jsonb_build_object\('ok', false, 'reason', 'not_live_format'\); END IF; IF p_scheduled_at < now\(\) - interval '60 days' OR p_scheduled_at > now\(\) \+ interval '120 days' THEN RETURN jsonb_build_object\('ok', false, 'reason', 'out_of_range'\);/);
  assert.match(S, /IF v_caller IS NULL THEN RETURN jsonb_build_object\('ok', false, 'reason', 'not_authorized'\);/);
});

test('#3415 R: remover, mudar e registrar, e a auditoria no fim dos três', () => {
  assert.match(S, /IF p_scheduled_at IS NULL THEN IF v_id IS NULL THEN RETURN [^;]+; END IF; UPDATE public\.selection_interviews SET status = 'cancelled' WHERE id = v_id; UPDATE public\.selection_applications SET interview_status = 'none', updated_at = now\(\) WHERE id = v_app\.id AND interview_status IN \('scheduled', 'rescheduled'\); ELSIF v_id IS NOT NULL THEN UPDATE public\.selection_interviews SET scheduled_at = p_scheduled_at WHERE id = v_id; ELSE INSERT INTO public\.selection_interviews [^;]+ VALUES \(v_app\.id, ARRAY\[\]::uuid\[\], p_scheduled_at, 30, 'scheduled', 'live', v_app\.organization_id\) RETURNING id INTO v_id; END IF; INSERT INTO public\.admin_audit_log [^;]+ VALUES \(v_caller, 'selection\.owner_interview_time_set'/);
});

test('#3415 E: a vaga de linha não gera evento nem lembrete de 1 h', () => {
  assert.match(f('_sync_interview_to_event'), /IF NOT public\._na_avaliacao_geral\(v_interview\.application_id\) THEN RETURN NULL; END IF; SELECT a\.\*/);
  assert.match(f('process_interview_reminders_1h'), /WHERE si\.status = 'scheduled' AND si\.reminder_sent_at_1h IS NULL AND public\._na_avaliacao_geral\(si\.application_id\) AND si\.scheduled_at BETWEEN/);
});

test('#3415 A: agenda lida fechada avisa o dono, uma vez por dia', () => {
  const a = f('_avisar_dono_agenda_fechada');
  assert.match(a, /WHERE pr\.booking_url = p_booking_url AND pr\.ok ORDER BY pr\.probed_at DESC LIMIT 1; IF v_dias IS DISTINCT FROM 0 OR v_lida < now\(\) - interval '12 hours' THEN RETURN; END IF; INSERT INTO public\.admin_audit_log/);
  assert.match(a, /AND n\.source_type = 'interview_agenda_closed' AND n\.created_at >= now\(\) - interval '24 hours' \) THEN PERFORM public\.create_notification\( p_owner_id, 'system_alert',/);
  assert.match(f('choose_live_interview_via_token'), /SELECT r\.url, r\.path, r\.evaluator_id INTO v_url, v_path, v_dono .*?PERFORM public\._avisar_dono_agenda_fechada\(v_app\.id, v_app\.cycle_id, v_dono, v_url\); INSERT INTO public\.admin_audit_log/);
});

test('#3415 T: a tela', () => {
  assert.match(TELA, /void salvarConversa\(conversa, `\$\{\(conversa\.querySelector\('input'\) as HTMLInputElement\)\.value\}:00-03:00`\);/);
  assert.match(TELA, /if \(!form \|\| !p\?\.live\) return;/);
  assert.match(TELA, /const ok = !error && data\?\.ok === true; if \(ok\) \{ andamento\[id\] = /);
});

const URL_ = process.env.SUPABASE_URL;
const ANON = process.env.PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
test('#3415 V: anon recebe 42501', { skip: URL_ && ANON ? false : 'requer SUPABASE_URL e a chave anon' }, async () => {
  const r = await dbFetch(`${URL_}/rest/v1/rpc/set_opening_interview_time`, {
    method: 'POST', headers: { apikey: ANON, Authorization: `Bearer ${ANON}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_application_id: '00000000-0000-0000-0000-000000000000', p_scheduled_at: null }) });
  assert.match(await r.text(), /"code":"42501"/);
});
