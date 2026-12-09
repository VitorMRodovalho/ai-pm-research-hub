-- Jornadas de onboarding, fatia A: retira update_onboarding_step.
--
-- Nenhuma tela, EF, script, worker ou cron chama esta função (medido em 09/12/2026: 0 menções em
-- pg_proc, 0 dependências, 0 chamadas no mcp_usage_log). Ela estava concedida a anon e
-- authenticated. O efeito que só ela tinha, a notificação selection_onboarding_complete, nunca foi
-- gravado (0 linhas), e a ativação do membro mora em approve_selection_application. A régua de
-- "concluída" é _onboarding_member_steps (fatia E1); quem marca etapa é a própria tela da jornada.
-- Guard: tests/contracts/jornadas-fatia-a-retirados.test.mjs.

DROP FUNCTION public.update_onboarding_step(uuid, text, text, text);

NOTIFY pgrst, 'reload schema';
