/**
 * #3317: o cron mensal anonymize_by_engagement_kind não anonimizava ninguém com cadastro de membro, por três
 * defeitos encadeados, cada um escondido pelo EXCEPTION por pessoa:
 *   1. DELETE em notifications por member_id, coluna que não existe (o destinatário é recipient_id);
 *   2. prazo de retenção filtrado POR VÍNCULO antes do agrupamento: o vínculo ainda no prazo (voluntário, 5 anos)
 *      saía da conta e o vencido (palestrante, 30 dias, 'delete') decidia, então a pessoa inteira seria apagada;
 *   3. trg_lock_members_secondary_emails barra o UPDATE de secondary_emails sem claims (pg_cron roda como postgres).
 *
 * Invariante CORRENTE: lê a captura mais nova da função (latestFunctionCapture, #1932). Cada asserção casa a
 * condição com o resultado dentro do bloco que decide.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const FN = 'anonymize_by_engagement_kind';
const cap = () => {
  const c = latestFunctionCapture(ROOT, FN);
  return { ...c, body: maskLineComments(c.body) };
};

test('#3317: o prazo de retenção é decidido por PESSOA, no HAVING, sobre todos os vínculos encerrados', () => {
  const { file, body } = cap();
  const sel = body.match(/FOR v_person IN\s+SELECT([\s\S]*?)\s+LOOP/);
  assert.ok(sel, `${file}: consulta do laço encontrada`);
  const q = sel[1];
  const where = q.match(/\bWHERE\b([\s\S]*?)\bGROUP BY\b/);
  assert.ok(where, `${file}: WHERE ... GROUP BY encontrado`);
  assert.doesNotMatch(where[1], /retention_days_after_end/,
    `${file}: nenhum filtro de prazo por vínculo antes do agrupamento`);
  assert.doesNotMatch(where[1], /end_date IS NOT NULL/,
    `${file}: vínculo sem end_date não pode sair da conta antes do agrupamento`);
  assert.match(where[1], /e\.status IN \('offboarded', 'expired'\)/, `${file}: só vínculos encerrados entram`);
  const having = q.match(/\bHAVING\b([\s\S]*?)\bORDER BY\b/);
  assert.ok(having, `${file}: HAVING ... ORDER BY encontrado`);
  assert.match(having[1],
    /bool_and\(e\.end_date IS NOT NULL\)\s+AND max\(e\.end_date \+ make_interval\(days => COALESCE\(ek\.retention_days_after_end, 1825\)\)\) < CURRENT_DATE\s+AND NOT EXISTS \(\s*SELECT 1 FROM public\.engagements e2\s+WHERE e2\.person_id = p\.id AND e2\.status IN \('active', 'suspended'\)/,
    `${file}: a pessoa entra só com todos os vínculos datados, o MAIOR prazo vencido e nenhum vínculo vivo`);
});

test('#3317: notifications é limpa pelo destinatário (recipient_id), nunca por member_id', () => {
  const { file, body } = cap();
  assert.doesNotMatch(body, /DELETE FROM public\.notifications WHERE member_id/, `${file}: member_id não existe em notifications`);
  assert.match(body,
    /IF v_person\.legacy_member_id IS NOT NULL THEN[\s\S]*?DELETE FROM public\.notifications WHERE recipient_id = v_person\.legacy_member_id;/,
    `${file}: as notificações do membro são apagadas pelo recipient_id no ramo do membro`);
});

test('#3317: a flag da trava de secondary_emails liga só em volta do UPDATE de members', () => {
  const { file, body } = cap();
  assert.match(body,
    /PERFORM set_config\('app\.bypass_secondary_emails_lock', 'true', true\);\s+UPDATE public\.members SET[^;]*secondary_emails = NULL[^;]*WHERE id = v_person\.legacy_member_id;\s+PERFORM set_config\('app\.bypass_secondary_emails_lock', 'false', true\);/,
    `${file}: flag local à transação, ligada logo antes do UPDATE que limpa secondary_emails e desligada logo depois`);
  assert.equal((body.match(/app\.bypass_secondary_emails_lock', 'true'/g) || []).length, 1,
    `${file}: a flag liga num ponto só`);
});
