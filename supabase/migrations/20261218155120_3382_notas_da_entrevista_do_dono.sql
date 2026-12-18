-- #3382: notas da entrevista do dono da vaga, independentes do fit.
-- No piloto de linha o dono envia o fit antes da entrevista, e o fit enviado trava. O único texto livre de
-- entrevista (selection_interviews.notes) exige linha de entrevista e só aceita o coordenador do comitê ou a gestão;
-- vaga agendada na agenda própria do dono não tem essa linha. Aqui o dono anota por candidatura, sem mexer no fit.

CREATE TABLE public.selection_owner_interview_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES public.selection_applications(id) ON DELETE CASCADE,
  author_member_id uuid NOT NULL REFERENCES public.members(id),
  notes text NOT NULL CHECK (length(btrim(notes)) BETWEEN 1 AND 20000),
  organization_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (application_id, author_member_id)
);

ALTER TABLE public.selection_owner_interview_notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY selection_owner_interview_notes_deny_all ON public.selection_owner_interview_notes FOR ALL USING (false);
REVOKE ALL ON TABLE public.selection_owner_interview_notes FROM anon;
REVOKE ALL ON TABLE public.selection_owner_interview_notes FROM authenticated;
GRANT ALL ON TABLE public.selection_owner_interview_notes TO service_role;

COMMENT ON TABLE public.selection_owner_interview_notes IS
  '#3382: notas livres do dono da vaga sobre a entrevista, uma por candidatura e autor. Só pelas RPCs set_opening_interview_notes e get_opening_interview_notes. Apagadas por _erase_application_pii (LGPD).';

CREATE OR REPLACE FUNCTION public.set_opening_interview_notes(p_application_id uuid, p_notes text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_caller uuid;
  v_person uuid;
  v_app record;
  v_opp record;
  v_novo text;
  v_antes int;
BEGIN
  SELECT m.id, m.person_id INTO v_caller, v_person
    FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active;
  IF v_caller IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized'); END IF;

  SELECT sa.id, sa.vep_opportunity_id, sa.cycle_id, sa.organization_id, sa.status, sa.anonymized_at
    INTO v_app FROM public.selection_applications sa WHERE sa.id = p_application_id;
  IF v_app.id IS NULL OR v_app.anonymized_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  SELECT vo.opportunity_id, vo.initiative_id, vo.interview_owner_member_id INTO v_opp
    FROM public.vep_opportunities vo WHERE vo.opportunity_id = v_app.vep_opportunity_id;
  -- só o dono da vaga escreve: a mesma regra de get_my_opening_setup
  IF v_opp.opportunity_id IS NULL OR v_opp.initiative_id IS NULL
     OR NOT (v_opp.interview_owner_member_id = v_caller
             OR EXISTS (SELECT 1 FROM public.engagements e
                         WHERE e.person_id = v_person AND e.initiative_id = v_opp.initiative_id
                           AND e.role = 'leader' AND e.status = 'active'))
     OR NOT public.rls_can_see_initiative(v_opp.initiative_id) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;
  IF public.selection_coi_recused(v_caller, v_app.cycle_id) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'recused_conflict_of_interest');
  END IF;
  IF v_app.status IN ('approved', 'rejected', 'converted', 'withdrawn', 'cancelled', 'waitlist') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'application_closed', 'status', v_app.status);
  END IF;
  -- #3352: anotar sobre a pessoa pede a mesma declaração de relação que a nota pede
  IF NOT EXISTS (SELECT 1 FROM public.selection_relationship_declarations d
                  WHERE d.application_id = p_application_id AND d.evaluator_member_id = v_caller
                    AND d.has_relation = false) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'relationship_declaration_required');
  END IF;

  v_novo := NULLIF(btrim(COALESCE(p_notes, '')), '');
  IF v_novo IS NOT NULL AND length(v_novo) > 20000 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'too_long');
  END IF;

  SELECT length(n.notes) INTO v_antes FROM public.selection_owner_interview_notes n
   WHERE n.application_id = p_application_id AND n.author_member_id = v_caller;

  IF v_novo IS NULL THEN
    DELETE FROM public.selection_owner_interview_notes
     WHERE application_id = p_application_id AND author_member_id = v_caller;
  ELSE
    INSERT INTO public.selection_owner_interview_notes (application_id, author_member_id, notes, organization_id)
    VALUES (p_application_id, v_caller, v_novo, v_app.organization_id)
    ON CONFLICT (application_id, author_member_id)
    DO UPDATE SET notes = EXCLUDED.notes, updated_at = now();
  END IF;

  -- o registro guarda a mudança, nunca o texto: a nota é dado pessoal de entrevista
  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (v_caller, 'selection.owner_interview_notes_set', 'selection_application', p_application_id,
          jsonb_build_object('had_notes', v_antes IS NOT NULL, 'has_notes', v_novo IS NOT NULL,
                             'len_before', COALESCE(v_antes, 0), 'len_after', COALESCE(length(v_novo), 0)),
          jsonb_build_object('issue', 3382, 'opportunity_id', v_opp.opportunity_id));

  RETURN jsonb_build_object('ok', true, 'has_notes', v_novo IS NOT NULL, 'length', COALESCE(length(v_novo), 0));
END;
$function$;

REVOKE ALL ON FUNCTION public.set_opening_interview_notes(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_opening_interview_notes(uuid, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_opening_interview_notes(p_opportunity_id text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_caller uuid;
  v_person uuid;
  v_org uuid;
  v_opp record;
  v_gestao boolean;
  v_dono boolean;
  v_r record;
  v_linhas jsonb := '[]'::jsonb;
BEGIN
  SELECT m.id, m.person_id INTO v_caller, v_person
    FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active;
  v_org := public.auth_org();
  IF v_caller IS NULL OR v_org IS NULL THEN RETURN jsonb_build_object('error', 'Unauthorized'); END IF;

  SELECT vo.opportunity_id, vo.initiative_id, vo.cycle_id, vo.organization_id, vo.interview_owner_member_id
    INTO v_opp FROM public.vep_opportunities vo WHERE vo.opportunity_id = p_opportunity_id;
  IF v_opp.opportunity_id IS NULL OR v_opp.organization_id IS DISTINCT FROM v_org OR v_opp.initiative_id IS NULL
     OR NOT public.rls_can_see_initiative(v_opp.initiative_id) THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  v_gestao := public.can_by_member(v_caller, 'manage_platform');
  v_dono := v_opp.interview_owner_member_id = v_caller
            OR EXISTS (SELECT 1 FROM public.engagements e
                        WHERE e.person_id = v_person AND e.initiative_id = v_opp.initiative_id
                          AND e.role = 'leader' AND e.status = 'active');
  IF NOT (v_dono OR v_gestao) THEN RETURN jsonb_build_object('error', 'Unauthorized'); END IF;
  IF public.selection_coi_recused(v_caller, v_opp.cycle_id) THEN
    RETURN jsonb_build_object('error', 'recused_conflict_of_interest');
  END IF;

  -- o dono lê as próprias notas; a gestão lê as de todos os autores
  FOR v_r IN
    SELECT n.application_id, n.notes, n.updated_at, n.author_member_id, m.name AS author_name
      FROM public.selection_owner_interview_notes n
      JOIN public.selection_applications sa ON sa.id = n.application_id
      JOIN public.members m ON m.id = n.author_member_id
     WHERE sa.vep_opportunity_id = v_opp.opportunity_id AND sa.organization_id = v_org
       AND sa.anonymized_at IS NULL
       AND (v_gestao OR n.author_member_id = v_caller)
     ORDER BY n.updated_at DESC
  LOOP
    PERFORM public._log_opening_application_access(v_r.application_id, v_caller, ARRAY['interview_notes'],
                                                   'get_opening_interview_notes');
    v_linhas := v_linhas || jsonb_build_object(
      'application_id', v_r.application_id, 'notes', v_r.notes, 'updated_at', v_r.updated_at,
      'mine', v_r.author_member_id = v_caller,
      'author_name', CASE WHEN v_r.author_member_id = v_caller THEN NULL ELSE v_r.author_name END);
  END LOOP;

  RETURN jsonb_build_object('opportunity_id', v_opp.opportunity_id, 'can_write', v_dono, 'notes', v_linhas);
END;
$function$;

REVOKE ALL ON FUNCTION public.get_opening_interview_notes(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_opening_interview_notes(text) TO authenticated, service_role;

-- LGPD: a nota sai junto com o resto do que é da pessoa (corpo igual ao da 3351b, mais uma linha em (c)).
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
  -- #3382: as notas da entrevista do dono da vaga são só texto livre sobre a pessoa, sem número a guardar.
  DELETE FROM public.selection_owner_interview_notes      WHERE application_id = p_application_id; GET DIAGNOSTICS v_n = ROW_COUNT; v_children_total := v_children_total + v_n;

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
