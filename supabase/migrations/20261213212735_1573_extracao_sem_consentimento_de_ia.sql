-- #1573 (decisão do GP, 13/12/2026): a extração do texto do currículo deixa de esperar o consentimento de IA.
-- O extrator é um leitor de PDF (unpdf), sem IA; quem usa o texto com IA (triagem, análise, briefing, vídeo)
-- continua conferindo o consentimento na própria função. Sem consentimento, só candidaturas de ciclo aberto;
-- quem revogou continua fora (a revogação apaga o texto, #3037). get_extraction_health conta pelo mesmo critério.
-- Base: 20261213182137_1573_extracao_desiste_apos_3_falhas (= corpos vivos).

CREATE OR REPLACE FUNCTION public.extract_cv_text_batch(p_limit integer DEFAULT 10)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_app RECORD;
  v_invoked int := 0;
  v_failed int := 0;
  v_skipped int := 0;
  v_url text := 'https://ldrfrvwhxsmgaabwmaik.supabase.co/functions/v1/extract-cv-text';
  v_key text;
  v_dispatch_id bigint;
BEGIN
  IF auth.role() <> 'service_role' THEN
    RAISE EXCEPTION 'extract_cv_text_batch requires service_role context (called by cron)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'p_limit must be between 1 and 100, got %', p_limit;
  END IF;

  SELECT decrypted_secret INTO v_key
  FROM vault.decrypted_secrets WHERE name = 'service_role_key' LIMIT 1;
  IF v_key IS NULL THEN
    RAISE EXCEPTION 'service_role_key not in vault (extract_cv_text_batch)';
  END IF;

  -- p197c E1: include resume_storage_path OR resume_url (was: only resume_url)
  FOR v_app IN
    SELECT id
    FROM public.selection_applications
    WHERE consent_ai_analysis_revoked_at IS NULL
      -- #1573 (GP 13/12/2026): extrair o texto não é análise por IA (é leitor de PDF), então não espera o
      -- consentimento de IA. Sem consentimento, só no ciclo aberto (minimização: ciclo fechado ninguém avalia).
      -- Quem revogou fica fora: a revogação apaga o texto (#3037) e não pode ser desfeita pelo cron.
      AND (consent_ai_analysis_at IS NOT NULL
           OR EXISTS (SELECT 1 FROM public.selection_cycles c
                       WHERE c.id = selection_applications.cycle_id AND c.status = 'open'))
      AND (resume_storage_path IS NOT NULL OR resume_url IS NOT NULL)
      AND (cv_extracted_text IS NULL OR length(cv_extracted_text) = 0)
      -- #1573: o mesmo arquivo que já falhou 3 vezes não volta à fila. prompt_hash é o sha256 da origem
      -- (resume_storage_path ou resume_url, como no extract-cv-text); currículo novo, hash novo, nova tentativa.
      AND (SELECT count(*) FROM public.ai_processing_log l
            WHERE l.application_id = selection_applications.id
              AND l.purpose = 'enrichment' AND l.model_id LIKE 'unpdf@%' AND l.status = 'failed'
              AND l.prompt_hash = encode(extensions.digest(COALESCE(resume_storage_path, resume_url, ''), 'sha256'), 'hex')) < 3
    ORDER BY created_at DESC
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  LOOP
    BEGIN
      SELECT net.http_post(
        url := v_url,
        body := jsonb_build_object(
          'application_id', v_app.id,
          'triggered_by', 'cron'
        ),
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || v_key
        )
      ) INTO v_dispatch_id;
      v_invoked := v_invoked + 1;
      PERFORM pg_sleep(0.3);
    EXCEPTION WHEN OTHERS THEN
      v_failed := v_failed + 1;
      RAISE NOTICE 'extract-cv-text dispatch failed for app %: %', v_app.id, SQLERRM;
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'invoked', v_invoked,
    'failed', v_failed,
    'skipped', v_skipped,
    'limit', p_limit
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_extraction_health()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_member_id uuid;
  v_backlog int;
  v_completed_24h int;
  v_failed_24h int;
  v_last_success timestamptz;
  v_last_failure timestamptz;
  v_failure_samples jsonb;
  v_cron jsonb;
  v_health text;
  v_exhausted int;  -- #1573
BEGIN
  SELECT m.id INTO v_caller_member_id
  FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller_member_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Not authenticated');
  END IF;
  IF NOT public.can_by_member(v_caller_member_id, 'view_internal_analytics') THEN
    RETURN jsonb_build_object('error', 'Not authorized: requires view_internal_analytics');
  END IF;

  -- #1573: backlog = o que o cron vai pegar (mesmo critério de extract_cv_text_batch: storage_path OU url, e o
  -- arquivo não esgotou as 3 tentativas); exhausted = o que ficou de fora por 3 falhas com o mesmo arquivo.
  SELECT
    count(*) FILTER (WHERE f.n < 3),
    count(*) FILTER (WHERE f.n >= 3)
  INTO v_backlog, v_exhausted
  FROM public.selection_applications a
  CROSS JOIN LATERAL (
    SELECT count(*) AS n FROM public.ai_processing_log l
     WHERE l.application_id = a.id
       AND l.purpose = 'enrichment' AND l.model_id LIKE 'unpdf@%' AND l.status = 'failed'
       AND l.prompt_hash = encode(extensions.digest(COALESCE(a.resume_storage_path, a.resume_url, ''), 'sha256'), 'hex')
  ) f
  WHERE a.consent_ai_analysis_revoked_at IS NULL
    -- #1573 (GP 13/12/2026): mesmo critério de extract_cv_text_batch (sem consentimento, só ciclo aberto).
    AND (a.consent_ai_analysis_at IS NOT NULL
         OR EXISTS (SELECT 1 FROM public.selection_cycles c
                     WHERE c.id = a.cycle_id AND c.status = 'open'))
    AND (a.resume_storage_path IS NOT NULL OR a.resume_url IS NOT NULL)
    AND (a.cv_extracted_text IS NULL OR length(a.cv_extracted_text) = 0);

  -- 24h activity for cv extraction (purpose=enrichment + model_id starts with unpdf)
  SELECT
    count(*) FILTER (WHERE status = 'completed'),
    count(*) FILTER (WHERE status = 'failed'),
    max(created_at) FILTER (WHERE status = 'completed'),
    max(created_at) FILTER (WHERE status = 'failed')
  INTO v_completed_24h, v_failed_24h, v_last_success, v_last_failure
  FROM public.ai_processing_log
  WHERE purpose = 'enrichment'
    AND model_id LIKE 'unpdf@%'
    AND created_at >= now() - interval '24 hours';

  -- Sample 3 most-recent failure messages (for triage)
  SELECT jsonb_agg(row_to_json(t))
  INTO v_failure_samples
  FROM (
    SELECT
      application_id,
      created_at,
      substring(error_message FROM 1 FOR 200) AS error_message
    FROM public.ai_processing_log
    WHERE purpose = 'enrichment'
      AND model_id LIKE 'unpdf@%'
      AND status = 'failed'
      AND created_at >= now() - interval '24 hours'
    ORDER BY created_at DESC
    LIMIT 3
  ) t;

  -- Cron job stats (extract-cv-text-15min)
  SELECT jsonb_build_object(
    'jobname', j.jobname,
    'schedule', j.schedule,
    'active', j.active,
    'last_run_at', max(d.start_time),
    'last_status', (
      SELECT status FROM cron.job_run_details dx
      WHERE dx.jobid = j.jobid ORDER BY start_time DESC LIMIT 1
    ),
    'last_5_runs', (
      SELECT jsonb_agg(jsonb_build_object('start', start_time, 'status', status, 'msg', substring(return_message FROM 1 FOR 100)) ORDER BY start_time DESC)
      FROM (
        SELECT start_time, status, return_message
        FROM cron.job_run_details d2
        WHERE d2.jobid = j.jobid
        ORDER BY start_time DESC LIMIT 5
      ) t
    )
  )
  INTO v_cron
  FROM cron.job j
  LEFT JOIN cron.job_run_details d ON d.jobid = j.jobid
  WHERE j.jobname = 'extract-cv-text-15min'
  GROUP BY j.jobid, j.jobname, j.schedule, j.active;

  -- Signal:
  --   red    = backlog > 20 OR failures > 3x successes in 24h (with non-trivial volume)
  --   yellow = backlog > 5  OR any failures in 24h
  --   green  = backlog <= 5 AND no failures
  v_health := CASE
    WHEN v_backlog > 20 THEN 'red'
    WHEN v_completed_24h >= 3 AND v_failed_24h > v_completed_24h THEN 'red'
    WHEN v_backlog > 5 THEN 'yellow'
    WHEN v_failed_24h > 0 THEN 'yellow'
    ELSE 'green'
  END;

  RETURN jsonb_build_object(
    'backlog_eligible', v_backlog,
    'exhausted_after_3_failures', coalesce(v_exhausted, 0),
    'completed_24h', coalesce(v_completed_24h, 0),
    'failed_24h', coalesce(v_failed_24h, 0),
    'last_success_at', v_last_success,
    'last_failure_at', v_last_failure,
    'failure_samples_24h', coalesce(v_failure_samples, '[]'::jsonb),
    'cron', coalesce(v_cron, jsonb_build_object('error', 'cron job not found')),
    'health_signal', v_health,
    'fetched_at', now()
  );
END;
$function$;
