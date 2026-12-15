-- #3337: register_video_screening grava organization_id da candidatura. O INSERT nunca o enviou; o default
-- auth_org() e NULL quando quem chama e a Edge Function pelo token do candidato, e a coluna e NOT NULL, entao
-- todo envio de video real falhava no finalize (medido em 15/12/2026, depois de a CSP liberar o envio ao Drive).
-- Corpo igual ao vivo (md5 f5380449...) mais organization_id no INSERT.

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
    status, uploaded_at, organization_id
  ) VALUES (
    v_application_id, p_pillar, p_question_index, v_question_text,
    p_storage_provider, p_drive_file_id, p_drive_folder_id, p_drive_file_name, p_youtube_url,
    v_status,
    CASE WHEN v_status = 'uploaded' THEN now() ELSE NULL END,
    -- #3337: a organizacao vem da candidatura (o token tambem a carrega); auth_org() e NULL pelo token.
    COALESCE((SELECT sa.organization_id FROM selection_applications sa WHERE sa.id = v_application_id),
             v_token_row.organization_id)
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
