-- Vídeo no lugar da entrevista, fatia 1 (opção A aprovada pelo GP em 09/12).
--
-- (a) Portão do vídeo. `_passa_no_portao_do_video` e a cópia dele em `get_application_video_screenings` liberavam
--     qualquer lead/evaluator do comitê do ciclo, inclusive no piloto da linha, onde a leitura é por atribuição
--     (ADR-0134 §4/§6); e recusavam o líder com atribuição no piloto, que não tem assento no comitê. Agora:
--     trilha geral (`_na_avaliacao_geral`) → assento lead/evaluator, como antes; piloto → atribuição ativa naquela
--     candidatura que passa em `_avaliador_do_piloto`; gestão (manage_platform) nas duas. O conflito de interesse
--     continua recusando depois do portão, e o registro de acesso da leitura não muda. As duas cópias mudam com o
--     mesmo texto (o guard #2905 exige que digam a mesma coisa).
-- (b) Reemissão do link do portal. `reissue_onboarding_link` (#2265) já existe; o e-mail passa a usar o mesmo
--     rótulo de vaga do worker (`_rotulo_da_vaga`, espelho de `openingLabel`), e o dry-run devolve esse rótulo.
--     Nada é reemitido aqui.

CREATE OR REPLACE FUNCTION public._rotulo_da_vaga(p_title text, p_role_applied text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $function$
  -- Espelho de cloudflare-workers/pmi-vep-sync/src/opening-label.ts: o título até o primeiro " - Núcleo";
  -- título sem o sufixo vai inteiro; sem título, o mapa fixo por role_applied.
  SELECT CASE
    WHEN nullif(btrim(p_title), '') IS NULL THEN
      COALESCE(jsonb_build_object(
        'leader', 'Líder de Tribo',
        'researcher', 'Pesquisador',
        'manager', 'Gerente de Projeto',
        'both', 'Pesquisador / Líder'
      ) ->> p_role_applied, p_role_applied, 'Voluntário')
    ELSE COALESCE(
      nullif(btrim((regexp_match(btrim(p_title), '^(.*?)\s+-\s+Núcleo\M'))[1]), ''),
      btrim(p_title))
  END
$function$;

REVOKE ALL ON FUNCTION public._rotulo_da_vaga(text, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public._passa_no_portao_do_video(p_application_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_caller_id uuid;
  v_cycle_id uuid;
BEGIN
  SELECT m.id INTO v_caller_id
  FROM public.members m
  WHERE m.auth_id = auth.uid() AND m.is_active = true;
  IF v_caller_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT sa.cycle_id INTO v_cycle_id
  FROM public.selection_applications sa
  WHERE sa.id = p_application_id
    AND sa.organization_id = public.auth_org()
    AND sa.anonymized_at IS NULL;
  IF v_cycle_id IS NULL THEN
    RETURN false;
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
    RETURN false;
  END IF;

  RETURN NOT public.selection_coi_recused(v_caller_id, v_cycle_id);
END;
$function$;

REVOKE ALL ON FUNCTION public._passa_no_portao_do_video(uuid) FROM PUBLIC, anon, authenticated;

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

REVOKE ALL ON FUNCTION public.get_application_video_screenings(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_application_video_screenings(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.reissue_onboarding_link(p_application_id uuid, p_ttl_days integer DEFAULT 14, p_dry_run boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_caller record;
  v_app record;
  v_token text;
  v_token_hash text;
  v_url text;
  v_first_name text;
  v_role_label text;
  v_expires timestamptz;
  v_ativos int;
BEGIN
  -- Mesmo portao de `dispatch_pending_welcomes`: reemitir link de acesso e ato de ciclo de vida.
  SELECT * INTO v_caller FROM public.members WHERE auth_id = auth.uid();
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: member not found';
  END IF;
  IF NOT public.can_by_member(v_caller.id, 'manage_member'::text) THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_member';
  END IF;

  IF p_ttl_days IS NULL OR p_ttl_days < 1 OR p_ttl_days > 90 THEN
    RAISE EXCEPTION 'p_ttl_days fora da faixa 1..90: %', p_ttl_days;
  END IF;

  SELECT a.id, a.applicant_name, a.email, a.role_applied, a.chapter,
         a.organization_id, a.status, vo.title AS opportunity_title
    INTO v_app
  FROM public.selection_applications a
  LEFT JOIN public.vep_opportunities vo ON vo.opportunity_id = a.vep_opportunity_id
  WHERE a.id = p_application_id;

  IF v_app IS NULL THEN
    RAISE EXCEPTION 'Candidatura nao encontrada: %', p_application_id;
  END IF;

  -- Aceita `submitted` E `approved`. O recorte so-`submitted` do dispatch e exatamente o defeito:
  -- ele assume que o onboarding acontece ANTES da aprovacao, e a coorte de 13/09 mostra 4 pessoas
  -- aprovadas e travadas DEPOIS dela.
  IF v_app.status NOT IN ('submitted', 'approved') THEN
    RAISE EXCEPTION 'Reemissao so vale para candidatura submitted ou approved; esta esta em %', v_app.status;
  END IF;

  -- Nao reemite por cima de link VIVO: dois links validos para a mesma pessoa e convite para usar o
  -- errado, e o mais antigo continuaria valendo ate expirar.
  SELECT count(*) INTO v_ativos
  FROM public.onboarding_tokens t
  WHERE t.source_id = v_app.id
    AND t.source_type = 'pmi_application'
    AND t.scopes @> ARRAY['profile_completion']::text[]
    AND t.consumed_at IS NULL
    AND t.expires_at > now();

  IF v_ativos > 0 AND NOT p_dry_run THEN
    RETURN jsonb_build_object(
      'success', false,
      'reason', 'link_ativo_existente',
      'detail', format('%s link(s) de onboarding ainda valido(s); reemitir criaria ambiguidade', v_ativos),
      'application_id', v_app.id
    );
  END IF;

  v_first_name := split_part(v_app.applicant_name, ' ', 1);
  -- Mesmo rótulo do e-mail de boas-vindas do worker (openingLabel, #2847): o título da vaga sem o sufixo do
  -- Núcleo; sem vaga, o mapa por role_applied.
  v_role_label := public._rotulo_da_vaga(v_app.opportunity_title, v_app.role_applied);
  v_expires := now() + (p_ttl_days || ' days')::interval;

  IF p_dry_run THEN
    RETURN jsonb_build_object(
      'success', true,
      'dry_run', true,
      'application_id', v_app.id,
      'status', v_app.status,
      'to_email', v_app.email,
      'role_label', v_role_label,
      'links_ativos_hoje', v_ativos,
      'would_expire_at', v_expires
    );
  END IF;

  v_token := translate(
    regexp_replace(encode(extensions.gen_random_bytes(32), 'base64'), '=+$', '', 'g'),
    '+/', '-_'
  );
  v_token_hash := encode(extensions.digest(v_token, 'sha256'), 'hex');

  INSERT INTO public.onboarding_tokens (
    token, source_type, source_id, scopes,
    issued_at, expires_at, issued_by, organization_id
  ) VALUES (
    v_token, 'pmi_application', v_app.id,
    ARRAY['profile_completion', 'video_screening', 'consent_giving'],
    now(), v_expires, v_caller.id, v_app.organization_id
  );

  v_url := public._portal_origin() || '/pmi-onboarding/' || v_token;

  PERFORM public.campaign_send_one_off(
    p_template_slug := 'pmi_welcome_with_token',
    p_to_email := v_app.email,
    p_variables := jsonb_build_object(
      'first_name', v_first_name,
      'role_label', v_role_label,
      'chapter', COALESCE(v_app.chapter, 'Núcleo IA & GP'),
      'onboarding_url', v_url,
      'expires_in_days', p_ttl_days
    ),
    p_metadata := jsonb_build_object(
      'source', 'reissue_onboarding_link',
      'application_id', v_app.id,
      'onboarding_token_hash', v_token_hash,
      'application_status', v_app.status,
      'rpc_version', 'i2265_v1'
    )
  );

  INSERT INTO public.admin_audit_log (
    actor_id, action, target_type, target_id, changes, metadata
  ) VALUES (
    v_caller.id,
    'selection.onboarding_link_reissued',
    'selection_application',
    v_app.id,
    jsonb_build_object(
      'token_hash', v_token_hash,
      'expires_in_days', p_ttl_days,
      'application_status', v_app.status
    ),
    jsonb_build_object(
      'source', 'reissue_onboarding_link',
      'rpc_version', 'i2265_v1',
      'incident', 'i2265-sem-caminho-de-volta'
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'dry_run', false,
    'application_id', v_app.id,
    'status', v_app.status,
    'token_hash', v_token_hash,
    'expires_at', v_expires
  );
END;
$function$;

NOTIFY pgrst, 'reload schema';
