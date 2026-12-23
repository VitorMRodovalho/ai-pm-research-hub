-- Decisões do GP de 23/12/2026.
-- #2265: o lembrete de consentimento para no segundo envio por candidatura. Antes se repetia a cada 7 dias, sem fim.
-- #3277: o dono da vaga lê o capítulo e a validade da filiação ao PMI e a quantidade de voluntariados do candidato.
--        A leitura continua registrada em pii_access_log, agora com os dois campos novos.

CREATE OR REPLACE FUNCTION public._dispatch_consent_nudge_core(
  p_actor_id uuid,
  p_dry_run boolean,
  p_max_count integer,
  p_ttl_days integer,
  p_source text
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_app record;
  v_token text;
  v_token_hash text;
  v_onboarding_url text;
  v_first_name text;
  v_role_label text;
  v_dispatched int := 0;
  v_skipped int := 0;
  v_processed jsonb := '[]'::jsonb;
  v_errors jsonb := '[]'::jsonb;
  v_count int := 0;
  v_existing_token record;
  v_path text;
  v_dias int;
  v_prazo int := greatest(p_ttl_days, extract(day FROM public._prazo_do_resultado_do_piloto())::int);
  v_role_labels jsonb := jsonb_build_object(
    'leader', 'Líder de Tribo',
    'researcher', 'Pesquisador',
    'manager', 'Gerente de Projeto',
    'both', 'Pesquisador / Líder'
  );
BEGIN
  FOR v_app IN
    SELECT a.id, a.applicant_name, a.email, a.role_applied, a.chapter,
           a.organization_id, a.cycle_id
    FROM public.selection_applications a
    JOIN public.selection_cycles c ON c.id = a.cycle_id
    WHERE a.status = 'submitted'
      AND c.status = 'open'
      AND a.consent_ai_analysis_at IS NULL
      AND a.consent_ai_analysis_revoked_at IS NULL
      -- At least one token was issued (ensures phase F dispatcher already covered this app)
      AND EXISTS (
        SELECT 1 FROM public.onboarding_tokens t
        WHERE t.source_id = a.id AND t.source_type = 'pmi_application'
      )
      -- NEVER accessed any token (excludes "declined at portal" intentional opt-out signal)
      AND NOT EXISTS (
        SELECT 1 FROM public.onboarding_tokens t
        WHERE t.source_id = a.id AND t.source_type = 'pmi_application'
          AND t.last_accessed_at IS NOT NULL
      )
      -- No nudge in last 7 days (idempotency)
      AND NOT EXISTS (
        SELECT 1 FROM public.admin_audit_log al
        WHERE al.target_type = 'selection_application'
          AND al.target_id = a.id
          AND al.action = 'selection.consent_nudge_dispatched'
          AND al.created_at > now() - interval '7 days'
      )
      -- #2265 (GP, 23/12/2026): no máximo 2 lembretes por candidatura; depois disso o silêncio é resposta.
      AND (
        SELECT count(*) FROM public.admin_audit_log al
        WHERE al.target_type = 'selection_application'
          AND al.target_id = a.id
          AND al.action = 'selection.consent_nudge_dispatched'
      ) < 2
      -- #3370: membro ativo nao recebe o lembrete de recem-chegado; o consentimento dele fica no portal, opcional.
      AND public._application_active_member(a.id) IS NULL
    ORDER BY a.created_at ASC
  LOOP
    v_count := v_count + 1;
    IF p_max_count IS NOT NULL AND v_count > p_max_count THEN
      EXIT;
    END IF;

    v_first_name := split_part(v_app.applicant_name, ' ', 1);
    v_role_label := COALESCE(v_role_labels->>v_app.role_applied, v_app.role_applied, 'Voluntário');

    -- #2265: reaproveita o link com pelo menos 7 dias de vida; senão cria um com o prazo do processo inteiro. O
    -- e-mail diz o prazo do link que ele leva, e não um número fixo.
    SELECT t.token, t.expires_at INTO v_existing_token
    FROM public.onboarding_tokens t
    WHERE t.source_id = v_app.id AND t.source_type = 'pmi_application'
      AND t.expires_at > now() + interval '7 days'
      AND t.consumed_at IS NULL
    ORDER BY t.expires_at DESC
    LIMIT 1;

    IF v_existing_token.token IS NOT NULL THEN
      v_path := 'reuse_valid_token';
      v_dias := floor(extract(epoch FROM v_existing_token.expires_at - now()) / 86400)::int;
      v_token := v_existing_token.token;
      v_onboarding_url := public._portal_origin() || '/pmi-onboarding/' || v_token;
      v_token_hash := encode(extensions.digest(v_token, 'sha256'), 'hex');
    ELSE
      v_path := 'reissue_expired_token';
      v_dias := v_prazo;
      v_token := translate(
        regexp_replace(encode(extensions.gen_random_bytes(32), 'base64'), '=+$', '', 'g'),
        '+/',
        '-_'
      );
      v_token_hash := encode(extensions.digest(v_token, 'sha256'), 'hex');
      v_onboarding_url := public._portal_origin() || '/pmi-onboarding/' || v_token;
    END IF;

    IF p_dry_run THEN
      v_processed := v_processed || jsonb_build_object(
        'application_id', v_app.id,
        'applicant_name', v_app.applicant_name,
        'email', v_app.email,
        'chapter', v_app.chapter,
        'path', v_path,
        'would_dispatch', true
      );
      v_dispatched := v_dispatched + 1;
      CONTINUE;
    END IF;

    BEGIN
      -- Re-issue token if needed
      IF v_path = 'reissue_expired_token' THEN
        INSERT INTO public.onboarding_tokens (
          token, source_type, source_id, scopes,
          issued_at, expires_at, issued_by, organization_id
        ) VALUES (
          v_token,
          'pmi_application',
          v_app.id,
          ARRAY['profile_completion', 'video_screening', 'consent_giving'],
          now(),
          now() + make_interval(days => v_dias),
          p_actor_id,
          v_app.organization_id
        );
      END IF;

      PERFORM public.campaign_send_one_off(
        p_template_slug := 'pmi_consent_nudge',
        p_to_email := v_app.email,
        p_variables := jsonb_build_object(
          'first_name', v_first_name,
          'role_label', v_role_label,
          'chapter', COALESCE(v_app.chapter, 'Núcleo IA & GP'),
          'onboarding_url', v_onboarding_url,
          'expires_in_days', v_dias
        ),
        p_metadata := jsonb_build_object(
          'source', p_source,
          'application_id', v_app.id,
          'onboarding_token_hash', v_token_hash,
          'path', v_path,
          'rpc_version', 'p117_consent_nudge_v2'
        )
      );

      v_dispatched := v_dispatched + 1;
      v_processed := v_processed || jsonb_build_object(
        'application_id', v_app.id,
        'applicant_name', v_app.applicant_name,
        'email', v_app.email,
        'token_hash', v_token_hash,
        'path', v_path,
        'dispatched', true
      );

      INSERT INTO public.admin_audit_log (
        actor_id, action, target_type, target_id, changes, metadata
      ) VALUES (
        p_actor_id,
        'selection.consent_nudge_dispatched',
        'selection_application',
        v_app.id,
        jsonb_build_object(
          'token_hash', v_token_hash,
          'path', v_path,
          'expires_in_days', v_dias,
          'email', v_app.email
        ),
        jsonb_build_object(
          'source', p_source,
          'rpc_version', 'p117_consent_nudge_v2',
          'cycle_id', v_app.cycle_id
        )
      );

      -- Resend rate-limit guard (5 req/sec hard cap; 0.3s = 3.3 req/sec safe)
      PERFORM pg_sleep(0.3);

    EXCEPTION WHEN OTHERS THEN
      v_skipped := v_skipped + 1;
      v_errors := v_errors || jsonb_build_object(
        'application_id', v_app.id,
        'applicant_name', v_app.applicant_name,
        'path', v_path,
        'error', SQLERRM
      );
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'success', true,
    'dry_run', p_dry_run,
    'dispatched', v_dispatched,
    'skipped', v_skipped,
    'processed', v_processed,
    'errors', v_errors,
    'run_at', now()
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_opening_application(p_application_id uuid)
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
  v_perguntas jsonb;
  v_filiacoes jsonb;
BEGIN
  SELECT m.id INTO v_caller_id
  FROM public.members m
  WHERE m.auth_id = auth.uid() AND m.is_active = true;
  v_org := public.auth_org();
  IF v_caller_id IS NULL OR v_org IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  SELECT sa.id, sa.cycle_id, sa.organization_id,
         sa.applicant_name, sa.email, sa.chapter, sa.chapter_affiliation,
         sa.applicant_city, sa.state, sa.country, sa.linkedin_url, sa.credly_url,
         sa.role_applied, sa.status, sa.interview_status, sa.application_date,
         sa.certifications, sa.academic_background, sa.motivation_letter, sa.reason_for_applying,
         sa.proposed_theme, sa.areas_of_interest, sa.availability_declared,
         sa.leadership_experience, sa.non_pmi_experience,
         sa.pmi_memberships, sa.service_history_count,
         vo.opportunity_id AS vo_opportunity_id, vo.title AS opening_title,
         vo.initiative_id AS vo_initiative_id, vo.organization_id AS vo_organization_id,
         vo.essay_mapping AS vo_essay_mapping,
         sc.cycle_code
    INTO v_app
  FROM public.selection_applications sa
  LEFT JOIN public.vep_opportunities vo
    ON vo.opportunity_id = sa.vep_opportunity_id
   AND vo.cycle_id = sa.cycle_id
  LEFT JOIN public.selection_cycles sc ON sc.id = sa.cycle_id
  WHERE sa.id = p_application_id
    AND sa.anonymized_at IS NULL;

  IF v_app.id IS NULL OR v_app.organization_id IS DISTINCT FROM v_org THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  IF v_app.vo_opportunity_id IS NULL OR v_app.vo_organization_id IS DISTINCT FROM v_org THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  IF v_app.vo_initiative_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  IF NOT public.can_by_member(v_caller_id, 'view_opening_applications', 'initiative', v_app.vo_initiative_id)
     OR NOT public.rls_can_see_initiative(v_app.vo_initiative_id) THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  IF public.selection_coi_recused(v_caller_id, v_app.cycle_id) THEN
    RETURN jsonb_build_object('error', 'recused_conflict_of_interest',
      'detail', 'Você é candidato(a) neste ciclo: a leitura das candidaturas está impedida por conflito de interesse (ADR-0109).');
  END IF;

  PERFORM public._log_opening_application_access(
    v_app.id, v_caller_id,
    -- #2393 A4 (R2): na candidatura piloto o e-mail não sai, então também não entra no registro de acesso.
    CASE WHEN public._na_avaliacao_geral(v_app.id) THEN ARRAY['email'] ELSE ARRAY[]::text[] END ||
    ARRAY['applicant_name', 'chapter', 'chapter_affiliation', 'applicant_city', 'state',
          'country', 'linkedin_url', 'credly_url', 'certifications', 'academic_background',
          'motivation_letter', 'reason_for_applying', 'proposed_theme', 'areas_of_interest',
          'availability_declared', 'leadership_experience', 'non_pmi_experience',
          'pmi_memberships', 'service_history_count'],
    'get_opening_application'
  );

  -- Das perguntas da vaga saem só o campo e o texto. O essay_mapping é jsonb livre e vai crescer
  -- com as camadas de perguntas (ADR-0134 §2); o que entrar nele além disso não chega ao leitor.
  v_perguntas := (
    SELECT jsonb_object_agg(q.key, jsonb_build_object('field', q.value->>'field', 'question', q.value->>'question'))
    FROM jsonb_each(CASE WHEN jsonb_typeof(v_app.vo_essay_mapping) = 'object'
                         THEN v_app.vo_essay_mapping ELSE '{}'::jsonb END) q
  );

  -- #3277 (GP, 23/12/2026): da filiação saem só o capítulo e a validade; o que o export acrescentar não chega ao leitor.
  v_filiacoes := (
    SELECT coalesce(jsonb_agg(jsonb_build_object('chapter', f.value->>'chapterName', 'expires', f.value->>'expiryDate') ORDER BY f.ordinality), '[]'::jsonb)
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_app.pmi_memberships) = 'array'
                                   THEN v_app.pmi_memberships ELSE '[]'::jsonb END) WITH ORDINALITY f
  );

  RETURN jsonb_build_object(
    'application_id', v_app.id,
    'opportunity_id', v_app.vo_opportunity_id,
    'opening_title', v_app.opening_title,
    'initiative_id', v_app.vo_initiative_id,
    'cycle_code', v_app.cycle_code,
    'essay_questions', v_perguntas,
    'applicant_name', v_app.applicant_name,
    'email', CASE WHEN public._na_avaliacao_geral(v_app.id) THEN v_app.email END,  -- #2393 A4 (R2)
    'chapter', v_app.chapter,
    'chapter_affiliation', v_app.chapter_affiliation,
    'applicant_city', v_app.applicant_city,
    'state', v_app.state,
    'country', v_app.country,
    'linkedin_url', v_app.linkedin_url,
    'credly_url', v_app.credly_url,
    'role_applied', v_app.role_applied,
    'status', v_app.status,
    'interview_status', v_app.interview_status,
    'application_date', v_app.application_date,
    'certifications', v_app.certifications,
    'academic_background', v_app.academic_background,
    'motivation_letter', v_app.motivation_letter,
    'reason_for_applying', v_app.reason_for_applying,
    'proposed_theme', v_app.proposed_theme,
    'areas_of_interest', v_app.areas_of_interest,
    'availability_declared', v_app.availability_declared,
    'leadership_experience', v_app.leadership_experience,
    'non_pmi_experience', v_app.non_pmi_experience,
    'pmi_memberships', v_filiacoes,
    'service_history_count', v_app.service_history_count
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.get_opening_application(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_opening_application(uuid) TO authenticated;
