-- Vídeo no lugar da entrevista, fatia 3: entrega das respostas, escolha do ao vivo e o que o portal precisa ler.
-- Decisões do GP (10/12/2026): D2 o candidato pede o ao vivo sem justificar; D3 um avaliador por vídeo; D5 os 5
-- pilares ficam no portal e a nota usa os mesmos critérios da entrevista. Decisões do orquestrador (10/12/2026):
-- entrega por botão explícito, com regravação livre até enviar; ao escolher o ao vivo, o e-mail de agenda de
-- sempre e a URL na tela.
--
--   1. submit_video_answers_via_token(token): a vaga em vídeo, convidada, com os 5 pilares enviados e o prazo vivo,
--      vira UMA linha selection_interviews format='video' status='pending', sem data e sem entrevistador (quem lança
--      a nota é designado por submit_interview_scores, #1972/#2542). Recibo por e-mail. Idempotente;
--   2. choose_live_interview_via_token(token): antes de entregar, a pessoa troca para o ao vivo sem justificar:
--      o mesmo link de agenda do convite ao vivo (_dispatch_interview_booking_link), o mesmo e-mail
--      (selection_cutoff_approved) e a URL na resposta. A exceção fica gravada como 'live', com auditoria;
--   3. register_video_screening: depois da entrega, regravar é recusado (o que o avaliador vê não muda por baixo);
--   4. consume_onboarding_token: o portal passa a ler o formato, o prazo e a data da entrega;
--      get_application_interviews: a tela de seleção passa a ler o formato e a data de criação da linha;
--   5. template selection_video_received em pt, en e es.
--
-- O texto do consentimento de voz (D6) não muda aqui.

CREATE OR REPLACE FUNCTION public.submit_video_answers_via_token(p_token text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_token public.onboarding_tokens%ROWTYPE;
  v_app record;
  v_enviados int;
  v_interview_id uuid;
BEGIN
  SELECT * INTO v_token
  FROM public.onboarding_tokens
  WHERE token = p_token
    AND expires_at > now()
    AND 'video_screening' = ANY(scopes);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid token' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_token.source_type <> 'pmi_application' THEN
    RAISE EXCEPTION 'Token source_type % does not support video answers', v_token.source_type;
  END IF;

  SELECT sa.id, sa.email, sa.first_name, sa.applicant_name, sa.role_applied, sa.organization_id, sa.cycle_id,
         sa.status, sa.video_due_at, vo.title AS opportunity_title
    INTO v_app
  FROM public.selection_applications sa
  LEFT JOIN public.vep_opportunities vo ON vo.opportunity_id = sa.vep_opportunity_id
  WHERE sa.id = v_token.source_id;
  IF v_app.id IS NULL THEN
    RAISE EXCEPTION 'Application not found';
  END IF;

  -- Idempotência: entregue uma vez, a segunda chamada devolve a mesma entrega.
  SELECT si.id INTO v_interview_id
  FROM public.selection_interviews si
  WHERE si.application_id = v_app.id AND si.format = 'video'
  ORDER BY si.created_at
  LIMIT 1;
  IF v_interview_id IS NOT NULL THEN
    RETURN jsonb_build_object('success', true, 'already_submitted', true, 'interview_id', v_interview_id);
  END IF;

  IF public._formato_da_entrevista(v_app.id) <> 'video' THEN
    RETURN jsonb_build_object('success', false, 'failure_code', 'NOT_VIDEO_FORMAT');
  END IF;
  IF v_app.video_due_at IS NULL THEN
    RETURN jsonb_build_object('success', false, 'failure_code', 'NOT_INVITED');
  END IF;
  IF v_app.video_due_at <= now() THEN
    RETURN jsonb_build_object('success', false, 'failure_code', 'DUE_DATE_PASSED', 'video_due_at', v_app.video_due_at);
  END IF;
  IF v_app.status IN ('approved', 'rejected', 'converted', 'withdrawn', 'cancelled', 'waitlist') THEN
    RETURN jsonb_build_object('success', false, 'failure_code', 'APPLICATION_CLOSED', 'application_status', v_app.status);
  END IF;

  SELECT count(DISTINCT vs.pillar)::int INTO v_enviados
  FROM public.pmi_video_screenings vs
  WHERE vs.application_id = v_app.id
    AND vs.pillar IN ('background', 'communication', 'proactivity', 'teamwork', 'culture_alignment')
    AND vs.status IN ('uploaded', 'transcribing', 'transcribed');
  IF v_enviados < 5 THEN
    RETURN jsonb_build_object('success', false, 'failure_code', 'MISSING_PILLARS', 'uploaded', v_enviados, 'required', 5);
  END IF;

  INSERT INTO public.selection_interviews (application_id, interviewer_ids, status, format, organization_id, duration_minutes)
  VALUES (v_app.id, ARRAY[]::uuid[], 'pending', 'video', v_app.organization_id, NULL)
  RETURNING id INTO v_interview_id;

  PERFORM public.campaign_send_one_off(
    p_template_slug := 'selection_video_received',
    p_to_email := v_app.email,
    p_variables := jsonb_build_object(
      'first_name', COALESCE(NULLIF(trim(v_app.first_name), ''), NULLIF(split_part(v_app.applicant_name, ' ', 1), ''), 'candidato(a)'),
      'role_label', public._rotulo_da_vaga(v_app.opportunity_title, v_app.role_applied)
    ),
    p_metadata := jsonb_build_object(
      'source', 'submit_video_answers_via_token',
      'application_id', v_app.id,
      'interview_id', v_interview_id
    )
  );

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (
    NULL, 'selection.video_answers_submitted', 'selection_application', v_app.id,
    jsonb_build_object('interview_id', v_interview_id, 'pillars_uploaded', v_enviados),
    jsonb_build_object('cycle_id', v_app.cycle_id, 'video_due_at', v_app.video_due_at, 'source', 'pmi_onboarding_portal')
  );

  RETURN jsonb_build_object('success', true, 'already_submitted', false, 'interview_id', v_interview_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.submit_video_answers_via_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_video_answers_via_token(text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.choose_live_interview_via_token(p_token text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_token public.onboarding_tokens%ROWTYPE;
  v_app record;
  v_dispatch jsonb;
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
         sa.interview_format_override
    INTO v_app
  FROM public.selection_applications sa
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
    RETURN jsonb_build_object('success', false, 'failure_code', 'APPLICATION_CLOSED', 'application_status', v_app.status);
  END IF;

  -- O link de agenda primeiro: se não houver agenda (NO_BOOKING_URL) ou o portão recusar, nada muda e a pessoa
  -- continua na trilha do vídeo.
  v_dispatch := public._dispatch_interview_booking_link(v_app.id, NULL, 'pmi_onboarding_portal_live_choice');
  IF COALESCE((v_dispatch->>'success')::boolean, false) IS NOT TRUE THEN
    RETURN (v_dispatch - 'resolved_url' - 'token' - 'resolved_evaluator_id');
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

  -- A pessoa nunca vê o destino cru nem o token isolado: só a URL governada.
  RETURN (v_dispatch - 'resolved_url' - 'token' - 'resolved_evaluator_id')
         || jsonb_build_object('email_sent', true, 'format', 'live');
END;
$function$;

REVOKE ALL ON FUNCTION public.choose_live_interview_via_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.choose_live_interview_via_token(text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.register_video_screening(
  p_token text,
  p_pillar text,
  p_question_index integer,
  p_question_text text,
  p_storage_provider text,
  p_drive_file_id text DEFAULT NULL,
  p_drive_folder_id text DEFAULT NULL,
  p_drive_file_name text DEFAULT NULL,
  p_youtube_url text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_token_row onboarding_tokens%ROWTYPE;
  v_application_id uuid;
  v_screening_id uuid;
  v_status text;
BEGIN
  SELECT * INTO v_token_row
  FROM onboarding_tokens
  WHERE token = p_token
    AND expires_at > now()
    AND 'video_screening' = ANY(scopes);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid token or missing video_screening scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF v_token_row.source_type <> 'pmi_application' THEN
    RAISE EXCEPTION 'Token source_type does not support video screening (got %)', v_token_row.source_type;
  END IF;

  v_application_id := v_token_row.source_id;

  -- Vídeo no lugar da entrevista (fatia 3): regravar é livre até a entrega; depois dela, o que o avaliador vê
  -- não muda por baixo.
  IF EXISTS (
    SELECT 1 FROM selection_interviews si
    WHERE si.application_id = v_application_id AND si.format = 'video'
  ) THEN
    RAISE EXCEPTION 'VIDEO_ALREADY_SUBMITTED: as respostas em vídeo já foram enviadas'
      USING ERRCODE = 'check_violation';
  END IF;

  v_status := CASE
    WHEN p_storage_provider = 'opted_out' THEN 'opted_out'
    ELSE 'uploaded'
  END;

  IF p_storage_provider = 'google_drive' AND p_drive_file_id IS NULL THEN
    RAISE EXCEPTION 'drive_file_id required when storage_provider=google_drive';
  END IF;
  IF p_storage_provider = 'youtube_unlisted' AND p_youtube_url IS NULL THEN
    RAISE EXCEPTION 'youtube_url required when storage_provider=youtube_unlisted';
  END IF;

  INSERT INTO pmi_video_screenings (
    application_id, pillar, question_index, question_text,
    storage_provider, drive_file_id, drive_folder_id, drive_file_name, youtube_url,
    status, uploaded_at
  ) VALUES (
    v_application_id, p_pillar, p_question_index, p_question_text,
    p_storage_provider, p_drive_file_id, p_drive_folder_id, p_drive_file_name, p_youtube_url,
    v_status,
    CASE WHEN v_status = 'uploaded' THEN now() ELSE NULL END
  )
  ON CONFLICT (application_id, pillar, question_index) DO UPDATE SET
    storage_provider = EXCLUDED.storage_provider,
    drive_file_id = EXCLUDED.drive_file_id,
    drive_folder_id = EXCLUDED.drive_folder_id,
    drive_file_name = EXCLUDED.drive_file_name,
    youtube_url = EXCLUDED.youtube_url,
    status = EXCLUDED.status,
    uploaded_at = EXCLUDED.uploaded_at,
    failure_reason = NULL,
    retry_count = 0,
    updated_at = now()
  RETURNING id INTO v_screening_id;

  RETURN jsonb_build_object(
    'screening_id', v_screening_id,
    'status', v_status,
    'success', true
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.consume_onboarding_token(p_token text)
 RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_token_row onboarding_tokens%ROWTYPE;
  v_app selection_applications%ROWTYPE;
  v_cycle selection_cycles%ROWTYPE;
  v_progress jsonb;
  v_video_screenings jsonb;
  v_step_catalog jsonb;
  v_member_id uuid;
  v_journey_member uuid;
  v_member_auth_id uuid;
  v_primary_email text;
  v_result jsonb;
BEGIN
  UPDATE onboarding_tokens
     SET consumed_at = COALESCE(consumed_at, now()),
         last_accessed_at = now(),
         access_count = access_count + 1
   WHERE token = p_token
     AND expires_at > now()
  RETURNING * INTO v_token_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid or expired token'
      USING ERRCODE = 'invalid_authorization_specification';
  END IF;

  IF v_token_row.source_type = 'pmi_application' THEN
    SELECT * INTO v_app
    FROM selection_applications
    WHERE id = v_token_row.source_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Token references missing application';
    END IF;

    SELECT * INTO v_cycle
    FROM selection_cycles
    WHERE id = v_app.cycle_id;

    v_journey_member := public._application_journey_member(v_app.id);

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'step_key', op.step_key,
      'status', op.status,
      'completed_at', op.completed_at,
      'evidence_url', op.evidence_url,
      'notes', op.notes
    ) ORDER BY op.created_at), '[]'::jsonb)
    INTO v_progress
    FROM onboarding_progress op
    -- Jornadas fatia F1: a jornada é do membro, não da candidatura. A renovação aprovada não tem linha própria e o
    -- portal mostrava 0 etapas; agora lista as do membro (_application_journey_member). Sem membro, lista vazia.
    WHERE op.member_id = v_journey_member;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'pillar', vs.pillar,
      'question_index', vs.question_index,
      'status', vs.status,
      'uploaded_at', vs.uploaded_at
    ) ORDER BY vs.question_index, vs.created_at), '[]'::jsonb)
    INTO v_video_screenings
    FROM pmi_video_screenings vs
    WHERE vs.application_id = v_app.id;

    -- #2273 defeito A — o CATALOGO, que e onde os rotulos sempre estiveram.
    -- Vai inteiro, sem filtrar por papel: quem decide quais passos a pessoa tem e
    -- `onboarding_progress`, ja semeado. Filtrar aqui duplicaria a regra de elegibilidade em
    -- dois lugares, e a copia e que envelhece.
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'key', os.id,
      'step_order', os.step_order,
      'icon', os.icon,
      'is_required', os.is_required,
      'applies_to_role', os.applies_to_role,
      'closed_by', os.closed_by,
      'label', jsonb_build_object(
        'pt-BR', os.label_pt, 'en-US', os.label_en, 'es-LATAM', os.label_es
      ),
      'description', jsonb_build_object(
        'pt-BR', os.description_pt, 'en-US', os.description_en, 'es-LATAM', os.description_es
      )
    ) ORDER BY os.step_order), '[]'::jsonb)
    INTO v_step_catalog
    FROM onboarding_steps os;

    -- #2273 defeito B — o estado de conta, para o portal poder dizer COM QUAL e-mail entrar.
    v_member_id := public._portal_member_for_application(v_app.id);
    IF v_member_id IS NOT NULL THEN
      SELECT m.auth_id,
             COALESCE(
               (SELECT me.email::text FROM public.member_emails me
                 WHERE me.member_id = m.id AND me.is_primary IS TRUE LIMIT 1),
               m.email
             )
        INTO v_member_auth_id, v_primary_email
      FROM public.members m WHERE m.id = v_member_id;
    END IF;

    v_result := jsonb_build_object(
      'source_type', 'pmi_application',
      'scopes', v_token_row.scopes,
      'application', jsonb_build_object(
        'id', v_app.id,
        'applicant_name', v_app.applicant_name,
        'email', v_app.email,
        'phone', v_app.phone,
        'linkedin_url', v_app.linkedin_url,
        'credly_url', v_app.credly_url,
        'role_applied', v_app.role_applied,
        'cycle_id', v_app.cycle_id,
        'has_consent', v_app.consent_ai_analysis_at IS NOT NULL
                       AND v_app.consent_ai_analysis_revoked_at IS NULL,
        'has_revoked', v_app.consent_ai_analysis_revoked_at IS NOT NULL,
        'has_voice_biometric_consent', v_app.consent_voice_biometric_at IS NOT NULL
                       AND v_app.consent_voice_biometric_revoked_at IS NULL,
        'has_voice_biometric_revoked', v_app.consent_voice_biometric_revoked_at IS NOT NULL,
        'status', v_app.status,
        -- Vídeo no lugar da entrevista (fatia 3): formato efetivo, prazo e entrega, para o portal.
        'interview_format', public._formato_da_entrevista(v_app.id),
        'video_due_at', v_app.video_due_at,
        'video_submitted_at', (SELECT min(si.created_at) FROM public.selection_interviews si
                                WHERE si.application_id = v_app.id AND si.format = 'video')
      ),
      'cycle', jsonb_build_object(
        'id', v_cycle.id,
        'cycle_code', v_cycle.cycle_code,
        'title', v_cycle.title,
        'phase', v_cycle.phase,
        'onboarding_steps', v_cycle.onboarding_steps
      ),
      'step_catalog', v_step_catalog,
      -- #2393 A2: a vaga da candidatura, para o portal mostrar o período e os passos da trilha no lugar do ciclo.
      'opening', (SELECT jsonb_build_object(
                    'opportunity_id', vo.opportunity_id, 'title', vo.title,
                    'start_date', vo.start_date, 'end_date', vo.end_date,
                    'evaluation_track', vo.evaluation_track, 'video_invite_by', vo.video_invite_by,
                    -- o prazo do resultado do piloto, contado da emissão deste token (a mesma regra do prazo do link)
                    'result_by', CASE WHEN vo.evaluation_track = 'line_pilot'
                                      THEN (v_token_row.issued_at + public._prazo_do_resultado_do_piloto())::date END)
                  FROM public.vep_opportunities vo WHERE vo.opportunity_id = v_app.vep_opportunity_id),
      'account_state', jsonb_build_object(
        'member_exists',     v_member_id IS NOT NULL,
        'has_account',       v_member_auth_id IS NOT NULL,
        'masked_email',      public._mask_email(v_primary_email),
        'can_request_setup', v_member_id IS NOT NULL
                             AND v_member_auth_id IS NULL
                             AND v_app.status = 'approved'
      ),
      'onboarding_progress', v_progress,
      'video_screenings', v_video_screenings,
      'token_metadata', jsonb_build_object(
        'access_count', v_token_row.access_count,
        'expires_at', v_token_row.expires_at,
        'first_access', v_token_row.consumed_at = v_token_row.last_accessed_at
      )
    );

  ELSIF v_token_row.source_type IN ('initiative_invitation', 'direct_assignment') THEN
    v_result := jsonb_build_object(
      'source_type', v_token_row.source_type,
      'scopes', v_token_row.scopes,
      'pending_implementation', true,
      'message', 'Esse fluxo ainda não está ativo. Aguarde comunicação.'
    );

  ELSE
    RAISE EXCEPTION 'Unknown source_type: %', v_token_row.source_type;
  END IF;

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_application_interviews(p_application_id uuid)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_cycle_id uuid;
  v_is_committee boolean;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: member not found';
  END IF;

  SELECT cycle_id INTO v_cycle_id FROM public.selection_applications WHERE id = p_application_id;
  IF v_cycle_id IS NULL THEN
    RAISE EXCEPTION 'Application not found';
  END IF;

  -- #1383 W4 (taxonomy §2.4): widen from GP-only to committee, per this tool's own
  -- docstring ("Used by committee to coordinate"). A committee member of THIS
  -- application's cycle may read its interviews; platform admins keep global access.
  SELECT EXISTS (
    SELECT 1 FROM public.selection_committee
    WHERE cycle_id = v_cycle_id AND member_id = v_caller_id
  ) INTO v_is_committee;

  IF NOT v_is_committee AND NOT public.can_by_member(v_caller_id, 'manage_platform') THEN
    RAISE EXCEPTION 'Unauthorized: requires committee membership or manage_platform permission';
  END IF;

  -- ADR-0109 PR-2 COI recusal: an active candidate in this application's cycle is recused
  -- from selection surfaces even if seated on the committee.
  IF public.selection_coi_recused(v_caller_id, v_cycle_id) THEN
    RAISE EXCEPTION 'recused_conflict_of_interest';
  END IF;

  RETURN (
    SELECT coalesce(json_agg(json_build_object(
      'id', si.id, 'scheduled_at', si.scheduled_at, 'duration_minutes', si.duration_minutes,
      'status', si.status, 'conducted_at', si.conducted_at, 'theme_of_interest', si.theme_of_interest,
      'notes', si.notes, 'interviewer_ids', si.interviewer_ids,
      -- Vídeo no lugar da entrevista (fatia 3): a tela distingue a entrega em vídeo da entrevista com hora.
      'format', si.format, 'created_at', si.created_at,
      -- #1832: o nome do entrevistador, resolvido NO SERVIDOR. A tela do histórico mostrava dia
      -- e hora e não COM QUEM, e a RPC já devolvia os ids: faltava o nome e faltava desenhar.
      -- Resolver no cliente, a partir do comitê ATUAL, quebraria calado no dia em que alguém
      -- saísse do comitê. Hoje 0 dos 132 pares está fora, mas isso vale por acidente do dado e
      -- não por estrutura, que é a classe que já custou caro nesta base.
      -- LEFT JOIN de propósito: um id sem membro correspondente mantém a posição com nome nulo,
      -- para a contagem nunca divergir de interviewer_ids e a UI poder ser honesta sobre o que
      -- não resolveu, em vez de encurtar a lista em silêncio.
      'interviewers', (
        SELECT coalesce(
                 json_agg(json_build_object('id', u.iid, 'name', m.name) ORDER BY u.ord),
                 '[]'::json)
        FROM unnest(si.interviewer_ids) WITH ORDINALITY AS u(iid, ord)
        LEFT JOIN public.members m ON m.id = u.iid
      )
    ) ORDER BY si.created_at DESC), '[]'::json)
    FROM selection_interviews si
    WHERE si.application_id = p_application_id
  );
END;
$function$;

INSERT INTO public.campaign_templates (name, slug, subject, body_html, body_text, target_audience, category, theme, variables)
SELECT 'Recibo das respostas em vídeo (vídeo no lugar da entrevista)', 'selection_video_received',
       jsonb_build_object(
         'pt', '{{first_name}}, recebemos suas respostas em vídeo',
         'en', '{{first_name}}, we received your video answers',
         'es', '{{first_name}}, recibimos sus respuestas en video'),
       jsonb_build_object(
         'pt', '<p>Olá, {{first_name}}!</p><p>Recebemos suas respostas em vídeo para a vaga <strong>{{role_label}}</strong>. Obrigado pelo tempo e pelo cuidado.</p><p>Agora uma pessoa da equipe de seleção assiste às respostas e lança a avaliação. Você recebe o resultado por e-mail.</p><p>Atenciosamente,<br>Equipe de Seleção, Núcleo IA &amp; GP</p>',
         'en', '<p>Hi, {{first_name}}!</p><p>We have received your video answers for <strong>{{role_label}}</strong>. Thank you for your time and care.</p><p>A member of the selection team will now watch your answers and record the evaluation. You will receive the result by email.</p><p>Best regards,<br>Selection Team, Núcleo IA &amp; GP</p>',
         'es', '<p>¡Hola, {{first_name}}!</p><p>Recibimos sus respuestas en video para la vacante <strong>{{role_label}}</strong>. Gracias por su tiempo y dedicación.</p><p>Ahora una persona del equipo de selección verá sus respuestas y registrará la evaluación. Recibirá el resultado por correo.</p><p>Atentamente,<br>Equipo de Selección, Núcleo IA &amp; GP</p>'),
       jsonb_build_object(
         'pt', E'Olá, {{first_name}}!\n\nRecebemos suas respostas em vídeo para a vaga {{role_label}}. Obrigado pelo tempo e pelo cuidado.\n\nAgora uma pessoa da equipe de seleção assiste às respostas e lança a avaliação. Você recebe o resultado por e-mail.',
         'en', E'Hi, {{first_name}}!\n\nWe have received your video answers for {{role_label}}. Thank you for your time and care.\n\nA member of the selection team will now watch your answers and record the evaluation. You will receive the result by email.',
         'es', E'¡Hola, {{first_name}}!\n\nRecibimos sus respuestas en video para la vacante {{role_label}}. Gracias por su tiempo y dedicación.\n\nAhora una persona del equipo de selección verá sus respuestas y registrará la evaluación. Recibirá el resultado por correo.'),
       '{"audience": "selection_candidate"}'::jsonb, 'operational', 'selecao',
       '{"first_name": {"type": "text", "required": true}, "role_label": {"type": "text", "required": true}}'::jsonb
 WHERE NOT EXISTS (SELECT 1 FROM public.campaign_templates WHERE slug = 'selection_video_received');

NOTIFY pgrst, 'reload schema';
