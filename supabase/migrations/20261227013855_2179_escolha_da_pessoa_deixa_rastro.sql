-- #2179: a escolha feita pela própria pessoa candidata no portal deixa rastro também quando o portão recusa, e o portal
-- só oferece a entrevista ao vivo quando ela puder ser aceita. O portão em si não muda.
-- Rollback: reaplicar as três funções da versão anterior e DROP FUNCTION public._bloqueio_do_ao_vivo(uuid);
CREATE OR REPLACE FUNCTION public._bloqueio_do_ao_vivo(p_application_id uuid)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  -- Só leitura, na mesma ordem de _dispatch_interview_booking_link e do portão completo de
  -- _issue_interview_booking_token_core: agenda, entrevista anterior (reuso), duas avaliações, nota objetiva.
  -- Quem decide continua sendo o portão. No piloto, vale a agenda do dono da vaga (#3301).
  SELECT CASE
    WHEN r.url IS NULL THEN 'NO_BOOKING_URL'
    WHEN NOT public._na_avaliacao_geral(sa.id) THEN
      CASE WHEN r.path IS DISTINCT FROM 'opportunity_owner' THEN 'NO_BOOKING_URL' END
    WHEN EXISTS (SELECT 1 FROM public.selection_interviews si WHERE si.application_id = sa.id) THEN NULL
    WHEN (SELECT count(*) FROM public.selection_evaluations e WHERE e.application_id = sa.id) < 2 THEN 'GATE_REFUSED'
    WHEN sa.objective_score_avg IS NULL THEN 'GATE_REFUSED'
  END
  FROM public.selection_applications sa
  LEFT JOIN LATERAL public.resolve_interview_booking_url(sa.id) AS r(url, path, evaluator_id) ON true
  WHERE sa.id = p_application_id
$function$;
REVOKE ALL ON FUNCTION public._bloqueio_do_ao_vivo(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._bloqueio_do_ao_vivo(uuid) TO service_role;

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
    -- #2179: a recusa também deixa rastro. Sem ele, a tentativa da pessoa é igual à de um teste ou de uma chamada crua.
    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
    VALUES (
      NULL, 'selection.live_interview_refused', 'selection_application', v_app.id,
      jsonb_build_object('cycle_id', v_app.cycle_id, 'source', 'candidate', 'video_due_at', v_app.video_due_at,
                         'failure_code', v_dispatch->>'failure_code',
                         'gate_failed_reason', v_dispatch->>'gate_failed_reason')
    );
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

CREATE OR REPLACE FUNCTION public.request_interview_booking_link_via_token(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_token public.onboarding_tokens%ROWTYPE;
  v_app public.selection_applications%ROWTYPE;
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

  SELECT * INTO v_app FROM public.selection_applications WHERE id = v_token.source_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Application not found';
  END IF;

  IF v_app.status NOT IN ('interview_pending', 'interview_scheduled', 'interview_noshow') THEN
    RETURN jsonb_build_object(
      'success', false,
      'failure_code', 'NOT_IN_INTERVIEW_STAGE',
      'application_status', v_app.status
    );
  END IF;

  v_dispatch := public._dispatch_interview_booking_link(v_app.id, NULL, 'pmi_onboarding_portal');

  -- #2179: o pedido feito pela própria pessoa no portal deixa rastro, aceito ou recusado.
  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
  VALUES (
    NULL, 'selection.booking_link_requested', 'selection_application', v_app.id,
    jsonb_build_object('cycle_id', v_app.cycle_id, 'source', 'candidate',
                       'success', COALESCE((v_dispatch->>'success')::boolean, false),
                       'failure_code', v_dispatch->>'failure_code',
                       'gate_failed_reason', v_dispatch->>'gate_failed_reason')
  );

  -- O candidato nunca vê o destino cru nem o token isolado: só a URL governada.
  RETURN (v_dispatch - 'resolved_url' - 'token' - 'resolved_evaluator_id');
END;
$function$;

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
  v_active_member uuid;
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

    -- #3370: quem ja e membro ativo nao e recem-chegado. O portal abre com "voce ja e membro", traz o perfil do
    -- cadastro e mostra o consentimento de IA em forma curta, com a data do consentimento da candidatura anterior.
    -- O consentimento continua por candidatura (politica de privacidade, secoes 4 e 5): nada aqui o herda.
    v_active_member := public._application_active_member(v_app.id);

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
                                WHERE si.application_id = v_app.id AND si.format = 'video'),
        -- #2179: por que o ao vivo não pode ser escolhido agora (NULL = pode). O portal só oferece o que será aceito.
        'live_choice_block', CASE WHEN v_app.video_due_at IS NOT NULL
                                   AND public._formato_da_entrevista(v_app.id) = 'video'
                                  THEN public._bloqueio_do_ao_vivo(v_app.id) END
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
      'member_context', CASE WHEN v_active_member IS NULL THEN NULL ELSE (
        SELECT jsonb_build_object(
          'is_active_member', true,
          'prior_consent_at', (SELECT max(p.consent_ai_analysis_at) FROM public.selection_applications p
                                WHERE p.id <> v_app.id
                                  AND lower(p.email) IN (lower(v_app.email), lower(m.email))
                                  AND p.consent_ai_analysis_at IS NOT NULL
                                  AND p.consent_ai_analysis_revoked_at IS NULL),
          'profile', jsonb_build_object('linkedin_url', m.linkedin_url, 'phone', m.phone, 'credly_url', m.credly_url))
        FROM public.members m WHERE m.id = v_active_member) END,
      'onboarding_progress', v_progress,
      'video_screenings', v_video_screenings,
      -- #3301 fatia 2: no piloto convidado ao vídeo do fit, as perguntas da linha (índice = question_index do vídeo).
      -- Fora disso, lista vazia, e o portal segue com os pilares gerais.
      'fit_questions', CASE WHEN public._piloto_convidado_ao_video_do_fit(v_app.id)
                            THEN public._perguntas_do_fit_em_video(v_app.id)
                            ELSE '[]'::jsonb END,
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
