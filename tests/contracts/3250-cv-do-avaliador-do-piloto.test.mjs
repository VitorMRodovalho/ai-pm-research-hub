/**
 * #3250 (GP 04/12/2026, opção a): o avaliador ATRIBUÍDO a uma candidatura piloto lê o PDF do currículo dela.
 * Uma regra só (_cv_liberado_ao_avaliador) decide nos dois portões: a RPC do caminho, que registra o acesso,
 * e a política do bucket, que libera o link assinado. Cada asserção amarra a condição ao resultado.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIG = resolve(ROOT, 'supabase/migrations');

function captura(nome) {
  const cap = latestFunctionCapture(ROOT, nome);
  assert.ok(cap, `${nome}: nenhuma migration cria esta função`);
  return maskLineComments(cap.block).replace(/\s+/g, ' ');
}

test('#3250: a regra exige atribuição ativa e válida pela regra única do piloto', () => {
  const c = captura('_cv_liberado_ao_avaliador');
  assert.match(c, /SECURITY DEFINER/);
  assert.match(c,
    /SELECT EXISTS \( SELECT 1 FROM public\.selection_evaluation_assignments a WHERE a\.application_id = p_application_id AND a\.evaluator_member_id = p_member_id AND a\.withdrawn_at IS NULL AND public\._avaliador_do_piloto\(p_member_id, p_application_id, a\.part\) \);/,
    'a liberação do currículo deixou de exigir atribuição ativa e válida');
});

test('#3250: o objeto do bucket é liberado só ao avaliador da candidatura daquele arquivo', () => {
  const c = captura('_cv_do_bucket_liberado_ao_avaliador');
  assert.match(c,
    /FROM public\.selection_applications sa JOIN public\.members m ON m\.auth_id = auth\.uid\(\) AND m\.is_active WHERE sa\.resume_storage_path = p_name AND public\._cv_liberado_ao_avaliador\(m\.id, sa\.id\)/,
    'o bucket deixou de casar o arquivo com a candidatura e o avaliador de quem chama');
});

test('#3250: a política do bucket usa a regra e só lê', () => {
  const todas = readdirSync(MIG).filter((f) => f.endsWith('.sql')).sort()
    .map((f) => maskLineComments(readFileSync(join(MIG, f), 'utf8')).replace(/\s+/g, ' '));
  const ultima = todas.filter((s) => s.includes('selection_resumes_read_assigned_pilot_evaluator')).pop();
  assert.ok(ultima, 'a política do bucket não existe');
  assert.match(ultima,
    /CREATE POLICY selection_resumes_read_assigned_pilot_evaluator ON storage\.objects FOR SELECT TO authenticated USING \(bucket_id = 'selection-resumes' AND public\._cv_do_bucket_liberado_ao_avaliador\(name\)\);/,
    'a política do bucket mudou de comando, de papel ou de regra');
});

test('#3250: a RPC do caminho libera por view_pii OU pela regra, e registra o acesso', () => {
  const c = captura('get_application_resume_path');
  assert.match(c,
    /IF NOT public\.can_by_member\(v_caller_id, 'view_pii'::text\) AND NOT public\._cv_liberado_ao_avaliador\(v_caller_id, p_application_id\) THEN RAISE EXCEPTION/,
    'o portão do caminho do currículo mudou');
  assert.match(c, /PERFORM public\._log_application_pii_access\( p_application_id, v_caller_id, ARRAY\['resume_storage_path'\]/,
    'o acesso ao currículo deixou de ser registrado');
});

test('#3250: o histórico da aba Avaliadores tem índice com o MESMO predicado da função', () => {
  // Sem ele, o LIKE por prefixo virava varredura da auditoria inteira e a aba caía em statement timeout.
  const f = captura('get_selection_evaluators_admin');
  const pred = /WHERE l\.action LIKE '(selection\\_evaluator\.%)' OR l\.action LIKE '(selection\\_rubric\.%)'/.exec(f);
  assert.ok(pred, 'o filtro do histórico mudou: refaça o índice parcial com o predicado novo');
  const todas = readdirSync(MIG).filter((x) => x.endsWith('.sql')).sort()
    .map((x) => maskLineComments(readFileSync(join(MIG, x), 'utf8')).replace(/\s+/g, ' '));
  const idx = todas.filter((s) => s.includes('idx_audit_log_selection_evaluator_history')).pop();
  assert.ok(idx, 'o índice do histórico de avaliadores não existe');
  assert.ok(idx.includes(`ON public.admin_audit_log (created_at DESC) WHERE (action LIKE '${pred[1]}' OR action LIKE '${pred[2]}');`),
    'o predicado do índice não é o mesmo da função, e o planejador deixa de usá-lo');
});
