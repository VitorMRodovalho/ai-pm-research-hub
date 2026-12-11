-- #3250: a aba Avaliadores do Processo Seletivo não abria ("canceling statement due to statement timeout").
-- O histórico de get_selection_evaluators_admin filtra admin_audit_log por prefixo de action com LIKE, e o
-- índice btree de action não serve a LIKE na collation do banco: o plano era Parallel Seq Scan sobre a tabela
-- inteira (163 mil linhas, 274 MB, medido em 04/12/2026), para devolver zero linhas.
--
-- Índice parcial com o MESMO predicado da função: o planejador prova a implicação pela cláusula idêntica, e o
-- índice só guarda as linhas de avaliador e de rubrica. Nenhuma lista de ações fica fixa no código.
CREATE INDEX IF NOT EXISTS idx_audit_log_selection_evaluator_history
  ON public.admin_audit_log (created_at DESC)
  WHERE (action LIKE 'selection\_evaluator.%' OR action LIKE 'selection\_rubric.%');
