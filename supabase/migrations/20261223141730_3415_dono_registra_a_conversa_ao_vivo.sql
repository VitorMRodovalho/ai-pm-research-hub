-- #3415 (GP, 23/12/2026): o dono da vaga registra a conversa ao vivo marcada.
-- A reserva feita na agenda dele só chegava à plataforma com um script instalado na conta Google de cada líder.
-- Na vaga de linha a conversa registrada não vira evento da liderança (levaria o nome do candidato) nem dispara o
-- lembrete de 1 h ao candidato. A escolha ao vivo com agenda lida fechada passa a avisar o dono (#2188).

CREATE OR REPLACE FUNCTION public._avisar_dono_agenda_fechada(
  p_application_id uuid, p_cycle_id uuid, p_owner_id uuid, p_booking_url text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_dias int;
  v_lida timestamptz;
BEGIN
  -- A regra da #2188: só a leitura que conseguiu ler e tem até 12 h diz que a agenda está fechada.
  SELECT pr.days_open, pr.probed_at INTO v_dias, v_lida
    FROM public.interview_agenda_probes pr
   WHERE pr.booking_url = p_booking_url AND pr.ok
   ORDER BY pr.probed_at DESC LIMIT 1;
  IF v_dias IS DISTINCT FROM 0 OR v_lida < now() - interval '12 hours' THEN RETURN; END IF;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
  VALUES (NULL, 'selection.dispatched_to_closed_agenda', 'selection_application', p_application_id,
          jsonb_build_object('cycle_id', p_cycle_id, 'dispatch_source', 'choose_live_interview_via_token',
                             'resolution_path', 'opportunity_owner', 'resolved_evaluator_id', p_owner_id,
                             'agenda_probed_at', v_lida));
  IF p_owner_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.notifications n
     WHERE n.recipient_id = p_owner_id AND n.type = 'system_alert'
       AND n.source_type = 'interview_agenda_closed' AND n.created_at >= now() - interval '24 hours'
  ) THEN
    PERFORM public.create_notification(
      p_owner_id, 'system_alert',
      'Convite de entrevista enviado para a sua agenda sem horário livre',
      'Um candidato acabou de receber o link da sua agenda de entrevistas, e a última leitura dela mostrava 0 dias com horário livre. Abra horários na agenda para que ele consiga marcar.',
      '/minhas-vagas', 'interview_agenda_closed', p_application_id);
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public._avisar_dono_agenda_fechada(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.set_opening_interview_time(p_application_id uuid, p_scheduled_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_caller uuid;
  v_person uuid;
  v_app record;
  v_opp record;
  v_id uuid;
  v_antes timestamptz;
BEGIN
  SELECT m.id, m.person_id INTO v_caller, v_person
    FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active;
  IF v_caller IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized'); END IF;

  SELECT sa.id, sa.vep_opportunity_id, sa.cycle_id, sa.organization_id, sa.status
    INTO v_app FROM public.selection_applications sa
   WHERE sa.id = p_application_id AND sa.anonymized_at IS NULL
     FOR UPDATE;
  SELECT vo.opportunity_id, vo.initiative_id, vo.interview_owner_member_id INTO v_opp
    FROM public.vep_opportunities vo
   WHERE vo.opportunity_id = v_app.vep_opportunity_id AND vo.cycle_id = v_app.cycle_id
     AND vo.evaluation_track = 'line_pilot';
  -- só o dono da vaga registra: a mesma regra de set_opening_interview_notes, sem dizer se a candidatura existe
  IF v_opp.opportunity_id IS NULL OR v_opp.initiative_id IS NULL
     OR NOT (v_opp.interview_owner_member_id IS NOT DISTINCT FROM v_caller
             OR EXISTS (SELECT 1 FROM public.engagements e
                         WHERE e.person_id = v_person AND e.initiative_id = v_opp.initiative_id
                           AND e.role = 'leader' AND e.status = 'active'))
     OR NOT public.rls_can_see_initiative(v_opp.initiative_id) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;
  IF public.selection_coi_recused(v_caller, v_app.cycle_id) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'recused_conflict_of_interest');
  END IF;
  IF v_app.status IN ('approved', 'rejected', 'converted', 'withdrawn', 'cancelled', 'waitlist') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'application_closed');
  END IF;
  IF public._formato_da_entrevista(v_app.id) <> 'live' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_live_format');
  END IF;
  IF p_scheduled_at < now() - interval '60 days' OR p_scheduled_at > now() + interval '120 days' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'out_of_range');
  END IF;

  SELECT si.id, si.scheduled_at INTO v_id, v_antes FROM public.selection_interviews si
   WHERE si.application_id = v_app.id AND si.format = 'live' AND si.status = 'scheduled'
   ORDER BY si.created_at DESC LIMIT 1;

  IF p_scheduled_at IS NULL THEN
    IF v_id IS NULL THEN RETURN jsonb_build_object('ok', true, 'scheduled_at', NULL); END IF;
    UPDATE public.selection_interviews SET status = 'cancelled' WHERE id = v_id;
    UPDATE public.selection_applications SET interview_status = 'none', updated_at = now()
     WHERE id = v_app.id AND interview_status IN ('scheduled', 'rescheduled');
  ELSIF v_id IS NOT NULL THEN
    UPDATE public.selection_interviews SET scheduled_at = p_scheduled_at WHERE id = v_id;
  ELSE
    -- Sem interviewer_ids, como na sincronização da agenda: a cobrança de entrevista atrasada leva a uma tela da
    -- comissão que o dono da vaga não abre. Quem registrou fica na auditoria.
    INSERT INTO public.selection_interviews (application_id, interviewer_ids, scheduled_at, duration_minutes, status, format, organization_id)
    VALUES (v_app.id, ARRAY[]::uuid[], p_scheduled_at, 30, 'scheduled', 'live', v_app.organization_id)
    RETURNING id INTO v_id;
  END IF;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (v_caller, 'selection.owner_interview_time_set', 'selection_application', v_app.id,
          jsonb_build_object('before', v_antes, 'after', p_scheduled_at),
          jsonb_build_object('issue', 3415, 'opportunity_id', v_opp.opportunity_id, 'interview_id', v_id));
  RETURN jsonb_build_object('ok', true, 'scheduled_at', p_scheduled_at);
END;
$function$;

REVOKE ALL ON FUNCTION public.set_opening_interview_time(uuid, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_opening_interview_time(uuid, timestamptz) TO authenticated;

CREATE OR REPLACE FUNCTION public.choose_live_interview_via_token(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_token public.onboarding_tokens%ROWTYPE;
  v_app record;
  v_dispatch jsonb;
  v_url text;
  v_path text;
  v_dono uuid;
BEGIN
  SELECT * INTO v_token
  FROM public.onboarding_tokens
  WHERE token = p_token
    AND expires_at > now()
    AND 'profile_completion' = ANY(scopes);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid token' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_token.source_type <> 'pmi_application' THEN
    RAISE EXCEPTION 'Token source_type % does not support interview booking', v_token.source_type;
  END IF;

  SELECT sa.id, sa.email, sa.first_name, sa.applicant_name, sa.cycle_id, sa.status, sa.video_due_at,
         sa.interview_format_override, sa.role_applied, vo.title AS opportunity_title
    INTO v_app
  FROM public.selection_applications sa
  LEFT JOIN public.vep_opportunities vo ON vo.opportunity_id = sa.vep_opportunity_id
  WHERE sa.id = v_token.source_id;
  IF v_app.id IS NULL THEN
    RAISE EXCEPTION 'Application not found';
  END IF;

  IF public._formato_da_entrevista(v_app.id) <> 'video' THEN
    RETURN jsonb_build_object('success', false, 'failure_code', 'NOT_VIDEO_FORMAT');
  END IF;
  IF v_app.video_due_at IS NULL THEN
    RETURN jsonb_build_object('success', false, 'failure_code', 'NOT_INVITED');
  END IF;
  IF EXISTS (SELECT 1 FROM public.selection_interviews si WHERE si.application_id = v_app.id AND si.format = 'video') THEN
    RETURN jsonb_build_object('success', false, 'failure_code', 'ALREADY_SUBMITTED');
  END IF;
  IF v_app.status IN ('approved', 'rejected', 'converted', 'withdrawn', 'cancelled', 'waitlist') THEN
    RETURN jsonb_build_object('success', false, 'failure_code', 'APPLICATION_CLOSED');
  END IF;

  -- #3301: no piloto, a conversa de fit é com o dono da vaga, pela agenda dele (#3264), nunca pelo link de agenda
  -- geral. Sem agenda cadastrada, nada muda e a pessoa continua na trilha do vídeo.
  IF NOT public._na_avaliacao_geral(v_app.id) THEN
    SELECT r.url, r.path, r.evaluator_id INTO v_url, v_path, v_dono
    FROM public.resolve_interview_booking_url(v_app.id) AS r(url, path, evaluator_id);
    IF v_url IS NULL OR v_path IS DISTINCT FROM 'opportunity_owner' THEN
      RETURN jsonb_build_object('success', false, 'failure_code', 'NO_BOOKING_URL');
    END IF;

    UPDATE public.selection_applications
       SET interview_format_override = 'live', updated_at = now()
     WHERE id = v_app.id;

    PERFORM public.campaign_send_one_off(
      p_template_slug := 'selection_fit_live_chosen',
      p_to_email := v_app.email,
      p_variables := jsonb_build_object(
        'first_name', COALESCE(NULLIF(trim(v_app.first_name), ''), NULLIF(split_part(v_app.applicant_name, ' ', 1), ''), 'candidato(a)'),
        'role_label', public._rotulo_da_vaga(v_app.opportunity_title, v_app.role_applied),
        'interview_booking_url', v_url
      ),
      p_metadata := jsonb_build_object(
        'source', 'choose_live_interview_via_token',
        'application_id', v_app.id,
        'link_kind', 'opportunity_owner'
      )
    );

    -- #3415: este caminho não passa por _dispatch_interview_booking_link, então o aviso de agenda fechada sai daqui.
    PERFORM public._avisar_dono_agenda_fechada(v_app.id, v_app.cycle_id, v_dono, v_url);

    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
    VALUES (
      NULL, 'selection.live_interview_chosen', 'selection_application', v_app.id,
      jsonb_build_object('override_before', v_app.interview_format_override, 'override_after', 'live'),
      jsonb_build_object('cycle_id', v_app.cycle_id, 'source', 'candidate', 'video_due_at', v_app.video_due_at,
                         'part', 'fit', 'link_kind', 'opportunity_owner')
    );

    RETURN jsonb_build_object('success', true, 'booking_url', v_url, 'expires_at', NULL,
                              'email_sent', true, 'format', 'live');
  END IF;

  -- O link de agenda primeiro: se não houver agenda (NO_BOOKING_URL) ou o portão recusar, nada muda e a pessoa
  -- continua na trilha do vídeo.
  v_dispatch := public._dispatch_interview_booking_link(v_app.id, NULL, 'pmi_onboarding_portal_live_choice');
  -- Fatia 3b: à pessoa anônima no portal, só um código estável. O motivo interno do portão, a mensagem e o id da
  -- candidatura ficam em gate_attempts e no log de despacho.
  IF COALESCE((v_dispatch->>'success')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false,
                              'failure_code', CASE WHEN v_dispatch->>'failure_code' = 'NO_BOOKING_URL'
                                                   THEN 'NO_BOOKING_URL' ELSE 'GATE_REFUSED' END);
  END IF;

  UPDATE public.selection_applications
     SET interview_format_override = 'live', updated_at = now()
   WHERE id = v_app.id;

  -- O e-mail de agenda de sempre: só o slug é contrato daqui; o texto é do template.
  PERFORM public.campaign_send_one_off(
    p_template_slug := 'selection_cutoff_approved',
    p_to_email := v_app.email,
    p_variables := jsonb_build_object(
      'first_name', COALESCE(NULLIF(trim(v_app.first_name), ''), NULLIF(split_part(v_app.applicant_name, ' ', 1), ''), 'candidato(a)'),
      'interview_booking_url', v_dispatch->>'booking_url'
    ),
    p_metadata := jsonb_build_object(
      'source', 'choose_live_interview_via_token',
      'application_id', v_app.id,
      'link_kind', 'governed_token'
    )
  );

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (
    NULL, 'selection.live_interview_chosen', 'selection_application', v_app.id,
    jsonb_build_object('override_before', v_app.interview_format_override, 'override_after', 'live'),
    jsonb_build_object('cycle_id', v_app.cycle_id, 'source', 'candidate', 'video_due_at', v_app.video_due_at,
                       'token_prefix', left(COALESCE(v_dispatch->>'token', ''), 8))
  );

  -- A pessoa vê só a URL governada e a validade: nem destino cru, nem token isolado, nem ids internos.
  RETURN jsonb_build_object('success', true,
                            'booking_url', v_dispatch->>'booking_url',
                            'expires_at', v_dispatch->>'expires_at',
                            'email_sent', true,
                            'format', 'live');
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
  -- #3415: a conversa da vaga de linha é do dono da vaga; o evento levaria o nome do candidato à agenda da liderança.
  IF NOT public._na_avaliacao_geral(v_interview.application_id) THEN RETURN NULL; END IF;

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
$function$;

CREATE OR REPLACE FUNCTION public.process_interview_reminders_1h()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_intv record;
  v_app record;
  v_first_name text;
  v_time_str text;
  v_sent int := 0;
  v_processed jsonb := '[]'::jsonb;
  v_errors jsonb := '[]'::jsonb;
BEGIN
  FOR v_intv IN
    SELECT si.id, si.scheduled_at, si.application_id
    FROM public.selection_interviews si
    WHERE si.status = 'scheduled'
      AND si.reminder_sent_at_1h IS NULL
      -- #3415: na vaga de linha o lembrete ao candidato não foi decidido; até lá, não sai.
      AND public._na_avaliacao_geral(si.application_id)
      AND si.scheduled_at BETWEEN now() + interval '30 minutes' AND now() + interval '90 minutes'
    ORDER BY si.scheduled_at
  LOOP
    SELECT id, applicant_name, first_name, email INTO v_app
    FROM public.selection_applications WHERE id = v_intv.application_id;
    IF v_app.id IS NULL OR v_app.email IS NULL THEN CONTINUE; END IF;

    v_first_name := COALESCE(
      NULLIF(trim(v_app.first_name), ''),
      NULLIF(split_part(v_app.applicant_name, ' ', 1), ''),
      'candidato(a)'
    );
    v_time_str := to_char(v_intv.scheduled_at AT TIME ZONE 'America/Sao_Paulo', 'HH24:MI');

    BEGIN
      PERFORM public.campaign_send_one_off(
        p_template_slug := 'interview_reminder_1h',
        p_to_email := v_app.email,
        p_variables := jsonb_build_object(
          'first_name', v_first_name,
          'time_str', v_time_str
        ),
        p_metadata := jsonb_build_object(
          'source', 'process_interview_reminders_1h',
          'application_id', v_app.id,
          'interview_id', v_intv.id,
          'scheduled_at', v_intv.scheduled_at
        )
      );

      UPDATE public.selection_interviews
      SET reminder_sent_at_1h = now()
      WHERE id = v_intv.id;

      v_sent := v_sent + 1;
      v_processed := v_processed || jsonb_build_object(
        'interview_id', v_intv.id,
        'applicant_name', v_app.applicant_name,
        'scheduled_at', v_intv.scheduled_at,
        'time_str', v_time_str
      );

      -- Resend rate limit 5rps — small sleep between dispatches
      PERFORM pg_sleep(0.3);
    EXCEPTION WHEN OTHERS THEN
      v_errors := v_errors || jsonb_build_object(
        'interview_id', v_intv.id,
        'error', SQLERRM
      );
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'success', true,
    'reminders_sent', v_sent,
    'processed', v_processed,
    'errors', v_errors,
    'run_at', now()
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_opening_progress(p_opportunity_id text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_caller_id uuid;
  v_org uuid;
  v_app record;
  v_rows jsonb := '{}'::jsonb;
BEGIN
  SELECT m.id INTO v_caller_id
  FROM public.members m
  WHERE m.auth_id = auth.uid() AND m.is_active = true;
  v_org := public.auth_org();
  IF v_caller_id IS NULL OR v_org IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  FOR v_app IN
    SELECT sa.id, sa.video_due_at,
           (SELECT min(si.created_at) FROM public.selection_interviews si
             WHERE si.application_id = sa.id AND si.format = 'video') AS video_em,
           public._formato_da_entrevista(sa.id) = 'live' AS ao_vivo,
           (SELECT max(si.scheduled_at) FROM public.selection_interviews si
             WHERE si.application_id = sa.id AND si.format = 'live' AND si.status = 'scheduled') AS conversa_em
    FROM public.vep_opportunities vo
    JOIN public.selection_applications sa
      ON sa.vep_opportunity_id = vo.opportunity_id
     AND sa.cycle_id = vo.cycle_id
    WHERE vo.initiative_id IS NOT NULL
      AND vo.evaluation_track = 'line_pilot'
      AND vo.organization_id = v_org
      AND sa.organization_id = v_org
      AND sa.anonymized_at IS NULL
      AND sa.status NOT IN ('approved', 'rejected', 'converted', 'withdrawn', 'cancelled')
      AND (p_opportunity_id IS NULL OR vo.opportunity_id = p_opportunity_id)
      AND public.can_by_member(v_caller_id, 'view_opening_applications', 'initiative', vo.initiative_id)
      AND public.rls_can_see_initiative(vo.initiative_id)
      AND NOT public.selection_coi_recused(v_caller_id, sa.cycle_id)
  LOOP
    PERFORM public._log_opening_application_access(
      v_app.id, v_caller_id, ARRAY['evaluation_progress', 'video_due_at', 'live_scheduled_at'], 'get_opening_progress');

    v_rows := v_rows || jsonb_build_object(v_app.id::text, jsonb_build_object(
      'video_due_at', v_app.video_due_at,
      'video_submitted_at', v_app.video_em,
      'live', v_app.ao_vivo AND v_app.video_em IS NULL,
      'live_scheduled_at', v_app.conversa_em,
      'parts', COALESCE((
        SELECT jsonb_object_agg(p.part, jsonb_build_object(
                 'assigned', p.pedidas, 'submitted', p.enviadas,
                 'open', p.aberta, 'due_at', p.prazo,
                 'mine', CASE WHEN p.minha_enviada THEN 'done'
                              WHEN p.minha AND p.aberta THEN 'pending'
                              WHEN p.minha THEN 'waiting' END))
          FROM (
            SELECT a.part, count(*) AS pedidas, count(*) FILTER (WHERE a.enviada) AS enviadas,
                   (a.part <> 'fit' OR public._fit_aberto(v_app.id)) AS aberta,
                   min(a.due_at) FILTER (WHERE NOT a.enviada) AS prazo,
                   bool_or(a.evaluator_member_id = v_caller_id
                           AND public._avaliador_do_piloto(v_caller_id, v_app.id, a.part)) AS minha,
                   bool_or(a.evaluator_member_id = v_caller_id AND a.enviada) AS minha_enviada
              FROM (
                SELECT s.part, s.evaluator_member_id, s.due_at,
                       EXISTS (SELECT 1 FROM public.selection_evaluations e
                                WHERE e.application_id = s.application_id AND e.evaluator_id = s.evaluator_member_id
                                  AND e.evaluation_type = s.part AND e.submitted_at IS NOT NULL) AS enviada
                  FROM public.selection_evaluation_assignments s
                 WHERE s.application_id = v_app.id AND s.withdrawn_at IS NULL
              ) a
             GROUP BY a.part
          ) p), '{}'::jsonb)
    ));
  END LOOP;

  RETURN jsonb_build_object('progress', v_rows);
END;
$function$;
