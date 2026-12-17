-- #3371 fase 3: o vídeo pronto chega ao avaliador só depois do corte confirmado, com prazo de avaliação e alerta à
-- gestão (decisões do GP de 17/12/2026).
--
-- 1. sla_policies 'selection_video_review': prazo para avaliar o vídeo, contado do aviso de vídeo pronto (7 dias).
-- 2. site_config 'selection_video_transcription': a transcrição fica DESLIGADA neste ciclo (decisão V1: o avaliador
--    assiste sem transcrição). Ligada, a volta chama analyze_application_video_async, que mantém os portões de
--    consentimento (IA e voz, #221).
-- 3. _avisar_video_pronto_cron: para cada entrevista em vídeo entregue (selection_interviews format 'video') ainda sem
--    avaliação, quando o corte está confirmado, avisa quem avalia (uma vez por entrevista):
--      trilha geral -> o dono da entrevista da vaga (vep_opportunities.interview_owner_member_id);
--      piloto da linha -> os avaliadores com atribuição ativa da parte 'fit';
--      sem destinatário -> a gestão (manage_platform).
--    Passado o prazo sem avaliação, avisa a gestão (uma vez por entrevista). Nenhum aviso leva nome nem e-mail do
--    candidato: só o prefixo da candidatura e a vaga.
-- 4. get_application_video_screenings: na trilha geral, o vídeo de quem foi convidado cedo fica fechado até o corte
--    ser confirmado (regra 3).
-- 5. _delivery_mode_for: os dois tipos novos, imediatos, também no catálogo da ADR-0022.

INSERT INTO public.sla_policies (policy_key, value_interval, category, description, min_interval, max_interval)
SELECT 'selection_video_review', interval '7 days', 'sla',
       'Prazo para avaliar o vídeo do candidato, contado do aviso de vídeo pronto (#3371 fase 3). Passado, a gestão é avisada.',
       interval '2 days', interval '21 days'
WHERE NOT EXISTS (SELECT 1 FROM public.sla_policies WHERE policy_key = 'selection_video_review');

INSERT INTO public.site_config (key, value)
SELECT 'selection_video_transcription', '{"enabled": false}'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM public.site_config WHERE key = 'selection_video_transcription');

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
    ELSE 'digest_weekly'
  END;
$function$;

CREATE OR REPLACE FUNCTION public._avisar_video_pronto_cron()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_si record;
  v_prazo interval;
  v_transcrever boolean;
  v_prontos int := 0;
  v_avisos int := 0;
  v_atrasados int := 0;
  v_transcricoes int := 0;
  v_erros int := 0;
  v_n int;
  v_avisado_em timestamptz;
  v_dest record;
BEGIN
  SELECT value_interval INTO v_prazo FROM public.sla_policies WHERE policy_key = 'selection_video_review';
  IF v_prazo IS NULL THEN
    RAISE EXCEPTION 'sla_policies.selection_video_review ausente: o alerta de vídeo sem avaliação não tem prazo';
  END IF;
  v_transcrever := COALESCE((SELECT (c.value->>'enabled')::boolean FROM public.site_config c
                              WHERE c.key = 'selection_video_transcription'), false);

  FOR v_si IN
    SELECT si.id AS interview_id, a.id AS app_id, a.vep_opportunity_id AS vaga,
           public._na_avaliacao_geral(a.id) AS geral, vo.interview_owner_member_id AS dono
      FROM public.selection_interviews si
      JOIN public.selection_applications a ON a.id = si.application_id
      JOIN public.selection_cycles c ON c.id = a.cycle_id AND c.status = 'open'
      LEFT JOIN public.vep_opportunities vo ON vo.opportunity_id = a.vep_opportunity_id
     WHERE si.format = 'video'
       AND si.status = 'pending'
       AND a.status NOT IN ('approved', 'rejected', 'converted', 'withdrawn', 'cancelled')
       -- Regra 3: na trilha geral, só depois que a 2ª objetiva confirma o corte.
       AND (NOT public._na_avaliacao_geral(a.id) OR a.cutoff_approved_email_sent_at IS NOT NULL)
       AND NOT EXISTS (
         SELECT 1 FROM public.selection_evaluations e
          WHERE e.application_id = a.id AND e.submitted_at IS NOT NULL
            AND e.evaluation_type = CASE WHEN public._na_avaliacao_geral(a.id) THEN 'interview' ELSE 'fit' END)
     ORDER BY si.created_at
     LIMIT 200
  LOOP
    BEGIN
      v_prontos := v_prontos + 1;

      -- O marcador de cada aviso é a linha de auditoria por entrevista, não a notificação: create_notification não
      -- grava para quem silenciou o tipo, e o relógio do prazo precisa começar mesmo assim.
      SELECT min(l.created_at) INTO v_avisado_em
        FROM public.admin_audit_log l
       WHERE l.action = 'selection.video_ready_notified' AND l.target_type = 'selection_interview'
         AND l.target_id = v_si.interview_id;

      IF v_avisado_em IS NULL THEN
        v_n := 0;
        FOR v_dest IN
          WITH destino AS (
            SELECT v_si.dono AS member_id WHERE v_si.geral AND v_si.dono IS NOT NULL
            UNION
            SELECT sea.evaluator_member_id FROM public.selection_evaluation_assignments sea
             WHERE NOT v_si.geral AND sea.application_id = v_si.app_id AND sea.part = 'fit' AND sea.withdrawn_at IS NULL
          ), ativo AS (
            SELECT d.member_id FROM destino d JOIN public.members m ON m.id = d.member_id AND m.is_active
          )
          SELECT a.member_id FROM ativo a
          UNION
          SELECT m.id FROM public.members m
           WHERE NOT EXISTS (SELECT 1 FROM ativo)
             AND m.is_active AND m.auth_id IS NOT NULL AND public.can_by_member(m.id, 'manage_platform')
        LOOP
          PERFORM public.create_notification(
            v_dest.member_id, 'selection_video_ready',
            'Vídeo pronto para avaliar: candidatura ' || left(v_si.app_id::text, 8),
            'Vaga ' || COALESCE(v_si.vaga, '?') || ': as respostas em vídeo foram entregues e o corte objetivo está '
              || 'confirmado. Avalie em até ' || to_char((now() + v_prazo) AT TIME ZONE 'America/Sao_Paulo', 'DD/MM') || '.',
            '/admin/selection', 'selection_interview', v_si.interview_id);
          v_n := v_n + 1;
        END LOOP;
        INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
        VALUES (NULL, 'selection.video_ready_notified', 'selection_interview', v_si.interview_id,
                jsonb_build_object('application_id', v_si.app_id, 'recipients', v_n, 'review_due_at', now() + v_prazo),
                jsonb_build_object('rpc_version', '3371_fase_3'));
        v_avisos := v_avisos + v_n;

        IF v_transcrever THEN
          PERFORM public.analyze_application_video_async(v_si.app_id, NULL, false);
          v_transcricoes := v_transcricoes + 1;
        END IF;

      ELSIF v_avisado_em < now() - v_prazo AND NOT EXISTS (
        SELECT 1 FROM public.admin_audit_log l
         WHERE l.action = 'selection.video_review_overdue_notified' AND l.target_type = 'selection_interview'
           AND l.target_id = v_si.interview_id) THEN
        PERFORM public.create_notification(
          m.id, 'selection_video_review_overdue',
          'Vídeo sem avaliação no prazo: candidatura ' || left(v_si.app_id::text, 8),
          'Vaga ' || COALESCE(v_si.vaga, '?') || ': o vídeo está pronto para avaliar desde '
            || to_char(v_avisado_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM') || ' e ainda não tem avaliação.',
          '/admin/selection', 'selection_interview', v_si.interview_id)
          FROM public.members m
         WHERE m.is_active AND m.auth_id IS NOT NULL AND public.can_by_member(m.id, 'manage_platform');
        INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
        VALUES (NULL, 'selection.video_review_overdue_notified', 'selection_interview', v_si.interview_id,
                jsonb_build_object('application_id', v_si.app_id, 'ready_notified_at', v_avisado_em),
                jsonb_build_object('rpc_version', '3371_fase_3'));
        v_atrasados := v_atrasados + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_erros := v_erros + 1;
    END;
  END LOOP;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (NULL, 'selection.video_ready_cron_run', 'system', NULL,
          jsonb_build_object('ready_count', v_prontos, 'notices', v_avisos, 'overdue_count', v_atrasados,
                             'transcriptions_requested', v_transcricoes, 'error_count', v_erros),
          jsonb_build_object('limit', 200, 'transcription_enabled', v_transcrever, 'rpc_version', '3371_fase_3'));

  RETURN jsonb_build_object('success', true, 'ready_count', v_prontos, 'notices', v_avisos,
                            'overdue_count', v_atrasados, 'transcriptions_requested', v_transcricoes,
                            'error_count', v_erros);
END;
$function$;

REVOKE ALL ON FUNCTION public._avisar_video_pronto_cron() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._avisar_video_pronto_cron() TO service_role;

SELECT cron.schedule('selection-video-ready-hourly', '20 * * * *', 'SELECT public._avisar_video_pronto_cron()');

CREATE OR REPLACE FUNCTION public.get_application_video_screenings(p_application_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_caller_id uuid;
  v_cycle_id uuid;
  v_result jsonb;
BEGIN
  SELECT m.id INTO v_caller_id
  FROM public.members m
  WHERE m.auth_id = auth.uid() AND m.is_active = true;
  IF v_caller_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  SELECT sa.cycle_id INTO v_cycle_id
  FROM public.selection_applications sa
  WHERE sa.id = p_application_id
    AND sa.organization_id = public.auth_org()
    AND sa.anonymized_at IS NULL;
  IF v_cycle_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  -- Trilha geral: assento lead/evaluator do comitê do ciclo (como antes). Piloto da linha: só quem tem
  -- atribuição ativa NAQUELA candidatura e passa em _avaliador_do_piloto (permissão, calibração, conflito,
  -- impedimento na linha), em qualquer parte. Gestão (manage_platform) em ambas.
  IF NOT (
    public.can_by_member(v_caller_id, 'manage_platform')
    OR (
      public._na_avaliacao_geral(p_application_id)
      AND EXISTS (
        SELECT 1
        FROM public.selection_committee sc
        WHERE sc.cycle_id = v_cycle_id
          AND sc.member_id = v_caller_id
          AND sc.role IN ('lead', 'evaluator')
      )
    )
    OR (
      NOT public._na_avaliacao_geral(p_application_id)
      AND EXISTS (
        SELECT 1
        FROM public.selection_evaluation_assignments a
        WHERE a.application_id = p_application_id
          AND a.evaluator_member_id = v_caller_id
          AND a.withdrawn_at IS NULL
          AND public._avaliador_do_piloto(v_caller_id, p_application_id, a.part)
      )
    )
  ) THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  IF public.selection_coi_recused(v_caller_id, v_cycle_id) THEN
    RETURN jsonb_build_object('error', 'recused_conflict_of_interest',
      'detail', 'Você é candidato(a) neste ciclo: os vídeos das candidaturas estão impedidos por conflito de interesse (ADR-0109).');
  END IF;

  -- #3371 fase 3, regra 3 do GP (17/12/2026): na trilha geral, o vídeo de quem foi convidado cedo (depois da 1ª
  -- objetiva) só abre depois que a 2ª objetiva confirma o corte. Vale para todo leitor, gestão inclusive, e antes do
  -- registro de acesso: nenhum dado do vídeo sai.
  IF public._na_avaliacao_geral(p_application_id) AND EXISTS (
    SELECT 1 FROM public.selection_applications sa
     WHERE sa.id = p_application_id
       AND sa.video_due_at IS NOT NULL
       AND sa.cutoff_approved_email_sent_at IS NULL
  ) THEN
    RETURN jsonb_build_object('error', 'video_locked_until_cut',
      'detail', 'O vídeo abre depois que a segunda avaliação objetiva confirmar o corte.');
  END IF;

  PERFORM public._log_opening_application_access(
    p_application_id, v_caller_id,
    ARRAY['video_drive_file', 'video_youtube_url', 'video_transcription'],
    'get_application_video_screenings'
  );

  SELECT jsonb_build_object(
    'application_id', p_application_id,
    'rows', COALESCE(jsonb_agg(jsonb_build_object(
      'id', v.id,
      'pillar', v.pillar,
      'question_index', v.question_index,
      'question_text', v.question_text,
      'status', v.status,
      'storage_provider', v.storage_provider,
      'drive_folder_id', v.drive_folder_id,
      'drive_file_id', v.drive_file_id,
      'drive_file_name', v.drive_file_name,
      'youtube_url', v.youtube_url,
      'duration_seconds', v.duration_seconds,
      'file_size_bytes', v.file_size_bytes,
      'mime_type', v.mime_type,
      'transcription', v.transcription,
      'transcription_provider', v.transcription_provider,
      'transcription_model_version', v.transcription_model_version,
      'transcription_at', v.transcription_at,
      'transcription_confidence', v.transcription_confidence,
      'retry_count', v.retry_count,
      'uploaded_at', v.uploaded_at,
      'created_at', v.created_at,
      'updated_at', v.updated_at
    ) ORDER BY v.pillar, v.question_index), '[]'::jsonb),
    'summary', jsonb_build_object(
      'total', count(*),
      'uploaded', count(*) FILTER (WHERE v.status IN ('uploaded','transcribing','transcribed')),
      'opted_out', count(*) FILTER (WHERE v.status = 'opted_out'),
      'failed', count(*) FILTER (WHERE v.status = 'failed'),
      'first_uploaded_at', min(v.uploaded_at) FILTER (WHERE v.uploaded_at IS NOT NULL),
      'last_uploaded_at', max(v.uploaded_at) FILTER (WHERE v.uploaded_at IS NOT NULL),
      'total_duration_seconds', COALESCE(sum(v.duration_seconds) FILTER (WHERE v.status IN ('uploaded','transcribed')), 0)::int
    )
  ) INTO v_result
  FROM public.pmi_video_screenings v
  WHERE v.application_id = p_application_id;

  RETURN COALESCE(v_result, jsonb_build_object(
    'application_id', p_application_id, 'rows', '[]'::jsonb,
    'summary', jsonb_build_object('total', 0, 'uploaded', 0, 'opted_out', 0, 'failed', 0)
  ));
END;
$function$;

-- O CREATE OR REPLACE acima mantém o ACL que a função já tinha. As duas linhas abaixo o reafirmam no arquivo, como pede
-- o guard 2393b; medido no banco em 17/12/2026 depois do apply: anon sem EXECUTE, authenticated com EXECUTE.
REVOKE ALL ON FUNCTION public.get_application_video_screenings(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_application_video_screenings(uuid) TO authenticated;
