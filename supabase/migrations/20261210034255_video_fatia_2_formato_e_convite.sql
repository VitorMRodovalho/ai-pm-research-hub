-- Vídeo no lugar da entrevista, fatia 2: formato por vaga, exceção por candidato e convite do vídeo.
-- Decisões do GP em 10/12/2026: D1 formato por vaga com exceção por candidato pela gestão; D2 o candidato pede a
-- entrevista ao vivo sem justificar; D3 um avaliador por vídeo; D4 prazo de 10 dias, e no vencimento a gestão
-- oferece ao vivo (nada se encerra sozinho).
--
-- Nenhuma vaga liga o vídeo aqui: todas nascem e continuam 'live'. Quais vagas ligam é decisão à parte, e só deve
-- acontecer com a fatia 3 (portal e nota) no ar.
--
--   1. vep_opportunities.interview_format ('live' | 'video', padrão 'live');
--   2. selection_applications.interview_format_override (exceção da gestão; nula segue a vaga) e video_due_at;
--   3. selection_interviews.format ('live' | 'video', padrão 'live'): a linha de entrevista por vídeo nasce na fatia 3;
--   4. sla_policies 'selection_video_due' = 10 dias (faixa 3 a 30), lida pelo convite: o prazo é configuração;
--   5. _formato_da_entrevista(app): exceção da candidatura, senão a vaga, senão 'live';
--   6. _convidar_para_video(app, ator, origem): link novo do portal válido até o prazo (vence os links vivos
--      anteriores da mesma candidatura, para não haver dois), e-mail selection_video_invite, carimbo, auditoria;
--   7. set_application_interview_format(app, formato, motivo): a exceção, só manage_member, só antes do convite;
--   8. notify_selection_cutoff_approved: na candidatura em 'video', o convite é o do vídeo, não o link de agenda;
--   9. _sync_interview_to_event: entrevista por vídeo não vira evento de agenda;
--  10. template selection_video_invite em pt, en e es.

ALTER TABLE public.vep_opportunities
  ADD COLUMN interview_format text NOT NULL DEFAULT 'live'
  CONSTRAINT vep_opportunities_interview_format_check CHECK (interview_format IN ('live', 'video'));
COMMENT ON COLUMN public.vep_opportunities.interview_format IS
  'Formato da entrevista da trilha geral nesta vaga: live (agenda) ou video (respostas gravadas no portal). Exceção por candidatura em selection_applications.interview_format_override.';

ALTER TABLE public.selection_applications
  ADD COLUMN interview_format_override text
  CONSTRAINT selection_applications_interview_format_override_check CHECK (interview_format_override IN ('live', 'video')),
  ADD COLUMN video_due_at timestamptz;
COMMENT ON COLUMN public.selection_applications.interview_format_override IS
  'Exceção da gestão ao formato da vaga (set_application_interview_format). Nula: vale vep_opportunities.interview_format.';
COMMENT ON COLUMN public.selection_applications.video_due_at IS
  'Prazo das respostas em vídeo, gravado no convite (_convidar_para_video). Nulo: não foi convidada ao vídeo.';

ALTER TABLE public.selection_interviews
  ADD COLUMN format text NOT NULL DEFAULT 'live'
  CONSTRAINT selection_interviews_format_check CHECK (format IN ('live', 'video'));
COMMENT ON COLUMN public.selection_interviews.format IS
  'live: entrevista com hora marcada; video: respostas gravadas no portal, avaliadas pela mesma nota de entrevista.';

INSERT INTO public.sla_policies (policy_key, value_interval, category, description, min_interval, max_interval)
SELECT 'selection_video_due', interval '10 days', 'sla',
       'Prazo para o candidato enviar as respostas em vídeo, contado do convite (vídeo no lugar da entrevista).',
       interval '3 days', interval '30 days'
 WHERE NOT EXISTS (SELECT 1 FROM public.sla_policies WHERE policy_key = 'selection_video_due');

CREATE OR REPLACE FUNCTION public._formato_da_entrevista(p_application_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT COALESCE(sa.interview_format_override, vo.interview_format, 'live')
  FROM public.selection_applications sa
  LEFT JOIN public.vep_opportunities vo ON vo.opportunity_id = sa.vep_opportunity_id
  WHERE sa.id = p_application_id
$function$;

REVOKE ALL ON FUNCTION public._formato_da_entrevista(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public._convidar_para_video(p_application_id uuid, p_actor_id uuid, p_source text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_app record;
  v_prazo interval;
  v_due timestamptz;
  v_token text;
  v_token_hash text;
  v_url text;
  v_vencidos int;
BEGIN
  SELECT a.id, a.email, a.first_name, a.applicant_name, a.role_applied, a.organization_id, a.cycle_id,
         vo.title AS opportunity_title
    INTO v_app
  FROM public.selection_applications a
  LEFT JOIN public.vep_opportunities vo ON vo.opportunity_id = a.vep_opportunity_id
  WHERE a.id = p_application_id;
  IF v_app.id IS NULL THEN
    RAISE EXCEPTION 'Application not found';
  END IF;

  -- O prazo é configuração (sla_policies), não número no código. Sem ele, o convite não sai.
  SELECT value_interval INTO v_prazo FROM public.sla_policies WHERE policy_key = 'selection_video_due';
  IF v_prazo IS NULL THEN
    RAISE EXCEPTION 'sla_policies.selection_video_due ausente: o convite do vídeo não sai sem prazo';
  END IF;
  v_due := now() + v_prazo;

  -- Um link vivo por pessoa: os links de portal ainda válidos desta candidatura vencem agora, e o novo vale até o
  -- prazo do vídeo.
  UPDATE public.onboarding_tokens t
     SET expires_at = now()
   WHERE t.source_type = 'pmi_application'
     AND t.source_id = v_app.id
     AND t.scopes @> ARRAY['profile_completion']::text[]
     AND t.expires_at > now();
  GET DIAGNOSTICS v_vencidos = ROW_COUNT;

  v_token := translate(
    regexp_replace(encode(extensions.gen_random_bytes(32), 'base64'), '=+$', '', 'g'),
    '+/', '-_'
  );
  v_token_hash := encode(extensions.digest(v_token, 'sha256'), 'hex');

  INSERT INTO public.onboarding_tokens (
    token, source_type, source_id, scopes, issued_at, expires_at, issued_by, organization_id
  ) VALUES (
    v_token, 'pmi_application', v_app.id,
    ARRAY['profile_completion', 'video_screening', 'consent_giving'],
    now(), v_due, p_actor_id, v_app.organization_id
  );

  v_url := public._portal_origin() || '/pmi-onboarding/' || v_token;

  PERFORM public.campaign_send_one_off(
    p_template_slug := 'selection_video_invite',
    p_to_email := v_app.email,
    p_variables := jsonb_build_object(
      'first_name', COALESCE(NULLIF(trim(v_app.first_name), ''), NULLIF(split_part(v_app.applicant_name, ' ', 1), ''), 'candidato(a)'),
      'role_label', public._rotulo_da_vaga(v_app.opportunity_title, v_app.role_applied),
      'onboarding_url', v_url,
      'due_date', to_char(v_due AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY')
    ),
    p_metadata := jsonb_build_object(
      'source', '_convidar_para_video',
      'application_id', v_app.id,
      'onboarding_token_hash', v_token_hash,
      'video_due_at', v_due
    )
  );

  UPDATE public.selection_applications
     SET video_due_at = v_due,
         cutoff_approved_email_sent_at = now(),
         updated_at = now()
   WHERE id = v_app.id;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (
    p_actor_id, 'selection.video_invite_dispatched', 'selection_application', v_app.id,
    jsonb_build_object('video_due_at', v_due, 'token_hash', v_token_hash, 'links_vencidos', v_vencidos),
    jsonb_build_object('cycle_id', v_app.cycle_id, 'dispatch_source', p_source, 'format', 'video',
                       'rpc_version', 'video_fatia_2')
  );

  RETURN jsonb_build_object(
    'success', true,
    'application_id', v_app.id,
    'email_sent', true,
    'format', 'video',
    'video_due_at', v_due,
    'links_vencidos', v_vencidos
  );
END;
$function$;

REVOKE ALL ON FUNCTION public._convidar_para_video(uuid, uuid, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.set_application_interview_format(p_application_id uuid, p_format text, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_caller_id uuid;
  v_app record;
  v_antes text;
BEGIN
  SELECT m.id INTO v_caller_id FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active = true;
  IF v_caller_id IS NULL OR NOT public.can_by_member(v_caller_id, 'manage_member') THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_member' USING ERRCODE = '42501';
  END IF;
  IF p_format IS NOT NULL AND p_format NOT IN ('live', 'video') THEN
    RAISE EXCEPTION 'Formato inválido: % (live, video ou nulo para seguir a vaga)', p_format;
  END IF;
  IF nullif(btrim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'Motivo obrigatório: a exceção ao formato da vaga fica registrada';
  END IF;

  SELECT sa.id, sa.interview_format_override, sa.cutoff_approved_email_sent_at
    INTO v_app
  FROM public.selection_applications sa
  WHERE sa.id = p_application_id AND sa.organization_id = public.auth_org();
  IF v_app.id IS NULL THEN
    RAISE EXCEPTION 'Application not found';
  END IF;
  IF NOT public._na_avaliacao_geral(p_application_id) THEN
    RETURN jsonb_build_object('success', false, 'reason', 'pilot_track');
  END IF;
  -- Depois do convite, trocar o formato não muda o e-mail que já saiu; oferecer a entrevista ao vivo a quem foi
  -- convidado ao vídeo é outra ação (fatia 4).
  IF v_app.cutoff_approved_email_sent_at IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'reason', 'already_invited',
                              'invited_at', v_app.cutoff_approved_email_sent_at);
  END IF;

  v_antes := public._formato_da_entrevista(p_application_id);
  UPDATE public.selection_applications
     SET interview_format_override = p_format, updated_at = now()
   WHERE id = p_application_id;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (
    v_caller_id, 'selection.interview_format_set', 'selection_application', p_application_id,
    jsonb_build_object('override_before', v_app.interview_format_override, 'override_after', p_format,
                       'effective_before', v_antes, 'effective_after', public._formato_da_entrevista(p_application_id)),
    jsonb_build_object('reason', p_reason)
  );

  RETURN jsonb_build_object('success', true, 'application_id', p_application_id,
                            'format', public._formato_da_entrevista(p_application_id), 'override', p_format);
END;
$function$;

REVOKE ALL ON FUNCTION public.set_application_interview_format(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_application_interview_format(uuid, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.notify_selection_cutoff_approved(p_application_id uuid)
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
  v_first_name text;
  v_objective_done int;
  -- roteamento v1 (#355) — vindo do helper compartilhado (#1595)
  v_resolved_url text;
  v_resolution_path text;
  v_resolved_evaluator_id uuid;
  -- p282 #411 W2a: cron/service context flag (ADR-0028)
  v_is_cron boolean := false;
  -- #1584 A6: o link que vai para o candidato é o do token, não o do Google
  v_dispatch jsonb;
  v_token_url text;
BEGIN
  -- Authority gate — mesmo de dispatch_peer_review_invitations (committee lead OU manage_member).
  SELECT * INTO v_caller FROM public.members WHERE auth_id = auth.uid();
  IF v_caller IS NULL THEN
    -- ADR-0028 cron/service bypass: sessão sem JWT (pg_cron) ou service_role é o caminho
    -- automatizado. Um ghost autenticado tem auth.uid() não-nulo + claims presentes, então cai no
    -- ELSE e levanta.
    IF current_setting('request.jwt.claims', true) IS NULL OR auth.role() = 'service_role' THEN
      v_is_cron := true;  -- v_caller segue NULL → actor_id NULL (linha de sistema)
    ELSE
      RAISE EXCEPTION 'Unauthorized: member not found';
    END IF;
  END IF;

  SELECT * INTO v_app FROM public.selection_applications WHERE id = p_application_id;
  IF v_app IS NULL THEN
    RAISE EXCEPTION 'Application not found';
  END IF;

  IF NOT v_is_cron THEN
    SELECT * INTO v_committee
    FROM public.selection_committee
    WHERE cycle_id = v_app.cycle_id AND member_id = v_caller.id AND role = 'lead';

    IF v_committee IS NULL AND NOT public.can_by_member(v_caller.id, 'manage_member'::text) THEN
      RAISE EXCEPTION 'Unauthorized: must be committee lead or have manage_member';
    END IF;
  END IF;

  -- #2393 fatia 3: candidatura de vaga piloto da linha não recebe o convite da entrevista geral. Recusa
  -- por retorno, como a recusa de gate (#1594): o cron a conta como recusada, e os 2 resgates também.
  IF NOT public._na_avaliacao_geral(p_application_id) THEN
    RETURN jsonb_build_object(
      'success', false,
      'application_id', p_application_id,
      'email_sent', false,
      'reason', 'pilot_track'
    );
  END IF;

  -- Idempotência: disparo único por candidatura
  IF v_app.cutoff_approved_email_sent_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success', true,
      'application_id', p_application_id,
      'email_sent', false,
      'reason', 'already_sent',
      'previously_sent_at', v_app.cutoff_approved_email_sent_at
    );
  END IF;

  IF v_app.email IS NULL THEN
    RAISE EXCEPTION 'Application has no email — cannot dispatch';
  END IF;

  -- #1450 — gate de fase objetiva. NUNCA despachar o convite de agendamento antes de o candidato
  -- ter fechado a fase objetiva. Mantido explícito aqui (além do P0003 do core) porque a mensagem
  -- nomeia o #1450 e é o que o teste de contrato daquele arco afirma. Segue levantando: acontece
  -- ANTES de qualquer emissão, então não há linha de auditoria para perder.
  IF v_app.objective_score_avg IS NULL THEN
    RAISE EXCEPTION 'GATE_NO_SCORE: objective_score_avg not computed for application % — the interview-scheduling invite must not be sent before the objective phase completes (#1450).', p_application_id
      USING ERRCODE = 'P0003';
  END IF;

  SELECT * INTO v_cycle FROM public.selection_cycles WHERE id = v_app.cycle_id;

  -- Vídeo no lugar da entrevista (fatia 2, GP 10/12): na candidatura cujo formato é 'video' (pela vaga ou pela
  -- exceção da gestão), o convite pós-corte é o do vídeo, com link novo do portal e prazo; o link de agenda não
  -- sai. Mesmo carimbo de idempotência, então o cron e os resgates seguem contando um convite por candidatura.
  IF public._formato_da_entrevista(p_application_id) = 'video' THEN
    RETURN public._convidar_para_video(
      p_application_id, v_caller.id, CASE WHEN v_is_cron THEN 'cron' ELSE 'manual' END
    );
  END IF;

  -- ============================================================
  -- #1595 — resolve + emite token + grava a linha de despacho, tudo pela fonte única.
  -- ============================================================
  v_dispatch := public._dispatch_interview_booking_link(
    p_application_id, v_caller.id, CASE WHEN v_is_cron THEN 'cron' ELSE 'manual' END
  );

  IF COALESCE((v_dispatch->>'success')::boolean, false) IS NOT TRUE THEN
    IF v_dispatch->>'failure_code' = 'NO_BOOKING_URL' THEN
      -- Nada foi emitido nem gravado ainda: levantar aqui é seguro e preserva o contrato P0020.
      RAISE EXCEPTION 'CUTOFF_NO_BOOKING_URL: no resolvable booking URL for application % (cycle %, role %); set selection_cycles.interview_booking_url or seed selection_committee with per-evaluator URLs',
        p_application_id, v_app.cycle_id, v_app.role_applied USING ERRCODE = 'P0020';
    END IF;

    -- #1594 — recusa de gate: abortar o e-mail EXPLICITAMENTE, sem exceção. A linha de
    -- gate_attempts que o core acabou de gravar só sobrevive se esta transação commitar.
    RETURN jsonb_build_object(
      'success', false,
      'application_id', p_application_id,
      'email_sent', false,
      'reason', 'gate_refused',
      'gate_failed_code', v_dispatch->>'gate_failed_code',
      'gate_failed_reason', v_dispatch->>'gate_failed_reason',
      'message', v_dispatch->>'message'
    );
  END IF;

  v_token_url            := v_dispatch->>'booking_url';
  v_resolved_url         := v_dispatch->>'resolved_url';
  v_resolution_path      := v_dispatch->>'resolution_path';
  v_resolved_evaluator_id := NULLIF(v_dispatch->>'resolved_evaluator_id', '')::uuid;

  -- Sanidade de threshold (informativa).
  SELECT count(*)::int INTO v_objective_done
  FROM public.selection_evaluations
  WHERE application_id = p_application_id
    AND evaluation_type = 'objective';

  v_first_name := COALESCE(
    NULLIF(trim(v_app.first_name), ''),
    NULLIF(split_part(v_app.applicant_name, ' ', 1), ''),
    'candidato(a)'
  );

  -- Despacho via campaign_send_one_off — #1584 A6: passa o link do TOKEN.
  PERFORM public.campaign_send_one_off(
    p_template_slug := 'selection_cutoff_approved',
    p_to_email := v_app.email,
    p_variables := jsonb_build_object(
      'first_name', v_first_name,
      'interview_booking_url', v_token_url
    ),
    p_metadata := jsonb_build_object(
      'source', 'notify_selection_cutoff_approved',
      'application_id', p_application_id,
      'cycle_id', v_app.cycle_id,
      'cycle_code', v_cycle.cycle_code,
      'objective_done', v_objective_done,
      'research_score', v_app.research_score,
      'resolution_path', v_resolution_path,
      'resolved_evaluator_id', v_resolved_evaluator_id,
      'link_kind', 'governed_token'
    )
  );

  -- Carimbo de idempotência pós-envio.
  UPDATE public.selection_applications
  SET cutoff_approved_email_sent_at = now(),
      updated_at = now()
  WHERE id = p_application_id;

  INSERT INTO public.admin_audit_log (
    actor_id, action, target_type, target_id, changes, metadata
  ) VALUES (
    v_caller.id,
    'selection.cutoff_approved_email_dispatched',
    'selection_application',
    p_application_id,
    jsonb_build_object(
      'cutoff_approved_email_sent_at_before', NULL,
      'cutoff_approved_email_sent_at_after', now(),
      'recipient_email', v_app.email
    ),
    jsonb_build_object(
      'cycle_id', v_app.cycle_id,
      'cycle_code', v_cycle.cycle_code,
      'objective_done', v_objective_done,
      'research_score', v_app.research_score,
      'interview_booking_url', v_resolved_url,
      'resolution_path', v_resolution_path,
      'resolved_evaluator_id', v_resolved_evaluator_id,
      'role_applied', v_app.role_applied,
      'dispatch_source', CASE WHEN v_is_cron THEN 'cron' ELSE 'manual' END,
      'token_prefix', left(COALESCE(v_dispatch->>'token', ''), 8),
      'gate_mode', v_dispatch->>'gate_mode',
      'link_kind', 'governed_token',
      'rpc_version', 'p1594_p1595'
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'application_id', p_application_id,
    'cycle_id', v_app.cycle_id,
    'email_sent', true,
    'recipient_email_redacted', LEFT(v_app.email, 2) || '***' || RIGHT(v_app.email, 4),
    'objective_done', v_objective_done,
    'research_score', v_app.research_score,
    'resolution_path', v_resolution_path,
    'resolved_evaluator_id', v_resolved_evaluator_id,
    'link_kind', 'governed_token',
    'gate_mode', v_dispatch->>'gate_mode',
    'token_expires_at', v_dispatch->>'expires_at'
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public._sync_interview_to_event(p_interview_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_interview record;
  v_app       record;
  v_event_id  uuid;
  v_event_status text;
  v_event_date date;
  v_event_time time;
  v_interviewer_ids uuid[];
BEGIN
  SELECT * INTO v_interview FROM public.selection_interviews WHERE id = p_interview_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- Vídeo no lugar da entrevista: a entrevista por vídeo não tem hora marcada, então não vira evento de agenda.
  IF v_interview.format = 'video' THEN RETURN NULL; END IF;

  SELECT a.*, c.cycle_code AS cycle_code
    INTO v_app
    FROM public.selection_applications a
    LEFT JOIN public.selection_cycles c ON c.id = a.cycle_id
   WHERE a.id = v_interview.application_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  v_event_status := CASE v_interview.status
    WHEN 'completed'   THEN 'completed'
    WHEN 'cancelled'   THEN 'cancelled'
    WHEN 'noshow'      THEN 'cancelled'
    WHEN 'rescheduled' THEN 'cancelled'
    ELSE 'scheduled'
  END;

  IF v_interview.scheduled_at IS NOT NULL THEN
    v_event_date := (v_interview.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::date;
    v_event_time := (v_interview.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::time;
  END IF;

  IF v_interview.calendar_event_id IS NOT NULL AND v_interview.calendar_event_id <> '' THEN
    SELECT id INTO v_event_id
      FROM public.events
     WHERE calendar_event_id = v_interview.calendar_event_id
       AND type = 'entrevista'
     LIMIT 1;
  END IF;

  IF v_event_id IS NULL AND v_event_date IS NOT NULL THEN
    SELECT id INTO v_event_id
      FROM public.events
     WHERE selection_application_id = v_interview.application_id
       AND type = 'entrevista'
       AND date  = v_event_date
       AND (
         time_start IS NULL
         OR ABS(EXTRACT(EPOCH FROM (time_start - v_event_time))) <= 300
       )
     ORDER BY (time_start IS NULL) ASC, ABS(EXTRACT(EPOCH FROM (COALESCE(time_start, v_event_time) - v_event_time))) ASC
     LIMIT 1;
  END IF;

  v_interviewer_ids := NULLIF(v_interview.interviewer_ids, ARRAY[]::uuid[]);

  IF v_event_id IS NOT NULL THEN
    UPDATE public.events
       SET status                   = v_event_status,
           date                     = COALESCE(v_event_date, date),
           time_start               = COALESCE(v_event_time, time_start),
           duration_minutes         = COALESCE(v_interview.duration_minutes, duration_minutes),
           invited_member_ids       = COALESCE(v_interviewer_ids, invited_member_ids),
           selection_application_id = COALESCE(selection_application_id, v_interview.application_id),
           calendar_event_id        = COALESCE(calendar_event_id, NULLIF(v_interview.calendar_event_id, '')),
           updated_at               = now()
     WHERE id = v_event_id;
    RETURN v_event_id;
  END IF;

  IF v_interview.scheduled_at IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_interview.notes IS NOT NULL AND v_interview.notes ILIKE '%[Espelhado%' THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.events (
    type, title, date, time_start, duration_minutes, status,
    audience_level, visibility, nature, source,
    calendar_event_id, invited_member_ids, selection_application_id,
    organization_id, created_at, updated_at
  ) VALUES (
    'entrevista',
    'Entrevista — ' || COALESCE(v_app.applicant_name, 'Candidato')
      || COALESCE(' (' || v_app.cycle_code || ')', ''),
    v_event_date,
    v_event_time,
    COALESCE(v_interview.duration_minutes, 30),
    v_event_status,
    'leadership',
    'leadership',
    'entrevista_selecao',
    'selection_portal',
    NULLIF(v_interview.calendar_event_id, ''),
    v_interviewer_ids,
    v_interview.application_id,
    v_interview.organization_id,
    now(), now()
  )
  RETURNING id INTO v_event_id;

  RETURN v_event_id;
END;
$function$
;

INSERT INTO public.campaign_templates (name, slug, subject, body_html, body_text, target_audience, category, theme, variables)
SELECT 'Convite para a entrevista em vídeo (vídeo no lugar da entrevista)', 'selection_video_invite',
       jsonb_build_object(
         'pt', '{{first_name}}, sua próxima etapa na vaga {{role_label}}: entrevista em vídeo',
         'en', '{{first_name}}, your next step for {{role_label}}: video interview',
         'es', '{{first_name}}, su próxima etapa en la vacante {{role_label}}: entrevista en video'),
       jsonb_build_object(
         'pt', '<p>Olá, {{first_name}}!</p><p>Sua candidatura à vaga <strong>{{role_label}}</strong> passou na avaliação objetiva. A próxima etapa é responder às perguntas da entrevista em vídeo, pelo portal do candidato, no horário que for melhor para você.</p><p><strong>Prazo:</strong> até {{due_date}}.</p><p><a href="{{onboarding_url}}" style="display:inline-block;padding:12px 24px;background:#003B5C;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Abrir o portal</a></p><p><strong>Prefere conversar ao vivo?</strong> No mesmo portal, escolha a entrevista ao vivo. Não precisa justificar.</p><p>O link é pessoal e vale até {{due_date}}. Se ele não abrir, copie e cole no navegador:<br><code>{{onboarding_url}}</code></p><p style="font-size:13px;color:#666;">Caso não tenha mais interesse em seguir no processo seletivo, registre a desistência (withdraw) desta vaga no portal do PMI, em <a href="https://volunteer.pmi.org">volunteer.pmi.org</a>.</p><p>Atenciosamente,<br>Equipe de Seleção, Núcleo IA &amp; GP</p>',
         'en', '<p>Hi, {{first_name}}!</p><p>Your application for <strong>{{role_label}}</strong> passed the objective review. The next step is to answer the interview questions on video, in the candidate portal, at the time that suits you best.</p><p><strong>Deadline:</strong> by {{due_date}} (day/month/year).</p><p><a href="{{onboarding_url}}" style="display:inline-block;padding:12px 24px;background:#003B5C;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Open the portal</a></p><p><strong>Would you rather talk live?</strong> In the same portal, choose the live interview. No reason needed.</p><p>The link is personal and valid until {{due_date}}. If it does not open, copy and paste it into your browser:<br><code>{{onboarding_url}}</code></p><p style="font-size:13px;color:#666;">If you are no longer interested in the selection process, please withdraw from this opening in the PMI portal at <a href="https://volunteer.pmi.org">volunteer.pmi.org</a>.</p><p>Best regards,<br>Selection Team, Núcleo IA &amp; GP</p>',
         'es', '<p>¡Hola, {{first_name}}!</p><p>Su candidatura a la vacante <strong>{{role_label}}</strong> aprobó la evaluación objetiva. La próxima etapa es responder las preguntas de la entrevista en video, en el portal del candidato, en el horario que le resulte mejor.</p><p><strong>Plazo:</strong> hasta el {{due_date}} (día/mes/año).</p><p><a href="{{onboarding_url}}" style="display:inline-block;padding:12px 24px;background:#003B5C;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Abrir el portal</a></p><p><strong>¿Prefiere conversar en vivo?</strong> En el mismo portal, elija la entrevista en vivo. No necesita justificarlo.</p><p>El enlace es personal y vale hasta el {{due_date}}. Si no abre, cópielo y péguelo en el navegador:<br><code>{{onboarding_url}}</code></p><p style="font-size:13px;color:#666;">Si ya no tiene interés en seguir en el proceso de selección, registre el retiro (withdraw) de esta vacante en el portal del PMI, en <a href="https://volunteer.pmi.org">volunteer.pmi.org</a>.</p><p>Atentamente,<br>Equipo de Selección, Núcleo IA &amp; GP</p>'),
       jsonb_build_object(
         'pt', E'Olá, {{first_name}}!\n\nSua candidatura à vaga {{role_label}} passou na avaliação objetiva. A próxima etapa é responder às perguntas da entrevista em vídeo, pelo portal do candidato: {{onboarding_url}}\n\nPrazo: até {{due_date}}.\n\nPrefere conversar ao vivo? No mesmo portal, escolha a entrevista ao vivo. Não precisa justificar.\n\nSe não tiver mais interesse, faça a desistência (withdraw) da vaga em volunteer.pmi.org.',
         'en', E'Hi, {{first_name}}!\n\nYour application for {{role_label}} passed the objective review. The next step is to answer the interview questions on video, in the candidate portal: {{onboarding_url}}\n\nDeadline: by {{due_date}} (day/month/year).\n\nWould you rather talk live? In the same portal, choose the live interview. No reason needed.\n\nIf you are no longer interested, withdraw from the opening at volunteer.pmi.org.',
         'es', E'¡Hola, {{first_name}}!\n\nSu candidatura a la vacante {{role_label}} aprobó la evaluación objetiva. La próxima etapa es responder las preguntas de la entrevista en video, en el portal del candidato: {{onboarding_url}}\n\nPlazo: hasta el {{due_date}} (día/mes/año).\n\n¿Prefiere conversar en vivo? En el mismo portal, elija la entrevista en vivo. No necesita justificarlo.\n\nSi ya no tiene interés, registre el retiro (withdraw) de la vacante en volunteer.pmi.org.'),
       '{"audience": "selection_candidate"}'::jsonb, 'operational', 'selecao',
       '{"first_name": {"type": "text", "required": true}, "role_label": {"type": "text", "required": true}, "onboarding_url": {"type": "text", "required": true}, "due_date": {"type": "text", "required": true}}'::jsonb
 WHERE NOT EXISTS (SELECT 1 FROM public.campaign_templates WHERE slug = 'selection_video_invite');

NOTIFY pgrst, 'reload schema';
