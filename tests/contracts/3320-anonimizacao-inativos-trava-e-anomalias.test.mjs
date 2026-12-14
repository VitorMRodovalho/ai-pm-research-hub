/**
 * #3320: o ensaio real do cron mensal anonymize_inactive_members (transação desfeita, como o pg_cron: postgres,
 * sem claims) mostrou dois defeitos que o EXCEPTION por pessoa escondia:
 *   1. trg_lock_members_secondary_emails barra o UPDATE de members para TODO candidato, porque secondary_emails
 *      está no SET (0 de 58 processados no ensaio);
 *   2. _erase_application_pii gravava payload = NULL em selection_evaluation_anomalies, coluna NOT NULL. O payload
 *      só guarda notas, avaliadores e a regra do alerta, e o guard da #2542 exige avaliador e tipo em todo alerta.
 *
 * Invariante CORRENTE: lê a captura mais nova de cada função (latestFunctionCapture, #1932), sem comentários.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const cap = (fn) => {
  const c = latestFunctionCapture(ROOT, fn);
  return { ...c, body: maskLineComments(c.body) };
};

test('#3320: anonymize_inactive_members liga a flag da trava só em volta do UPDATE de members, no ramo que anonimiza', () => {
  const { file, body } = cap('anonymize_inactive_members');
  assert.match(body,
    /IF NOT p_dry_run THEN\s+PERFORM set_config\('app\.bypass_secondary_emails_lock', 'true', true\);\s+UPDATE public\.members SET[^;]*secondary_emails = NULL[^;]*WHERE id = v_candidate\.member_id;\s+PERFORM set_config\('app\.bypass_secondary_emails_lock', 'false', true\);/,
    `${file}: flag local à transação, ligada logo antes do UPDATE que limpa secondary_emails e desligada logo depois`);
  assert.equal((body.match(/app\.bypass_secondary_emails_lock', 'true'/g) || []).length, 1,
    `${file}: a flag liga num ponto só`);
});

test('#3320: _erase_application_pii não grava NULL no payload NOT NULL de selection_evaluation_anomalies', () => {
  const { file, body } = cap('_erase_application_pii');
  assert.doesNotMatch(body, /UPDATE\s+public\.selection_evaluation_anomalies[\s\S]*?payload\s*=\s*NULL/,
    `${file}: payload é NOT NULL; gravar NULL derruba a anonimização inteira da pessoa`);
  assert.match(body, /UPDATE public\.gate_attempts\s+SET payload = NULL, gate_failed_reason = NULL\s+WHERE application_id = p_application_id;/,
    `${file}: a limpeza de gate_attempts (payload aceita NULL) continua`);
});
