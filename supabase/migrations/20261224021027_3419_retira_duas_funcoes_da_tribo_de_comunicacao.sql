-- #3419: retira as duas funções da tribo de comunicação, sem uso e quebradas (decisão do GP, 23/12/2026).
-- admin_link_communication_boards chamava a outra numa assinatura que não existe e, com uma tribo informada, esbarrava no
-- gatilho de taxonomia. Corpos, com md5 igual ao vivo, em 20260682000000_p176_phase_b_drift_capture_2_touch_28fns.sql e
-- 20260426173951_phase_bpp_pacote_e_easy_convert_12_admin_fns_p60.sql.
-- Guard: tests/contracts/3419-funcoes-quebradas-retiradas.test.mjs.

DROP FUNCTION public.admin_link_communication_boards(integer);
DROP FUNCTION public.admin_ensure_communication_tribe(text, integer, text, text);

NOTIFY pgrst, 'reload schema';
