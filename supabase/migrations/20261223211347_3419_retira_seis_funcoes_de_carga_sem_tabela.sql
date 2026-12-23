-- #3419, parte 2: retira seis funções das cargas antigas (decisão do GP, 23/12/2026). Mesmo caso da ADR-0029.
-- Gravam em tabelas que não existem no banco: ingestion_batches, notion_import_staging, legacy_tribes,
-- legacy_tribe_board_links e legacy_member_links (to_regclass nulo nas cinco, medido em 23/12/2026).
-- Nenhuma tela, Edge Function, worker ou cron chama as seis; 0 dependências em pg_depend. Os quatro scripts manuais que as
-- chamavam saem na mesma PR. create_initiative cita admin_upsert_legacy_tribe só no texto de um erro, sem chamá-la.
-- Os corpos retirados, com md5 igual ao vivo, estão em 20260426173951_phase_bpp_pacote_e_easy_convert_12_admin_fns_p60.sql.
-- Guard: tests/contracts/3419-funcoes-quebradas-retiradas.test.mjs.

DROP FUNCTION public.admin_start_ingestion_batch(text, text, text);
DROP FUNCTION public.admin_finalize_ingestion_batch(uuid, text, jsonb);
DROP FUNCTION public.admin_map_notion_item_to_board(bigint, uuid, text, integer, boolean);
DROP FUNCTION public.admin_link_board_to_legacy_tribe(bigint, uuid, text, numeric, text, jsonb);
DROP FUNCTION public.admin_link_member_to_legacy_tribe(bigint, uuid, text, text, text, text, numeric, jsonb);
DROP FUNCTION public.admin_upsert_legacy_tribe(bigint, text, integer, text, text, text, integer, text, text, text, jsonb);

NOTIFY pgrst, 'reload schema';
