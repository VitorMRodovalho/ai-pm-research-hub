-- Vídeo no lugar da entrevista, fatia 3b: o convite em vídeo passa pelos mesmos portões do convite ao vivo.
--
-- Defeito achado no exercício da fatia 3: _convidar_para_video só exigia nota objetiva (o portão que o próprio
-- notify_selection_cutoff_approved faz), enquanto o convite ao vivo passa pelos portões de
-- _issue_interview_booking_token_core (revisão por pares, nota, piloto; #1450, #1594, #1595). Numa vaga em vídeo, o
-- convite podia sair antes de a fase objetiva fechar, e quem fosse convidado assim e escolhesse o ao vivo ficava preso
-- (a escolha do ao vivo passa pelo portão inteiro). E a recusa chegava ao portal anônimo com a mensagem interna do
-- portão e o id da candidatura.
--
--   1. _issue_interview_booking_token_core ganha p_gate_only (padrão false): avalia os portões, registra a tentativa
--      em gate_attempts e volta sem emitir o token de agenda. Os chamadores de hoje não mudam (posicionais e nomeados
--      continuam valendo; o padrão é o comportamento de sempre). A mudança de assinatura exige DROP + CREATE, e o ACL
--      é refeito igual ao vivo (só postgres e service_role);
--   2. _convidar_para_video chama o core com p_gate_only antes de qualquer link, e-mail ou carimbo; recusa por
--      retorno com o mesmo envelope do convite ao vivo (reason 'gate_refused'), que o cron já conta como recusa;
--   3. choose_live_interview_via_token devolve à pessoa só success e failure_code (GATE_REFUSED, NO_BOOKING_URL e os
--      códigos próprios); no sucesso, só booking_url, expires_at, email_sent e format.

DROP FUNCTION public._issue_interview_booking_token_core(uuid, boolean, uuid, boolean);

CREATE OR REPLACE FUNCTION public._issue_interview_booking_token_core(p_application_id uuid, p_bypass_granted boolean DEFAULT false, p_caller_id uuid DEFAULT NULL::uuid, p_bypass_requested boolean DEFAULT false, p_gate_only boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_app record;
  v_eval_count int;
  v_token text;
  v_expires_at timestamptz;
  -- A4 (#1584): link para candidato usa o alias institucional, não o domínio pessoal.
  v_booking_url_base text := 'https://nucleoia.pmigo.org.br/interview-booking/';
  v_gate_payload jsonb;
  v_has_interview boolean;
  v_has_dispatch boolean;
  v_has_prior_token boolean;
  v_prior_evidence text;
  v_gate_mode text;
BEGIN
  SELECT * INTO v_app FROM public.selection_applications WHERE id = p_application_id;
  IF v_app IS NULL THEN
    RAISE EXCEPTION 'Application not found';
  END IF;

  -- #2393 A1: candidatura de vaga piloto da linha não recebe link de entrevista do fluxo geral, nem com bypass.
  IF NOT public._na_avaliacao_geral(p_application_id) THEN
    PERFORM public._log_gate_attempt(
      p_application_id, '_issue_interview_booking_token_core', p_caller_id, false,
      'P0030', 'LINE_PILOT_NOT_GENERAL_FLOW', p_bypass_requested, p_bypass_granted,
      jsonb_build_object('app_status', v_app.status, 'evaluation_track', 'line_pilot'), v_app.organization_id
    );
    RETURN jsonb_build_object(
      'success', false,
      'application_id', p_application_id,
      'gate_failed_code', 'P0030',
      'gate_failed_reason', 'LINE_PILOT_NOT_GENERAL_FLOW',
      'message', 'Candidatura do piloto da linha: não há entrevista do fluxo geral. A conversa de fit com o líder da linha abre depois do vídeo da linha.'
    );
  END IF;

  SELECT COUNT(*) INTO v_eval_count
  FROM public.selection_evaluations WHERE application_id = p_application_id;

  -- #1595 — gatilho do modo de reuso e o nível da prova anterior.
  SELECT EXISTS (SELECT 1 FROM public.selection_interviews WHERE application_id = p_application_id)
    INTO v_has_interview;
  SELECT EXISTS (SELECT 1 FROM public.selection_dispatch_url_log WHERE application_id = p_application_id)
    INTO v_has_dispatch;
  SELECT EXISTS (
    SELECT 1 FROM public.onboarding_tokens
    WHERE source_id = p_application_id AND 'interview_booking' = ANY(scopes)
  ) INTO v_has_prior_token;

  v_prior_evidence := CASE
    WHEN v_has_dispatch     THEN 'dispatch_log'
    WHEN v_has_prior_token  THEN 'prior_token'
    WHEN v_has_interview    THEN 'interview_row_only'
    ELSE NULL
  END;

  v_gate_mode := CASE
    WHEN p_bypass_granted THEN 'bypass'
    WHEN v_has_interview  THEN 'reuse_prior'
    ELSE 'full'
  END;

  v_gate_payload := jsonb_build_object(
    'has_consent', (v_app.consent_ai_analysis_at IS NOT NULL),
    'has_ai_analysis', (v_app.ai_analysis IS NOT NULL),
    'eval_count', v_eval_count,
    'objective_score_avg', v_app.objective_score_avg,
    'app_status', v_app.status,
    'gate_mode', v_gate_mode,
    'prior_evidence', v_prior_evidence,
    -- Fatia 3b do vídeo: true quando quem chama só avalia o portão (o convite em vídeo), sem token de agenda.
    'gate_only', p_gate_only
  );

  IF v_gate_mode = 'reuse_prior' THEN
    -- O motivo próprio que a decisão do PM exige. Fica no payload (e não em `gate_failed_reason`,
    -- que é coluna de RECUSA) para não fabricar uma falha onde houve reuso deliberado.
    v_gate_payload := v_gate_payload || jsonb_build_object('gate_reuse_reason', 'GATE_REUSED_PRIOR');
  END IF;

  IF v_gate_mode = 'full' THEN
    -- #1640: aqui havia o primeiro gate, que recusava por ausência de análise por IA. Ele saiu.
    -- Os dois que sobraram são requisitos de conclusão do processo OBJETIVO — o candidato não os
    -- controla por consentimento, e nenhum deles pertence a uma finalidade secundária.
    IF v_eval_count < 2 THEN
      PERFORM public._log_gate_attempt(
        p_application_id, '_issue_interview_booking_token_core', p_caller_id, false,
        'P0002', 'GATE_NO_PEER_REVIEW', p_bypass_requested, p_bypass_granted,
        v_gate_payload, v_app.organization_id
      );
      -- #1594: RETURN, não RAISE. Um RAISE aqui desfaria o INSERT de auditoria acima.
      RETURN jsonb_build_object(
        'success', false,
        'application_id', p_application_id,
        'gate_mode', v_gate_mode,
        'gate_failed_code', 'P0002',
        'gate_failed_reason', 'GATE_NO_PEER_REVIEW',
        'message', format('GATE_NO_PEER_REVIEW: candidate has %s peer evaluations.', v_eval_count)
      );
    END IF;

    IF v_app.objective_score_avg IS NULL THEN
      PERFORM public._log_gate_attempt(
        p_application_id, '_issue_interview_booking_token_core', p_caller_id, false,
        'P0003', 'GATE_NO_SCORE', p_bypass_requested, p_bypass_granted,
        v_gate_payload, v_app.organization_id
      );
      RETURN jsonb_build_object(
        'success', false,
        'application_id', p_application_id,
        'gate_mode', v_gate_mode,
        'gate_failed_code', 'P0003',
        'gate_failed_reason', 'GATE_NO_SCORE',
        'message', 'GATE_NO_SCORE: objective_score_avg not computed.'
      );
    END IF;
  END IF;

  -- Fatia 3b do vídeo: o convite em vídeo passa pelos MESMOS portões do convite ao vivo, nesta mesma função
  -- (uma implementação da regra, não duas). Passou: registra a tentativa e volta sem emitir o token de agenda.
  IF p_gate_only THEN
    PERFORM public._log_gate_attempt(
      p_application_id, '_issue_interview_booking_token_core', p_caller_id, true,
      NULL, NULL, p_bypass_requested, p_bypass_granted,
      v_gate_payload, v_app.organization_id
    );
    RETURN jsonb_build_object(
      'success', true,
      'gate_only', true,
      'gate_mode', v_gate_mode,
      'prior_evidence', v_prior_evidence
    );
  END IF;

  -- #1584 achado 2: `gen_random_bytes` sob `search_path=public` levanta 42883 — pgcrypto vive em
  -- `extensions`. A qualificação é obrigatória e é afirmada por teste contra o corpo VIVO.
  v_token := encode(extensions.gen_random_bytes(32), 'base64');
  v_token := translate(v_token, '+/=', '-_');
  v_expires_at := now() + interval '14 days';

  INSERT INTO public.onboarding_tokens (
    token, source_type, source_id, scopes,
    issued_at, expires_at, issued_by, organization_id
  ) VALUES (
    v_token, 'pmi_application', p_application_id,
    ARRAY['interview_booking']::text[],
    now(), v_expires_at, p_caller_id, v_app.organization_id
  );

  PERFORM public._log_gate_attempt(
    p_application_id, '_issue_interview_booking_token_core', p_caller_id, true,
    NULL, NULL, p_bypass_requested, p_bypass_granted,
    v_gate_payload || jsonb_build_object('token_prefix', left(v_token, 8)),
    v_app.organization_id
  );

  RETURN jsonb_build_object(
    'success', true,
    'token', v_token,
    'booking_url', v_booking_url_base || v_token,
    'expires_at', v_expires_at::text,
    'gate_bypassed', p_bypass_granted,
    'gate_mode', v_gate_mode,
    'prior_evidence', v_prior_evidence
  );
END;
$function$;

REVOKE ALL ON FUNCTION public._issue_interview_booking_token_core(uuid, boolean, uuid, boolean, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._issue_interview_booking_token_core(uuid, boolean, uuid, boolean, boolean) TO service_role;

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
  v_portao jsonb;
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

  -- Fatia 3b: os mesmos portões do convite ao vivo (#1450, #1594, #1595: revisão por pares, nota objetiva, piloto),
  -- pela mesma função, só avaliando. Recusa por RETORNO, como no #1594: o registro em gate_attempts sobrevive e
  -- nenhum link, e-mail ou carimbo sai.
  v_portao := public._issue_interview_booking_token_core(v_app.id, false, p_actor_id, false, true);
  IF COALESCE((v_portao->>'success')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object(
      'success', false,
      'application_id', v_app.id,
      'email_sent', false,
      'reason', 'gate_refused',
      'format', 'video',
      'gate_failed_code', v_portao->>'gate_failed_code',
      'gate_failed_reason', v_portao->>'gate_failed_reason',
      'message', v_portao->>'message'
    );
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
    RETURN jsonb_build_object('success', false, 'failure_code', 'APPLICATION_CLOSED');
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

NOTIFY pgrst, 'reload schema';
