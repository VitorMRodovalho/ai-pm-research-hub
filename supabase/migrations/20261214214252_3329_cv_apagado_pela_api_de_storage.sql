-- #3329: o CV deixa de ser apagado por DELETE em storage.objects, que a Supabase bloqueia (storage.protect_delete)
-- e que, liberado, só apagaria a linha e deixaria o arquivo órfão. O caminho passa a ser uma fila:
--   _erase_application_pii enfileira o arquivo -> o cron chama a Edge Function storage-deletion-drain ->
--   ela pega um lote (_storage_deletion_claim), apaga pela API de Storage e marca (_storage_deletion_mark).
-- O cron autentica como as outras drenagens: service_role_key do vault, validada na Edge Function por
-- isServiceRoleToken (_shared/service-auth.ts, #1513).

CREATE TABLE IF NOT EXISTS public.storage_deletion_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id text NOT NULL,
  object_name text NOT NULL,
  source text NOT NULL,
  enqueued_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  deleted_at timestamptz,
  CONSTRAINT storage_deletion_queue_bucket_object_key UNIQUE (bucket_id, object_name),
  CONSTRAINT storage_deletion_queue_bucket_allowed CHECK (bucket_id IN ('selection-resumes'))
);
ALTER TABLE public.storage_deletion_queue ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.storage_deletion_queue FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.storage_deletion_queue TO service_role;
COMMENT ON TABLE public.storage_deletion_queue IS
  '#3329 fila de arquivos a apagar pela API de Storage (a Supabase barra DELETE direto em storage.objects). Só service_role; sem policy de propósito.';

CREATE OR REPLACE FUNCTION public._storage_deletion_claim(p_limit integer DEFAULT 50)
RETURNS TABLE (id uuid, bucket_id text, object_name text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  UPDATE public.storage_deletion_queue q
     SET claimed_at = now(), attempts = q.attempts + 1
   WHERE q.id IN (
     SELECT q2.id FROM public.storage_deletion_queue q2
      WHERE q2.deleted_at IS NULL
        AND q2.attempts < 5
        AND (q2.claimed_at IS NULL OR q2.claimed_at < now() - interval '10 minutes')
      ORDER BY q2.enqueued_at
      LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
      FOR UPDATE SKIP LOCKED)
  RETURNING q.id, q.bucket_id, q.object_name;
END;
$function$;

CREATE OR REPLACE FUNCTION public._storage_deletion_mark(p_id uuid, p_error text DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'storage', 'pg_temp'
AS $function$
DECLARE
  v_row public.storage_deletion_queue%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.storage_deletion_queue WHERE id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'storage_deletion_queue % não existe', p_id;
  END IF;
  -- Só marca apagado quando o objeto de fato sumiu do storage: a Edge Function não decide sozinha.
  IF p_error IS NULL AND NOT EXISTS (
       SELECT 1 FROM storage.objects o WHERE o.bucket_id = v_row.bucket_id AND o.name = v_row.object_name) THEN
    UPDATE public.storage_deletion_queue SET deleted_at = now(), claimed_at = NULL, last_error = NULL WHERE id = p_id;
    RETURN true;
  ELSE
    UPDATE public.storage_deletion_queue
       SET claimed_at = NULL,
           last_error = left(COALESCE(p_error, 'o objeto continua no storage depois da exclusão'), 500)
     WHERE id = p_id;
    RETURN false;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public._storage_deletion_claim(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._storage_deletion_mark(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._storage_deletion_claim(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public._storage_deletion_mark(uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public._erase_application_pii(p_application_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO 'public', 'storage', 'pg_temp'
AS $function$
DECLARE
  v_resume_path text;
  v_resume_deleted int := 0;  -- #3329: sempre 0 aqui; o arquivo sai pelo worker da fila (resume_objects_queued)
  v_resume_queued int := 0;
  v_video_deleted int := 0;
  v_children_total int := 0;
  v_calib_scrubbed int := 0;
  v_n int;
BEGIN
  -- (a) #3329: o arquivo do CV entra na fila de exclusão. A Supabase barra DELETE direto em storage.objects
  --     (storage.protect_delete), e apagar só a linha deixaria o arquivo órfão no armazenamento. A Edge Function
  --     storage-deletion-drain apaga pela API de Storage e marca deleted_at na fila.
  SELECT sa.resume_storage_path INTO v_resume_path
  FROM public.selection_applications sa WHERE sa.id = p_application_id;
  IF v_resume_path IS NOT NULL THEN
    INSERT INTO public.storage_deletion_queue (bucket_id, object_name, source)
    VALUES ('selection-resumes', v_resume_path, 'erase_application_pii')
    ON CONFLICT (bucket_id, object_name) DO NOTHING;
    GET DIAGNOSTICS v_resume_queued = ROW_COUNT;
  END IF;

  -- (b) DELETE biometric-adjacent video screenings (transcription + Drive/YouTube links).
  --     External binaries (Drive/YouTube) are not reachable from SQL -> follow-up cleanup (#905 R3).
  DELETE FROM public.pmi_video_screenings WHERE application_id = p_application_id;
  GET DIAGNOSTICS v_video_deleted = ROW_COUNT;

  -- (c) DELETE pure candidate-derived child content (no aggregate value once the subject is erased).
  DELETE FROM public.ai_analysis_runs                     WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.ai_processing_log                    WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.ai_score_validations                 WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.selection_evaluation_ai_suggestions  WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.selection_membership_snapshots       WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.selection_application_service_history WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.selection_topic_views                WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.selection_dispatch_url_log           WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;
  DELETE FROM public.onboarding_progress                  WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;

  -- (d) SCRUB free-text but KEEP structured scores (de-identified cohort/fairness analytics)
  UPDATE public.selection_evaluations
     SET notes = NULL, criterion_notes = NULL
   WHERE application_id = p_application_id;
  UPDATE public.selection_interviews
     SET notes = NULL, theme_of_interest = NULL, calendar_event_id = NULL
   WHERE application_id = p_application_id;
  UPDATE public.gate_attempts
     SET payload = NULL, gate_failed_reason = NULL
   WHERE application_id = p_application_id;
  -- #3320: selection_evaluation_anomalies fica como está. payload é NOT NULL e só guarda notas, avaliadores e a
  -- regra do alerta, nenhum dado do candidato; o SET payload = NULL derrubava a anonimização inteira da pessoa.

  -- (e) SCRUB the mother row: direct identifiers + free-text + AI (incl. triage + scraped LinkedIn)
  --     + external VEP ids + voice evidence. Mirrors the consent-revocation purge. KEEP: human
  --     scores/ranks/pert/cohort_n, gender/age_band/industry/sector/seniority, coarse geo, cycle_id,
  --     status, tags (categorical), referral_source/referrer_member_id, consent_* ledger fields.
  --     anonymized_at is SET so the pre-member cron never re-touches an already-erased ex-member
  --     application (whose email no longer matches the now-scrubbed member email).
  UPDATE public.selection_applications SET
    applicant_name = 'Candidato Anonimizado',
    first_name = NULL, last_name = NULL,
    email = 'anon_' || substr(id::text, 1, 8) || '@removed.local',
    phone = NULL, pmi_id = NULL,
    linkedin_url = NULL, profile_linkedin_url = NULL, credly_url = NULL,
    resume_url = NULL, resume_storage_path = NULL, resume_synced_at = NULL,
    cv_extracted_text = NULL,
    motivation_letter = NULL, non_pmi_experience = NULL, reason_for_applying = NULL,
    proposed_theme = NULL, leadership_experience = NULL, academic_background = NULL,
    areas_of_interest = NULL, availability_declared = NULL, feedback = NULL,
    conversion_reason = NULL, interview_reschedule_reason = NULL,
    chapter_affiliation = NULL,
    profile_about_me = NULL, profile_specialties = NULL, profile_designation = NULL,
    profile_company = NULL, profile_volunteer_interest = NULL,
    profile_location = NULL, profile_city = NULL, applicant_city = NULL,
    profile_certifications = NULL, certifications = NULL, service_history_chapters = NULL,
    ai_analysis = NULL, ai_triage_reasoning = NULL, last_briefing_jsonb = NULL,
    ai_triage_score = NULL, ai_triage_confidence = NULL, ai_triage_at = NULL, ai_triage_model = NULL,
    linkedin_relevant_posts = NULL, ai_pm_focus_tags = NULL,
    vep_application_id = NULL, vep_opportunity_id = NULL,
    consent_voice_biometric_evidence = NULL, vep_reconciled_note = NULL,
    pmi_memberships = NULL, utm_data = NULL,
    anonymized_at = now(),
    updated_at = now()
  WHERE id = p_application_id;

  -- (f) SCRUB ai_calibration_runs.sample_payload: the jsonb array holds one element per scored
  --     applicant ({ai_score, applicant_name, application_id, delta_signed, human_score_normalized}).
  --     Overwrite applicant_name for this application's element(s); KEEP the numeric calibration data.
  --     Only rewrite rows that actually reference this application (text-compare, order-preserving).
  UPDATE public.ai_calibration_runs r
  SET sample_payload = (
    SELECT jsonb_agg(
      CASE WHEN e->>'application_id' = p_application_id::text
           THEN e || jsonb_build_object('applicant_name', 'Candidato Anonimizado')
           ELSE e END
      ORDER BY ord
    )
    FROM jsonb_array_elements(r.sample_payload) WITH ORDINALITY AS arr(e, ord)
  )
  WHERE r.sample_payload IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(r.sample_payload) e2
      WHERE e2->>'application_id' = p_application_id::text
    );
  GET DIAGNOSTICS v_calib_scrubbed = ROW_COUNT;

  RETURN jsonb_build_object(
    'resume_objects_deleted', v_resume_deleted,
    'resume_objects_queued', v_resume_queued,
    'video_screenings_deleted', v_video_deleted,
    'child_rows_deleted', v_children_total,
    'calibration_runs_scrubbed', v_calib_scrubbed
  );
END;
$function$;

SELECT cron.schedule(
  'storage-deletion-drain-hourly',
  '37 * * * *',
  $cron$
  SELECT net.http_post(
    url := 'https://ldrfrvwhxsmgaabwmaik.supabase.co/functions/v1/storage-deletion-drain',
    body := '{"source": "pg_cron", "limit": 50}'::jsonb,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'service_role_key' LIMIT 1)
    )
  );
  $cron$
);
