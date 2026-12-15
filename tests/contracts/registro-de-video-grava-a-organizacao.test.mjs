// #3337: register_video_screening grava organization_id. O INSERT nao enviava a coluna; o default auth_org() e
// NULL quando quem chama e a Edge Function pelo token do candidato, e a coluna e NOT NULL. Todo envio real de
// video falhava no finalize com 500 (medido em 15/12/2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = new URL('../../', import.meta.url).pathname;
const cap = latestFunctionCapture(ROOT, 'register_video_screening');
const corpo = maskLineComments(cap.block);

test('o INSERT de pmi_video_screenings leva organization_id na lista de colunas e no VALUES', () => {
  const i = corpo.indexOf('INSERT INTO pmi_video_screenings (');
  assert.ok(i >= 0, 'INSERT ausente');
  const ins = corpo.slice(i, corpo.indexOf('ON CONFLICT', i));
  const [colunas, valores] = ins.split(/\)\s*VALUES\s*\(/);
  assert.ok(valores, 'VALUES ausente');
  assert.match(colunas, /\borganization_id\b/, 'organization_id fora da lista de colunas');
  assert.match(
    valores,
    /COALESCE\(\(SELECT sa\.organization_id FROM selection_applications sa WHERE sa\.id = v_application_id\),\s*v_token_row\.organization_id\)/,
    'organization_id precisa vir da candidatura, com o token de reserva',
  );
});
