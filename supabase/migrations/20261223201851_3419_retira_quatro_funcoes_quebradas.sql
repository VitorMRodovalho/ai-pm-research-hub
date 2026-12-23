-- #3419, parte 2: retira quatro funções de escrita quebradas e sem superfície (decisão do GP, 23/12/2026).
-- Medido em 23/12/2026, em simulação revertida com um administrador:
--   trigger_backup respondia "Backup triggered" e só gravava uma linha de auditoria, sem nenhum backup;
--   as outras três sempre falhavam com "COALESCE types date and text cannot be matched".
-- Nenhuma tela, Edge Function, worker, script, cron ou função do banco chama as quatro; 0 dependências em pg_depend.
-- Consertar admin_deactivate_member criaria um desligamento sem registro (#3421): o caminho é admin_offboard_member.
-- Os corpos retirados, com md5 igual ao vivo, estão em:
--   trigger_backup           20260516050000_phase_b_batch17_trigger_backup_v4.sql
--   admin_deactivate_tribe   20260426172305_phase_bpp_easy_convert_5_admin_fns_p59.sql
--   admin_deactivate_member  20260426174923_phase_bpp_pacote_f_member_ops_3_admin_fns_p60.sql
--   admin_move_member_tribe  20260426174923_phase_bpp_pacote_f_member_ops_3_admin_fns_p60.sql
-- Guard: tests/contracts/3419-funcoes-quebradas-retiradas.test.mjs.

DROP FUNCTION public.trigger_backup();
DROP FUNCTION public.admin_deactivate_member(uuid, text);
DROP FUNCTION public.admin_move_member_tribe(uuid, integer, text);
DROP FUNCTION public.admin_deactivate_tribe(integer, text);

NOTIFY pgrst, 'reload schema';
