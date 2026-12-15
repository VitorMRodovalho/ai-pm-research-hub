-- #3351, segunda parte: o que o veredito completo pegou depois do apply de 20261215224918.
--  (1) #2854: a tabela nova declara o service_role (a mesma linha foi acrescentada ao arquivo anterior).
--  (2) #1822: evaluation_type ganha dominio declarado, o mesmo de selection_evaluations; e o motivo, texto livre,
--      passa a se chamar supersede_reason, porque `reason` tem dominio declarado em outra tabela e o ratchet so encolhe.
--  A tabela esta vazia; nada se perde no rename. As tres funcoes que usam a coluna sao recriadas.

GRANT SELECT, INSERT, UPDATE, DELETE ON public.selection_evaluation_supersessions TO service_role;

ALTER TABLE public.selection_evaluation_supersessions RENAME COLUMN reason TO supersede_reason;
ALTER TABLE public.selection_evaluation_supersessions
  ADD CONSTRAINT selection_evaluation_supersessions_type_check
  CHECK (evaluation_type = ANY (ARRAY['objective'::text, 'interview'::text, 'leader_extra'::text, 'video'::text, 'fit'::text]));

CREATE OR REPLACE FUNCTION public._trg_supersession_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.snapshot = (OLD.snapshot - 'notes' - 'criterion_notes')
     AND NEW.supersede_reason = '[removido pela LGPD]'
     AND NEW.id = OLD.id AND NEW.evaluation_id = OLD.evaluation_id AND NEW.application_id = OLD.application_id
     AND NEW.evaluator_id = OLD.evaluator_id AND NEW.evaluation_type = OLD.evaluation_type
     AND NEW.superseded_by = OLD.superseded_by AND NEW.superseded_at = OLD.superseded_at
     AND NEW.organization_id IS NOT DISTINCT FROM OLD.organization_id THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'selection_evaluation_supersessions e so de acrescimo (#3351)' USING ERRCODE = 'restrict_violation';
END;
$function$;

CREATE OR REPLACE FUNCTION public.supersede_fit_evaluation(p_application_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_app record;
  v_eval record;
  v_n int := 0;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL OR NOT public.can_by_member(v_caller_id, 'manage_platform') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;
  IF length(btrim(COALESCE(p_reason, ''))) < 10 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'reason_required');
  END IF;

  SELECT * INTO v_app FROM public.selection_applications WHERE id = p_application_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;
  IF public._na_avaliacao_geral(p_application_id) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_pilot');
  END IF;
  IF v_app.status IN ('approved', 'rejected', 'converted', 'withdrawn', 'cancelled', 'waitlist') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'application_closed', 'status', v_app.status);
  END IF;

  FOR v_eval IN
    SELECT * FROM public.selection_evaluations
     WHERE application_id = p_application_id AND evaluation_type = 'fit' AND submitted_at IS NOT NULL
     FOR UPDATE
  LOOP
    INSERT INTO public.selection_evaluation_supersessions (
      evaluation_id, application_id, evaluator_id, evaluation_type, snapshot, supersede_reason, superseded_by, organization_id)
    VALUES (v_eval.id, v_eval.application_id, v_eval.evaluator_id, v_eval.evaluation_type, to_jsonb(v_eval),
            btrim(p_reason), v_caller_id, v_eval.organization_id);

    UPDATE public.selection_evaluations SET submitted_at = NULL WHERE id = v_eval.id;

    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
    VALUES (v_caller_id, 'selection.fit_superseded', 'selection_application', p_application_id,
            jsonb_build_object('evaluation_id', v_eval.id, 'weighted_subtotal_before', v_eval.weighted_subtotal,
                               'submitted_at_before', v_eval.submitted_at),
            jsonb_build_object('issue', 3351));
    v_n := v_n + 1;
  END LOOP;

  IF v_n = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'nothing_to_supersede');
  END IF;
  RETURN jsonb_build_object('ok', true, 'superseded', v_n);
END;
$function$;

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
  -- #3351: a nota de fit substituida fica no historico; o texto livre dela sai pelo mesmo caminho, e a nota em numero
  -- fica, como na linha viva.
  UPDATE public.selection_evaluation_supersessions
     SET snapshot = snapshot - 'notes' - 'criterion_notes', supersede_reason = '[removido pela LGPD]'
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

NOTIFY pgrst, 'reload schema';
