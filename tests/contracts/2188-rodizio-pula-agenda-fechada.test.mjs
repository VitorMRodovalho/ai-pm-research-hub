/**
 * #2188 itens 1, 2 e 4, e #2408. A fase 1 (20260908) fez o despacho gravar a leitura da sonda de agenda; o rodízio
 * continuava mandando o candidato para agenda fechada e o despacho seguia "sucesso" em toda superfície.
 *   item 1: resolve_interview_booking_url pula o avaliador cuja leitura mais recente, de no máximo 12 h e ok, tem
 *           days_open = 0. Leitura velha, cega ou ausente NÃO exclui (não sabemos != fechada, a distinção que o
 *           guard da fase 1 defende).
 *   itens 2 e 4: quando o convite sai para agenda lida fechada (dono da vaga, que não tem rodízio, ou todos
 *           fechados), o despacho grava selection.dispatched_to_closed_agenda e avisa o dono da agenda, um por dia.
 *   #2408: o comentário não diz mais "no momento deste despacho".
 * Invariante CORRENTE: lê a captura mais nova (latestFunctionCapture, #1932).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const cap = (n) => latestFunctionCapture(ROOT, n);

test('#2188 item 1: o rodízio pula a agenda lida fechada nas últimas 12 h, só com leitura ok', () => {
  const { file, body } = cap('resolve_interview_booking_url');
  const code = maskLineComments(body);
  const q = code.match(/IF v_app\.role_applied = 'researcher' THEN([\s\S]*?)ORDER BY lrd\.last_dispatched NULLS FIRST, sc\.member_id/);
  assert.ok(q, `${file}: consulta do rodízio encontrada`);
  assert.match(q[1], new RegExp(
    String.raw`AND NOT EXISTS \(\s+SELECT 1\s+FROM \(\s+SELECT pr\.days_open\s+FROM public\.interview_agenda_probes pr\s+` +
    String.raw`WHERE pr\.booking_url = COALESCE\(sc\.interview_booking_url, m\.interview_booking_url\)\s+` +
    String.raw`AND pr\.ok\s+AND pr\.probed_at >= now\(\) - interval '12 hours'\s+` +
    String.raw`ORDER BY pr\.probed_at DESC\s+LIMIT 1\s+\) ultima\s+WHERE ultima\.days_open = 0\s+\)`),
    `${file}: a exclusão olha só a leitura mais recente, ok e fresca, da agenda do próprio avaliador, e exige 0 dias`);
});

test('#2188 itens 2 e 4: convite para agenda lida fechada deixa auditoria e avisa o dono, um por dia', () => {
  const { file, body } = cap('_dispatch_interview_booking_link');
  const code = maskLineComments(body);
  const blk = code.match(/IF v_agenda_days_open = 0 AND v_agenda_probed_at >= now\(\) - interval '12 hours' THEN([\s\S]*?)\n  END IF;/);
  assert.ok(blk, `${file}: o bloco dispara só com leitura fresca de 0 dias`);
  assert.match(blk[1], /INSERT INTO public\.admin_audit_log[\s\S]*?'selection\.dispatched_to_closed_agenda'/, `${file}: linha de auditoria`);
  assert.match(blk[1], new RegExp(
    String.raw`IF v_evaluator IS NOT NULL AND NOT EXISTS \(\s+SELECT 1 FROM public\.notifications n\s+WHERE n\.recipient_id = v_evaluator\s+` +
    String.raw`AND n\.type = 'system_alert'\s+AND n\.source_type = 'interview_agenda_closed'\s+AND n\.created_at >= now\(\) - interval '24 hours'\s+\) THEN\s+` +
    String.raw`PERFORM public\.create_notification\(\s+v_evaluator,\s+'system_alert',`),
    `${file}: avisa o dono da agenda, no máximo uma vez a cada 24 h`);
  const insertPos = code.indexOf('INSERT INTO public.selection_dispatch_url_log');
  assert.ok(insertPos > 0 && code.indexOf('IF v_agenda_days_open = 0') > insertPos,
    `${file}: o alerta vem depois do log de despacho (registra só o que foi enviado)`);
});

test('#2408: o comentário diz o que o valor é, não "no momento deste despacho"', () => {
  const { file, body } = cap('_dispatch_interview_booking_link');
  assert.doesNotMatch(body, /no momento deste despacho/, `${file}: afirmação falsa removida`);
  assert.match(body, /a leitura MAIS RECENTE da sonda[\s\S]{0,200}cron de 6 em 6 h/, `${file}: comentário honesto`);
});
