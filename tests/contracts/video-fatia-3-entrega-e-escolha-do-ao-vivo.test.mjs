/**
 * Vídeo no lugar da entrevista, fatia 3. Decisões: D2 ao vivo sem justificar, D3 um avaliador, D5 os 5 pilares no
 * portal; do orquestrador (10/12/2026): entrega por botão explícito com regravação livre até enviar, e ao escolher
 * o ao vivo o e-mail de agenda de sempre e a URL na tela.
 *
 *   E1. a entrega exige vaga em vídeo, convite, prazo vivo e os 5 pilares, nessa ordem antes de criar a linha;
 *   E2. a entrega cria UMA linha de vídeo pendente, sem data nem entrevistador, e é idempotente;
 *   E3. depois da entrega, regravar é recusado (o que o avaliador vê não muda por baixo);
 *   E4. o ao vivo: só na vaga em vídeo, antes da entrega; o link de agenda ANTES de gravar a troca; o e-mail de
 *       agenda pelo slug; a resposta sem destino cru nem token;
 *   E5. o portal lê formato, prazo e entrega; a tela de seleção lê formato e data da linha;
 *   E6. portal: botão de entrega com confirmação, liberado com os 5; o "prefiro ao vivo" da vaga em vídeo vai pela
 *       RPC própria; entregue ou trocado, os pilares saem da tela; chaves nos 3 idiomas;
 *   E7. seleção: a linha de vídeo pendente é a entrevista a pontuar, aparece como entrega, e o formato da
 *       candidatura se troca só por quem tem manage_member;
 *   E8. template do recibo em pt, en e es, só com as variáveis declaradas.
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
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('_video_fatia_3_entrega_e_escolha_do_ao_vivo.sql'));
const RAW = files.length === 1 ? readFileSync(join(MIGRATIONS, files[0]), 'utf8') : '';
const MIG = norm(RAW);
const PORTAL = maskJsComments(readFileSync(resolve(ROOT, 'src/components/pmi-onboarding/PMIOnboardingPortal.tsx'), 'utf8')).replace(/\s+/g, ' ');
const SEL = maskJsComments(readFileSync(resolve(ROOT, 'src/pages/admin/selection.astro'), 'utf8')).replace(/\s+/g, ' ');
const at = (s, frag) => s.indexOf(frag);

test('E1. a entrega exige formato, convite, prazo e os 5 pilares antes de criar a linha', () => {
  assert.equal(files.length, 1);
  const c = corpo('submit_video_answers_via_token');
  const ins = at(c, 'INSERT INTO public.selection_interviews');
  for (const g of [
    "IF public._formato_da_entrevista(v_app.id) <> 'video' THEN RETURN jsonb_build_object('success', false, 'failure_code', 'NOT_VIDEO_FORMAT');",
    "IF v_app.video_due_at IS NULL THEN RETURN jsonb_build_object('success', false, 'failure_code', 'NOT_INVITED');",
    "IF v_app.video_due_at <= now() THEN RETURN jsonb_build_object('success', false, 'failure_code', 'DUE_DATE_PASSED'",
    // #3301: o número exigido é 5 na geral e o de perguntas da linha no piloto (guard 3301).
    "IF v_requeridos = 0 OR v_enviados < v_requeridos THEN RETURN jsonb_build_object('success', false, 'failure_code', 'MISSING_PILLARS'",
  ]) {
    const i = at(c, g);
    assert.ok(i > 0 && i < ins, `portão ausente ou depois do INSERT: ${g.slice(0, 60)}`);
  }
  assert.match(c, /IF public\._na_avaliacao_geral\(v_app\.id\) THEN v_requeridos := 5; SELECT count\(DISTINCT vs\.pillar\)::int INTO v_enviados/,
    'na trilha geral seguem exigidos os 5 pilares');
  assert.match(c, /AND vs\.status IN \('uploaded', 'transcribing', 'transcribed'\);/);
  assert.match(c, /AND expires_at > now\(\) AND 'video_screening' = ANY\(scopes\);/);
});

test('E2. uma linha de vídeo pendente, sem data nem entrevistador, idempotente', () => {
  const c = corpo('submit_video_answers_via_token');
  const idem = at(c, "IF v_interview_id IS NOT NULL THEN RETURN jsonb_build_object('success', true, 'already_submitted', true,");
  assert.ok(idem > 0 && idem < at(c, "IF public._formato_da_entrevista(v_app.id) <> 'video'"), 'a idempotência vem antes dos portões');
  assert.match(c, /VALUES \(v_app\.id, ARRAY\[\]::uuid\[\], 'pending', 'video', v_app\.organization_id, NULL\)/);
  assert.match(c, /p_template_slug := 'selection_video_received'/);
  assert.match(c, /'selection\.video_answers_submitted'/);
  assert.match(MIG, /REVOKE ALL ON FUNCTION public\.submit_video_answers_via_token\(text\) FROM PUBLIC; GRANT EXECUTE ON FUNCTION public\.submit_video_answers_via_token\(text\) TO anon, authenticated;/);
});

test('E3. depois da entrega, regravar é recusado', () => {
  const c = corpo('register_video_screening');
  const trava = at(c, "IF EXISTS ( SELECT 1 FROM selection_interviews si WHERE si.application_id = v_application_id AND si.format = 'video' ) THEN RAISE EXCEPTION 'VIDEO_ALREADY_SUBMITTED");
  assert.ok(trava > 0 && trava < at(c, 'INSERT INTO pmi_video_screenings'), 'a trava vem antes de gravar');
});

test('E4. o ao vivo: só na vaga em vídeo antes da entrega, link antes da troca, e-mail de sempre, sem destino cru', () => {
  const c = corpo('choose_live_interview_via_token');
  const disp = at(c, "v_dispatch := public._dispatch_interview_booking_link(v_app.id, NULL, 'pmi_onboarding_portal_live_choice');");
  // #3301: o ramo do piloto volta antes do despacho geral; a troca que conta aqui é a do caminho geral.
  const troca = c.indexOf("SET interview_format_override = 'live'", disp);
  for (const g of [
    "IF public._formato_da_entrevista(v_app.id) <> 'video' THEN RETURN",
    "IF v_app.video_due_at IS NULL THEN RETURN",
    "si.format = 'video') THEN RETURN jsonb_build_object('success', false, 'failure_code', 'ALREADY_SUBMITTED');",
  ]) {
    const i = at(c, g);
    assert.ok(i > 0 && i < disp, `portão ausente ou depois do despacho: ${g.slice(0, 60)}`);
  }
  // Fatia 3b: à pessoa anônima só o código estável, nunca a mensagem do portão nem o id da candidatura.
  // #2179: entre a condição e o retorno, só o rastro da recusa.
  const recusa = c.search(/IF COALESCE\(\(v_dispatch->>'success'\)::boolean, false\) IS NOT TRUE THEN INSERT INTO public\.admin_audit_log [^;]*; RETURN jsonb_build_object\('success', false, 'failure_code', CASE WHEN v_dispatch->>'failure_code' = 'NO_BOOKING_URL' THEN 'NO_BOOKING_URL' ELSE 'GATE_REFUSED' END\); END IF;/);
  assert.ok(disp > 0 && recusa > disp && troca > recusa, 'recusa do despacho volta antes de gravar a troca');
  assert.match(c, /p_template_slug := 'selection_cutoff_approved', p_to_email := v_app\.email, p_variables := jsonb_build_object\( 'first_name', .*?'interview_booking_url', v_dispatch->>'booking_url' \)/);
  assert.match(c, /RETURN jsonb_build_object\('success', true, 'booking_url', v_dispatch->>'booking_url', 'expires_at', v_dispatch->>'expires_at', 'email_sent', true, 'format', 'live'\);/);
  assert.doesNotMatch(c, /RETURN \(?v_dispatch\b/, 'o despacho cru voltou a ser devolvido à pessoa');
  assert.doesNotMatch(c, /'application_status', v_app\.status/, 'o status interno voltou à resposta anônima');
  assert.match(c, /'selection\.live_interview_chosen'/);
  assert.match(MIG, /GRANT EXECUTE ON FUNCTION public\.choose_live_interview_via_token\(text\) TO anon, authenticated;/);
});

test('E5. o portal e a seleção leem formato, prazo e entrega', () => {
  const c = corpo('consume_onboarding_token');
  assert.match(c, /'interview_format', public\._formato_da_entrevista\(v_app\.id\), 'video_due_at', v_app\.video_due_at, 'video_submitted_at', \(SELECT min\(si\.created_at\) FROM public\.selection_interviews si WHERE si\.application_id = v_app\.id AND si\.format = 'video'\)/);
  assert.match(corpo('get_application_interviews'), /'format', si\.format, 'created_at', si\.created_at,/);
});

test('E6. portal: entrega por botão confirmado, ao vivo pela RPC própria, trilha some depois', () => {
  assert.match(PORTAL, /const isVideoFormat = app\.interview_format === 'video' && Boolean\(app\.video_due_at\);/);
  assert.match(PORTAL, /const videoTrailOpen = !videoSubmitted && !liveChosenAfterVideoInvite;/);
  assert.match(PORTAL, /const handleOptInterviewAll = async \(\) => \{ if \(isVideoFormat\) return handleChooseLive\(\);/);
  assert.match(PORTAL, /sb\.rpc\('choose_live_interview_via_token', \{ p_token: token \}\)/);
  // #3301 fatia 2: o total de vídeos vem da lista de vagas (5 pilares gerais ou as perguntas do fit da linha).
  assert.match(PORTAL, /data-testid="video-submit-answers" disabled=\{videosDone < videosRequired\} onClick=\{\(\) => setSubmitVideoConfirm\(true\)\}/);
  assert.match(PORTAL, /\{submitVideoConfirm && \(.*?onClick=\{handleSubmitVideoAnswers\}/);
  assert.match(PORTAL, /sb\.rpc\('submit_video_answers_via_token', \{ p_token: token \}\)/);
  const abre = at(PORTAL, '{videoTrailOpen && (<> {!isInterviewMode && (');
  assert.ok(abre > 0 && abre < at(PORTAL, '{!isInterviewMode && hasVoiceConsent && (<>') && at(PORTAL, 'data-testid="video-submit-answers"') > abre, 'os pilares e a entrega ficam dentro da trilha aberta');
  for (const f of ['pt-BR', 'en-US', 'es-LATAM']) {
    const d = readFileSync(resolve(ROOT, `src/i18n/${f}.ts`), 'utf8');
    for (const k of ['videoDueDate', 'videoSubmitButton', 'videoSubmitConfirmBody', 'videoSubmittedBody', 'videoChooseLiveConfirmBody', 'liveChosenTitle']) {
      assert.match(d, new RegExp(`'pmi\\.onboarding\\.${k}': `), `${f} sem ${k}`);
    }
  }
});

test('E7. seleção: o vídeo pendente é a entrevista a pontuar; formato só com manage_member', () => {
  const pick = at(SEL, "|| interviews.find((i: any) => i.format === 'video' && i.status === 'pending')");
  assert.ok(pick > 0 && pick < at(SEL, "|| interviews.find((i: any) => i.status === 'completed') || interviewsByDate[0];"), 'o vídeo pendente vem antes da concluída');
  assert.match(SEL, /const dt = isVideo \? 'Vídeo entregue em '/);
  assert.match(SEL, /data-sel-requires="manage_member" data-testid="interview-format-control"/);
  assert.match(SEL, /sb\.rpc\('set_application_interview_format', \{ p_application_id: row\.id, p_format: fmt, p_reason: reason \}\)/);
});

test('E8. recibo em pt, en e es, só com as variáveis declaradas', () => {
  const ins = RAW.slice(at(RAW, 'INSERT INTO public.campaign_templates'), at(RAW, "WHERE NOT EXISTS (SELECT 1 FROM public.campaign_templates WHERE slug = 'selection_video_received')"));
  assert.ok(ins.length > 100);
  const usadas = new Set([...ins.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]));
  assert.deepEqual([...usadas].sort(), ['first_name', 'role_label']);
  for (const lang of ['pt', 'en', 'es']) assert.equal((ins.match(new RegExp(`'${lang}', `, 'g')) || []).length, 3, `${lang} em assunto, html e texto`);
  assert.doesNotMatch(ins, /—/);
});
