-- #3351: decisoes do GP de 15/12/2026 para o piloto de linha.
--  (1) A nota de fit enviada pode ser SUBSTITUIDA pela gestao, sem edicao: a nota antiga vai inteira para um historico
--      so de acrescimo, a linha viva volta a rascunho e o avaliador envia de novo. A trava de reenvio de
--      submit_evaluation nao muda (guard existente).
--  (2) No fit do piloto, o avaliador ve as notas e os comentarios das objetivas enviadas (opcao C).
--  (3) O apagamento da LGPD (_erase_application_pii) alcanca o historico novo.

CREATE TABLE IF NOT EXISTS public.selection_evaluation_supersessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  evaluation_id uuid NOT NULL,
  application_id uuid NOT NULL REFERENCES public.selection_applications(id) ON DELETE CASCADE,
  evaluator_id uuid NOT NULL REFERENCES public.members(id),
  evaluation_type text NOT NULL,
  snapshot jsonb NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) >= 10),
  superseded_by uuid NOT NULL REFERENCES public.members(id),
  superseded_at timestamptz NOT NULL DEFAULT now(),
  organization_id uuid REFERENCES public.organizations(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_sel_eval_supersessions_app ON public.selection_evaluation_supersessions (application_id);
ALTER TABLE public.selection_evaluation_supersessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.selection_evaluation_supersessions FROM PUBLIC, anon, authenticated;
-- #2854: declaracao do service_role acrescentada depois do apply; a mesma linha roda na migration seguinte
-- (20261215_3351b), entao o estado final do banco e o deste arquivo coincidem.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.selection_evaluation_supersessions TO service_role;
COMMENT ON TABLE public.selection_evaluation_supersessions IS
  '#3351: notas de avaliacao substituidas, inteiras. So de acrescimo: a unica escrita depois do INSERT e o apagamento '
  'do texto livre pela LGPD (_erase_application_pii); o DELETE so acontece em cascata, com a candidatura.';

-- So de acrescimo. Passa: o DELETE em cascata da candidatura (profundidade de gatilho > 1) e o UPDATE exato do
-- apagamento da LGPD (tira notes e criterion_notes do snapshot e troca o motivo, sem mexer em mais nada).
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
     AND NEW.reason = '[removido pela LGPD]'
     AND NEW.id = OLD.id AND NEW.evaluation_id = OLD.evaluation_id AND NEW.application_id = OLD.application_id
     AND NEW.evaluator_id = OLD.evaluator_id AND NEW.evaluation_type = OLD.evaluation_type
     AND NEW.superseded_by = OLD.superseded_by AND NEW.superseded_at = OLD.superseded_at
     AND NEW.organization_id IS NOT DISTINCT FROM OLD.organization_id THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'selection_evaluation_supersessions e so de acrescimo (#3351)' USING ERRCODE = 'restrict_violation';
END;
$function$;

CREATE OR REPLACE TRIGGER trg_supersession_append_only
  BEFORE UPDATE OR DELETE ON public.selection_evaluation_supersessions
  FOR EACH ROW EXECUTE FUNCTION public._trg_supersession_append_only();

-- Substitui a nota de fit enviada de uma candidatura do piloto. So a gestao (manage_platform), com motivo escrito.
-- A nota antiga vai inteira para o historico, a linha viva volta a rascunho (os valores ficam como ponto de partida)
-- e a proposta de decisao passa a ler 'sem_fit' ate o novo envio. Recusa por RETORNO, sem escrita.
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
      evaluation_id, application_id, evaluator_id, evaluation_type, snapshot, reason, superseded_by, organization_id)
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

REVOKE ALL ON FUNCTION public.supersede_fit_evaluation(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.supersede_fit_evaluation(uuid, text) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public._trg_supersession_append_only() FROM PUBLIC, anon, authenticated;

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
     SET snapshot = snapshot - 'notes' - 'criterion_notes', reason = '[removido pela LGPD]'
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

CREATE OR REPLACE FUNCTION public.get_evaluation_form(p_application_id uuid, p_evaluation_type text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller record;
  v_app record;
  v_cycle record;
  v_committee record;
  v_draft record;
  v_criteria jsonb;
  v_criteria_enriched jsonb;
  v_max_weighted numeric := 0;
  v_returning_match record;
  v_app_core jsonb;
  v_app_body jsonb;
  v_app_profile jsonb;
  v_app_pmi_history jsonb;
  v_app_returning jsonb;
  v_app_ai jsonb;
  v_piloto_atribuido boolean := false;  -- #2393 M2
  v_objetiva_no_fit jsonb := NULL;     -- #3351
BEGIN
  SELECT * INTO v_caller FROM public.members WHERE auth_id = auth.uid();
  IF v_caller IS NULL THEN RAISE EXCEPTION 'Unauthorized: member not found'; END IF;

  SELECT * INTO v_app FROM public.selection_applications WHERE id = p_application_id;
  IF v_app IS NULL THEN RAISE EXCEPTION 'Application not found: %', p_application_id; END IF;

  SELECT * INTO v_cycle FROM public.selection_cycles WHERE id = v_app.cycle_id;

  SELECT * INTO v_committee FROM public.selection_committee
  WHERE cycle_id = v_app.cycle_id AND member_id = v_caller.id;

  -- #2393 M2: quem tem atribuição válida no piloto (a mesma regra da fila e do envio, em _avaliador_do_piloto).
  v_piloto_atribuido := NOT public._na_avaliacao_geral(p_application_id)
    AND public._avaliador_do_piloto(v_caller.id, p_application_id, p_evaluation_type);

  IF v_committee IS NULL AND NOT public.can_by_member(v_caller.id, 'manage_platform'::text) AND NOT v_piloto_atribuido THEN
    RAISE EXCEPTION 'Unauthorized: not a committee member';
  END IF;

  -- #2393 fatia 3 (D1) e M2: piloto fora da avaliação geral, salvo o avaliador atribuído a ele.
  IF NOT public._na_avaliacao_geral(p_application_id) AND NOT v_piloto_atribuido THEN
    RAISE EXCEPTION 'Unauthorized: pilot_track application is not evaluated through the general committee (ADR-0134)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- #3120 (ADR-0134 §3): vídeo e fit são do piloto e leem a rubrica da vaga. Sem rubrica, não há o que avaliar; o
  -- fit abre pela regra de _fit_aberto: na vaga sem vídeo, com as objetivas atribuídas todas enviadas; nas demais,
  -- com a 1ª nota de vídeo enviada (GP, 20/11 e 05/12/2026). Antes do registro de acesso: a recusa não lê a candidatura.
  IF p_evaluation_type IN ('video', 'fit') THEN
    IF public._rubrica_vigente_id(p_application_id, p_evaluation_type) IS NULL THEN
      RAISE EXCEPTION 'A vaga desta candidatura ainda não tem rubrica de %', p_evaluation_type
        USING ERRCODE = 'check_violation';
    END IF;
    IF p_evaluation_type = 'fit' AND NOT public._fit_aberto(p_application_id) THEN
      -- #3261: a mensagem segue a mesma regra de abertura de _fit_aberto (_fit_abre_pela_objetiva).
      IF public._fit_abre_pela_objetiva(p_application_id) THEN
        RAISE EXCEPTION 'O fit abre quando todas as notas objetivas atribuídas a esta candidatura forem enviadas (vaga sem vídeo, ADR-0134 §3)'
          USING ERRCODE = 'check_violation';
      END IF;
      RAISE EXCEPTION 'O fit abre depois da primeira nota de vídeo enviada desta candidatura (ADR-0134 §3)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  PERFORM public._log_application_pii_access(
    p_application_id, v_caller.id,
    -- #2393 M2 (D23), revista pelo GP em 04/12/2026 (#3250): ao avaliador do piloto não saem nome nem e-mail;
    -- LinkedIn e telefone saem, e o registro os lista.
    CASE WHEN v_piloto_atribuido THEN ARRAY['linkedin_url','phone'] ELSE ARRAY['email','applicant_name','linkedin_url','phone'] END || ARRAY[
      'resume_url','resume_storage_path','cv_extracted_text',
      'motivation_letter','leadership_experience','academic_background','reason_for_applying',
      'profile_about_me','profile_specialties','profile_company','profile_designation',
      'profile_industry','profile_certifications','profile_linkedin_url',
      'service_history_chapters','pmi_memberships','previous_cycles','linkedin_relevant_posts'
    ],
    'get_evaluation_form:' || p_evaluation_type
  );

  v_criteria := CASE p_evaluation_type
    WHEN 'objective' THEN v_cycle.objective_criteria
    WHEN 'interview' THEN v_cycle.interview_criteria
    WHEN 'leader_extra' THEN v_cycle.leader_extra_criteria
    WHEN 'video' THEN public._criterios_da_rubrica(p_application_id, 'video')  -- #3120
    WHEN 'fit' THEN public._criterios_da_rubrica(p_application_id, 'fit')      -- #3120
    ELSE '[]'::jsonb
  END;

  SELECT * INTO v_draft FROM public.selection_evaluations
  WHERE application_id = p_application_id
    AND evaluator_id = v_caller.id
    AND evaluation_type = p_evaluation_type;

  -- #3351 (decisao do GP, 15/12/2026, opcao C): no fit do piloto, quem avalia ve as notas e os comentarios de todas as
  -- objetivas ENVIADAS da candidatura, inclusive as do outro avaliador. O fit existe para aprofundar as duvidas abertas;
  -- sem esse contexto ele deixa de capturar percepcoes. Rascunho nunca sai, e a trilha geral nao recebe o bloco.
  IF p_evaluation_type = 'fit' AND NOT public._na_avaliacao_geral(p_application_id) THEN
    SELECT jsonb_build_object(
      'criteria', COALESCE((SELECT jsonb_agg(jsonb_build_object('key', c->>'key', 'label', c->>'label',
                                                                'weight', COALESCE((c->>'weight')::numeric, 1)))
                            FROM jsonb_array_elements(COALESCE(v_cycle.objective_criteria, '[]'::jsonb)) c), '[]'::jsonb),
      'evaluations', COALESCE(jsonb_agg(jsonb_build_object(
        'is_you', e.evaluator_id = v_caller.id,
        'scores', e.scores,
        'criterion_notes', COALESCE(e.criterion_notes, '{}'::jsonb),
        'notes', e.notes,
        'weighted_subtotal', e.weighted_subtotal,
        'submitted_at', e.submitted_at
      ) ORDER BY (e.evaluator_id = v_caller.id) DESC, e.submitted_at), '[]'::jsonb))
    INTO v_objetiva_no_fit
    FROM public.selection_evaluations e
    WHERE e.application_id = p_application_id
      AND e.evaluation_type = 'objective'
      AND e.submitted_at IS NOT NULL;
  END IF;

  SELECT jsonb_agg(
    jsonb_build_object(
      'key', c->>'key', 'label', c->>'label', 'guide', c->>'guide',
      'weight', COALESCE((c->>'weight')::numeric, 1),
      'max', COALESCE((c->>'max')::numeric, 10),
      'max_weighted_contribution', COALESCE((c->>'weight')::numeric, 1) * COALESCE((c->>'max')::numeric, 10),
      'your_score', CASE WHEN v_draft.scores IS NOT NULL AND v_draft.scores ? (c->>'key')
                          THEN (v_draft.scores->>(c->>'key'))::numeric ELSE NULL END,
      'your_weighted_contribution', CASE WHEN v_draft.scores IS NOT NULL AND v_draft.scores ? (c->>'key')
                                          THEN COALESCE((c->>'weight')::numeric, 1) * (v_draft.scores->>(c->>'key'))::numeric ELSE NULL END,
      'your_criterion_note', CASE WHEN v_draft.criterion_notes IS NOT NULL AND v_draft.criterion_notes ? (c->>'key')
                                   THEN v_draft.criterion_notes->>(c->>'key') ELSE NULL END
    )
    -- #3120: na rubrica da vaga, a escala de 3 níveis com a âncora de cada um e, no fit, o mínimo do critério.
    -- Nos critérios do ciclo as três chaves não existem e saem nulas.
    || jsonb_build_object('scale_min', c->'scale_min', 'anchors', c->'anchors', 'min_level', c->'min_level')
  ) INTO v_criteria_enriched
  FROM jsonb_array_elements(v_criteria) c;

  SELECT SUM(COALESCE((c->>'weight')::numeric, 1) * COALESCE((c->>'max')::numeric, 10))
  INTO v_max_weighted
  FROM jsonb_array_elements(v_criteria) c;

  SELECT id, name, member_status, operational_role, offboarded_at
  INTO v_returning_match
  FROM public.members WHERE lower(email) = lower(v_app.email) LIMIT 1;

  -- Build application object in chunks (PG jsonb_build_object 100-arg cap workaround)
  v_app_core := jsonb_build_object(
    'id', v_app.id,
    'applicant_name', v_app.applicant_name,
    'email', v_app.email,
    'chapter', v_app.chapter,
    'role_applied', v_app.role_applied,
    'promotion_path', v_app.promotion_path,
    'certifications', v_app.certifications,
    'linkedin_url', v_app.linkedin_url,
    'phone', v_app.phone,  -- #3250: telefone e link de WhatsApp para quem avalia (GP, 04/12/2026)
    'resume_url', v_app.resume_url,
    'resume_storage_path', v_app.resume_storage_path,
    'resume_synced_at', v_app.resume_synced_at,
    'cv_extracted_text', v_app.cv_extracted_text,
    'membership_status', v_app.membership_status,
    'status', v_app.status,
    'credly_url', v_app.credly_url,
    'is_open_to_volunteer', v_app.is_open_to_volunteer
  );

  v_app_body := jsonb_build_object(
    'motivation_letter', v_app.motivation_letter,
    'reason_for_applying', v_app.reason_for_applying,
    'chapter_affiliation', v_app.chapter_affiliation,
    'non_pmi_experience', v_app.non_pmi_experience,
    'areas_of_interest', v_app.areas_of_interest,
    'availability_declared', v_app.availability_declared,
    'proposed_theme', v_app.proposed_theme,
    'leadership_experience', v_app.leadership_experience,
    'academic_background', v_app.academic_background
  );

  v_app_profile := jsonb_build_object(
    'profile_about_me', v_app.profile_about_me,
    'profile_specialties', v_app.profile_specialties,
    'profile_company', v_app.profile_company,
    'profile_designation', v_app.profile_designation,
    'profile_industry', v_app.profile_industry,
    'profile_certifications', v_app.profile_certifications,
    'profile_volunteer_interest', v_app.profile_volunteer_interest,
    'profile_location', v_app.profile_location,
    'profile_state', v_app.profile_state,
    'profile_country', v_app.profile_country,
    'profile_linkedin_url', v_app.profile_linkedin_url,
    'linkedin_relevant_posts', v_app.linkedin_relevant_posts,
    'ai_pm_focus_tags', v_app.ai_pm_focus_tags
  );

  v_app_pmi_history := jsonb_build_object(
    'service_history_count', v_app.service_history_count,
    'service_history_chapters', v_app.service_history_chapters,
    'service_first_start_date', v_app.service_first_start_date,
    'service_latest_end_date', v_app.service_latest_end_date,
    'pmi_memberships', v_app.pmi_memberships
  );

  v_app_returning := jsonb_build_object(
    'is_returning_member', v_app.is_returning_member,
    'previous_cycles', v_app.previous_cycles,
    'application_count', v_app.application_count,
    'returning_member_match', CASE WHEN v_returning_match.id IS NOT NULL THEN jsonb_build_object(
      'member_id', v_returning_match.id,
      'name', v_returning_match.name,
      'member_status', v_returning_match.member_status,
      'operational_role', v_returning_match.operational_role,
      'offboarded_at', v_returning_match.offboarded_at
    ) ELSE NULL END
  );

  v_app_ai := jsonb_build_object(
    'consent_ai_analysis_at', v_app.consent_ai_analysis_at,
    'ai_analysis', v_app.ai_analysis,
    'ai_triage_score', v_app.ai_triage_score,
    'ai_triage_reasoning', v_app.ai_triage_reasoning,
    'ai_triage_confidence', v_app.ai_triage_confidence,
    'ai_triage_at', v_app.ai_triage_at,
    'ai_triage_model', v_app.ai_triage_model,
    'last_briefing_jsonb', v_app.last_briefing_jsonb,
    'last_briefing_at', v_app.last_briefing_at,
    'last_briefing_model', v_app.last_briefing_model
  );

  -- #2393 M2 (D23 e D3), revista pelo GP em 04/12/2026 (#3250): o avaliador do piloto não recebe nome nem e-mail e
  -- não vê a triagem por IA antes da própria nota. LinkedIn e telefone passam a sair: o PDF do currículo já o
  -- identifica (decisão do GP, opção a), e o contato serve à conversa de fit.
  IF v_piloto_atribuido THEN
    v_app_core := v_app_core || jsonb_build_object('applicant_name', 'Candidatura ' || left(v_app.id::text, 8),
                                                   'email', NULL);
    v_app_ai := '{}'::jsonb;  -- opção A: nem antes nem depois da nota; a gestão e o líder (depois do fit) seguem vendo
  END IF;

  RETURN jsonb_build_object(
    'application', v_app_core || v_app_body || v_app_profile || v_app_pmi_history || v_app_returning || v_app_ai,
    'criteria', v_criteria,
    'criteria_with_weights', COALESCE(v_criteria_enriched, '[]'::jsonb),
    'max_weighted_subtotal', v_max_weighted,
    -- #1576: o corte nunca vem vazio em silêncio. status diz qual dos quatro casos é: calculado (a candidatura está
    -- na coorte), nao_se_aplica (piloto da linha, decidido pela regra 65/35), fora_da_coorte (chegou depois do último
    -- cálculo; os valores são a faixa vigente da mesma função no ciclo) ou sem_calculo (a função ainda não tem faixa).
    'pert_cutoff', CASE
      WHEN NOT public._na_avaliacao_geral(p_application_id) THEN jsonb_build_object(
        'status', 'nao_se_aplica', 'in_cohort', false,
        'reason', 'Vaga de linha (piloto): a decisão segue a regra 65/35, sem corte PERT.',
        'target_score', NULL, 'band_lower', NULL, 'band_upper', NULL, 'cohort_n', NULL, 'method', NULL, 'calc_at', NULL,
        'cohort_scope', 'ciclo_e_funcao')
      WHEN v_app.pert_target_score IS NOT NULL THEN jsonb_build_object(
        'status', 'calculado', 'in_cohort', true,
        'target_score', v_app.pert_target_score,
        'band_lower', v_app.pert_band_lower,
        'band_upper', v_app.pert_band_upper,
        'cohort_n', v_app.pert_cohort_n,
        'method', v_app.pert_cutoff_method,
        'calc_at', v_app.pert_calc_at,
        -- #3063: a coorte é ciclo + função, não a vaga. Dito aqui para o avaliador não ler o corte como o da vaga.
        'cohort_scope', 'ciclo_e_funcao')
      ELSE COALESCE(
        (SELECT jsonb_build_object(
           'status', 'fora_da_coorte', 'in_cohort', false,
           'reason', 'A candidatura chegou depois do último cálculo do corte; a faixa é a vigente da mesma função no ciclo.',
           'target_score', x.pert_target_score,
           'band_lower', x.pert_band_lower,
           'band_upper', x.pert_band_upper,
           'cohort_n', x.pert_cohort_n,
           'method', x.pert_cutoff_method,
           'calc_at', x.pert_calc_at,
           'cohort_scope', 'ciclo_e_funcao')
         FROM public.selection_applications x
         WHERE x.cycle_id = v_app.cycle_id AND x.role_applied = v_app.role_applied
           AND x.pert_target_score IS NOT NULL
         ORDER BY x.pert_calc_at DESC NULLS LAST
         LIMIT 1),
        jsonb_build_object(
          'status', 'sem_calculo', 'in_cohort', false,
          'reason', 'Ainda não há corte calculado para esta função no ciclo.',
          'target_score', NULL, 'band_lower', NULL, 'band_upper', NULL, 'cohort_n', NULL, 'method', NULL, 'calc_at', NULL,
          'cohort_scope', 'ciclo_e_funcao'))
    END,
    -- #3063: a vaga do VEP e as perguntas dela. role_applied não diz a vaga (Onboarding, Comunicação e Curadoria
    -- chegam como 'researcher'), e cada candidatura é avaliada pela régua da própria vaga (decisão do GP, 14/11/2026).
    'vaga', public._vaga_da_candidatura(p_application_id, true),
    'evaluation_type', p_evaluation_type,
    'rubric_version', CASE WHEN p_evaluation_type IN ('video', 'fit') THEN (SELECT r.version FROM public.selection_opening_rubrics r
                        WHERE r.id = public._rubrica_vigente_id(p_application_id, p_evaluation_type)) END,  -- #3120
    'committee_role', COALESCE(v_committee.role, 'platform_admin'),
    'draft', CASE WHEN v_draft IS NOT NULL THEN jsonb_build_object(
      'id', v_draft.id, 'scores', v_draft.scores, 'notes', v_draft.notes,
      'criterion_notes', COALESCE(v_draft.criterion_notes, '{}'::jsonb),
      'weighted_subtotal', v_draft.weighted_subtotal, 'submitted_at', v_draft.submitted_at
    ) ELSE NULL END,
    'is_locked', CASE WHEN v_draft.submitted_at IS NOT NULL THEN true ELSE false END,
    -- #3351: so no fit do piloto; nas demais partes, NULL.
    'objective_evaluations', v_objetiva_no_fit
  );
END;
$function$;

NOTIFY pgrst, 'reload schema';
