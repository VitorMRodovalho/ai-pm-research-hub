/**
 * #3293 — recusa antecipada em candidatura de vaga piloto da linha, só com motivo.
 *
 * Antes, admin_update_application só deixava sair desistência e cancelamento no piloto; a recusa por
 * um motivo que dispensa nota (idioma de trabalho, por exemplo) ficava como `submitted` até a decisão
 * final. Agora 'rejected' passa a trava do #2393 A1, mas só com motivo em feedback (>= 10 caracteres),
 * e a checagem vem ANTES do UPDATE. Aprovação e os demais status seguem travados (guard 2393h).
 *
 * Estático: lê a migration mais recente da função.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();

function corpo() {
  const cap = latestFunctionCapture(ROOT, 'admin_update_application');
  assert.ok(cap, 'admin_update_application: nenhuma migration cria a função');
  return maskLineComments(cap.block).replace(/\s+/g, ' ');
}

test('#3293: recusa no piloto sem motivo devolve erro, com a condição amarrada ao retorno', () => {
  assert.match(
    corpo(),
    /IF NOT public\._na_avaliacao_geral\(p_application_id\) AND v_requested_status = 'rejected' AND v_old_status IS DISTINCT FROM 'rejected' AND length\(btrim\(coalesce\(p_data->>'feedback', ''\)\)\) < 10 THEN RETURN json_build_object\( 'error', '[^']+', 'code', 'line_pilot_reject_needs_reason' \); END IF;/,
    'a exigência de motivo na recusa do piloto mudou de forma ou deixou de retornar',
  );
});

test('#3293: a exigência de motivo vem antes do UPDATE da candidatura', () => {
  const c = corpo();
  const trava = c.indexOf("'line_pilot_reject_needs_reason'");
  const update = c.indexOf('UPDATE public.selection_applications SET');
  assert.ok(trava > 0, 'exigência de motivo ausente');
  assert.ok(update > 0, 'UPDATE não encontrado');
  assert.ok(trava < update, 'a exigência de motivo vem depois do UPDATE: a recusa sem motivo já teria sido gravada');
});

test('#3293: a trava geral do piloto continua recusando aprovação (approved fora da lista)', () => {
  const m = corpo().match(/AND v_requested_status NOT IN \(([^)]*)\) THEN RETURN json_build_object\( 'error', 'Candidatura do piloto/);
  assert.ok(m, 'trava geral do piloto não encontrada');
  const lista = m[1].split(',').map((x) => x.trim().replace(/'/g, ''));
  for (const s of ['approved', 'converted', 'interview_scheduled', 'waitlist']) assert.ok(!lista.includes(s), `a trava deixou ${s} passar`);
  assert.ok(lista.includes('rejected'), 'a recusa antecipada não foi liberada');
});
