-- #2423, fatia 1 (GP 22/09/2026): a filiação sai de pmi_memberships, e não de datas de voluntariado.
-- 'active' = há filiação sem vencimento passado na última leitura do PMI. O resto é 'unknown': o PMI só lista filiação
-- vigente, então daqui não dá para afirmar 'past'. member_since fica nulo, porque o PMI não informa o início. As datas
-- de serviço seguem no retorno com o nome delas (service_since, service_until).
-- Vale para a ficha do PMI e para o painel, pela mesma função.
-- Rollback: reaplicar os corpos de 20261120224833 (painel) e 20260681000000 (ficha).
CREATE OR REPLACE FUNCTION public._filiacao_pmi(p_pmi_id text, p_memberships jsonb)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH v AS (
    SELECT CASE WHEN e->>'expiryDate' ~ '^\s*\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s*$'
                THEN to_date(btrim(e->>'expiryDate'), 'DD Mon YYYY') END AS ate
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_memberships) = 'array' THEN p_memberships ELSE '[]'::jsonb END) AS e
     WHERE coalesce(btrim(p_pmi_id), '') <> ''
  )
  SELECT jsonb_build_object(
    'status', CASE WHEN coalesce(bool_or(ate IS NULL OR ate >= CURRENT_DATE), false) THEN 'active' ELSE 'unknown' END,
    'until', max(ate) FILTER (WHERE ate >= CURRENT_DATE)
  )
  FROM v;
$function$;

REVOKE ALL ON FUNCTION public._filiacao_pmi(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._filiacao_pmi(text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.get_application_pmi_profile(p_application_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_caller record;
  v_app record;
  v_in_committee boolean;
  v_referrer_name text;
BEGIN
  SELECT * INTO v_caller FROM public.members WHERE auth_id = auth.uid();
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: member not found';
  END IF;

  SELECT * INTO v_app FROM public.selection_applications WHERE id = p_application_id;
  IF v_app IS NULL THEN
    RAISE EXCEPTION 'Application not found: %', p_application_id;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.selection_committee
    WHERE cycle_id = v_app.cycle_id AND member_id = v_caller.id
  ) INTO v_in_committee;

  IF NOT v_in_committee AND NOT public.can_by_member(v_caller.id, 'manage_platform'::text) THEN
    RAISE EXCEPTION 'Unauthorized: requires committee membership or manage_platform';
  END IF;

  PERFORM public._log_application_pii_access(
    p_application_id,
    v_caller.id,
    ARRAY['pmi_id','profile_about_me','profile_company','profile_linkedin_url','pmi_memberships','service_history','referrer_member_id'],
    'get_application_pmi_profile'
  );

  IF v_app.referrer_member_id IS NOT NULL THEN
    SELECT name INTO v_referrer_name FROM public.members WHERE id = v_app.referrer_member_id;
  END IF;

  RETURN jsonb_build_object(
    'identity', jsonb_build_object(
      'pmi_id', v_app.pmi_id,
      'is_pmi_member', (v_app.pmi_id IS NOT NULL AND v_app.pmi_id <> ''),
      'member_status', public._filiacao_pmi(v_app.pmi_id, v_app.pmi_memberships)->>'status',
      'member_since', NULL,
      'member_until', public._filiacao_pmi(v_app.pmi_id, v_app.pmi_memberships)->>'until',
      'service_since', v_app.service_first_start_date,
      'service_until', v_app.service_latest_end_date,
      'service_history_count', COALESCE(v_app.service_history_count, 0),
      'phase_b_fetched_at', v_app.pmi_data_fetched_at,
      'community_profile_private', v_app.community_profile_private
    ),
    'chapters', jsonb_build_object(
      'memberships', COALESCE(v_app.pmi_memberships, '[]'::jsonb),
      'service_history_chapters', v_app.service_history_chapters,
      'form_chapter', v_app.chapter,
      'chapter_affiliation', v_app.chapter_affiliation
    ),
    'certifications', jsonb_build_object(
      'verified', COALESCE(to_jsonb(v_app.profile_certifications), '[]'::jsonb),
      'form_declared', v_app.certifications
    ),
    'profile', jsonb_build_object(
      'industry', v_app.profile_industry,
      'company', v_app.profile_company,
      'designation', v_app.profile_designation,
      'about_me', v_app.profile_about_me,
      'linkedin_url', v_app.profile_linkedin_url,
      'specialties', v_app.profile_specialties,
      'volunteer_interest', v_app.profile_volunteer_interest,
      'location', v_app.profile_location,
      'city', v_app.profile_city,
      'state', v_app.profile_state,
      'country', v_app.profile_country,
      'is_open_to_volunteer', v_app.is_open_to_volunteer
    ),
    'service_history', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'chapter_name', sh.chapter_name,
        'role_name', sh.role_name,
        'start_date', sh.start_date,
        'end_date', sh.end_date,
        'source', sh.source
      ) ORDER BY sh.start_date DESC NULLS LAST)
      FROM public.selection_application_service_history sh
      WHERE sh.application_id = p_application_id
    ), '[]'::jsonb),
    'previous_cycles', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'application_id', pa.id,
        'cycle_code', pc.cycle_code,
        'role_applied', pa.role_applied,
        'status', pa.status,
        'final_score', pa.final_score,
        'application_date', pa.application_date,
        'rank_chapter', pa.rank_chapter,
        'rank_overall', pa.rank_overall
      ) ORDER BY pa.application_date DESC NULLS LAST)
      FROM public.selection_applications pa
      JOIN public.selection_cycles pc ON pc.id = pa.cycle_id
      WHERE lower(pa.email) = lower(v_app.email)
        AND pa.cycle_id <> v_app.cycle_id
        AND pa.id <> p_application_id
    ), '[]'::jsonb),
    -- p152 W4 OPP-152.7-lite: sibling applications (same email + SAME cycle, different role/application)
    'sibling_applications', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'application_id', sa.id,
        'role_applied', sa.role_applied,
        'status', sa.status,
        'objective_score_avg', sa.objective_score_avg,
        'final_score', sa.final_score,
        'rank_chapter', sa.rank_chapter,
        'rank_overall', sa.rank_overall,
        'interview_count', (SELECT count(*)::int FROM public.selection_interviews si WHERE si.application_id = sa.id),
        'application_date', sa.application_date
      ) ORDER BY sa.application_date DESC NULLS LAST)
      FROM public.selection_applications sa
      WHERE lower(sa.email) = lower(v_app.email)
        AND sa.cycle_id = v_app.cycle_id
        AND sa.id <> p_application_id
    ), '[]'::jsonb),
    'non_pmi_volunteering', v_app.non_pmi_experience,
    'funnel', jsonb_build_object(
      'referral_source', v_app.referral_source,
      'referrer_member_id', v_app.referrer_member_id,
      'referrer_member_name', v_referrer_name,
      'utm_data', v_app.utm_data,
      'imported_at', v_app.imported_at,
      'vep_application_id', v_app.vep_application_id,
      'vep_opportunity_id', v_app.vep_opportunity_id
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_selection_dashboard(p_cycle_code text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_cycle_id uuid;
  v_result jsonb;
  v_stats_a jsonb;
  v_stats_b jsonb;
  v_via_committee boolean := false;   -- #1591
  v_ve_piloto boolean := false;       -- #2393 fatia 3
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  -- #1591: o comite de selecao e autoridade de LEITURA desta tela. Ate aqui a porta so
  -- falava `view_internal_analytics`, que um avaliador nao tem: o dominio sabia quem era do
  -- comite e a RPC nao. O ciclo EXATO e conferido logo abaixo, depois de resolvido.
  IF NOT public.can_by_member(v_caller_id, 'view_internal_analytics') THEN
    v_via_committee := public.is_selection_committee_member(v_caller_id, NULL);
    IF NOT v_via_committee THEN
      RETURN jsonb_build_object('error', 'Unauthorized');
    END IF;
  END IF;
  IF p_cycle_code IS NOT NULL THEN
    SELECT id INTO v_cycle_id FROM public.selection_cycles WHERE cycle_code = p_cycle_code;
  ELSE
    -- #1446: prefer the current OPEN cycle; only fall back to newest created_at
    -- when no cycle is open. Fixes the historical-reimport shadowing bug.
    SELECT id INTO v_cycle_id FROM public.selection_cycles ORDER BY (status = 'open') DESC, created_at DESC LIMIT 1;
  END IF;
  IF v_cycle_id IS NULL THEN
    RETURN jsonb_build_object('error', 'No cycle found', 'cycle', null, 'applications', '[]'::jsonb, 'stats', jsonb_build_object('total', 0));
  END IF;

  -- #1591: entrou pelo comite -> so pode ler o ciclo DELE. Sem isto, ser do comite do ciclo
  -- vivo abriria o PII de candidato de todos os ciclos passados.
  IF v_via_committee AND NOT public.is_selection_committee_member(v_caller_id, v_cycle_id) THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  -- ADR-0109 PR-2 COI recusal: an active candidate in this cycle is recused from this selection surface.
  IF public.selection_coi_recused(v_caller_id, v_cycle_id) THEN
    RETURN jsonb_build_object('error', 'recused_conflict_of_interest',
      'detail', 'Você é candidato(a) neste ciclo — as visões de seleção estão impedidas por conflito de interesse (ADR-0109).');
  END IF;

  -- #2393 fatia 3: candidatura de vaga piloto da linha (vep_opportunities.evaluation_track) fica fora
  -- da avaliação geral. Nesta tela só a gestão a vê, marcada pela trilha. As contagens do topo seguem
  -- sendo do ciclo inteiro: são agregadas e não identificam ninguém.
  v_ve_piloto := public.can_by_member(v_caller_id, 'manage_platform');

  v_stats_a := jsonb_build_object(
    'total', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id),
    'approved', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND status IN ('approved', 'converted')),
    'rejected', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND status IN ('rejected', 'objective_cutoff')),
    'pending', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND status IN ('submitted', 'screening', 'objective_eval', 'interview_pending', 'interview_scheduled', 'interview_done', 'final_eval')),
    'cancelled', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND status IN ('cancelled', 'withdrawn')),
    'waitlist', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND status = 'waitlist'),
    'leader_ranked', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND rank_leader IS NOT NULL),
    'researcher_ranked', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND rank_researcher IS NOT NULL),
    'ai_analysis_done_count', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND consent_ai_analysis_at IS NOT NULL AND ai_analysis IS NOT NULL),
    'consent_ai_pending', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND consent_ai_analysis_at IS NULL),
    'consent_ai_consented', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND consent_ai_analysis_at IS NOT NULL AND consent_ai_analysis_revoked_at IS NULL),
    'consent_ai_revoked', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND consent_ai_analysis_revoked_at IS NOT NULL)
  );

  v_stats_b := jsonb_build_object(
    'line_pilot_total', CASE WHEN v_ve_piloto THEN (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND NOT public._na_avaliacao_geral(id)) END,  -- #2393 fatia 3
    'with_peer_evals_2plus', (SELECT count(*) FROM public.selection_applications a WHERE a.cycle_id = v_cycle_id AND (SELECT count(DISTINCT e.evaluator_id) FROM public.selection_evaluations e WHERE e.application_id = a.id AND e.evaluation_type = 'objective' AND e.submitted_at IS NOT NULL) >= 2),
    'with_interview_scheduled', (SELECT count(*) FROM public.selection_applications a WHERE a.cycle_id = v_cycle_id AND EXISTS (SELECT 1 FROM public.selection_interviews si WHERE si.application_id = a.id AND si.status IN ('scheduled','completed','rescheduled'))),
    'with_interview_today', (
      SELECT count(*) FROM public.selection_applications a WHERE a.cycle_id = v_cycle_id
        AND EXISTS (SELECT 1 FROM public.selection_interviews si WHERE si.application_id = a.id
          AND si.status = 'scheduled'
          AND (si.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::date = (now() AT TIME ZONE 'America/Sao_Paulo')::date)
    ),
    'with_video_uploaded', (SELECT count(*) FROM public.selection_applications a WHERE a.cycle_id = v_cycle_id AND EXISTS (SELECT 1 FROM public.pmi_video_screenings v WHERE v.application_id = a.id AND v.status IN ('uploaded','transcribing','transcribed'))),
    'with_video_opted_out', (SELECT count(*) FROM public.selection_applications a WHERE a.cycle_id = v_cycle_id AND EXISTS (SELECT 1 FROM public.pmi_video_screenings v WHERE v.application_id = a.id) AND NOT EXISTS (SELECT 1 FROM public.pmi_video_screenings v WHERE v.application_id = a.id AND v.status IN ('uploaded','transcribing','transcribed'))),
    'with_pmi_member_active', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND public._filiacao_pmi(pmi_id, pmi_memberships)->>'status' = 'active'),
    'with_chapter_canonical', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND service_history_chapters IS NOT NULL AND service_history_chapters <> '' AND service_history_chapters <> 'PMI Global'),
    'with_re_applicants', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND COALESCE(application_count, 1) > 1),
    'with_briefing_generated', (SELECT count(*) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND last_briefing_at IS NOT NULL),
    'shadow_vep_count', (
      SELECT count(*) FROM public.selection_applications a
      WHERE a.cycle_id = v_cycle_id
        AND a.status IN ('approved', 'converted', 'cancelled', 'rejected', 'withdrawn')
        -- #2393: a mesma regra do is_shadow_vep da linha. Uma funcao, uma definicao de sombra.
        AND NOT EXISTS (
          SELECT 1 FROM public.vep_opportunities o
          WHERE o.opportunity_id = a.vep_opportunity_id
            AND o.initiative_id IS NOT NULL
        )
        AND EXISTS (
          SELECT 1 FROM public.members m
          WHERE m.is_active = true
            AND lower(m.email) = lower(a.email)
            AND m.created_at < a.created_at
        )
    ),
    'my_evals_submitted', (SELECT count(*) FROM public.selection_evaluations e JOIN public.selection_applications a ON a.id = e.application_id WHERE a.cycle_id = v_cycle_id AND e.evaluator_id = v_caller_id AND e.submitted_at IS NOT NULL),
    'my_evals_pending', (SELECT count(*) FROM public.selection_applications a WHERE a.cycle_id = v_cycle_id AND EXISTS (SELECT 1 FROM public.notifications n WHERE n.type = 'peer_review_requested' AND n.source_id = a.id AND n.recipient_id = v_caller_id) AND NOT EXISTS (SELECT 1 FROM public.selection_evaluations e WHERE e.application_id = a.id AND e.evaluator_id = v_caller_id))
  );

  SELECT jsonb_build_object(
    'cycle', (SELECT jsonb_build_object(
      'id', c.id, 'cycle_code', c.cycle_code, 'title', c.title, 'status', c.status,
      'interview_booking_url', c.interview_booking_url,
      'interview_questions', COALESCE(c.interview_questions, '[]'::jsonb),
      'pert_cutoff', (SELECT jsonb_build_object(
        'target_score', MAX(pert_target_score),
        'band_lower', MAX(pert_band_lower),
        'band_upper', MAX(pert_band_upper),
        'cohort_n', MAX(pert_cohort_n),
        'method', MAX(pert_cutoff_method),
        'calc_at', MAX(pert_calc_at),
        'apps_with_pert', COUNT(*) FILTER (WHERE pert_target_score IS NOT NULL),
        'apps_total', COUNT(*)
      ) FROM public.selection_applications WHERE cycle_id = v_cycle_id),
      'leader_extra_cutoff', (SELECT jsonb_build_object(
        'target_score', MAX(leader_extra_pert_target),
        'band_lower', MAX(leader_extra_pert_band_lower),
        'band_upper', MAX(leader_extra_pert_band_upper),
        'cohort_n', MAX(leader_extra_pert_cohort_n),
        'method', MAX(leader_extra_pert_cutoff_method),
        'calc_at', MAX(leader_extra_pert_calc_at),
        'apps_with_pert', COUNT(*) FILTER (WHERE leader_extra_pert_target IS NOT NULL),
        'apps_with_score', COUNT(*) FILTER (WHERE leader_extra_pert_score IS NOT NULL),
        'apps_total', COUNT(*)
      ) FROM public.selection_applications WHERE cycle_id = v_cycle_id),
      'final_score_cutoff_researcher', (SELECT jsonb_build_object(
        'target_score', MAX(final_score_pert_target),
        'band_lower', MAX(final_score_pert_band_lower),
        'band_upper', MAX(final_score_pert_band_upper),
        'cohort_n', MAX(final_score_pert_cohort_n),
        'method', MAX(final_score_pert_cutoff_method),
        'calc_at', MAX(final_score_pert_calc_at),
        'apps_with_pert', COUNT(*) FILTER (WHERE final_score_pert_target IS NOT NULL),
        'apps_with_score', COUNT(*) FILTER (WHERE final_score IS NOT NULL),
        'apps_total', COUNT(*)
      ) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND role_applied = 'researcher'),
      'final_score_cutoff_leader', (SELECT jsonb_build_object(
        'target_score', MAX(final_score_pert_target),
        'band_lower', MAX(final_score_pert_band_lower),
        'band_upper', MAX(final_score_pert_band_upper),
        'cohort_n', MAX(final_score_pert_cohort_n),
        'method', MAX(final_score_pert_cutoff_method),
        'calc_at', MAX(final_score_pert_calc_at),
        'apps_with_pert', COUNT(*) FILTER (WHERE final_score_pert_target IS NOT NULL),
        'apps_with_score', COUNT(*) FILTER (WHERE final_score IS NOT NULL),
        'apps_total', COUNT(*)
      ) FROM public.selection_applications WHERE cycle_id = v_cycle_id AND role_applied = 'leader')
    ) FROM public.selection_cycles c WHERE c.id = v_cycle_id),
    'applications', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', a.id, 'applicant_name', a.applicant_name, 'email', a.email,
          'phone', a.phone,
          'role_applied', a.role_applied, 'chapter', a.chapter, 'status', a.status,
          'objective_score', a.objective_score_avg, 'final_score', a.final_score,
          'research_score', a.research_score, 'leader_score', a.leader_score,
          'rank_researcher', a.rank_researcher, 'rank_leader', a.rank_leader,
          'promotion_path', a.promotion_path, 'linked_application_id', a.linked_application_id,
          'rank_chapter', a.rank_chapter, 'rank_overall', a.rank_overall,
          'objective_rank', a.objective_rank,
          'linkedin_url', a.linkedin_url, 'resume_url', a.resume_url,
          'resume_storage_path', a.resume_storage_path,
          'resume_synced_at', a.resume_synced_at,
          'tags', a.tags, 'feedback', a.feedback,
          'motivation', a.motivation_letter, 'experience_years', a.seniority_years,
          'membership_status', a.membership_status, 'certifications', a.certifications,
          'is_returning_member', a.is_returning_member, 'application_date', a.application_date,
          'academic_background', a.academic_background, 'areas_of_interest', a.areas_of_interest,
          'availability_declared', a.availability_declared, 'non_pmi_experience', a.non_pmi_experience,
          'proposed_theme', a.proposed_theme, 'leadership_experience', a.leadership_experience,
          'created_at', a.created_at,
          -- #1587: `interview_status` era um cache que NUNCA assumia 'completed' -- nenhuma das
          -- 29 funcoes vivas que tocam selection_interviews o escrevia com esse valor. Medido em
          -- 14/08/2026: 106 das 170 candidaturas exibiam aqui um estado divergente do que as
          -- proprias linhas de entrevista provam (65 diziam 'none' e 32 'scheduled' para
          -- candidaturas com entrevista JA REALIZADA). A tela passa a ler o estado DERIVADO da
          -- view canonica; o cache continua no payload sob outra chave, para o ratchet poder
          -- medir a divergencia encolher sem depender de consulta manual.
          'interview_status', COALESCE(
            (SELECT v.interview_state FROM public.v_application_interview_state v
              WHERE v.application_id = a.id),
            a.interview_status
          ),
          'interview_status_cache', a.interview_status,
          'interview_reschedule_reason', a.interview_reschedule_reason,
          'interview_reschedule_requested_at', a.interview_reschedule_requested_at,
          'consent_ai_status', CASE
            WHEN a.consent_ai_analysis_revoked_at IS NOT NULL THEN 'revoked'
            WHEN a.consent_ai_analysis_at IS NOT NULL THEN 'consented'
            ELSE 'pending'
          END,
          'consent_ai_at', a.consent_ai_analysis_at,
          'consent_ai_revoked_at', a.consent_ai_analysis_revoked_at,
          'member_credly_url', (SELECT m.credly_url FROM public.members m WHERE lower(m.email) = lower(a.email) LIMIT 1),
          'member_photo_url', (SELECT m.photo_url FROM public.members m WHERE lower(m.email) = lower(a.email) LIMIT 1),
          'leader_extra_pert_score', a.leader_extra_pert_score
        ) || jsonb_build_object(
          'interview_score', a.interview_score,
          'cutoff_approved_email_sent_at', a.cutoff_approved_email_sent_at,
          'final_score_pert_target', a.final_score_pert_target,
          'final_score_pert_band_lower', a.final_score_pert_band_lower,
          'final_score_pert_band_upper', a.final_score_pert_band_upper,
          'final_score_pert_cutoff_method', a.final_score_pert_cutoff_method,
          'final_score_pert_cohort_n', a.final_score_pert_cohort_n,
          'final_score_pert_calc_at', a.final_score_pert_calc_at,
          'peer_eval_count', (
            SELECT count(*)::int FROM public.selection_evaluations e
            WHERE e.application_id = a.id AND e.evaluation_type = 'objective' AND e.submitted_at IS NOT NULL
          ),
          'peer_extra', jsonb_build_object(
            'distinct_evaluators', (
              SELECT count(DISTINCT e.evaluator_id)::int FROM public.selection_evaluations e
              WHERE e.application_id = a.id AND e.evaluation_type = 'objective' AND e.submitted_at IS NOT NULL
            ),
            'invites_pending', (
              SELECT count(*)::int FROM public.notifications n
              WHERE n.type = 'peer_review_requested' AND n.source_id = a.id
                AND NOT EXISTS (SELECT 1 FROM public.selection_evaluations e2 WHERE e2.application_id = a.id AND e2.evaluator_id = n.recipient_id)
            )
          ),
          'meta', jsonb_build_object(
            'ai_analysis_done', (a.consent_ai_analysis_at IS NOT NULL AND a.ai_analysis IS NOT NULL),
            'interview_scheduled', EXISTS (SELECT 1 FROM public.selection_interviews si WHERE si.application_id = a.id AND si.status IN ('scheduled', 'completed', 'rescheduled')),
            'interview_next_at', (
              SELECT MIN(si.scheduled_at) FROM public.selection_interviews si
              WHERE si.application_id = a.id
                AND si.status = 'scheduled'
                AND si.scheduled_at >= now() - interval '12 hours'
            ),
            'has_interview_today', EXISTS (
              SELECT 1 FROM public.selection_interviews si
              WHERE si.application_id = a.id
                AND si.status = 'scheduled'
                AND (si.scheduled_at AT TIME ZONE 'America/Sao_Paulo')::date = (now() AT TIME ZONE 'America/Sao_Paulo')::date
            ),
            'token_consumed', EXISTS (SELECT 1 FROM public.onboarding_tokens t WHERE t.source_id = a.id AND t.source_type = 'pmi_application' AND COALESCE(t.access_count, 0) > 0),
            'video_screening_done', EXISTS (SELECT 1 FROM public.pmi_video_screenings v WHERE v.application_id = a.id AND v.status IN ('uploaded', 'transcribing', 'transcribed', 'opted_out')),
            'interview_stuck', (
              a.status = 'interview_scheduled'
              AND EXISTS (
                SELECT 1 FROM public.selection_interviews si
                WHERE si.application_id = a.id
                  AND si.status = 'scheduled'
                  AND si.conducted_at IS NULL
                  AND si.scheduled_at IS NOT NULL
                  AND si.scheduled_at < now() - COALESCE(
                        (SELECT value_interval FROM public.sla_policies WHERE policy_key = 'stuck_scheduled_grace'),
                        interval '48 hours')
              )
            )
          ),
          'video_agg', jsonb_build_object(
            'status_agg', (SELECT CASE WHEN count(*) = 0 THEN 'none' WHEN count(*) FILTER (WHERE v.status IN ('uploaded','transcribing','transcribed')) > 0 THEN 'uploaded' WHEN count(*) FILTER (WHERE v.status = 'opted_out') = count(*) THEN 'opted_out' ELSE 'partial' END FROM public.pmi_video_screenings v WHERE v.application_id = a.id),
            'uploaded_count', (SELECT count(*)::int FROM public.pmi_video_screenings v WHERE v.application_id = a.id AND v.status IN ('uploaded','transcribing','transcribed')),
            'total_rows', (SELECT count(*)::int FROM public.pmi_video_screenings v WHERE v.application_id = a.id)
          ),
          'pmi_canonical', jsonb_build_object(
            'chapter_canonical', (
              SELECT trim(c) FROM unnest(string_to_array(COALESCE(a.service_history_chapters, ''), ';')) AS c
              WHERE trim(c) <> '' AND trim(c) <> 'PMI Global' LIMIT 1
            ),
            'pmi_memberships', COALESCE(a.pmi_memberships, '[]'::jsonb),
            'is_pmi_member', (a.pmi_id IS NOT NULL AND a.pmi_id <> ''),
            'member_status', public._filiacao_pmi(a.pmi_id, a.pmi_memberships)->>'status',
            'member_since', NULL,
            'member_until', public._filiacao_pmi(a.pmi_id, a.pmi_memberships)->>'until',
            'service_since', a.service_first_start_date,
            'service_until', a.service_latest_end_date,
            'service_history_count', COALESCE(a.service_history_count, 0),
            'phase_b_fetched_at', a.pmi_data_fetched_at,
            'pmi_id', a.pmi_id
          ),
          'extra_flags', jsonb_build_object(
            'application_count', COALESCE(a.application_count, 1),
            'has_briefing', (a.last_briefing_at IS NOT NULL),
            'briefing_at', a.last_briefing_at,
            'briefing_model', a.last_briefing_model,
            'ai_triage_score', a.ai_triage_score,
            'ai_triage_confidence', a.ai_triage_confidence,
            'is_shadow_vep', (
              a.status IN ('approved', 'converted', 'cancelled', 'rejected', 'withdrawn')
              -- #2393: candidatura a vaga ligada a uma iniciativa nunca e sombra (decisao do GP,
              -- 30/10/2026). Le so a existencia da iniciativa; nenhuma coluna da vaga sai daqui.
              AND NOT EXISTS (
                SELECT 1 FROM public.vep_opportunities o
                WHERE o.opportunity_id = a.vep_opportunity_id
                  AND o.initiative_id IS NOT NULL
              )
              AND EXISTS (
                SELECT 1 FROM public.members m
                WHERE m.is_active = true
                  AND lower(m.email) = lower(a.email)
                  AND m.created_at < a.created_at
              )
            ),
            'pdf_likely_invalid', EXISTS (
              SELECT 1 FROM storage.objects so
              WHERE so.bucket_id = 'selection-resumes'
                AND so.name = a.resume_storage_path
                AND (so.metadata->>'size')::int < 1000
            )
          ),
          'vep_recon', jsonb_build_object(
            'status_raw', a.vep_status_raw,
            'last_seen_at', a.vep_last_seen_at,
            'reconciled_at', a.vep_reconciled_at,
            'offer_expires_at', a.vep_offer_expires_at,
            'expired_at', a.vep_expired_at
          ),
          'my_eval_status', COALESCE(
            (SELECT CASE WHEN e.submitted_at IS NOT NULL THEN 'submitted' ELSE 'draft' END
              FROM public.selection_evaluations e WHERE e.application_id = a.id AND e.evaluator_id = v_caller_id LIMIT 1),
            CASE WHEN EXISTS (SELECT 1 FROM public.notifications n WHERE n.type = 'peer_review_requested' AND n.source_id = a.id AND n.recipient_id = v_caller_id) THEN 'invited' ELSE 'not_invited' END
          ),
          'my_eval_score', (SELECT e.weighted_subtotal FROM public.selection_evaluations e WHERE e.application_id = a.id AND e.evaluator_id = v_caller_id AND e.submitted_at IS NOT NULL LIMIT 1)
        )
        -- Pipeline por trilha (ADR-0134 §3): na candidatura piloto, as três partes, cada uma com o esperado pela ADR
        -- (objetiva 2, vídeo 2, fit 1), as atribuições ativas, quantas delas têm a calibragem da vaga e da parte, os
        -- envios e as atribuições ativas com prazo vencido sem envio. Só a gestão vê linha piloto; fora dela, NULL.
        -- Conta por parte de forma genérica: vídeo e fit aparecem certos assim que o envio dessas partes existir.
        || jsonb_build_object('pilot_parts', CASE WHEN v_ve_piloto AND NOT public._na_avaliacao_geral(a.id) THEN (
             SELECT jsonb_object_agg(p.part, jsonb_build_object(
               'expected', p.expected,
               'assigned', (SELECT count(*) FROM public.selection_evaluation_assignments sea
                             WHERE sea.application_id = a.id AND sea.part = p.part AND sea.withdrawn_at IS NULL),
               'calibrated', (SELECT count(*) FROM public.selection_evaluation_assignments sea
                               JOIN public.selection_evaluator_calibrations cal
                                 ON cal.member_id = sea.evaluator_member_id AND cal.opportunity_id = a.vep_opportunity_id AND cal.part = sea.part
                               WHERE sea.application_id = a.id AND sea.part = p.part AND sea.withdrawn_at IS NULL),
               'submitted', (SELECT count(DISTINCT se.evaluator_id) FROM public.selection_evaluations se
                              WHERE se.application_id = a.id AND se.evaluation_type = p.part AND se.submitted_at IS NOT NULL),
               'overdue', (SELECT count(*) FROM public.selection_evaluation_assignments sea
                            WHERE sea.application_id = a.id AND sea.part = p.part AND sea.withdrawn_at IS NULL AND sea.due_at < now()
                              AND NOT EXISTS (SELECT 1 FROM public.selection_evaluations se
                                               WHERE se.application_id = a.id AND se.evaluation_type = p.part
                                                 AND se.evaluator_id = sea.evaluator_member_id AND se.submitted_at IS NOT NULL))))
               FROM (VALUES ('objective', 2), ('video', 2), ('fit', 1)) AS p(part, expected)) END)
        -- #2393 (emenda de 06/11/2026 à ADR-0134 §4): as partes da candidatura piloto com alerta de divergência aberto.
        -- Só a gestão vê a linha piloto e lê as notas do piloto; para quem não é gestão, ou na avaliação geral, NULL.
        -- Antes da trilha, que fica colada na chave da vaga (guards 2393c e 2393-vaga-com-dono).
        || jsonb_build_object('divergence_types', CASE WHEN v_ve_piloto AND NOT public._na_avaliacao_geral(a.id) THEN (
             SELECT COALESCE(jsonb_agg(DISTINCT an.payload->>'evaluation_type'), '[]'::jsonb)
               FROM public.selection_evaluation_anomalies an
              WHERE an.application_id = a.id AND an.alert_type = 'high_variance' AND an.resolved_at IS NULL) END)
        -- #2393 fatia 3: a trilha de avaliação da vaga. Num || próprio, antes da chave da vaga, que fecha o objeto.
        || jsonb_build_object('evaluation_track', CASE WHEN public._na_avaliacao_geral(a.id) THEN 'general' ELSE 'line_pilot' END)
        -- #2393: a vaga do VEP da candidatura. Por `||` porque o objeto acima esta perto do teto de
        -- 100 argumentos do jsonb_build_object. So o id: o titulo fica com a RLS da vep_opportunities.
        || jsonb_build_object('vep_opportunity_id', a.vep_opportunity_id)
      ORDER BY COALESCE(a.leader_score, a.research_score, a.final_score) DESC NULLS LAST)
      FROM (
        SELECT
          sa.*,
          ROW_NUMBER() OVER (
            PARTITION BY sa.role_applied, public._na_avaliacao_geral(sa.id)  -- #2393 fatia 3: o piloto não divide posição com a avaliação geral
            ORDER BY sa.objective_score_avg DESC NULLS LAST, sa.id ASC
          )::int AS objective_rank
        FROM public.selection_applications sa
        WHERE sa.cycle_id = v_cycle_id
          AND (v_ve_piloto OR public._na_avaliacao_geral(sa.id))  -- #2393 fatia 3
      ) a
    ), '[]'::jsonb),
    'stats', v_stats_a || v_stats_b
  ) INTO v_result;
  RETURN v_result;
END;
$function$;
