// #3211: a capacidade da Agenda Viva era 90 min fixos em três funções. Agora é a duração do próprio
// evento, por um helper único (90 só quando o evento não tem duração). Os corpos são lidos pela captura
// MAIS NOVA de cada função, com comentários mascarados: é o que vale no banco.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const fn = (name) => maskLineComments(latestFunctionCapture(ROOT, name).body);

test('A: o helper devolve a duração do evento e só cai em 90 sem duração', () => {
  assert.match(fn('_agenda_capacity_min'),
    /SELECT COALESCE\(\(SELECT NULLIF\(e\.duration_minutes, 0\) FROM public\.events e WHERE e\.id = p_event_id\), 90\);/);
});

test('B: reservar compara com a capacidade do evento e devolve ela no erro e no saldo', () => {
  const body = fn('reserve_agenda_block');
  assert.match(body, /v_cap := public\._agenda_capacity_min\(p_event_id\);\s+SELECT COALESCE\(SUM\(duration_min\), 0\) INTO v_used/);
  assert.match(body, /IF v_used \+ p_duration_min > v_cap THEN\s+RETURN jsonb_build_object\('error', 'capacity_exceeded', 'used_min', v_used, 'requested_min', p_duration_min, 'cap_min', v_cap\);/);
  assert.match(body, /'capacity_remaining_min', v_cap - \(v_used \+ p_duration_min\)/);
  assert.doesNotMatch(body, /\b90\b/, 'nenhum 90 sobra no corpo');
});

test('C: editar compara com a capacidade do evento do bloco', () => {
  const body = fn('update_agenda_block');
  assert.match(body, /v_cap := public\._agenda_capacity_min\(v_block\.event_id\);\s+IF v_used \+ v_new_dur > v_cap THEN\s+RETURN jsonb_build_object\('error', 'capacity_exceeded', 'used_min', v_used, 'requested_min', v_new_dur, 'cap_min', v_cap\);/);
  assert.doesNotMatch(body, /\b90\b/, 'nenhum 90 sobra no corpo');
});

test('D: a leitura da agenda mostra total e saldo pela capacidade do evento', () => {
  const body = fn('get_geral_agenda_viva');
  assert.match(body, /'capacity_total_min', public\._agenda_capacity_min\(s\.id\),/);
  assert.match(body, /'capacity_remaining_min', public\._agenda_capacity_min\(s\.id\) - COALESCE\(\(SELECT SUM\(duration_min\) FROM blocks bk WHERE bk\.event_id = s\.id\), 0\),/);
  assert.doesNotMatch(body, /\b90\b/, 'nenhum 90 sobra no corpo');
});
