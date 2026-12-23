-- #2265, quarta parte: os prazos da seleção entram na central de alertas que já existe.
--
-- 1. _avaliacoes_pendentes(): a única definição de avaliação pendente (atribuição ativa, candidatura em andamento, parte
--    aberta, nota ainda não enviada). O lembrete e o alerta leem daqui; a nota enviada ou a candidatura encerrada os para.
-- 2. _lembrar_avaliacoes_cron(): um lembrete por avaliador e data de prazo, sem nome de candidato. Texto aprovado pelo
--    GP em 23/12/2026. Prazo novo libera um lembrete novo.
-- 3. _prazos_alertas(), Fonte F da varredura: avaliação vencida e importação do VEP parada, no resumo diário da gestão.
--    Prazo novo a vigiar = um ramo aqui e uma linha em sla_policies, sem cron novo.

INSERT INTO public.sla_policies (policy_key, value_interval, category, description, min_interval, max_interval)
VALUES
  ('selection_evaluation_reminder_lead', interval '2 days', 'sla',
   'Dias antes do prazo em que quem avalia recebe o lembrete único de avaliação pendente (#2265).', interval '1 day', interval '7 days'),
  ('vep_import_stale', interval '2 days', 'sla',
   'Tempo sem importação do VEP antes de a gestão ser avisada (#2265). A importação depende de exportação manual.', interval '1 day', interval '14 days')
ON CONFLICT (policy_key) DO NOTHING;

ALTER TABLE public.selection_evaluation_assignments ADD COLUMN IF NOT EXISTS reminded_for_due_at timestamptz;
COMMENT ON COLUMN public.selection_evaluation_assignments.reminded_for_due_at IS
  '#2265: o prazo para o qual o lembrete já saiu. Diferente de due_at = ainda não lembrado para o prazo vigente.';

CREATE OR REPLACE FUNCTION public._avaliacoes_pendentes()
RETURNS TABLE(assignment_id uuid, application_id uuid, vaga text, part text, evaluator_member_id uuid, due_at timestamptz, reminded_for_due_at timestamptz)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT s.id, s.application_id, sa.vep_opportunity_id, s.part, s.evaluator_member_id, s.due_at, s.reminded_for_due_at
    FROM public.selection_evaluation_assignments s
    JOIN public.selection_applications sa ON sa.id = s.application_id
   WHERE s.withdrawn_at IS NULL
     AND s.due_at IS NOT NULL
     AND sa.status NOT IN ('approved', 'rejected', 'converted', 'withdrawn', 'cancelled')
     AND (s.part <> 'fit' OR public._fit_aberto(s.application_id))
     AND NOT EXISTS (SELECT 1 FROM public.selection_evaluations e
                      WHERE e.application_id = s.application_id AND e.evaluator_id = s.evaluator_member_id
                        AND e.evaluation_type = s.part AND e.submitted_at IS NOT NULL);
$function$;

CREATE OR REPLACE FUNCTION public._prazos_alertas()
RETURNS TABLE(kind text, key text, severity text, title text, detail jsonb)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $function$
  -- Uma linha por vaga e parte, não por candidatura: a gestão age sobre a vaga.
  SELECT 'avaliacao_vencida'::text, COALESCE(p.vaga, '?') || '|' || p.part, 'warning'::text,
         format('Avaliação vencida: vaga %s, parte %s, %s candidatura(s), prazo mais antigo %s',
                COALESCE(p.vaga, '?'), CASE p.part WHEN 'objective' THEN 'objetiva' ELSE p.part END,
                count(DISTINCT p.application_id), to_char(min(p.due_at) AT TIME ZONE 'America/Sao_Paulo', 'DD/MM')),
         jsonb_build_object('vaga', p.vaga, 'parte', p.part, 'atribuicoes', jsonb_agg(p.assignment_id), 'desde', min(p.due_at))
    FROM public._avaliacoes_pendentes() p
   WHERE p.due_at < now()
   GROUP BY p.vaga, p.part
  UNION ALL
  SELECT 'vep_import_parado'::text, 'vep'::text, 'warning'::text,
         format('Importação do VEP parada: última em %s. Candidatura nova não entra até a próxima exportação.',
                COALESCE(to_char(v.ultima AT TIME ZONE 'America/Sao_Paulo', 'DD/MM HH24:MI'), 'nunca')),
         jsonb_build_object('ultima', v.ultima)
    FROM (SELECT max(sa.vep_last_seen_at) AS ultima FROM public.selection_applications sa) v
   WHERE EXISTS (SELECT 1 FROM public.selection_cycles c WHERE c.status = 'open')
     AND COALESCE(v.ultima, '-infinity'::timestamptz)
         < now() - (SELECT s.value_interval FROM public.sla_policies s WHERE s.policy_key = 'vep_import_stale');
$function$;

CREATE OR REPLACE FUNCTION public._lembrar_avaliacoes_cron()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_lead interval;
  v_g record;
  v_lembretes int := 0;
  v_erros int := 0;
BEGIN
  SELECT value_interval INTO v_lead FROM public.sla_policies WHERE policy_key = 'selection_evaluation_reminder_lead';
  IF v_lead IS NULL THEN
    RAISE EXCEPTION 'sla_policies.selection_evaluation_reminder_lead ausente: o lembrete não tem antecedência';
  END IF;

  FOR v_g IN
    SELECT p.evaluator_member_id AS member_id, m.name, (p.due_at AT TIME ZONE 'America/Sao_Paulo')::date AS dia,
           count(*) AS n, array_agg(p.assignment_id) AS ids
      FROM public._avaliacoes_pendentes() p
      JOIN public.members m ON m.id = p.evaluator_member_id AND m.is_active
     WHERE p.due_at > now()
       AND (p.due_at AT TIME ZONE 'America/Sao_Paulo')::date <= ((now() + v_lead) AT TIME ZONE 'America/Sao_Paulo')::date
       AND p.reminded_for_due_at IS DISTINCT FROM p.due_at
     GROUP BY 1, 2, 3
  LOOP
    BEGIN
      PERFORM public.create_notification(
        v_g.member_id, 'selection_evaluation_reminder',
        'Suas avaliações vencem em ' || to_char(v_g.dia, 'DD/MM'),
        'Olá, ' || split_part(btrim(v_g.name), ' ', 1) || '! Você tem ' || v_g.n
          || CASE WHEN v_g.n = 1 THEN ' avaliação' ELSE ' avaliações' END || ' de candidatura com prazo até '
          || to_char(v_g.dia, 'DD/MM') || '. Para concluir, abra Minhas avaliações na plataforma. '
          || 'Se não conseguir no prazo, avise a gestão para redistribuirmos.',
        '/minhas-avaliacoes', 'selection_evaluation_assignment', v_g.ids[1]);
      UPDATE public.selection_evaluation_assignments SET reminded_for_due_at = due_at WHERE id = ANY(v_g.ids);
      v_lembretes := v_lembretes + 1;
    EXCEPTION WHEN OTHERS THEN
      v_erros := v_erros + 1;
      RAISE WARNING '_lembrar_avaliacoes_cron: lembrete não gravado: %', SQLERRM;
    END;
  END LOOP;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (NULL, 'selection.evaluation_reminder_cron_run', 'system', NULL,
          jsonb_build_object('reminder_count', v_lembretes, 'error_count', v_erros),
          jsonb_build_object('issue', 2265));

  RETURN jsonb_build_object('success', true, 'reminder_count', v_lembretes, 'error_count', v_erros);
END;
$function$;

REVOKE ALL ON FUNCTION public._avaliacoes_pendentes() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._prazos_alertas() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._lembrar_avaliacoes_cron() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._avaliacoes_pendentes() TO service_role;
GRANT EXECUTE ON FUNCTION public._prazos_alertas() TO service_role;
GRANT EXECUTE ON FUNCTION public._lembrar_avaliacoes_cron() TO service_role;

CREATE OR REPLACE FUNCTION public._delivery_mode_for(p_type text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
  SELECT CASE p_type
    -- PR-2 (email audit): the per-signing leadership alert is now in-app only; the daily
    -- digest (volunteer_term_signed_digest) carries the single aggregated email.
    WHEN 'volunteer_agreement_signed'    THEN 'suppress'
    WHEN 'volunteer_term_signed_digest'  THEN 'transactional_immediate'
    WHEN 'ip_ratification_gate_pending'  THEN 'transactional_immediate'
    WHEN 'system_alert'                  THEN 'transactional_immediate'
    -- #1169: ready is redundant with issued at the email layer (issued carries the single email);
    -- kept in-app only. Every ready-cert already fired an issued email (0 ready-without-issued/60d).
    WHEN 'certificate_ready'             THEN 'suppress'
    WHEN 'certificate_issued'            THEN 'transactional_immediate'
    WHEN 'member_offboarded'             THEN 'transactional_immediate'
    WHEN 'ip_ratification_gate_advanced'    THEN 'transactional_immediate'
    WHEN 'ip_ratification_chain_approved'   THEN 'transactional_immediate'
    WHEN 'ip_ratification_awaiting_members' THEN 'transactional_immediate'
    WHEN 'webinar_status_confirmed'      THEN 'transactional_immediate'
    WHEN 'webinar_status_completed'      THEN 'transactional_immediate'
    WHEN 'webinar_status_cancelled'      THEN 'transactional_immediate'
    WHEN 'weekly_card_digest_member'     THEN 'transactional_immediate'
    WHEN 'governance_cr_new'             THEN 'transactional_immediate'
    WHEN 'governance_cr_vote'            THEN 'transactional_immediate'
    WHEN 'governance_cr_approved'        THEN 'transactional_immediate'
    WHEN 'sponsor_finance_entry_logged'  THEN 'transactional_immediate'
    WHEN 'governance_manual_proposed'    THEN 'transactional_immediate'
    WHEN 'engagement_renewal_d7_urgent'  THEN 'transactional_immediate'
    -- p153 OPP-153.1: project_charter (TAP) notifications
    WHEN 'project_charter_invite'        THEN 'transactional_immediate'
    WHEN 'project_charter_approved'      THEN 'transactional_immediate'
    -- p159 S#1 T1 (2026-05-14): selection_termo_due é o "email principal" pós-VEP-Active
    WHEN 'selection_termo_due'           THEN 'transactional_immediate'
    -- #2325 (2026-09-16): o LEMBRETE de que o termo segue aberto. Tipo proprio, separado de
    -- `selection_termo_due` (que anuncia a ABERTURA, no aceite do VEP, e e alvo de replay).
    -- Nasceu porque a cobranca saia como `system`, que o catalogo manda suprimir: 26 avisos a
    -- 16 pessoas que nunca deixaram a plataforma. Catalogado de proposito em vez de cair no
    -- ELSE: o ELSE e `digest_weekly`, que carimba como entregue o que nao renderiza (#2286).
    WHEN 'volunteer_term_pending'        THEN 'transactional_immediate'
    -- p228 #260 W2 Leaf 1 (2026-05-23): Selection funnel Policy Matrix
    WHEN 'selection_approved'            THEN 'transactional_immediate'
    WHEN 'selection_interview_scheduled' THEN 'transactional_immediate'
    WHEN 'peer_review_requested'         THEN 'transactional_immediate'
    WHEN 'selection_evaluation_complete' THEN 'suppress'
    WHEN 'selection_interview_noshow'    THEN 'digest_weekly'
    -- p228 #260 W2 Leaf 2 (2026-05-23): admin reminder for overdue interviews
    WHEN 'selection_interview_overdue'   THEN 'digest_weekly'
    -- p228 #260 W2 Leaf 4 (2026-05-23): candidate invite to book interview after
    -- objective evaluations cleared + research_score >= cycle cutoff.
    WHEN 'selection_cutoff_approved'     THEN 'transactional_immediate'
    -- (end p228)
    -- #2013 (2026-08-26): o teto de lembretes de reagendamento foi atingido e o caso vira
    -- trabalho de gente. Imediato de proposito: e o unico aviso, e o digest semanal so
    -- entrega a quem tem OUTRO conteudo na semana (#2010).
    WHEN 'selection_reschedule_escalated' THEN 'transactional_immediate'
    -- #186 (2026-06-05): curation committee broadcast when an item enters curation_pending
    WHEN 'curation_item_submitted'       THEN 'transactional_immediate'
    WHEN 'engagement_renewal_d30'        THEN 'digest_weekly'
    WHEN 'engagement_renewal_d60_gp_aggregate' THEN 'digest_weekly'
    -- #625 F3 (2026-06-11): radar de renovação de filiação
    WHEN 'affiliation_renewal_d7_urgent'  THEN 'transactional_immediate'
    WHEN 'affiliation_renewal_d30'        THEN 'digest_weekly'
    WHEN 'affiliation_verification_stale' THEN 'digest_weekly'
    -- #1855 (2026-08-18): faixa de filiacao ja VENCIDA. Catalogado de proposito, e nao deixado
    -- cair no ELSE, pelo mesmo motivo registrado no bloco 5b da #625: o ELSE e um default de
    -- conveniencia e um dia muda. digest_weekly porque o PM decidiu 'so lembrete, mesmo tom'.
    WHEN 'affiliation_renewal_expired'    THEN 'digest_weekly'
    -- #2152 (2026-09-03): a verificacao ficou atras do VEP. Vai para a diretoria, nao para o
    -- membro, e no mesmo modo da faixa irma de verificacao obsoleta: e trabalho de fila, nao
    -- urgencia. Catalogado em vez de cair no ELSE, pelo motivo registrado acima.
    WHEN 'affiliation_vep_divergence'     THEN 'digest_weekly'
    -- #1224 PR2 (2026-07-09): one-time onboarding nudge when the PMI enrichment cannot resolve
    -- an entry chapter (profile_private / no_fetch / not_affiliated / ambiguous-no-choice).
    WHEN 'entry_chapter_action_needed'    THEN 'transactional_immediate'
    -- #740 Wave 3c-i (B8): agreement rejected / reissued: member must re-sign, deliver immediately
    WHEN 'volunteer_agreement_rejected'  THEN 'transactional_immediate'
    WHEN 'volunteer_agreement_reissued'  THEN 'transactional_immediate'
    WHEN 'attendance_detractor'          THEN 'suppress'
    WHEN 'info'                          THEN 'suppress'
    WHEN 'system'                        THEN 'suppress'
    -- #2285 (2026-09-14): o detector de contas nao ligadas passou a ter cron. Catalogado de
    -- proposito, e nao deixado cair no ELSE, pelo mesmo motivo registrado acima para #625,
    -- #1855 e #2152. Aqui o ELSE e pior que um default inconveniente: digest_weekly monta as
    -- secoes por lista branca de tipos e carimba como entregue o que nao renderizou (#2286).
    -- #2580 C1 (2026-10-08): no sino na hora; o e-mail sai no resumo diario da gestao. `suppress` e nao
    -- digest_weekly: o resumo semanal so le digest_weekly, entao nao ha carimbo sem renderizar (#2286).
    WHEN 'unlinked_accounts_detected'     THEN 'suppress'
    -- #2580 C: o resumo diario da gestao e um e-mail proprio.
    WHEN 'management_daily_digest'        THEN 'transactional_immediate'
    -- #2444 (2026-09-24): rodizio de pareceristas da curadoria. Imediato de proposito: a
    -- designacao e o lembrete sao o que da dono ao parecer; o digest semanal chegaria depois do
    -- prazo de 7 dias. O vencido vai para quem gere a plataforma, tambem imediato: e decisao.
    WHEN 'curation_review_assigned'       THEN 'transactional_immediate'
    WHEN 'curation_review_overdue'        THEN 'transactional_immediate'
    -- #2496 (2026-09-27): aviso a tribo (participantes do card e lideranca da iniciativa) de que o
    -- item entrou em curadoria. Imediato de proposito: caia em card_moved (digest_weekly), com o
    -- codigo cru do status e link generico, e nenhuma das 3 pessoas da tribo recebeu e-mail.
    WHEN 'curation_submitted_to_tribe'    THEN 'transactional_immediate'
    -- #2621 (2026-10-09): a DECISAO da curadoria volta para a mesma audiencia do aviso de entrada
    -- (participantes do card e lideranca ativa da iniciativa). Imediatos de proposito: devolucao e
    -- rejeicao nao avisavam ninguem, e o primeiro parecer real da plataforma passou mudo; no ELSE
    -- (digest_weekly) o pedido de ajuste chegaria dias depois, com o prazo do autor correndo.
    WHEN 'curation_decision_returned'     THEN 'transactional_immediate'
    WHEN 'curation_decision_rejected'     THEN 'transactional_immediate'
    WHEN 'curation_decision_approved'     THEN 'transactional_immediate'
    -- #2495 (2026-09-27): piloto do wiki vivo (ADR-0129, emenda 2). Imediatos de proposito: a
    -- lideranca publica na hora e o comite audita em 14 dias; um aviso que chegasse no digest
    -- semanal comeria metade do prazo. O vencido vai para quem gere a plataforma.
    WHEN 'wiki_review_requested'          THEN 'transactional_immediate'
    WHEN 'wiki_page_decision'             THEN 'transactional_immediate'
    WHEN 'wiki_audit_requested'           THEN 'transactional_immediate'
    WHEN 'wiki_audit_overdue'             THEN 'transactional_immediate'
    -- #2495 fase B2 (2026-09-29): "Sugerir melhoria". Imediatos pelo mesmo motivo dos avisos do wiki
    -- acima: a sugestao vai a quem decide sobre a pagina, e a resposta volta a quem sugeriu; um aviso
    -- no digest semanal chegaria depois de a pessoa ter esquecido o que sugeriu.
    WHEN 'wiki_suggestion_received'       THEN 'transactional_immediate'
    WHEN 'wiki_suggestion_decision'       THEN 'transactional_immediate'
    -- #2444 (2026-09-24): a revisao do lider e a devolucao ao autor. Imediatos de proposito: caiam no
    -- ELSE (digest_weekly) e, medido, leader_review_requested nunca gerou uma linha sequer; sem aviso,
    -- 16 cards ficaram parados em leader_review desde maio.
    WHEN 'leader_review_requested'        THEN 'transactional_immediate'
    WHEN 'leader_review_returned'         THEN 'transactional_immediate'
    -- #2454 (2026-09-24): falha de acesso ao Drive. Imediatos: a pessoa esta sem acesso a pasta da
    -- iniciativa agora (e nao sabia: 3 casos medidos), e a falha da conta de servico e acao do
    -- administrador do Workspace.
    WHEN 'drive_access_action_needed'     THEN 'transactional_immediate'
    WHEN 'drive_access_admin_needed'      THEN 'transactional_immediate'
    -- #3147 (22/11/2026): o acesso à pasta da iniciativa vai sair (7 dias, ou o próprio ciclo em iniciativa
    -- confidencial). Imediato: a pessoa tem o prazo para dizer que continua, e no ELSE (digest_weekly) o e-mail
    -- chegaria no fim do prazo.
    WHEN 'drive_access_revocation_scheduled' THEN 'transactional_immediate'
    -- Varredura de dado pessoal no tracker publico (10/10/2026). Imediato de proposito: o dado segue publico
    -- enquanto ninguem age, e no ELSE (digest_weekly) o e-mail chegaria em ate sete dias.
    WHEN 'tracker_pii_found'              THEN 'transactional_immediate'
    -- #2593 (C2, decisão do GP 11/10/2026): o dono do bloco da Agenda Viva sabe pelo sino, não por e-mail, quando
    -- a coordenação confirma ou cancela o bloco dele. Catalogados para não cair no ELSE (digest_weekly), que
    -- mandaria um resumo semanal de algo que só serve na hora.
    WHEN 'agenda_block_confirmed'         THEN 'suppress'
    WHEN 'agenda_block_cancelled'         THEN 'suppress'
    -- #2593 (C3b, 16/10/2026): convidado externo de reunião próxima que ainda não recebeu o convite (sem e-mail,
    -- bloco reservado ou convite não entregue). No sino do dono e da coordenação; o cron repete a cada 2 dias
    -- enquanto durar. Catalogado para não cair no ELSE (digest_weekly), que chegaria depois da reunião.
    WHEN 'agenda_guest_attention'         THEN 'suppress'
    -- #2701 (16/10/2026): certificado revogado; o membro sabe pelo sino, com o motivo. Decisão do GP: sem e-mail.
    WHEN 'certificate_revoked'            THEN 'suppress'
    -- #2782 (24/10/2026): pedido de capítulo ou de organização pelo formulário da home, para quem gere a plataforma
    -- (manage_platform). Imediato de propósito: a home promete resposta em até 5 dias úteis, e no ELSE (digest_weekly)
    -- o aviso chegaria no sábado. O aviso não leva nome, e-mail, telefone nem a mensagem de quem pediu.
    WHEN 'partner_lead_received'          THEN 'transactional_immediate'
    -- #2393 fatia 3 (02/11/2026): candidaturas novas na vaga do líder. No sino na hora e no resumo de sábado,
    -- sem e-mail imediato: o líder age em dias (ADR-0134 §8), e o 1º lote de uma vaga não vira rajada.
    -- Explícito, e não deixado no ELSE, para o modo não mudar se o ELSE mudar. Sem nome de candidato.
    WHEN 'selection_opening_new_applications' THEN 'digest_weekly'
    WHEN 'selection_evaluator_assigned'       THEN 'transactional_immediate'  -- #2393 M2
    WHEN 'selection_pilot_divergence'         THEN 'transactional_immediate'  -- #2393, emenda de 06/11/2026 à ADR-0134 §4
    WHEN 'selection_relationship_declared'    THEN 'transactional_immediate'  -- #3352: atribuição retirada, outro avaliador
    -- Onboarding, onda 0, PR-2 (#2891, 03/11/2026): os avisos do pedido de tribo e o de boas-vindas ao vinculo
    -- gravavam 'transactional_immediate' literal no proprio INSERT e caiam no ELSE (digest_weekly) para quem perguntasse
    -- ao catalogo. Catalogados com o modo que ja usam. tribe_request_expired e novo (#2888): quem pediu sabe na hora que
    -- o pedido passou do prazo e que isso nao e uma recusa.
    WHEN 'tribe_request'                  THEN 'transactional_immediate'
    WHEN 'tribe_request_reviewed'         THEN 'transactional_immediate'
    WHEN 'tribe_request_nudge'            THEN 'transactional_immediate'
    WHEN 'tribe_request_expired_gp'       THEN 'transactional_immediate'
    WHEN 'tribe_request_expired'          THEN 'transactional_immediate'
    WHEN 'engagement_welcome'             THEN 'transactional_immediate'
    -- Onda 0 PR-5 (#2890, 03/11/2026): a resposta ao convite de retorno, para quem gere a plataforma. O INSERT nao
    -- declarava o modo e caia no default da coluna (digest_weekly), que o resumo semanal renderiza no balde
    -- other_notifications (#2286). Catalogados com o mesmo modo, para nao depender do default nem do ELSE.
    WHEN 're_engagement_accepted'         THEN 'digest_weekly'
    WHEN 're_engagement_declined'         THEN 'digest_weekly'
    -- #3218 (29/11/2026): certificados de evento aguardando a contra-assinatura da pessoa indicada na emissao.
    -- Imediato: sem o ato dela a imagem da assinatura nao sai, e o envio aos participantes espera por isso.
    WHEN 'event_certificate_countersign_pending' THEN 'transactional_immediate'
    -- #3371 fase 3 (17/12/2026): o vídeo do candidato está pronto para avaliar (só depois do corte confirmado), e o
    -- alerta à gestão quando ele passa do prazo de avaliação. Imediatos: o prazo do processo corre.
    WHEN 'selection_video_ready'          THEN 'transactional_immediate'
    WHEN 'selection_video_review_overdue' THEN 'transactional_immediate'
    -- #2265 (23/12/2026): lembrete único a quem avalia, dias antes do prazo. Imediato: no resumo semanal chegaria
    -- depois do prazo.
    WHEN 'selection_evaluation_reminder'  THEN 'transactional_immediate'
    ELSE 'digest_weekly'
  END;
$function$;

CREATE OR REPLACE FUNCTION public._alert_sweep_cron(p_deliver_email boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_now         timestamptz := now();
  v_t0          timestamptz := clock_timestamp();   -- #1649: relógio de parede, não o da transação
  v_novo        int := 0;
  v_resolvidos  int := 0;
  v_abertos     int := 0;
  v_emails      int := 0;
  v_rec         record;
  v_w           record;
  v_gp          record;
  v_efeito      numeric;
  v_erros       numeric;
  v_silenciosas int;
  v_ultima_run  timestamptz;
  v_tem_critico boolean := false;
  v_txt         text := '';
  v_html        text := '';
  v_send        jsonb;
  v_duracao_ms  int;
  -- #1649 — pré-filtro por faixa de runid + guarda
  v_runid_corte   bigint;
  v_faixa_inicio  timestamptz;
  v_faixa_cobre   boolean := false;
  v_sql           text;
BEGIN
  CREATE TEMP TABLE IF NOT EXISTS _alert_seen (kind text, key text) ON COMMIT DROP;
  -- O `WHERE true` não é decorativo: o papel `service_role` roda com `safeupdate`, que RECUSA
  -- DELETE sem WHERE. Sem ele a varredura funciona pelo pg_cron (que roda como `postgres`) e
  -- falha por PostgREST — a assimetria que o teste de contrato pegou.
  DELETE FROM _alert_seen WHERE true;

  -- #1649 — corte da faixa e GUARDA. Custo medido: 0,289 ms, 9 buffers.
  -- A guarda pergunta "a faixa começa ANTES do início da janela?". Se não começar, o pré-filtro
  -- excluiria falhas reais, então ele é desligado (v_faixa_cobre = false) e a varredura corre
  -- completa, mais lenta e correta, com a degradação registrada.
  SELECT max(runid) - 20000 INTO v_runid_corte FROM cron.job_run_details;

  IF v_runid_corte IS NOT NULL THEN
    SELECT d.start_time INTO v_faixa_inicio
    FROM cron.job_run_details d
    WHERE d.runid > v_runid_corte
    ORDER BY d.runid
    LIMIT 1;

    v_faixa_cobre := (v_faixa_inicio IS NOT NULL
                      AND v_faixa_inicio <= v_now - interval '48 hours');
  END IF;

  IF NOT v_faixa_cobre THEN
    RAISE WARNING '_alert_sweep_cron: faixa de runid nao cobre 48h (inicio=%); varrendo tabela inteira. Aumentar a constante em #1649.', v_faixa_inicio;
  END IF;

  -- Fonte A — falhas registradas de cron. Agrupa por (job, dia): as 71 falhas medidas foram 3
  -- tempestades de `job startup timeout`, e alertar por execução daria 71 linhas para 3 fatos.
  -- A janela é de 48h de propósito. Um cron falhando AGORA é acionável; uma tempestade de infra
  -- que se resolveu sozinha há seis dias é arqueologia, e entregá-la no primeiro disparo
  -- ensinaria o GP a arquivar o canal sem ler. A prova de que a entrega funciona vem do teste
  -- por MUTAÇÃO, que é o que o aceite pede — não de um lote histórico.
  --
  -- ⚠️ O filtro é POSITIVO (`= 'failed'`), e isso não é estilo. `<> 'succeeded'` também casa o
  -- estado EM VOO: enquanto a própria varredura roda, a linha dela em `cron.job_run_details` está
  -- `running`, e o filtro negativo a lia como falha — a varredura acusava a si mesma, e mandou
  -- e-mail sobre isso em 2026-08-06 02:07 UTC. "Não teve sucesso" e "falhou" são conjuntos
  -- diferentes quando o em-progresso divide a mesma coluna.
  v_sql := format(
    'SELECT j.jobname, d.start_time::date AS dia, count(*) AS n, '
    || 'max(d.start_time) AS ultima, '
    || 'left(coalesce(max(d.return_message), %L), 200) AS msg '
    || 'FROM cron.job_run_details d '
    || 'JOIN cron.job j ON j.jobid = d.jobid '
    || 'WHERE %s d.status = %L AND d.start_time > %L::timestamptz - interval ''48 hours'' '
    || 'GROUP BY 1, 2',
    '',
    CASE WHEN v_faixa_cobre THEN format('d.runid > %s AND ', v_runid_corte) ELSE '' END,
    'failed',
    v_now
  );

  FOR v_rec IN EXECUTE v_sql
  LOOP
    INSERT INTO _alert_seen VALUES ('cron_run_failed', v_rec.jobname || '|' || v_rec.dia);
    IF public._alert_upsert(
         'cron_run_failed',
         v_rec.jobname || '|' || v_rec.dia,
         'warning',
         format('Cron %s falhou %s vez(es) em %s', v_rec.jobname, v_rec.n, v_rec.dia),
         jsonb_build_object('job', v_rec.jobname, 'dia', v_rec.dia, 'falhas', v_rec.n,
                            'ultima', v_rec.ultima, 'mensagem', v_rec.msg)
       ) THEN
      v_novo := v_novo + 1;
    END IF;
  END LOOP;

  -- Fonte B — anomalia REAL. Gate por severity, e não por `fixed_at IS NULL`. Ver o cabeçalho:
  -- a tabela tem 151 linhas abertas e todas são `info` administrativo.
  FOR v_rec IN
    SELECT id, anomaly_type, severity, description, detected_at
    FROM public.data_anomaly_log
    WHERE fixed_at IS NULL
      AND severity IN ('warning', 'critical')
  LOOP
    INSERT INTO _alert_seen VALUES ('data_anomaly_open', v_rec.id::text);
    IF public._alert_upsert(
         'data_anomaly_open',
         v_rec.id::text,
         v_rec.severity,
         format('Anomalia %s: %s', v_rec.anomaly_type, left(coalesce(v_rec.description, ''), 160)),
         jsonb_build_object('anomaly_id', v_rec.id, 'tipo', v_rec.anomaly_type,
                            'severity', v_rec.severity, 'detectada_em', v_rec.detected_at)
       ) THEN
      v_novo := v_novo + 1;
    END IF;
  END LOOP;

  -- Fonte C — vitalidade
  FOR v_w IN SELECT * FROM public.cron_vitality_watch WHERE enabled LOOP
    SELECT max(created_at) INTO v_ultima_run
    FROM public.admin_audit_log WHERE action = v_w.effect_action;

    -- (C1) não rodou. Cobre cron desabilitado, renomeado ou que nunca chegou a existir.
    --
    -- ⚠️ A carência é obrigatória, não cosmética: uma vigília recém-registrada NÃO PODE ter
    -- histórico, e sem a carência a primeira varredura acusaria a si mesma de estar parada — um
    -- `critical` falso que fura o teto de e-mail e estreia o canal com um alerta errado. É a
    -- forma "valor ausente tratado como valor medido".
    IF v_ultima_run IS NULL AND v_w.created_at >= v_now - v_w.expected_max_gap THEN
      CONTINUE;
    END IF;

    IF v_ultima_run IS NULL OR (v_now - v_ultima_run) > v_w.expected_max_gap THEN
      INSERT INTO _alert_seen VALUES ('cron_not_running', v_w.job_name);
      IF public._alert_upsert(
           'cron_not_running', v_w.job_name, 'critical',
           format('Cron %s não registra execução desde %s',
                  v_w.job_name, coalesce(v_ultima_run::text, 'NUNCA')),
           jsonb_build_object('job', v_w.job_name, 'ultima_execucao', v_ultima_run,
                              'gap_tolerado', v_w.expected_max_gap::text,
                              'acao_auditada', v_w.effect_action)
         ) THEN
        v_novo := v_novo + 1;
      END IF;
      CONTINUE;
    END IF;

    -- (C2) sonda ausente. Uma chave que não existe no payload NÃO pode dividir balde com
    -- "efeito zero": falha de sonda e violação são fatos diferentes (#1532).
    SELECT count(*) FILTER (WHERE (changes ->> v_w.effect_key) IS NULL)
      INTO v_silenciosas
    FROM ( SELECT changes FROM public.admin_audit_log
            WHERE action = v_w.effect_action
            ORDER BY created_at DESC LIMIT v_w.max_silent_runs ) r;

    IF v_silenciosas > 0 THEN
      INSERT INTO _alert_seen VALUES ('vitality_probe_missing', v_w.job_name);
      IF public._alert_upsert(
           'vitality_probe_missing', v_w.job_name, 'warning',
           format('Sonda de vitalidade quebrada: %s não traz a chave "%s"',
                  v_w.effect_action, v_w.effect_key),
           jsonb_build_object('job', v_w.job_name, 'acao', v_w.effect_action,
                              'chave_ausente', v_w.effect_key, 'execucoes_sem_a_chave', v_silenciosas)
         ) THEN
        v_novo := v_novo + 1;
      END IF;
      CONTINUE;
    END IF;

    SELECT coalesce(sum((changes ->> v_w.effect_key)::numeric), 0),
           CASE WHEN v_w.error_key IS NULL THEN 0
                ELSE coalesce(sum(coalesce((changes ->> v_w.error_key)::numeric, 0)), 0) END
      INTO v_efeito, v_erros
    FROM ( SELECT changes FROM public.admin_audit_log
            WHERE action = v_w.effect_action
            ORDER BY created_at DESC LIMIT v_w.max_silent_runs ) r;

    -- (C3) efeito ZERO com ERRO. É a assinatura exata dos 6 dias do #1598: o cron roda, marca
    -- verde, não resgata ninguém, e engole a causa.
    IF v_efeito = 0 AND v_erros > 0 THEN
      INSERT INTO _alert_seen VALUES ('cron_effect_zero_with_errors', v_w.job_name);
      IF public._alert_upsert(
           'cron_effect_zero_with_errors', v_w.job_name, 'critical',
           format('Cron %s roda VERDE e não produz efeito: %s em %s execuções, com %s erro(s)',
                  v_w.job_name, v_w.effect_key, v_w.max_silent_runs, v_erros),
           jsonb_build_object('job', v_w.job_name, 'efeito', v_efeito, 'erros', v_erros,
                              'janela_execucoes', v_w.max_silent_runs,
                              'acao_auditada', v_w.effect_action)
         ) THEN
        v_novo := v_novo + 1;
      END IF;

    -- (C4) silêncio PURO. Ambíguo por natureza — só alerta se o cron declarar que é anormal.
    ELSIF v_efeito = 0 AND v_w.alert_on_pure_silence THEN
      INSERT INTO _alert_seen VALUES ('cron_silent', v_w.job_name);
      IF public._alert_upsert(
           'cron_silent', v_w.job_name, 'warning',
           format('Cron %s sem efeito em %s execuções seguidas', v_w.job_name, v_w.max_silent_runs),
           jsonb_build_object('job', v_w.job_name, 'efeito', v_efeito,
                              'janela_execucoes', v_w.max_silent_runs)
         ) THEN
        v_novo := v_novo + 1;
      END IF;
    END IF;
  END LOOP;

  -- Fonte D — IA da seleção (#3123): triagem e análise falhando, parada, esgotada ou pausa esquecida.
  -- A regra mora em _ia_selecao_alertas(), que o teste exerce sem disparar notificação.
  FOR v_rec IN SELECT * FROM public._ia_selecao_alertas() LOOP
    INSERT INTO _alert_seen VALUES (v_rec.kind, v_rec.key);
    IF public._alert_upsert(v_rec.kind, v_rec.key, v_rec.severity, v_rec.title, v_rec.detail) THEN
      v_novo := v_novo + 1;
    END IF;
  END LOOP;

  -- Fonte E — envio de vídeo do portal iniciado e não concluído (#3342). A regra mora em
  -- _video_envio_alertas(), que o teste exerce sem disparar notificação.
  FOR v_rec IN SELECT * FROM public._video_envio_alertas() LOOP
    INSERT INTO _alert_seen VALUES (v_rec.kind, v_rec.key);
    IF public._alert_upsert(v_rec.kind, v_rec.key, v_rec.severity, v_rec.title, v_rec.detail) THEN
      v_novo := v_novo + 1;
    END IF;
  END LOOP;

  -- Fonte F — prazos da seleção (#2265): avaliação vencida e importação do VEP parada. A regra mora em
  -- _prazos_alertas(), que o teste exerce sem disparar notificação.
  FOR v_rec IN SELECT * FROM public._prazos_alertas() LOOP
    INSERT INTO _alert_seen VALUES (v_rec.kind, v_rec.key);
    IF public._alert_upsert(v_rec.kind, v_rec.key, v_rec.severity, v_rec.title, v_rec.detail) THEN
      v_novo := v_novo + 1;
    END IF;
  END LOOP;

  -- Resolução: o que estava aberto e não foi revisto nesta varredura deixou de valer.
  WITH fechados AS (
    UPDATE public.alert_deliveries a
       SET resolved_at = v_now
     WHERE a.resolved_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM _alert_seen s WHERE s.kind = a.alert_kind AND s.key = a.alert_key)
    RETURNING 1
  )
  SELECT count(*) INTO v_resolvidos FROM fechados;

  SELECT count(*) INTO v_abertos FROM public.alert_deliveries WHERE resolved_at IS NULL;

  -- Entrega 1: notificação in-app (sem cota, sempre que há alerta novo).
  IF EXISTS (SELECT 1 FROM public.alert_deliveries WHERE resolved_at IS NULL AND notified_at IS NULL) THEN
    FOR v_gp IN
      SELECT m.id, m.email, m.name FROM public.members m
      WHERE m.is_active AND public.can_by_member(m.id, 'manage_platform')
    LOOP
      FOR v_rec IN
        SELECT title, severity FROM public.alert_deliveries
        WHERE resolved_at IS NULL AND notified_at IS NULL ORDER BY severity, first_seen_at
      LOOP
        -- overload de 7 argumentos (recipient, type, title, body, link, source_type, source_id).
        -- Explícito porque `create_notification` tem TRÊS overloads e a ambiguidade já derrubou
        -- uma RPC antes.
        PERFORM public.create_notification(
          v_gp.id,
          'platform_alert',
          CASE WHEN v_rec.severity = 'critical' THEN '[CRÍTICO] ' ELSE '[ALERTA] ' END || v_rec.title,
          'Detectado pela varredura de alertas da plataforma (#1621).',
          '/admin',
          'system',
          NULL::uuid
        );
      END LOOP;
    END LOOP;

    UPDATE public.alert_deliveries SET notified_at = v_now
     WHERE resolved_at IS NULL AND notified_at IS NULL;
  END IF;

  -- Entrega 2: e-mail na hora SO quando ha alerta `critical` (#2580 C2). O resto sai no resumo
  -- diario da gestao das 08h de Brasilia (_management_daily_digest_cron), que carimba emailed_at.
  SELECT bool_or(severity = 'critical') INTO v_tem_critico
    FROM public.alert_deliveries WHERE resolved_at IS NULL AND emailed_at IS NULL;

  IF p_deliver_email
     AND EXISTS (SELECT 1 FROM public.alert_deliveries WHERE resolved_at IS NULL AND emailed_at IS NULL)
     AND coalesce(v_tem_critico, false)
  THEN
    FOR v_rec IN
      SELECT severity, title, detail FROM public.alert_deliveries
      WHERE resolved_at IS NULL AND emailed_at IS NULL
      ORDER BY (severity = 'critical') DESC, first_seen_at
    LOOP
      v_txt := v_txt || '- [' || upper(v_rec.severity) || '] ' || v_rec.title || E'\n';
      v_html := v_html || '<li><strong>[' || upper(v_rec.severity) || ']</strong> '
             || replace(replace(replace(v_rec.title, '&', '&amp;'), '<', '&lt;'), '>', '&gt;')
             || '</li>';
    END LOOP;
    v_html := '<ul>' || v_html || '</ul>';

    FOR v_gp IN
      SELECT m.id, m.email, m.name FROM public.members m
      WHERE m.is_active AND m.email IS NOT NULL
        AND public.can_by_member(m.id, 'manage_platform')
    LOOP
      BEGIN
        v_send := public.campaign_send_one_off(
          'platform_alert_digest',
          v_gp.email,
          jsonb_build_object(
            'alerts_text',    v_txt,
            'alerts_html',    v_html,
            'open_count',     v_abertos,
            'resolved_count', v_resolvidos,
            'generated_at',   to_char(v_now AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY HH24:MI') || ' BRT'
          ),
          jsonb_build_object('language', 'pt', 'recipient_name', v_gp.name,
                             'source', '_alert_sweep_cron')
        );
        v_emails := v_emails + 1;
      EXCEPTION WHEN OTHERS THEN
        -- Uma falha de envio não pode abortar a varredura nem apagar o alerta: os alertas ficam
        -- SEM `emailed_at` e saem na próxima rodada. Falhar aqui e perder o registro seria
        -- repetir o defeito que esta issue existe para fechar.
        RAISE WARNING '_alert_sweep_cron: envio para % falhou: %', v_gp.email, SQLERRM;
      END;
    END LOOP;

    IF v_emails > 0 THEN
      UPDATE public.alert_deliveries SET emailed_at = v_now
       WHERE resolved_at IS NULL AND emailed_at IS NULL;
    END IF;
  END IF;

  -- #1649 — o custo da própria varredura vira dado. Sem isto, o pré-filtro acima seria uma
  -- otimização sem termômetro: a degradação voltaria calada e só apareceria quando o cron
  -- horário estourasse em produção.
  v_duracao_ms := round(EXTRACT(EPOCH FROM (clock_timestamp() - v_t0)) * 1000)::int;

  -- O registro da própria varredura (é o que a watch `platform-alert-sweep-hourly` lê).
  -- `janela_degradada` = a guarda reprovou e esta corrida varreu a tabela inteira.
  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (
    NULL, 'platform.alert_sweep_run', 'system', NULL,
    jsonb_build_object('new_count', v_novo, 'resolved_count', v_resolvidos,
                       'open_count', v_abertos, 'emails_sent', v_emails,
                       'duration_ms', v_duracao_ms,
                       'janela_degradada', (NOT v_faixa_cobre)),
    jsonb_build_object('issue', 1621, 'run_at', v_now)
  );

  RETURN jsonb_build_object(
    'success',        true,
    'new_count',      v_novo,
    'resolved_count', v_resolvidos,
    'open_count',     v_abertos,
    'emails_sent',    v_emails,
    'duration_ms',    v_duracao_ms,
    'janela_degradada', (NOT v_faixa_cobre),
    'run_at',         v_now
  );
END;
$function$;

-- 9h de Brasília.
SELECT cron.schedule('selection-evaluation-reminder-daily', '0 12 * * *', 'SELECT public._lembrar_avaliacoes_cron()');

INSERT INTO public.cron_vitality_watch (job_name, effect_action, effect_key, error_key, expected_max_gap, max_silent_runs, alert_on_pure_silence, enabled, notes)
VALUES ('selection-evaluation-reminder-daily', 'selection.evaluation_reminder_cron_run', 'reminder_count', 'error_count',
        interval '36 hours', 3, false, true, '#2265: dia sem lembrete é normal; não rodar, ou só errar, não é.')
ON CONFLICT (job_name) DO NOTHING;
