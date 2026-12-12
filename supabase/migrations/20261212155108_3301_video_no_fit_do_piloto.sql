-- #3301 fatia 1: vídeo no lugar da conversa de fit nas vagas de linha (piloto), camada de banco.
--
-- Executa o desenho aprovado pelo GP em 11/12/2026 (D1 a D5, #3301), com o ajuste de D2 aprovado no mesmo dia:
-- os critérios comuns do fit (disponibilidade, agenda e fuso, idioma) vêm da gestão; o vídeo responde só às
-- perguntas da linha, um vídeo de até 3 min por pergunta. D3: a conversa ao vivo usa a agenda do dono da vaga
-- (#3264, resolve_interview_booking_url).
--
-- Nada dispara enquanto a vaga segue com interview_format = 'live' (as 11 vagas hoje): o convite exige o formato
-- 'video' na vaga ou na exceção da candidatura.
--
-- Portal, EF de upload e formulário do avaliador ficam para as fatias 2 e 3.

-- ─── 1. Quais perguntas o vídeo responde ────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public._criterios_comuns_do_fit()
 RETURNS text[]
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  -- Fonte única no banco dos critérios que a gestão avalia (D2 de 11/12). /minhas-vagas trava os mesmos três.
  SELECT ARRAY['disponibilidade', 'agenda_e_fuso', 'idioma']::text[]
$function$;

CREATE OR REPLACE FUNCTION public._perguntas_do_fit_em_video(p_application_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  -- Versão mais recente da rubrica de fit da vaga; só os critérios da linha que têm pergunta escrita.
  -- index é 1..n na ordem da rubrica e é o question_index do vídeo.
  WITH r AS (
    SELECT sor.items
    FROM public.selection_applications sa
    JOIN public.selection_opening_rubrics sor
      ON sor.opportunity_id = sa.vep_opportunity_id AND sor.part = 'fit'
    WHERE sa.id = p_application_id
    ORDER BY sor.version DESC
    LIMIT 1
  ), i AS (
    SELECT e.item, e.ord
    FROM r, jsonb_array_elements(r.items) WITH ORDINALITY AS e(item, ord)
    WHERE NOT ((e.item->>'key') = ANY (public._criterios_comuns_do_fit()))
      AND nullif(btrim(e.item->>'question'), '') IS NOT NULL
  )
  SELECT COALESCE(
    jsonb_agg(jsonb_build_object('index', z.rn, 'key', z.item->>'key', 'label', z.item->>'label',
                                 'question', z.item->>'question') ORDER BY z.rn),
    '[]'::jsonb)
  FROM (SELECT i.item, row_number() OVER (ORDER BY i.ord) AS rn FROM i) z
$function$;

CREATE OR REPLACE FUNCTION public._piloto_convidado_ao_video_do_fit(p_application_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT NOT public._na_avaliacao_geral(p_application_id)
     AND public._formato_da_entrevista(p_application_id) = 'video'
     AND EXISTS (SELECT 1 FROM public.selection_applications sa
                  WHERE sa.id = p_application_id AND sa.video_due_at IS NOT NULL)
$function$;

-- ─── 2. Token: o piloto convidado ao vídeo do fit mantém o escopo de vídeo ─────────────────────────────────
CREATE OR REPLACE FUNCTION public._token_de_candidatura_sem_video_no_piloto()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
BEGIN
  -- #3301: no piloto, o escopo de vídeo só fica quando a candidatura foi convidada ao vídeo do fit
  -- (formato 'video' e video_due_at preenchido). Sem convite, sai como desde 04/12.
  IF NEW.source_type = 'pmi_application'
     AND 'video_screening' = ANY (NEW.scopes)
     AND NOT public._na_avaliacao_geral(NEW.source_id)
     AND NOT public._piloto_convidado_ao_video_do_fit(NEW.source_id) THEN
    NEW.scopes := array_remove(NEW.scopes, 'video_screening');
  END IF;
  RETURN NEW;
END;
$function$;

-- ─── 3. Pilar 'fit' no registro do vídeo ────────────────────────────────────────────────────────────────────
ALTER TABLE public.pmi_video_screenings DROP CONSTRAINT pmi_video_screenings_pillar_check;
ALTER TABLE public.pmi_video_screenings ADD CONSTRAINT pmi_video_screenings_pillar_check
  CHECK (pillar = ANY (ARRAY['background', 'communication', 'proactivity', 'teamwork', 'culture_alignment', 'fit']::text[]));

-- ─── 4. Convite ao vídeo do fit ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public._convidar_piloto_para_video_do_fit(p_application_id uuid, p_actor_id uuid, p_source text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_app record;
  v_perguntas jsonb;
  v_codigo text;
  v_prazo interval;
  v_due timestamptz;
  v_token text;
  v_token_hash text;
  v_url text;
  v_vencidos int;
BEGIN
  SELECT a.id, a.email, a.first_name, a.applicant_name, a.role_applied, a.organization_id, a.cycle_id,
         a.status, a.video_due_at, vo.title AS opportunity_title
    INTO v_app
  FROM public.selection_applications a
  LEFT JOIN public.vep_opportunities vo ON vo.opportunity_id = a.vep_opportunity_id
  WHERE a.id = p_application_id;
  IF v_app.id IS NULL THEN
    RAISE EXCEPTION 'Application not found';
  END IF;

  v_perguntas := public._perguntas_do_fit_em_video(v_app.id);

  -- Portões (D1: todos com a objetiva completa, sem esperar o corte da coorte). Recusa por RETORNO, com registro
  -- em gate_attempts; nenhum link, e-mail ou carimbo sai.
  v_codigo := CASE
    WHEN public._na_avaliacao_geral(v_app.id) THEN 'NOT_PILOT'
    WHEN public._formato_da_entrevista(v_app.id) <> 'video' THEN 'NOT_VIDEO_FORMAT'
    WHEN v_app.status IN ('approved', 'rejected', 'converted', 'withdrawn', 'cancelled', 'waitlist') THEN 'APPLICATION_CLOSED'
    WHEN v_app.video_due_at IS NOT NULL THEN 'ALREADY_INVITED'
    WHEN v_app.email IS NULL THEN 'NO_EMAIL'
    WHEN NOT public._fit_aberto(v_app.id) THEN 'FIT_NOT_OPEN'
    WHEN NOT EXISTS (SELECT 1 FROM public.selection_evaluation_assignments sea
                      WHERE sea.application_id = v_app.id AND sea.part = 'fit' AND sea.withdrawn_at IS NULL)
      THEN 'NO_FIT_ASSIGNMENT'
    WHEN jsonb_array_length(v_perguntas) = 0 THEN 'NO_FIT_QUESTIONS'
    ELSE NULL
  END;

  IF v_codigo IS NOT NULL THEN
    INSERT INTO public.gate_attempts (application_id, rpc_name, caller_id, gate_passed, gate_failed_code,
                                      gate_failed_reason, payload, attempted_at, organization_id)
    VALUES (v_app.id, '_convidar_piloto_para_video_do_fit', p_actor_id, false, v_codigo,
            'convite ao vídeo do fit recusado', jsonb_build_object('source', p_source), now(), v_app.organization_id);
    RETURN jsonb_build_object('success', false, 'application_id', v_app.id, 'email_sent', false,
                              'reason', 'gate_refused', 'format', 'video', 'gate_failed_code', v_codigo);
  END IF;

  SELECT value_interval INTO v_prazo FROM public.sla_policies WHERE policy_key = 'selection_video_due';
  IF v_prazo IS NULL THEN
    RAISE EXCEPTION 'sla_policies.selection_video_due ausente: o convite do vídeo não sai sem prazo';
  END IF;
  v_due := now() + v_prazo;

  -- O carimbo vem ANTES do token: é ele que faz o gatilho do token manter o escopo de vídeo no piloto.
  UPDATE public.selection_applications
     SET video_due_at = v_due, updated_at = now()
   WHERE id = v_app.id;

  -- Um link vivo por pessoa, como na trilha geral.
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
    p_template_slug := 'selection_fit_video_invite',
    p_to_email := v_app.email,
    p_variables := jsonb_build_object(
      'first_name', COALESCE(NULLIF(trim(v_app.first_name), ''), NULLIF(split_part(v_app.applicant_name, ' ', 1), ''), 'candidato(a)'),
      'role_label', public._rotulo_da_vaga(v_app.opportunity_title, v_app.role_applied),
      'onboarding_url', v_url,
      'due_date', to_char(v_due AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY')
    ),
    p_metadata := jsonb_build_object(
      'source', '_convidar_piloto_para_video_do_fit',
      'application_id', v_app.id,
      'onboarding_token_hash', v_token_hash,
      'video_due_at', v_due
    )
  );

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (
    p_actor_id, 'selection.fit_video_invite_dispatched', 'selection_application', v_app.id,
    jsonb_build_object('video_due_at', v_due, 'token_hash', v_token_hash, 'links_vencidos', v_vencidos,
                       'perguntas', jsonb_array_length(v_perguntas)),
    jsonb_build_object('cycle_id', v_app.cycle_id, 'dispatch_source', p_source, 'format', 'video',
                       'part', 'fit', 'rpc_version', '3301_fatia_1')
  );

  RETURN jsonb_build_object('success', true, 'application_id', v_app.id, 'email_sent', true, 'format', 'video',
                            'video_due_at', v_due, 'links_vencidos', v_vencidos,
                            'perguntas', jsonb_array_length(v_perguntas));
END;
$function$;

-- Disparo manual: gestão (manage_member) ou o dono / líder ativo da vaga.
CREATE OR REPLACE FUNCTION public.invite_application_to_fit_video(p_application_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller uuid;
  v_person uuid;
  v_vaga record;
BEGIN
  SELECT m.id, m.person_id INTO v_caller, v_person FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active = true;
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT vo.opportunity_id, vo.initiative_id, vo.interview_owner_member_id
    INTO v_vaga
  FROM public.selection_applications sa
  JOIN public.vep_opportunities vo ON vo.opportunity_id = sa.vep_opportunity_id
  WHERE sa.id = p_application_id;

  IF NOT public.can_by_member(v_caller, 'manage_member')
     AND NOT (v_vaga.opportunity_id IS NOT NULL AND (
           v_vaga.interview_owner_member_id = v_caller
           OR EXISTS (SELECT 1 FROM public.engagements e
                      WHERE e.person_id = v_person
                        AND e.initiative_id = v_vaga.initiative_id
                        AND e.role = 'leader' AND e.status = 'active'))) THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  RETURN public._convidar_piloto_para_video_do_fit(p_application_id, v_caller, 'manual');
END;
$function$;

-- Disparo diário: piloto com formato 'video', fit aberto, atribuição de fit e perguntas, ainda sem convite.
-- Idempotente pelo video_due_at; o filtro espelha os portões para o cron não encher gate_attempts.
CREATE OR REPLACE FUNCTION public._piloto_convida_video_do_fit_cron()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  r record;
  v_res jsonb;
  v_ok int := 0;
  v_recusas int := 0;
BEGIN
  FOR r IN
    SELECT sa.id
    FROM public.selection_applications sa
    JOIN public.vep_opportunities vo ON vo.opportunity_id = sa.vep_opportunity_id
    WHERE vo.evaluation_track = 'line_pilot'
      AND sa.video_due_at IS NULL
      AND sa.email IS NOT NULL
      AND sa.status NOT IN ('approved', 'rejected', 'converted', 'withdrawn', 'cancelled', 'waitlist')
      AND public._formato_da_entrevista(sa.id) = 'video'
      AND public._fit_aberto(sa.id)
      AND EXISTS (SELECT 1 FROM public.selection_evaluation_assignments sea
                   WHERE sea.application_id = sa.id AND sea.part = 'fit' AND sea.withdrawn_at IS NULL)
      AND jsonb_array_length(public._perguntas_do_fit_em_video(sa.id)) > 0
    ORDER BY sa.created_at
    LIMIT 50
  LOOP
    v_res := public._convidar_piloto_para_video_do_fit(r.id, NULL, 'cron');
    IF COALESCE((v_res->>'success')::boolean, false) THEN v_ok := v_ok + 1; ELSE v_recusas := v_recusas + 1; END IF;
  END LOOP;
  RETURN jsonb_build_object('convidados', v_ok, 'recusados', v_recusas);
END;
$function$;

-- ─── 5. Registro do vídeo: no piloto, só as perguntas da linha ─────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.register_video_screening(p_token text, p_pillar text, p_question_index integer, p_question_text text, p_storage_provider text, p_drive_file_id text DEFAULT NULL::text, p_drive_folder_id text DEFAULT NULL::text, p_drive_file_name text DEFAULT NULL::text, p_youtube_url text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_token_row onboarding_tokens%ROWTYPE;
  v_application_id uuid;
  v_screening_id uuid;
  v_status text;
  v_question_text text := p_question_text;
  v_perguntas jsonb;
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

  -- #3301: no piloto o vídeo responde às perguntas da linha (pilar 'fit', question_index 1..n da rubrica), e o
  -- texto gravado é o da rubrica, não o que o cliente mandou. Fora do piloto, 'fit' não vale.
  IF NOT public._na_avaliacao_geral(v_application_id) THEN
    v_perguntas := public._perguntas_do_fit_em_video(v_application_id);
    IF p_pillar IS DISTINCT FROM 'fit' OR p_question_index IS NULL OR p_question_index < 1
       OR p_question_index > jsonb_array_length(v_perguntas) THEN
      RAISE EXCEPTION 'PILOT_FIT_QUESTION_INVALID: no piloto o vídeo responde a uma pergunta da linha (fit, 1 a %)',
        jsonb_array_length(v_perguntas) USING ERRCODE = 'check_violation';
    END IF;
    v_question_text := v_perguntas -> (p_question_index - 1) ->> 'question';
  ELSIF p_pillar = 'fit' THEN
    RAISE EXCEPTION 'FIT_PILLAR_ONLY_IN_PILOT: o pilar fit só vale na vaga de linha' USING ERRCODE = 'check_violation';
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
    v_application_id, p_pillar, p_question_index, v_question_text,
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
$function$;

-- ─── 6. Entrega: no piloto, um vídeo por pergunta da linha ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.submit_video_answers_via_token(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_token public.onboarding_tokens%ROWTYPE;
  v_app record;
  v_enviados int;
  v_requeridos int;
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

  IF public._na_avaliacao_geral(v_app.id) THEN
    v_requeridos := 5;
    SELECT count(DISTINCT vs.pillar)::int INTO v_enviados
    FROM public.pmi_video_screenings vs
    WHERE vs.application_id = v_app.id
      AND vs.pillar IN ('background', 'communication', 'proactivity', 'teamwork', 'culture_alignment')
      AND vs.status IN ('uploaded', 'transcribing', 'transcribed');
  ELSE
    -- #3301: no piloto, um vídeo por pergunta da linha (pilar 'fit', question_index 1..n da rubrica).
    v_requeridos := jsonb_array_length(public._perguntas_do_fit_em_video(v_app.id));
    SELECT count(DISTINCT vs.question_index)::int INTO v_enviados
    FROM public.pmi_video_screenings vs
    WHERE vs.application_id = v_app.id
      AND vs.pillar = 'fit'
      AND vs.question_index BETWEEN 1 AND v_requeridos
      AND vs.status IN ('uploaded', 'transcribing', 'transcribed');
  END IF;
  IF v_requeridos = 0 OR v_enviados < v_requeridos THEN
    RETURN jsonb_build_object('success', false, 'failure_code', 'MISSING_PILLARS', 'uploaded', v_enviados,
                              'required', v_requeridos);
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
    jsonb_build_object('interview_id', v_interview_id, 'pillars_uploaded', v_enviados, 'required', v_requeridos),
    jsonb_build_object('cycle_id', v_app.cycle_id, 'video_due_at', v_app.video_due_at, 'source', 'pmi_onboarding_portal',
                       'part', CASE WHEN public._na_avaliacao_geral(v_app.id) THEN 'interview' ELSE 'fit' END)
  );

  RETURN jsonb_build_object('success', true, 'already_submitted', false, 'interview_id', v_interview_id);
END;
$function$;

-- ─── 7. Escolha da conversa ao vivo: no piloto, a agenda do dono da vaga ───────────────────────────────────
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
    SELECT r.url, r.path INTO v_url, v_path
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

-- ─── 8. Exceção por candidatura: o piloto passa a aceitar ──────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.set_application_interview_format(p_application_id uuid, p_format text, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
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

  SELECT sa.id, sa.interview_format_override, sa.cutoff_approved_email_sent_at, sa.video_due_at
    INTO v_app
  FROM public.selection_applications sa
  WHERE sa.id = p_application_id AND sa.organization_id = public.auth_org();
  IF v_app.id IS NULL THEN
    RAISE EXCEPTION 'Application not found';
  END IF;
  -- Depois do convite, trocar o formato não muda o e-mail que já saiu. Na trilha geral o convite é o carimbo do
  -- corte; no piloto (#3301), o convite ao vídeo do fit é o video_due_at.
  IF public._na_avaliacao_geral(p_application_id) AND v_app.cutoff_approved_email_sent_at IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'reason', 'already_invited',
                              'invited_at', v_app.cutoff_approved_email_sent_at);
  END IF;
  IF NOT public._na_avaliacao_geral(p_application_id) AND v_app.video_due_at IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'reason', 'already_invited', 'video_due_at', v_app.video_due_at);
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

-- ─── 9. Templates (pt, en, es) ──────────────────────────────────────────────────────────────────────────────
INSERT INTO public.campaign_templates (name, slug, subject, body_html, body_text, target_audience, category, variables, theme)
VALUES
(
  'Convite à conversa de fit por vídeo (vaga de linha)',
  'selection_fit_video_invite',
  jsonb_build_object(
    'pt', '{{first_name}}, sua próxima etapa na vaga {{role_label}}: conversa de fit por vídeo',
    'en', '{{first_name}}, your next step for {{role_label}}: fit conversation on video',
    'es', '{{first_name}}, su próxima etapa en la vacante {{role_label}}: conversación de fit en video'),
  jsonb_build_object(
    'pt', '<p>Olá, {{first_name}}!</p><p>Sua candidatura à vaga <strong>{{role_label}}</strong> passou na avaliação objetiva. A próxima etapa é a conversa de fit com o líder da linha. Você pode fazê-la por vídeo: responda às perguntas da linha, um vídeo curto de até 3 minutos por pergunta, pelo portal do candidato, no horário que for melhor para você.</p><p><strong>Prazo:</strong> até {{due_date}}.</p><p><a href="{{onboarding_url}}" style="display:inline-block;padding:12px 24px;background:#003B5C;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Abrir o portal</a></p><p><strong>Prefere conversar ao vivo com o líder?</strong> No mesmo portal, escolha a conversa ao vivo. Não precisa justificar.</p><p>O link é pessoal e vale até {{due_date}}. Se ele não abrir, copie e cole no navegador:<br><code>{{onboarding_url}}</code></p><p style="font-size:13px;color:#666;">Caso não tenha mais interesse em seguir no processo seletivo, registre a desistência (withdraw) desta vaga no portal do PMI, em <a href="https://volunteer.pmi.org">volunteer.pmi.org</a>.</p><p>Atenciosamente,<br>Equipe de Seleção, Núcleo IA &amp; GP</p>',
    'en', '<p>Hi, {{first_name}}!</p><p>Your application for <strong>{{role_label}}</strong> passed the objective review. The next step is the fit conversation with the research line leader. You can do it on video: answer the line''s questions, one short video of up to 3 minutes per question, in the candidate portal, whenever suits you.</p><p><strong>Deadline:</strong> by {{due_date}} (day/month/year).</p><p><a href="{{onboarding_url}}" style="display:inline-block;padding:12px 24px;background:#003B5C;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Open the portal</a></p><p><strong>Would you rather talk live with the leader?</strong> In the same portal, choose the live conversation. No reason needed.</p><p>The link is personal and valid until {{due_date}}. If it does not open, copy and paste it into your browser:<br><code>{{onboarding_url}}</code></p><p style="font-size:13px;color:#666;">If you are no longer interested, withdraw from this opening in the PMI portal at <a href="https://volunteer.pmi.org">volunteer.pmi.org</a>.</p><p>Best regards,<br>Selection Team, Núcleo IA &amp; GP</p>',
    'es', '<p>¡Hola, {{first_name}}!</p><p>Su candidatura a la vacante <strong>{{role_label}}</strong> aprobó la evaluación objetiva. La próxima etapa es la conversación de fit con el líder de la línea. Puede hacerla en video: responda las preguntas de la línea, un video corto de hasta 3 minutos por pregunta, en el portal del candidato, en el horario que le quede mejor.</p><p><strong>Plazo:</strong> hasta el {{due_date}} (día/mes/año).</p><p><a href="{{onboarding_url}}" style="display:inline-block;padding:12px 24px;background:#003B5C;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Abrir el portal</a></p><p><strong>¿Prefiere conversar en vivo con el líder?</strong> En el mismo portal, elija la conversación en vivo. No necesita justificarlo.</p><p>El enlace es personal y vale hasta el {{due_date}}. Si no abre, cópielo y péguelo en el navegador:<br><code>{{onboarding_url}}</code></p><p style="font-size:13px;color:#666;">Si ya no tiene interés, registre el retiro (withdraw) de esta vacante en el portal del PMI, en <a href="https://volunteer.pmi.org">volunteer.pmi.org</a>.</p><p>Atentamente,<br>Equipo de Selección, Núcleo IA &amp; GP</p>'),
  jsonb_build_object(
    'pt', E'Olá, {{first_name}}!\n\nSua candidatura à vaga {{role_label}} passou na avaliação objetiva. A próxima etapa é a conversa de fit com o líder da linha. Você pode fazê-la por vídeo: responda às perguntas da linha, um vídeo curto de até 3 minutos por pergunta, pelo portal do candidato: {{onboarding_url}}\n\nPrazo: até {{due_date}}.\n\nPrefere conversar ao vivo com o líder? No mesmo portal, escolha a conversa ao vivo. Não precisa justificar.\n\nSe não tiver mais interesse, faça a desistência (withdraw) da vaga em volunteer.pmi.org.',
    'en', E'Hi, {{first_name}}!\n\nYour application for {{role_label}} passed the objective review. The next step is the fit conversation with the research line leader. You can do it on video: answer the line''s questions, one short video of up to 3 minutes per question, in the candidate portal: {{onboarding_url}}\n\nDeadline: by {{due_date}} (day/month/year).\n\nWould you rather talk live with the leader? In the same portal, choose the live conversation. No reason needed.\n\nIf you are no longer interested, withdraw from the opening at volunteer.pmi.org.',
    'es', E'¡Hola, {{first_name}}!\n\nSu candidatura a la vacante {{role_label}} aprobó la evaluación objetiva. La próxima etapa es la conversación de fit con el líder de la línea. Puede hacerla en video: responda las preguntas de la línea, un video corto de hasta 3 minutos por pregunta, en el portal del candidato: {{onboarding_url}}\n\nPlazo: hasta el {{due_date}} (día/mes/año).\n\n¿Prefiere conversar en vivo con el líder? En el mismo portal, elija la conversación en vivo. No necesita justificarlo.\n\nSi ya no tiene interés, registre el retiro (withdraw) de la vacante en volunteer.pmi.org.'),
  '{"audience":"selection_candidate"}'::jsonb,
  'operational',
  '{"first_name":{"type":"text","required":true},"role_label":{"type":"text","required":true},"onboarding_url":{"type":"text","required":true},"due_date":{"type":"text","required":true}}'::jsonb,
  'selecao'
),
(
  'Conversa de fit ao vivo escolhida pelo candidato (vaga de linha)',
  'selection_fit_live_chosen',
  jsonb_build_object(
    'pt', '{{first_name}}, agende sua conversa de fit na vaga {{role_label}}',
    'en', '{{first_name}}, book your fit conversation for {{role_label}}',
    'es', '{{first_name}}, agende su conversación de fit en la vacante {{role_label}}'),
  jsonb_build_object(
    'pt', '<p>Olá, {{first_name}}!</p><p>Recebemos sua escolha pela conversa de fit ao vivo na vaga <strong>{{role_label}}</strong>. Agende um horário na agenda do líder da linha:</p><p><a href="{{interview_booking_url}}" style="display:inline-block;padding:12px 24px;background:#003B5C;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Agendar a conversa</a></p><p>Se o botão não abrir, copie e cole no navegador:<br><code>{{interview_booking_url}}</code></p><p>Se não houver horário que funcione para você, responda este e-mail.</p><p style="font-size:13px;color:#666;">Caso não tenha mais interesse em seguir no processo seletivo, registre a desistência (withdraw) desta vaga no portal do PMI, em <a href="https://volunteer.pmi.org">volunteer.pmi.org</a>.</p><p>Atenciosamente,<br>Equipe de Seleção, Núcleo IA &amp; GP</p>',
    'en', '<p>Hi, {{first_name}}!</p><p>We received your choice of a live fit conversation for <strong>{{role_label}}</strong>. Book a time on the research line leader''s calendar:</p><p><a href="{{interview_booking_url}}" style="display:inline-block;padding:12px 24px;background:#003B5C;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Book the conversation</a></p><p>If the button does not open, copy and paste it into your browser:<br><code>{{interview_booking_url}}</code></p><p>If no time works for you, reply to this email.</p><p style="font-size:13px;color:#666;">If you are no longer interested, withdraw from this opening in the PMI portal at <a href="https://volunteer.pmi.org">volunteer.pmi.org</a>.</p><p>Best regards,<br>Selection Team, Núcleo IA &amp; GP</p>',
    'es', '<p>¡Hola, {{first_name}}!</p><p>Recibimos su elección de la conversación de fit en vivo en la vacante <strong>{{role_label}}</strong>. Agende un horario en la agenda del líder de la línea:</p><p><a href="{{interview_booking_url}}" style="display:inline-block;padding:12px 24px;background:#003B5C;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Agendar la conversación</a></p><p>Si el botón no abre, cópielo y péguelo en el navegador:<br><code>{{interview_booking_url}}</code></p><p>Si no hay un horario que le funcione, responda este correo.</p><p style="font-size:13px;color:#666;">Si ya no tiene interés, registre el retiro (withdraw) de esta vacante en el portal del PMI, en <a href="https://volunteer.pmi.org">volunteer.pmi.org</a>.</p><p>Atentamente,<br>Equipo de Selección, Núcleo IA &amp; GP</p>'),
  jsonb_build_object(
    'pt', E'Olá, {{first_name}}!\n\nRecebemos sua escolha pela conversa de fit ao vivo na vaga {{role_label}}. Agende um horário na agenda do líder da linha: {{interview_booking_url}}\n\nSe não houver horário que funcione para você, responda este e-mail.\n\nSe não tiver mais interesse, faça a desistência (withdraw) da vaga em volunteer.pmi.org.',
    'en', E'Hi, {{first_name}}!\n\nWe received your choice of a live fit conversation for {{role_label}}. Book a time on the research line leader''s calendar: {{interview_booking_url}}\n\nIf no time works for you, reply to this email.\n\nIf you are no longer interested, withdraw from the opening at volunteer.pmi.org.',
    'es', E'¡Hola, {{first_name}}!\n\nRecibimos su elección de la conversación de fit en vivo en la vacante {{role_label}}. Agende un horario en la agenda del líder de la línea: {{interview_booking_url}}\n\nSi no hay un horario que le funcione, responda este correo.\n\nSi ya no tiene interés, registre el retiro (withdraw) de la vacante en volunteer.pmi.org.'),
  '{"audience":"selection_candidate"}'::jsonb,
  'operational',
  '{"first_name":{"type":"text","required":true},"role_label":{"type":"text","required":true},"interview_booking_url":{"type":"text","required":true}}'::jsonb,
  'selecao'
)
ON CONFLICT (slug) DO NOTHING;

-- ─── 10. Permissões e cron ──────────────────────────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public._token_de_candidatura_sem_video_no_piloto() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._criterios_comuns_do_fit() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._perguntas_do_fit_em_video(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._piloto_convidado_ao_video_do_fit(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._convidar_piloto_para_video_do_fit(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._piloto_convida_video_do_fit_cron() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.invite_application_to_fit_video(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.invite_application_to_fit_video(uuid) TO authenticated;

SELECT cron.schedule('pilot-fit-video-invite-daily', '30 14 * * *', 'SELECT public._piloto_convida_video_do_fit_cron()');

NOTIFY pgrst, 'reload schema';
