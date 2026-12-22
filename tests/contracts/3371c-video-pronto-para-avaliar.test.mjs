/**
 * Contract: #3371 fase 3 — o vídeo pronto chega a quem avalia só depois do corte confirmado, com prazo de avaliação e
 * alerta à gestão; a transcrição fica atrás de uma chave desligada; o vídeo convidado cedo fica fechado até o corte.
 *
 *   P  o aviso de vídeo pronto: trilha geral só com o corte confirmado; uma vez por entrevista, marcado na auditoria;
 *      destinatário = dono da entrevista da vaga (geral) ou avaliador 'fit' ativo (piloto), senão a gestão.
 *   S  o alerta de prazo: depois do prazo da sla_policies, sem avaliação, uma vez por entrevista, à gestão.
 *   T  a transcrição só é pedida com a chave ligada, e a chave nasce desligada.
 *   L  get_application_video_screenings fecha o vídeo da trilha geral convidado cedo, antes do registro de acesso.
 *   D  os dois tipos novos são imediatos no _delivery_mode_for e no catálogo da ADR-0022.
 *   A  a volta não é executável por cliente.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIGRATIONS = resolve(ROOT, 'supabase/migrations');

function corpo(nome) {
  const cap = latestFunctionCapture(ROOT, nome);
  assert.ok(cap, `${nome}: nenhuma migration cria esta função`);
  return maskLineComments(cap.block).replace(/\s+/g, ' ');
}

function migration() {
  const f = readdirSync(MIGRATIONS).filter((x) => /_3371c_video_pronto_para_avaliar\.sql$/.test(x)).sort().pop();
  assert.ok(f, 'a migration da #3371 fase 3 não existe');
  return maskLineComments(readFileSync(join(MIGRATIONS, f), 'utf8')).replace(/\s+/g, ' ');
}

test('#3371c P: a volta só pega vídeo entregue, sem avaliação, e na trilha geral só com o corte confirmado', () => {
  const c = corpo('_avisar_video_pronto_cron');
  assert.match(c, /WHERE si\.format = 'video' AND si\.status = 'pending'/);
  assert.match(c, /AND \(NOT public\._na_avaliacao_geral\(a\.id\) OR a\.cutoff_approved_email_sent_at IS NOT NULL\)/,
    'a regra 3 saiu da seleção da volta');
  assert.match(c, /AND NOT EXISTS \( SELECT 1 FROM public\.selection_evaluations e WHERE e\.application_id = a\.id AND e\.submitted_at IS NOT NULL AND e\.evaluation_type = CASE WHEN public\._na_avaliacao_geral\(a\.id\) THEN 'interview' ELSE 'fit' END AND \(public\._na_avaliacao_geral\(a\.id\) OR e\.submitted_at >= si\.created_at\)\)/,
    'no piloto, a nota anterior à entrega voltou a encerrar o vídeo (#3399)');
});

test('#3371c P: o aviso sai uma vez por entrevista, marcado na auditoria, para o destinatário certo', () => {
  const c = corpo('_avisar_video_pronto_cron');
  const marca = c.indexOf("WHERE l.action = 'selection.video_ready_notified' AND l.target_type = 'selection_interview' AND l.target_id = v_si.interview_id;");
  const se = c.indexOf('IF v_avisado_em IS NULL THEN', marca);
  const envio = c.indexOf("v_dest.member_id, 'selection_video_ready',", se);
  const grava = c.indexOf("VALUES (NULL, 'selection.video_ready_notified', 'selection_interview', v_si.interview_id,", envio);
  assert.ok(marca > 0 && se > marca && envio > se && grava > envio, 'marcador, condição, envio e gravação do marcador fora de ordem');
  assert.match(c, /SELECT v_si\.dono AS member_id WHERE v_si\.geral AND v_si\.dono IS NOT NULL/);
  assert.match(c, /WHERE NOT v_si\.geral AND sea\.application_id = v_si\.app_id AND sea\.part = 'fit' AND sea\.withdrawn_at IS NULL/);
  assert.match(c, /WHERE NOT EXISTS \(SELECT 1 FROM ativo\) AND m\.is_active AND m\.auth_id IS NOT NULL AND public\.can_by_member\(m\.id, 'manage_platform'\)/,
    'a gestão deixou de ser só o recurso de quando não há destinatário');
  assert.doesNotMatch(c, /applicant_name|first_name|\.email/, 'o aviso não leva nome nem e-mail do candidato');
});

test('#3371c S: o alerta de prazo sai depois do prazo, uma vez, à gestão', () => {
  const c = corpo('_avisar_video_pronto_cron');
  assert.match(c, /SELECT value_interval INTO v_prazo FROM public\.sla_policies WHERE policy_key = 'selection_video_review';/);
  const ramo = c.indexOf('ELSIF NOT v_visto AND v_avisado_em < now() - v_prazo AND NOT EXISTS ( SELECT 1 FROM public.admin_audit_log l WHERE l.action = \'selection.video_review_overdue_notified\'');
  assert.ok(ramo > 0, 'o alerta perdeu o prazo ou a idempotência');
  const bloco = c.slice(ramo, c.indexOf('END IF;', ramo));
  assert.match(bloco, /'selection_video_review_overdue'/);
  assert.match(bloco, /WHERE m\.is_active AND m\.auth_id IS NOT NULL AND public\.can_by_member\(m\.id, 'manage_platform'\);/);
  assert.match(bloco, /VALUES \(NULL, 'selection\.video_review_overdue_notified', 'selection_interview', v_si\.interview_id,/);
  const m = migration();
  assert.match(m, /SELECT 'selection_video_review', interval '7 days', 'sla',/);
});

test('#3371c T: a transcrição só com a chave ligada, e a chave nasce desligada', () => {
  const c = corpo('_avisar_video_pronto_cron');
  assert.match(c, /v_transcrever := COALESCE\(\(SELECT \(c\.value->>'enabled'\)::boolean FROM public\.site_config c WHERE c\.key = 'selection_video_transcription'\), false\);/);
  assert.match(c, /IF v_transcrever THEN PERFORM public\.analyze_application_video_async\(v_si\.app_id, NULL, false\);/);
  assert.equal(c.split('analyze_application_video_async').length - 1, 1, 'a transcrição é chamada fora da chave');
  assert.match(migration(), /SELECT 'selection_video_transcription', '\{"enabled": false\}'::jsonb WHERE NOT EXISTS/);
});

test('#3371c L: o vídeo convidado cedo fica fechado até o corte, antes do registro de acesso', () => {
  const c = corpo('get_application_video_screenings');
  const trava = c.indexOf("IF public._na_avaliacao_geral(p_application_id) AND EXISTS ( SELECT 1 FROM public.selection_applications sa WHERE sa.id = p_application_id AND sa.video_due_at IS NOT NULL AND sa.cutoff_approved_email_sent_at IS NULL ) THEN RETURN jsonb_build_object('error', 'video_locked_until_cut',");
  const acesso = c.indexOf('PERFORM public._log_opening_application_access(');
  const linhas = c.indexOf('FROM public.pmi_video_screenings v');
  assert.ok(trava > 0, 'a trava do vídeo cedo sumiu');
  assert.ok(acesso > trava && linhas > trava, 'a trava precisa vir antes do registro de acesso e da leitura');
  const tela = readFileSync(join(ROOT, 'src/pages/admin/selection.astro'), 'utf8');
  assert.match(tela, /data\.error === 'video_locked_until_cut' \? T\.modal\.videosLockedUntilCut/);
  for (const l of ['pt-BR', 'en-US', 'es-LATAM']) {
    assert.match(readFileSync(join(ROOT, `src/i18n/${l}.ts`), 'utf8'), /^ {2}'admin\.selection\.modal\.videosLockedUntilCut': '[^']{30,}',$/m, `${l}: falta a chave`);
  }
});

test('#3371c D: os dois tipos novos são imediatos no helper e no catálogo', () => {
  const dm = corpo('_delivery_mode_for');
  assert.match(dm, /WHEN 'selection_video_ready' THEN 'transactional_immediate'/);
  assert.match(dm, /WHEN 'selection_video_review_overdue' THEN 'transactional_immediate'/);
  const cat = JSON.parse(readFileSync(join(ROOT, 'docs/adr/ADR-0022-notification-types-catalog.json'), 'utf8'));
  assert.equal(cat.types.selection_video_ready?.delivery_mode, 'transactional_immediate');
  assert.equal(cat.types.selection_video_review_overdue?.delivery_mode, 'transactional_immediate');
});

test('#3371c A: a volta é só do servidor, e roda de hora em hora', () => {
  const m = migration();
  assert.match(m, /REVOKE ALL ON FUNCTION public\._avisar_video_pronto_cron\(\) FROM PUBLIC, anon, authenticated;/);
  assert.match(m, /SELECT cron\.schedule\('selection-video-ready-hourly', '20 \* \* \* \*', 'SELECT public\._avisar_video_pronto_cron\(\)'\);/);
});
