-- Jornadas fatia F2: os prazos da jornada de entrada em configuração (decisão do GP em 09/12, D5, opção a).
-- Entram na sla_policies, que o GP já edita em /admin/settings por update_sla_policy (gate manage_platform), sem
-- deploy. Valores iniciais da §3.2 da proposta da onboarding-jornada, revistos em 60 dias.
-- NENHUM consumidor é ligado aqui: os 7 esperam leitor (a função "etapa por pessoa" e a fila do time). A expiração
-- do pedido de tribo nasce igual ao '7 days' de request_tribe_assignment, que o guia e a ajuda prometem (2899 C);
-- ligá-la exige que esses textos leiam o mesmo valor, e isso vai junto com a fila do time.
-- Só escreve estas 7 linhas; nenhuma função muda.

INSERT INTO public.sla_policies (policy_key, value_interval, category, description, min_interval, max_interval)
VALUES
  ('onboarding_approved_no_account', interval '7 days', 'sla',
   'Etapa "aprovado sem conta": dias depois da aprovacao sem acesso criado. Decisao do GP 09/12/2026 (D5), revisao em 60 dias. Ainda sem leitor.',
   interval '1 days', interval '60 days'),
  ('onboarding_visitor_no_term', interval '21 days', 'sla',
   'Etapa "visitante sem Termo": dias como visitante sem o Termo assinado. Decisao do GP 09/12/2026 (D5), revisao em 60 dias. Ainda sem leitor.',
   interval '1 days', interval '90 days'),
  ('onboarding_term_no_tribe', interval '14 days', 'sla',
   'Etapa "com Termo, sem tribo": dias depois do Termo sem tribo. Decisao do GP 09/12/2026 (D5), revisao em 60 dias. Ainda sem leitor.',
   interval '1 days', interval '90 days'),
  ('onboarding_tribe_request_alert', interval '5 days', 'sla',
   'Pedido de tribo pendente: dia do alerta ao time. Decisao do GP 09/12/2026 (D5), revisao em 60 dias. Ainda sem leitor.',
   interval '1 days', interval '30 days'),
  ('onboarding_tribe_request_expiry', interval '7 days', 'sla',
   'Pedido de tribo pendente: dias ate expirar. Igual ao 7 days de request_tribe_assignment, que o guia e a ajuda prometem (guard 2899 C). Decisao do GP 09/12/2026 (D5), revisao em 60 dias. Ainda sem leitor.',
   interval '1 days', interval '30 days'),
  ('onboarding_no_first_meeting', interval '14 days', 'sla',
   'Etapa "em tribo, sem primeira reuniao": dias na tribo sem a primeira reuniao. Decisao do GP 09/12/2026 (D5), revisao em 60 dias. Ainda sem leitor.',
   interval '1 days', interval '90 days'),
  ('onboarding_engagement_ending_lead', interval '30 days', 'sla',
   'Vinculo de tribo vencendo: dias antes do fim do vinculo para entrar na fila. Decisao do GP 09/12/2026 (D5), revisao em 60 dias. Ainda sem leitor.',
   interval '1 days', interval '120 days');
