-- #2265: o lembrete de consentimento diz o prazo real do link que ele leva.
--
-- O e-mail dizia "expira em 7 dias" (o p_ttl_days do cron) mesmo levando um link que vale até 45, e o link criado por
-- ele nascia com 7 dias, o prazo curto que a #2265 veio eliminar. O prazo vem de _prazo_do_resultado_do_piloto, como
-- na reemissão e no pedido do próprio candidato.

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
