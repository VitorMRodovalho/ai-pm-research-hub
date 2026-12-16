-- #3352: a pessoa que avalia declara relação pessoal ou profissional com quem se candidatou, antes da nota.
--
-- Até aqui os impedimentos eram só automáticos (selection_coi_recused, _impedimento_na_linha). Não havia como declarar
-- parentesco, colega de trabalho, orientação ou amizade: o sinal só aparecia lendo a justificativa depois do fato.
--
-- - selection_relationship_declarations: uma declaração por candidatura e avaliador, com data. Leitura pela gestão
--   (manage_platform) e pelo próprio avaliador; a pessoa candidata nunca lê.
-- - declare_evaluator_relationship: "não" libera a nota; "sim" retira as atribuições vigentes dessa pessoa nessa
--   candidatura, com motivo, registra no audit log e avisa a gestão para pôr outro avaliador. "Sim" não volta para
--   "não" pela tela: o que fazer com o caso é decisão da gestão.
-- - submit_evaluation: sem a declaração "não", a nota não entra.
-- - get_pilot_decision_proposal: por candidatura, quantas notas (objetiva e fit) e quantas têm a declaração "não".

CREATE TABLE IF NOT EXISTS public.selection_relationship_declarations (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id      uuid NOT NULL REFERENCES public.selection_applications(id) ON DELETE CASCADE,
  evaluator_member_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  has_relation        boolean NOT NULL,
  declared_at         timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (application_id, evaluator_member_id)
);

CREATE INDEX IF NOT EXISTS selection_relationship_declarations_member_idx
  ON public.selection_relationship_declarations (evaluator_member_id);

COMMENT ON TABLE public.selection_relationship_declarations IS
  '#3352: declaração da pessoa que avalia sobre relação pessoal ou profissional com a candidatura. Escrita só por declare_evaluator_relationship; leitura pela gestão e pelo próprio avaliador.';

ALTER TABLE public.selection_relationship_declarations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS selection_relationship_declarations_read ON public.selection_relationship_declarations;
CREATE POLICY selection_relationship_declarations_read ON public.selection_relationship_declarations
  FOR SELECT TO authenticated
  USING (
    public.rls_can('manage_platform')
    OR evaluator_member_id IN (SELECT m.id FROM public.members m WHERE m.auth_id = auth.uid())
  );

-- #2854: os três papéis declarados. Escrita só pela função (SECURITY DEFINER).
REVOKE ALL ON public.selection_relationship_declarations FROM anon;
REVOKE ALL ON public.selection_relationship_declarations FROM authenticated;
GRANT SELECT ON public.selection_relationship_declarations TO authenticated;
GRANT ALL ON public.selection_relationship_declarations TO service_role;

CREATE OR REPLACE FUNCTION public.declare_evaluator_relationship(p_application_id uuid, p_has_relation boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller uuid;
  v_app record;
  v_prev boolean;
  v_partes text[];
  v_enviadas text[];
  v_vaga text;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active;
  IF v_caller IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  IF p_has_relation IS NULL THEN
    RETURN jsonb_build_object('error', 'Responda sim ou não.');
  END IF;

  SELECT a.id, a.cycle_id, a.vep_opportunity_id INTO v_app
    FROM public.selection_applications a WHERE a.id = p_application_id;
  IF v_app.id IS NULL THEN
    RETURN jsonb_build_object('error', 'Candidatura não encontrada.');
  END IF;

  -- Declara quem pode avaliar esta candidatura: comitê do ciclo, avaliador atribuído no piloto ou a gestão.
  IF NOT (
       EXISTS (SELECT 1 FROM public.selection_committee c WHERE c.cycle_id = v_app.cycle_id AND c.member_id = v_caller)
    OR EXISTS (SELECT 1 FROM public.selection_evaluation_assignments x
                WHERE x.application_id = p_application_id AND x.evaluator_member_id = v_caller AND x.withdrawn_at IS NULL)
    OR public.can_by_member(v_caller, 'manage_platform')
  ) THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  SELECT d.has_relation INTO v_prev
    FROM public.selection_relationship_declarations d
   WHERE d.application_id = p_application_id AND d.evaluator_member_id = v_caller;
  IF v_prev IS TRUE AND p_has_relation IS FALSE THEN
    RETURN jsonb_build_object('error', 'A declaração de relação não se desfaz pela tela. Fale com a gestão.');
  END IF;
  IF v_prev IS NOT DISTINCT FROM p_has_relation THEN
    RETURN jsonb_build_object('success', true, 'has_relation', p_has_relation, 'unchanged', true);
  END IF;

  INSERT INTO public.selection_relationship_declarations (application_id, evaluator_member_id, has_relation)
  VALUES (p_application_id, v_caller, p_has_relation)
  ON CONFLICT (application_id, evaluator_member_id)
  DO UPDATE SET has_relation = EXCLUDED.has_relation, declared_at = now(), updated_at = now();

  IF NOT p_has_relation THEN
    RETURN jsonb_build_object('success', true, 'has_relation', false);
  END IF;

  -- "Sim": a atribuição vigente sai com motivo, e a gestão é avisada para pôr outro avaliador.
  WITH w AS (
    UPDATE public.selection_evaluation_assignments x
       SET withdrawn_at = now(),
           withdrawn_reason = 'Declarou relação pessoal ou profissional com a pessoa candidata (#3352)'
     WHERE x.application_id = p_application_id AND x.evaluator_member_id = v_caller AND x.withdrawn_at IS NULL
    RETURNING x.part
  )
  SELECT COALESCE(array_agg(w.part ORDER BY w.part), ARRAY[]::text[]) INTO v_partes FROM w;

  -- Nota já enviada fica como está: o que fazer com ela é decisão da gestão, caso a caso.
  SELECT COALESCE(array_agg(DISTINCT e.evaluation_type), ARRAY[]::text[]) INTO v_enviadas
    FROM public.selection_evaluations e
   WHERE e.application_id = p_application_id AND e.evaluator_id = v_caller AND e.submitted_at IS NOT NULL;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
  VALUES (v_caller, 'selection_evaluator.relationship_declared', 'selection_application', p_application_id,
          jsonb_build_object('withdrawn_parts', to_jsonb(v_partes), 'submitted_types', to_jsonb(v_enviadas)));

  v_vaga := v_app.vep_opportunity_id;
  PERFORM public.create_notification(
    m.id, 'selection_relationship_declared',
    'Avaliador declarou relação na candidatura ' || left(p_application_id::text, 8),
    'Vaga ' || COALESCE(v_vaga, '?') || ': quem avaliava declarou relação pessoal ou profissional com a pessoa candidata.'
      || CASE WHEN cardinality(v_partes) > 0
              THEN ' A atribuição saiu (' || array_to_string(v_partes, ', ') || '): ponha outro avaliador.'
              ELSE '' END
      || CASE WHEN cardinality(v_enviadas) > 0
              THEN ' Já havia nota enviada (' || array_to_string(v_enviadas, ', ') || '): decida o caso.'
              ELSE '' END,
    '/admin/selection', 'selection_application', p_application_id
  )
  FROM public.members m
  WHERE m.is_active AND m.auth_id IS NOT NULL AND public.can_by_member(m.id, 'manage_platform');

  RETURN jsonb_build_object('success', true, 'has_relation', true,
                            'withdrawn_parts', to_jsonb(v_partes), 'submitted_types', to_jsonb(v_enviadas));
END;
$function$;

REVOKE ALL ON FUNCTION public.declare_evaluator_relationship(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.declare_evaluator_relationship(uuid, boolean) TO authenticated;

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
    ELSE 'digest_weekly'
  END;
$function$;

CREATE OR REPLACE FUNCTION public.submit_evaluation(p_application_id uuid, p_evaluation_type text, p_scores jsonb, p_notes text DEFAULT NULL::text, p_criterion_notes jsonb DEFAULT NULL::jsonb, p_ai_suggestion_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_caller record;
  v_app record;
  v_cycle record;
  v_committee record;
  v_criteria jsonb;
  v_criterion jsonb;
  v_key text;
  v_score numeric;
  v_weight numeric;
  v_max numeric;
  v_weighted_sum numeric := 0;
  v_eval_id uuid;
  v_total_evaluators int;
  v_submitted_count int;
  v_all_subtotals numeric[];
  v_pert_score numeric;
  v_min_sub numeric;
  v_max_sub numeric;
  v_avg_sub numeric;
  v_cutoff numeric;
  v_median numeric;
  v_new_status text;
  v_piloto_atribuido boolean := false;  -- #2393 M2
  v_rubrica uuid;                        -- #3120
  v_minimo numeric;                      -- #3120
BEGIN
  SELECT * INTO v_caller FROM public.members WHERE auth_id = auth.uid();
  IF v_caller IS NULL THEN RAISE EXCEPTION 'Unauthorized: member not found'; END IF;

  SELECT * INTO v_app FROM public.selection_applications WHERE id = p_application_id;
  IF v_app IS NULL THEN RAISE EXCEPTION 'Application not found'; END IF;

  SELECT * INTO v_cycle FROM public.selection_cycles WHERE id = v_app.cycle_id;

  SELECT * INTO v_committee FROM public.selection_committee
  WHERE cycle_id = v_app.cycle_id AND member_id = v_caller.id;
  -- #2393 M2: quem tem atribuição válida no piloto (a mesma regra da fila e do envio, em _avaliador_do_piloto).
  v_piloto_atribuido := NOT public._na_avaliacao_geral(p_application_id)
    AND public._avaliador_do_piloto(v_caller.id, p_application_id, p_evaluation_type);

  IF v_committee IS NULL AND NOT public.can_by_member(v_caller.id, 'manage_platform'::text) AND NOT v_piloto_atribuido THEN
    RAISE EXCEPTION 'Unauthorized: not a committee member';
  END IF;

  -- #1591 — OBSERVADOR OBSERVA, nao avalia.
  -- Ate aqui estar no comite bastava: nem esta funcao nem `get_my_pending_evaluations` olhavam o
  -- `role`. Na pratica os 4 observadores do ciclo vivo nunca submeteram (455 avaliacoes, TODAS de
  -- `evaluator`), entao o comportamento estava certo por HABITO das pessoas, nao por trava. Uma
  -- capacidade que so nao e exercida por costume nao e uma regra.
  -- Decisao do PM (07/08/2026): peer review aberto a todo o comite, EXCETO observadores.
  -- O escape de `manage_platform` continua, para nao mudar a autoridade de quem administra.
  IF v_committee.role = 'observer'
     AND NOT public.can_by_member(v_caller.id, 'manage_platform'::text)
     AND NOT v_piloto_atribuido THEN
    RAISE EXCEPTION 'Unauthorized: observer role does not evaluate'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- #2393 fatia 3 (D1) e M2: piloto fora da avaliação geral, salvo o avaliador atribuído a ele.
  IF NOT public._na_avaliacao_geral(p_application_id) AND NOT v_piloto_atribuido THEN
    RAISE EXCEPTION 'Unauthorized: pilot_track application is not evaluated through the general committee (ADR-0134)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- #3120 (ADR-0134 §3): vídeo e fit leem a rubrica vigente da vaga; o fit abre pela regra de _fit_aberto (#3261).
  IF p_evaluation_type IN ('video', 'fit') THEN
    v_rubrica := public._rubrica_vigente_id(p_application_id, p_evaluation_type);
    IF v_rubrica IS NULL THEN
      RAISE EXCEPTION 'A vaga desta candidatura ainda não tem rubrica de %', p_evaluation_type
        USING ERRCODE = 'check_violation';
    END IF;
    IF p_evaluation_type = 'fit' AND NOT public._fit_aberto(p_application_id) THEN
      -- #3261: a mensagem segue a mesma regra de abertura de _fit_aberto (_fit_abre_pela_objetiva).
      IF public._fit_abre_pela_objetiva(p_application_id) THEN
        RAISE EXCEPTION 'O fit abre quando todas as notas objetivas atribuídas a esta candidatura forem enviadas (vaga sem vídeo, ADR-0134 §3)'
          USING ERRCODE = 'check_violation';
      END IF;
      RAISE EXCEPTION 'O fit abre depois da primeira nota de vídeo enviada desta candidatura (ADR-0134 §3)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.selection_evaluations
    WHERE application_id = p_application_id
      AND evaluator_id = v_caller.id
      AND evaluation_type = p_evaluation_type
      AND submitted_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Evaluation already submitted and locked';
  END IF;

  -- #3352: antes da nota, a pessoa que avalia declara se tem relação pessoal ou profissional com quem se candidatou.
  -- "Não" libera a nota; "sim" retira a atribuição (declare_evaluator_relationship) e a nota fica bloqueada.
  IF NOT EXISTS (SELECT 1 FROM public.selection_relationship_declarations d
                  WHERE d.application_id = p_application_id AND d.evaluator_member_id = v_caller.id
                    AND d.has_relation = false) THEN
    IF EXISTS (SELECT 1 FROM public.selection_relationship_declarations d
                WHERE d.application_id = p_application_id AND d.evaluator_member_id = v_caller.id
                  AND d.has_relation = true) THEN
      RAISE EXCEPTION 'Você declarou relação pessoal ou profissional com esta pessoa: a nota não pode ser enviada'
        USING ERRCODE = 'check_violation';
    END IF;
    RAISE EXCEPTION 'Antes da nota, responda se você tem relação pessoal ou profissional com esta pessoa'
      USING ERRCODE = 'check_violation';
  END IF;

  -- #3250: o parecer geral é obrigatório; a nota enviada não muda depois, e ele é o registro do porquê.
  IF length(btrim(coalesce(p_notes, ''))) < 30 THEN
    RAISE EXCEPTION 'Escreva o parecer geral, com ao menos 30 caracteres: ele explica as notas e não pode ser alterado depois do envio'
      USING ERRCODE = 'check_violation';
  END IF;

  v_criteria := CASE p_evaluation_type
    WHEN 'objective' THEN v_cycle.objective_criteria
    WHEN 'interview' THEN v_cycle.interview_criteria
    WHEN 'leader_extra' THEN v_cycle.leader_extra_criteria
    WHEN 'video' THEN public._criterios_da_rubrica(p_application_id, 'video')  -- #3120
    WHEN 'fit' THEN public._criterios_da_rubrica(p_application_id, 'fit')      -- #3120
    ELSE '[]'::jsonb
  END;

  FOR v_criterion IN SELECT * FROM jsonb_array_elements(v_criteria)
  LOOP
    v_key := v_criterion ->> 'key';
    v_weight := COALESCE((v_criterion ->> 'weight')::numeric, 1);
    v_max := COALESCE((v_criterion ->> 'max')::numeric, 10);
    IF NOT (p_scores ? v_key) THEN RAISE EXCEPTION 'Missing score for criterion: %', v_key; END IF;
    v_score := (p_scores ->> v_key)::numeric;
    IF v_score IS NULL THEN RAISE EXCEPTION 'Score for % must be numeric', v_key; END IF;
    IF v_score < 0 OR v_score > v_max THEN
      RAISE EXCEPTION 'Score % for criterion "%" must be between 0 and % (schema max)', v_score, v_key, v_max;
    END IF;
    -- #3120: na rubrica, só os 3 níveis (fraco 1, médio 2, forte 3). No fit, nota abaixo do mínimo do critério
    -- exige justificativa escrita NAQUELE critério; não bloqueia a decisão, só a nota sem motivo (decisão do GP).
    IF v_rubrica IS NOT NULL THEN
      IF v_score NOT IN (1, 2, 3) THEN
        RAISE EXCEPTION 'A nota de "%" é 1 (fraco), 2 (médio) ou 3 (forte)', v_key USING ERRCODE = 'check_violation';
      END IF;
      v_minimo := (v_criterion ->> 'min_level')::numeric;
      IF p_evaluation_type = 'fit' AND v_minimo IS NOT NULL AND v_score < v_minimo
         AND coalesce(btrim(p_criterion_notes ->> v_key), '') = '' THEN
        RAISE EXCEPTION 'A nota de "%" está abaixo do mínimo do critério: escreva a justificativa nele', v_key
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    v_weighted_sum := v_weighted_sum + (v_weight * v_score);
  END LOOP;

  INSERT INTO public.selection_evaluations (
    application_id, evaluator_id, evaluation_type,
    scores, weighted_subtotal, notes, criterion_notes, submitted_at, rubric_id
  ) VALUES (
    p_application_id, v_caller.id, p_evaluation_type,
    p_scores, ROUND(v_weighted_sum, 2), p_notes,
    COALESCE(p_criterion_notes, '{}'::jsonb), now(), v_rubrica
  )
  ON CONFLICT (application_id, evaluator_id, evaluation_type)
  DO UPDATE SET
    rubric_id = EXCLUDED.rubric_id,  -- #3120: a versão da rubrica com que a nota foi dada
    scores = EXCLUDED.scores,
    weighted_subtotal = EXCLUDED.weighted_subtotal,
    notes = EXCLUDED.notes,
    criterion_notes = EXCLUDED.criterion_notes,
    submitted_at = now()
  RETURNING id INTO v_eval_id;

  SELECT COUNT(*) INTO v_total_evaluators FROM public.selection_committee
  WHERE cycle_id = v_app.cycle_id AND role IN ('evaluator', 'lead');

  SELECT COUNT(*) INTO v_submitted_count FROM public.selection_evaluations
  WHERE application_id = p_application_id AND evaluation_type = p_evaluation_type AND submitted_at IS NOT NULL;

  IF v_submitted_count >= v_cycle.min_evaluators THEN
    SELECT ARRAY_AGG(weighted_subtotal ORDER BY weighted_subtotal) INTO v_all_subtotals
    FROM public.selection_evaluations
    WHERE application_id = p_application_id AND evaluation_type = p_evaluation_type AND submitted_at IS NOT NULL;

    v_min_sub := v_all_subtotals[1];
    v_max_sub := v_all_subtotals[array_upper(v_all_subtotals, 1)];
    SELECT AVG(unnest) INTO v_avg_sub FROM unnest(v_all_subtotals);
    v_pert_score := ROUND((2 * v_min_sub + 4 * v_avg_sub + 2 * v_max_sub) / 8, 2);

    IF p_evaluation_type = 'objective' THEN
      UPDATE public.selection_applications SET objective_score_avg = v_pert_score, updated_at = now() WHERE id = p_application_id;
      -- #2393 M2: a candidatura piloto guarda a média (a parte objetiva da nota do piloto) e fica fora do corte do
      -- ciclo, nem como candidata nem na mediana. A decisão dela sai da avaliação do piloto.
      IF public._na_avaliacao_geral(p_application_id) THEN
        SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY objective_score_avg) INTO v_median
        FROM public.selection_applications WHERE cycle_id = v_app.cycle_id AND objective_score_avg IS NOT NULL
          AND public._na_avaliacao_geral(id);
        v_cutoff := ROUND(COALESCE(v_median, 0) * 0.75, 2);
        IF v_pert_score < v_cutoff AND v_cutoff > 0 THEN v_new_status := 'objective_cutoff'; ELSE v_new_status := 'interview_pending'; END IF;
        UPDATE public.selection_applications SET status = v_new_status, updated_at = now()
        WHERE id = p_application_id AND status IN ('submitted', 'screening', 'objective_eval');
      END IF;
    ELSIF p_evaluation_type = 'interview' THEN
      UPDATE public.selection_applications
        SET interview_score = v_pert_score,
            status = 'final_eval',
            updated_at = now()
      WHERE id = p_application_id;
      PERFORM public.compute_application_scores(p_application_id);
    ELSIF p_evaluation_type = 'leader_extra' THEN
      UPDATE public.selection_applications
        SET leader_extra_pert_score = v_pert_score,
            updated_at = now()
      WHERE id = p_application_id;
      PERFORM public.compute_application_scores(p_application_id);
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'success', true, 'evaluation_id', v_eval_id, 'weighted_subtotal', ROUND(v_weighted_sum, 2),
    'all_submitted', v_submitted_count >= v_cycle.min_evaluators,
    'pert_score', v_pert_score, 'new_status', v_new_status
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_pilot_decision_proposal(p_opportunity_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  -- Pesos da regra de decisão do GP de 05/12/2026 (piloto sem vídeo): 65% objetiva, 35% fit.
  c_peso_objetiva constant numeric := 0.65;
  c_peso_fit constant numeric := 0.35;
  v_caller uuid;
  v_vo record;
  v_base jsonb;
  v_coorte record;
  v_alvo numeric;
  v_corte numeric;
  v_provisorio boolean;
  v_linhas jsonb;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active;
  IF v_caller IS NULL OR NOT public.can_by_member(v_caller, 'manage_platform') THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  SELECT vo.opportunity_id, vo.positions_available, vo.video_invite_by, vo.cycle_id INTO v_vo
    FROM public.vep_opportunities vo
   WHERE vo.opportunity_id = p_opportunity_id AND vo.evaluation_track = 'line_pilot';
  IF v_vo.opportunity_id IS NULL THEN
    RETURN jsonb_build_object('error', 'A vaga não é piloto da linha');
  END IF;
  IF v_vo.video_invite_by IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'A regra de decisão de vaga piloto com vídeo não foi definida');
  END IF;

  -- Uma linha por candidatura no processo, com o que a decisão lê. Guardada em jsonb para o piso e a proposta lerem
  -- a mesma base (função STABLE não cria tabela temporária).
  SELECT COALESCE(jsonb_agg(to_jsonb(b)), '[]'::jsonb) INTO v_base
    FROM (
      SELECT sa.id AS application_id,
             (SELECT count(*) FROM public.selection_evaluation_assignments x
               WHERE x.application_id = sa.id AND x.part = 'objective' AND x.withdrawn_at IS NULL)::int AS atribuidas,
             (SELECT count(*) FROM public.selection_evaluation_assignments x
               WHERE x.application_id = sa.id AND x.part = 'objective' AND x.withdrawn_at IS NULL
                 AND EXISTS (SELECT 1 FROM public.selection_evaluations e
                              WHERE e.application_id = sa.id AND e.evaluator_id = x.evaluator_member_id
                                AND e.evaluation_type = 'objective' AND e.submitted_at IS NOT NULL))::int AS enviadas,
             public._objetiva_completa(sa.id) AS completa,
             (SELECT avg(e.weighted_subtotal) FROM public.selection_evaluations e
               WHERE e.application_id = sa.id AND e.evaluation_type = 'objective' AND e.submitted_at IS NOT NULL) AS media,
             (SELECT sum(COALESCE((c ->> 'weight')::numeric, 1) * COALESCE((c ->> 'max')::numeric, 10))
                FROM public.selection_cycles sc, jsonb_array_elements(sc.objective_criteria) c
               WHERE sc.id = sa.cycle_id) AS maximo,
             (SELECT count(*) FROM public.selection_evaluations e
               WHERE e.application_id = sa.id AND e.evaluation_type = 'fit' AND e.submitted_at IS NOT NULL)::int AS n_fit,
             (SELECT avg((e.weighted_subtotal / jsonb_array_length(r.items) - 1) / 2)
                FROM public.selection_evaluations e
                JOIN public.selection_opening_rubrics r ON r.id = e.rubric_id AND jsonb_array_length(r.items) > 0
               WHERE e.application_id = sa.id AND e.evaluation_type = 'fit' AND e.submitted_at IS NOT NULL) AS fit_norm,
             (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                       'criterion', i ->> 'key',
                       'score', (e.scores ->> (i ->> 'key'))::numeric,
                       'min_level', (i ->> 'min_level')::numeric,
                       'justification', btrim(e.criterion_notes ->> (i ->> 'key')))), '[]'::jsonb)
                FROM public.selection_evaluations e
                JOIN public.selection_opening_rubrics r ON r.id = e.rubric_id,
                     jsonb_array_elements(r.items) i
               WHERE e.application_id = sa.id AND e.evaluation_type = 'fit' AND e.submitted_at IS NOT NULL
                 AND (i ->> 'min_level') IS NOT NULL
                 AND (e.scores ->> (i ->> 'key'))::numeric < (i ->> 'min_level')::numeric
                 AND COALESCE(btrim(e.criterion_notes ->> (i ->> 'key')), '') <> '') AS eliminatorios
        FROM public.selection_applications sa
       WHERE sa.vep_opportunity_id = v_vo.opportunity_id
         AND sa.status NOT IN ('rejected', 'withdrawn', 'cancelled', 'objective_cutoff', 'merged')
    ) b;

  -- O piso: a faixa inferior do PERT (alvo * 0.75) sobre as médias objetivas COMPLETAS da coorte da vaga, nunca o
  -- alvo. Provisório enquanto alguma candidatura da coorte ainda tem objetiva incompleta.
  SELECT count(*)::int AS n, min(x.media) AS mn, avg(x.media) AS av, max(x.media) AS mx INTO v_coorte
    FROM jsonb_to_recordset(v_base) AS x(completa boolean, media numeric)
   WHERE x.completa AND x.media IS NOT NULL;
  IF v_coorte.n > 0 THEN
    SELECT f.alvo, f.faixa_inferior INTO v_alvo, v_corte
      FROM public._faixa_pert_do_corte(v_coorte.mn, v_coorte.av, v_coorte.mx) f;
  END IF;
  SELECT EXISTS (SELECT 1 FROM jsonb_to_recordset(v_base) AS x(completa boolean) WHERE NOT x.completa) INTO v_provisorio;

  WITH b AS (
    SELECT * FROM jsonb_to_recordset(v_base) AS x(application_id uuid, atribuidas int, enviadas int, completa boolean,
                                                   media numeric, maximo numeric, n_fit int, fit_norm numeric,
                                                   eliminatorios jsonb)
  ), c AS (
    SELECT b.*,
           CASE WHEN b.completa AND b.media IS NOT NULL AND b.maximo > 0 THEN b.media / b.maximo END AS obj_norm,
           CASE
             WHEN NOT b.completa OR b.media IS NULL OR v_corte IS NULL THEN 'pendente'
             WHEN b.media < v_corte THEN 'convidar_comunidade'
             WHEN b.n_fit = 0 OR b.fit_norm IS NULL THEN 'pendente'
             WHEN jsonb_array_length(b.eliminatorios) > 0 THEN 'convidar_comunidade'
             ELSE 'ranquear'
           END AS etapa
      FROM b
  ), f AS (
    SELECT c.*,
           CASE WHEN c.obj_norm IS NOT NULL AND c.fit_norm IS NOT NULL
                THEN c_peso_objetiva * c.obj_norm + c_peso_fit * c.fit_norm END AS final
      FROM c
  ), k AS (
    SELECT f.*,
           CASE WHEN f.etapa = 'ranquear'
                THEN row_number() OVER (PARTITION BY f.etapa = 'ranquear' ORDER BY f.final DESC, f.media DESC, f.application_id)
           END AS posicao
      FROM f
  ), p AS (
    SELECT k.*,
           CASE WHEN k.etapa <> 'ranquear' THEN k.etapa
                WHEN k.posicao <= COALESCE(v_vo.positions_available, 0) THEN 'propor_aprovacao'
                ELSE 'lista_de_espera'
           END AS proposta
      FROM k
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'application_id', p.application_id,
           'objective_average', round(p.media, 4),
           'objective_normalized', round(p.obj_norm, 4),
           'fit_normalized', round(p.fit_norm, 4),
           'final_score', round(p.final, 4),
           'cutoff', round(v_corte, 4),
           'proposal', p.proposta,
           'rank', p.posicao,
           -- #3301 fatia 3: o formato em que o fit foi feito, para a gestão ver ao aprovar e comparar notas por
           -- formato. Vídeo quando a entrega em vídeo está registrada (selection_interviews format='video').
           'fit_format', CASE WHEN EXISTS (SELECT 1 FROM public.selection_interviews si
                                            WHERE si.application_id = p.application_id AND si.format = 'video')
                              THEN 'video' ELSE 'live' END,
           -- #3352: notas enviadas (objetiva e fit) e quantas têm a declaração "não". Nota sem declaração conta só no
           -- total, para que a ausência da pergunta não passe por resposta.
           'relationship_declaration', (SELECT jsonb_build_object(
               'notes', count(*),
               'declared_no', count(*) FILTER (WHERE EXISTS (
                   SELECT 1 FROM public.selection_relationship_declarations d
                    WHERE d.application_id = e.application_id AND d.evaluator_member_id = e.evaluator_id
                      AND d.has_relation = false)))
             FROM public.selection_evaluations e
            WHERE e.application_id = p.application_id AND e.evaluation_type IN ('objective', 'fit')
              AND e.submitted_at IS NOT NULL),
           'reasons', (SELECT COALESCE(jsonb_agg(r.x), '[]'::jsonb) FROM unnest(ARRAY[
             CASE WHEN NOT p.completa THEN jsonb_build_object('code', 'objetiva_incompleta',
                    'submitted', p.enviadas, 'assigned', p.atribuidas) END,
             CASE WHEN p.completa AND v_corte IS NULL THEN jsonb_build_object('code', 'sem_corte') END,
             CASE WHEN p.completa AND v_corte IS NOT NULL AND p.media < v_corte
                  THEN jsonb_build_object('code', 'abaixo_do_corte', 'objective_average', round(p.media, 4), 'cutoff', round(v_corte, 4)) END,
             CASE WHEN p.completa AND v_corte IS NOT NULL AND p.media >= v_corte
                  THEN jsonb_build_object('code', 'acima_do_corte', 'objective_average', round(p.media, 4), 'cutoff', round(v_corte, 4)) END,
             CASE WHEN p.n_fit = 0 THEN jsonb_build_object('code', 'sem_fit') END,
             CASE WHEN jsonb_array_length(p.eliminatorios) > 0
                  THEN jsonb_build_object('code', 'fit_eliminatorio', 'criteria', p.eliminatorios) END,
             CASE WHEN p.proposta = 'propor_aprovacao'
                  THEN jsonb_build_object('code', 'dentro_das_vagas', 'rank', p.posicao, 'positions_available', v_vo.positions_available) END,
             CASE WHEN p.proposta = 'lista_de_espera'
                  THEN jsonb_build_object('code', 'alem_das_vagas', 'rank', p.posicao, 'positions_available', v_vo.positions_available) END
           ]) AS r(x) WHERE r.x IS NOT NULL)
         ) ORDER BY p.posicao NULLS LAST, p.media DESC NULLS LAST, p.application_id), '[]'::jsonb)
    INTO v_linhas
    FROM p;

  RETURN jsonb_build_object(
    'opportunity_id', v_vo.opportunity_id,
    'proposal_only', true,
    'positions_available', v_vo.positions_available,
    'weights', jsonb_build_object('objective', c_peso_objetiva, 'fit', c_peso_fit),
    'cutoff', jsonb_build_object('method', 'pert_band_lower', 'floor_is', 'band_lower',
                                 'cohort_n', v_coorte.n, 'min', round(v_coorte.mn, 4),
                                 'avg', round(v_coorte.av, 4), 'max', round(v_coorte.mx, 4),
                                 'target', round(v_alvo, 4), 'band_lower', round(v_corte, 4),
                                 'value', round(v_corte, 4), 'provisional', v_provisorio),
    'applications', v_linhas);
END;
$function$;

-- Os grants de submit_evaluation e get_pilot_decision_proposal não mudam: CREATE OR REPLACE mantém os que existem.
