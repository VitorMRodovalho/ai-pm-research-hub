-- #3343 opcao A1 (GP 20/12/2026): candidatura de vaga de apoio sai de tudo que usa o corte de pesquisador.
-- A importacao do VEP grava role_applied = 'researcher' em toda vaga geral, entao a vaga de apoio entrava
-- na coorte do PERT, no ranking de pesquisador, no corte por mediana e nos dois convites automaticos.
-- A vaga de apoio decide pelo piso proprio, manualmente, pela gestao. O valor de papel proprio para apoio
-- (opcao B) fica para depois do fechamento do ciclo.

CREATE OR REPLACE FUNCTION public._vaga_de_apoio(p_application_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.selection_applications sa
    JOIN public.vep_opportunities vo ON vo.opportunity_id = sa.vep_opportunity_id
    WHERE sa.id = p_application_id
      AND vo.triage_profile = 'apoio'
  );
$function$;

REVOKE ALL ON FUNCTION public._vaga_de_apoio(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._vaga_de_apoio(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public._compute_pert_cutoff_core(p_cycle_id uuid, p_role text DEFAULT 'researcher'::text, p_filter_active_only boolean DEFAULT true, p_score_column text DEFAULT 'objective_score_avg'::text, p_actor_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_cycle record;
  v_cohort record;
  v_target numeric;
  v_band_lower numeric;
  v_band_upper numeric;
  v_method text;
  v_n int;
  v_updated_rows int;
  v_fallback_target numeric;
  v_is_leader_extra boolean;
  v_is_final_score boolean;
BEGIN
  IF p_score_column NOT IN ('objective_score_avg', 'final_score', 'research_score', 'leader_extra_pert_score') THEN
    RETURN jsonb_build_object(
      'error', 'invalid_score_column',
      'allowed', jsonb_build_array('objective_score_avg', 'final_score', 'research_score', 'leader_extra_pert_score'),
      'received', p_score_column
    );
  END IF;

  v_is_leader_extra := (p_score_column = 'leader_extra_pert_score');
  v_is_final_score := (p_score_column = 'final_score');

  SELECT sc.id, sc.cycle_code INTO v_cycle FROM public.selection_cycles sc WHERE sc.id = p_cycle_id;
  IF v_cycle.id IS NULL THEN
    RETURN jsonb_build_object('error', 'cycle_not_found', 'cycle_id', p_cycle_id);
  END IF;

  WITH cohort_apps AS (
    SELECT
      CASE p_score_column
        WHEN 'objective_score_avg' THEN sa.objective_score_avg
        WHEN 'final_score' THEN sa.final_score
        WHEN 'research_score' THEN sa.research_score
        WHEN 'leader_extra_pert_score' THEN sa.leader_extra_pert_score
      END AS s
    FROM public.selection_applications sa
    WHERE sa.cycle_id = p_cycle_id
      AND sa.role_applied = p_role
      AND public._na_avaliacao_geral(sa.id)  -- #2393 fatia 3 (D2): piloto da linha fora da população do corte
      AND NOT public._vaga_de_apoio(sa.id)  -- #3343: vaga de apoio fora da coorte (decide pelo piso próprio)
      -- Audit A3: honrar p_filter_active_only — excluir status terminais fora do processo.
      AND (NOT p_filter_active_only
           OR sa.status NOT IN ('rejected', 'withdrawn', 'cancelled', 'objective_cutoff', 'merged'))
      AND CASE p_score_column
            WHEN 'objective_score_avg' THEN sa.objective_score_avg IS NOT NULL
            WHEN 'research_score' THEN sa.research_score IS NOT NULL
            WHEN 'leader_extra_pert_score' THEN sa.leader_extra_pert_score IS NOT NULL
            WHEN 'final_score' THEN
              sa.final_score IS NOT NULL
              AND sa.interview_score IS NOT NULL
              AND (
                p_role != 'leader'
                OR sa.leader_extra_pert_score IS NOT NULL
              )
          END
  )
  SELECT COUNT(*)::int AS n, MIN(s) AS s_min, MAX(s) AS s_max, AVG(s) AS s_avg
  INTO v_cohort FROM cohort_apps;

  v_n := COALESCE(v_cohort.n, 0);

  IF v_n >= 10 THEN
    v_target := (2 * v_cohort.s_min + 4 * v_cohort.s_avg + 2 * v_cohort.s_max) / 8;
    v_method := 'dynamic';
  ELSE
    IF v_is_final_score THEN
      SELECT MAX(final_score_pert_target)
      INTO v_fallback_target
      FROM public.selection_applications
      WHERE cycle_id != p_cycle_id
        AND role_applied = p_role
        AND final_score_pert_target IS NOT NULL;
    ELSE
      SELECT MAX(CASE WHEN v_is_leader_extra THEN leader_extra_pert_target ELSE pert_target_score END)
      INTO v_fallback_target
      FROM public.selection_applications
      WHERE cycle_id != p_cycle_id
        AND CASE WHEN v_is_leader_extra THEN leader_extra_pert_target IS NOT NULL ELSE pert_target_score IS NOT NULL END;
    END IF;
    IF v_fallback_target IS NULL THEN
      v_target := NULL; v_method := 'disabled';
    ELSE
      v_target := v_fallback_target; v_method := 'historical_fallback';
    END IF;
  END IF;

  IF v_target IS NOT NULL THEN
    v_band_lower := v_target * 0.75;
    v_band_upper := v_target;
  END IF;

  IF v_is_leader_extra THEN
    -- Audit A3 (cross-role, simetria): a régua leader_extra é por-role — carimbar SÓ as linhas do role
    -- (evita o espelho do bug objetivo; latente hoje, mas trava regressão futura). p_role='leader' aqui.
    UPDATE public.selection_applications
    SET leader_extra_pert_target = v_target,
        leader_extra_pert_band_lower = v_band_lower,
        leader_extra_pert_band_upper = v_band_upper,
        leader_extra_pert_cutoff_method = v_method,
        leader_extra_pert_cohort_n = v_n,
        leader_extra_pert_calc_at = now()
    WHERE cycle_id = p_cycle_id
      AND role_applied = p_role
      AND public._na_avaliacao_geral(id)  -- #2393 fatia 3: o corte geral não é carimbado no piloto
      AND NOT public._vaga_de_apoio(id);  -- #3343: nem na vaga de apoio
  ELSIF v_is_final_score THEN
    UPDATE public.selection_applications
    SET final_score_pert_target = v_target,
        final_score_pert_band_lower = v_band_lower,
        final_score_pert_band_upper = v_band_upper,
        final_score_pert_cutoff_method = v_method,
        final_score_pert_cohort_n = v_n,
        final_score_pert_calc_at = now()
    WHERE cycle_id = p_cycle_id
      AND role_applied = p_role
      AND public._na_avaliacao_geral(id)  -- #2393 fatia 3: o corte geral não é carimbado no piloto
      AND NOT public._vaga_de_apoio(id);  -- #3343: nem na vaga de apoio
  ELSE
    -- Audit A3 (cross-role): o corte objetivo/research é researcher-only — carimbar SÓ as linhas do role.
    UPDATE public.selection_applications
    SET pert_target_score = v_target,
        pert_band_lower = v_band_lower,
        pert_band_upper = v_band_upper,
        pert_cutoff_method = v_method,
        pert_cohort_n = v_n,
        pert_calc_at = now()
    WHERE cycle_id = p_cycle_id
      AND role_applied = p_role
      AND public._na_avaliacao_geral(id)  -- #2393 fatia 3: o corte geral não é carimbado no piloto
      AND NOT public._vaga_de_apoio(id);  -- #3343: nem na vaga de apoio
  END IF;
  GET DIAGNOSTICS v_updated_rows = ROW_COUNT;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (
    p_actor_id, 'pert_cutoff_computed', 'selection_cycle', p_cycle_id,
    jsonb_build_object(
      'cycle_code', v_cycle.cycle_code,
      'role', p_role,
      'score_column_used', p_score_column,
      'filter_active_only', p_filter_active_only,
      'cohort_scope', CASE WHEN p_filter_active_only THEN 'active_applications_by_role' ELSE 'all_applications_by_role' END,
      'final_score_requires_complete_components', v_is_final_score,
      'cohort_n', v_n,
      'cohort_min', v_cohort.s_min,
      'cohort_max', v_cohort.s_max,
      'cohort_avg', v_cohort.s_avg,
      'target_score', v_target,
      'band_lower', v_band_lower,
      'band_upper', v_band_upper,
      'method', v_method,
      'rows_updated', v_updated_rows
    ),
    jsonb_build_object('source', '_compute_pert_cutoff_core', 'actor_kind', CASE WHEN p_actor_id IS NULL THEN 'system' ELSE 'human' END, 'cr', 'CR-042', 'audit', 'A3-active-only-2026-07-21')
  );

  RETURN jsonb_build_object(
    'success', true, 'cycle_id', p_cycle_id, 'cycle_code', v_cycle.cycle_code,
    'role', p_role, 'score_column_used', p_score_column,
    'cohort_scope', CASE WHEN p_filter_active_only THEN 'active_applications_by_role' ELSE 'all_applications_by_role' END,
    'cohort_n', v_n,
    'cohort_stats', jsonb_build_object('min', v_cohort.s_min, 'max', v_cohort.s_max, 'avg', v_cohort.s_avg),
    'target_score', v_target, 'band_lower', v_band_lower, 'band_upper', v_band_upper,
    'method', v_method, 'rows_updated', v_updated_rows, 'computed_at', now()
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.calculate_rankings(p_cycle_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_caller record;
  v_cycle record;
  v_committee record;
  v_median numeric;
  v_cutoff numeric;
  v_p90 numeric;
  v_ranked jsonb;
  v_updated_count int := 0;
BEGIN
  -- 1. Auth
  SELECT * INTO v_caller FROM public.members WHERE auth_id = auth.uid();
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: member not found';
  END IF;

  -- 2. Get cycle
  SELECT * INTO v_cycle FROM public.selection_cycles WHERE id = p_cycle_id;
  IF v_cycle IS NULL THEN
    RAISE EXCEPTION 'Cycle not found';
  END IF;

  -- 3. V4 authorization: committee lead (resource) or platform admin
  SELECT * INTO v_committee
  FROM public.selection_committee
  WHERE cycle_id = p_cycle_id AND member_id = v_caller.id AND role = 'lead';

  IF v_committee IS NULL AND NOT public.can_by_member(v_caller.id, 'manage_platform'::text) THEN
    RAISE EXCEPTION 'Unauthorized: must be committee lead or platform admin';
  END IF;

  -- 4. Calculate overall rankings (by final_score DESC)
  WITH scored AS (
    SELECT id, chapter, final_score
    FROM public.selection_applications
    WHERE cycle_id = p_cycle_id
      AND final_score IS NOT NULL
      AND status NOT IN ('withdrawn', 'cancelled')
      AND public._na_avaliacao_geral(id)  -- #2393 fatia 3 (D2)
  ),
  ranked_overall AS (
    SELECT id, ROW_NUMBER() OVER (ORDER BY final_score DESC) AS r_overall
    FROM scored
  ),
  ranked_chapter AS (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY chapter ORDER BY final_score DESC) AS r_chapter
    FROM scored
  )
  UPDATE public.selection_applications a
  SET rank_overall = ro.r_overall,
      rank_chapter = rc.r_chapter,
      updated_at = now()
  FROM ranked_overall ro
  JOIN ranked_chapter rc ON rc.id = ro.id
  WHERE a.id = ro.id;

  GET DIAGNOSTICS v_updated_count = ROW_COUNT;

  -- 5. Calculate median and cutoff for recommendations
  SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY final_score)
  INTO v_median
  FROM public.selection_applications
  WHERE cycle_id = p_cycle_id
    AND final_score IS NOT NULL
    AND status NOT IN ('withdrawn', 'cancelled')
    AND public._na_avaliacao_geral(id);  -- #2393 fatia 3 (D2)

  v_cutoff := ROUND(COALESCE(v_median, 0) * 0.75, 2);

  -- 90th percentile for leader conversion recommendation
  SELECT PERCENTILE_CONT(0.9) WITHIN GROUP (ORDER BY objective_score_avg)
  INTO v_p90
  FROM public.selection_applications
  WHERE cycle_id = p_cycle_id
    AND objective_score_avg IS NOT NULL
    AND role_applied = 'researcher'
    AND status NOT IN ('withdrawn', 'cancelled')
    AND public._na_avaliacao_geral(id)  -- #2393 fatia 3 (D2)
    AND NOT public._vaga_de_apoio(id);  -- #3343

  -- 6. Build ranked results with recommendations
  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'application_id', a.id,
      'applicant_name', a.applicant_name,
      'email', a.email,
      'chapter', a.chapter,
      'role_applied', a.role_applied,
      'objective_score_avg', a.objective_score_avg,
      'interview_score', a.interview_score,
      'final_score', a.final_score,
      'rank_chapter', a.rank_chapter,
      'rank_overall', a.rank_overall,
      'status', a.status,
      'tags', a.tags,
      'recommendation', CASE
        WHEN a.final_score >= v_median THEN 'approve'
        WHEN a.final_score >= v_cutoff THEN 'waitlist'
        ELSE 'reject'
      END,
      'flag_convert_to_leader', CASE
        WHEN a.role_applied = 'researcher'
          AND NOT public._vaga_de_apoio(a.id)  -- #3343
          AND a.objective_score_avg IS NOT NULL
          AND v_p90 IS NOT NULL
          AND a.objective_score_avg >= v_p90
        THEN true
        ELSE false
      END
    ) ORDER BY a.rank_overall NULLS LAST
  ), '[]'::jsonb)
  INTO v_ranked
  FROM public.selection_applications a
  WHERE a.cycle_id = p_cycle_id
    AND a.status NOT IN ('withdrawn', 'cancelled')
    AND public._na_avaliacao_geral(a.id);  -- #2393 fatia 3 (D2)

  RETURN jsonb_build_object(
    'cycle_id', p_cycle_id,
    'updated_count', v_updated_count,
    'median_score', v_median,
    'cutoff_75pct', v_cutoff,
    'p90_objective', v_p90,
    'rankings', v_ranked
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.recalculate_cycle_rankings(p_cycle_id uuid, p_reason text DEFAULT 'manual'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_researcher_count int;
  v_leader_count int;
  v_snapshot_id uuid;
BEGIN
  -- Auth (admin only)
  SELECT id INTO v_caller_id FROM members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF NOT public.can_by_member(v_caller_id, 'manage_platform') THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_platform permission for ranking recalc';
  END IF;

  -- Reset ranks
  UPDATE selection_applications
  SET rank_researcher = NULL, rank_leader = NULL
  WHERE cycle_id = p_cycle_id;

  -- Ranking 1: researcher track (Standard Competition Ranking via RANK())
  -- Includes: role_applied='researcher' OR promotion_path='direct_researcher'
  -- Excludes: promoted to leader AND leader app already approved/converted (they're not researchers anymore)
  WITH ranked AS (
    SELECT a.id,
      RANK() OVER (
        ORDER BY a.research_score DESC NULLS LAST, a.applicant_name ASC
      ) as rnk
    FROM selection_applications a
    WHERE a.cycle_id = p_cycle_id
      AND a.role_applied = 'researcher'
      AND a.research_score IS NOT NULL
      AND a.status NOT IN ('withdrawn','rejected','cancelled')
      AND public._na_avaliacao_geral(a.id)  -- #2393 fatia 3 (D2)
      AND NOT public._vaga_de_apoio(a.id)  -- #3343: vaga de apoio fora do ranking de pesquisador
      AND NOT EXISTS (
        -- Exclude if linked leader app is approved/converted
        SELECT 1 FROM selection_applications la
        WHERE la.id = a.linked_application_id
          AND la.role_applied = 'leader'
          AND la.status IN ('approved','converted')
      )
  )
  UPDATE selection_applications a
  SET rank_researcher = r.rnk
  FROM ranked r WHERE a.id = r.id;

  GET DIAGNOSTICS v_researcher_count = ROW_COUNT;

  -- Ranking 2: leader track
  WITH ranked AS (
    SELECT a.id,
      RANK() OVER (
        ORDER BY a.leader_score DESC NULLS LAST, a.applicant_name ASC
      ) as rnk
    FROM selection_applications a
    WHERE a.cycle_id = p_cycle_id
      AND (a.role_applied = 'leader' OR a.promotion_path = 'triaged_to_leader')
      AND a.leader_score IS NOT NULL
      AND a.status NOT IN ('withdrawn','rejected','cancelled')
      AND public._na_avaliacao_geral(a.id)  -- #2393 fatia 3 (D2)
  )
  UPDATE selection_applications a
  SET rank_leader = r.rnk
  FROM ranked r WHERE a.id = r.id;

  GET DIAGNOSTICS v_leader_count = ROW_COUNT;

  -- Audit snapshot
  INSERT INTO selection_ranking_snapshots (cycle_id, triggered_by, reason, rankings, formula_version)
  SELECT p_cycle_id, v_caller_id, p_reason,
    jsonb_agg(jsonb_build_object(
      'application_id', id,
      'applicant_name', applicant_name,
      'role_applied', role_applied,
      'promotion_path', promotion_path,
      'research_score', research_score,
      'leader_score', leader_score,
      'rank_researcher', rank_researcher,
      'rank_leader', rank_leader,
      'status', status
    )),
    'v1.0-cr047'
  FROM selection_applications
  WHERE cycle_id = p_cycle_id
  RETURNING id INTO v_snapshot_id;

  RETURN jsonb_build_object(
    'success', true,
    'cycle_id', p_cycle_id,
    'researcher_ranked', v_researcher_count,
    'leader_ranked', v_leader_count,
    'snapshot_id', v_snapshot_id,
    'formula_version', 'v1.0-cr047',
    'formula', jsonb_build_object(
      'research_score', 'objective_pert + interview_pert',
      'leader_score', 'research_score * 0.7 + leader_extra_pert * 0.3',
      'tiebreaker', 'RANK() OVER (..., applicant_name ASC) — Standard Competition Ranking ISO 80000-2'
    )
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_selection_rankings(p_cycle_code text DEFAULT NULL::text, p_track text DEFAULT 'both'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_cycle_id uuid;
  v_pert_cutoff jsonb;
  v_researcher jsonb;
  v_leader jsonb;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Not authenticated');
  END IF;

  IF NOT public.can_by_member(v_caller_id, 'view_internal_analytics') THEN
    RETURN jsonb_build_object('error', 'Unauthorized: admin/GP/curator only');
  END IF;

  IF p_cycle_code IS NOT NULL THEN
    SELECT id INTO v_cycle_id FROM public.selection_cycles WHERE cycle_code = p_cycle_code;
  ELSE
    -- #1801 — era `ORDER BY created_at DESC LIMIT 1`.
    v_cycle_id := public.selection_active_cycle_id();
  END IF;

  IF v_cycle_id IS NULL THEN
    RETURN jsonb_build_object('error', 'No cycle found');
  END IF;

  -- ADR-0109 COI recusal
  IF public.selection_coi_recused(v_caller_id, v_cycle_id) THEN
    RETURN jsonb_build_object('error', 'recused_conflict_of_interest',
      'detail', 'Você é candidato(a) neste ciclo — as visões de seleção estão impedidas por conflito de interesse (ADR-0109).');
  END IF;

  SELECT jsonb_build_object(
    'target_score', MAX(pert_target_score),
    'band_lower', MAX(pert_band_lower),
    'band_upper', MAX(pert_band_upper),
    'cohort_n', MAX(pert_cohort_n),
    'method', MAX(pert_cutoff_method),
    'calc_at', MAX(pert_calc_at)
  ) INTO v_pert_cutoff
  FROM public.selection_applications WHERE cycle_id = v_cycle_id;

  -- Audit A1: rank calculado ao vivo (RANK() sobre research_score), mesmos filtros de
  -- recalculate_cycle_rankings; inclui TODAS as linhas ranqueáveis (não descarta rank NULL).
  IF p_track IN ('researcher', 'both') THEN
    WITH ranked AS (
      SELECT a.applicant_name, a.chapter, a.research_score, a.status, a.promotion_path,
             a.pert_band_lower, a.pert_band_upper,
             RANK() OVER (ORDER BY a.research_score DESC NULLS LAST, a.applicant_name ASC) AS live_rank
      FROM public.selection_applications a
      WHERE a.cycle_id = v_cycle_id
        AND a.role_applied = 'researcher'
        AND a.research_score IS NOT NULL
        AND a.status NOT IN ('withdrawn','rejected','cancelled','merged')
        AND public._na_avaliacao_geral(a.id)  -- #2393 fatia 3 (D2)
        AND NOT public._vaga_de_apoio(a.id)  -- #3343: vaga de apoio fora do ranking de pesquisador
        AND NOT EXISTS (
          SELECT 1 FROM public.selection_applications la
          WHERE la.id = a.linked_application_id
            AND la.role_applied = 'leader'
            AND la.status IN ('approved','converted')
        )
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'rank', live_rank,
      'applicant_name', applicant_name,
      'chapter', chapter,
      'research_score', research_score,
      'status', status,
      'promotion_path', promotion_path,
      'pert_band_position', CASE
        WHEN research_score IS NULL OR pert_band_lower IS NULL OR pert_band_upper IS NULL THEN NULL
        WHEN research_score < pert_band_lower THEN 'below'
        WHEN research_score > pert_band_upper THEN 'above'
        ELSE 'within'
      END
    ) ORDER BY live_rank), '[]'::jsonb)
    INTO v_researcher
    FROM ranked;
  END IF;

  IF p_track IN ('leader', 'both') THEN
    WITH ranked AS (
      SELECT a.applicant_name, a.chapter, a.research_score, a.leader_score, a.status, a.promotion_path,
             a.pert_band_lower, a.pert_band_upper,
             RANK() OVER (ORDER BY a.leader_score DESC NULLS LAST, a.applicant_name ASC) AS live_rank
      FROM public.selection_applications a
      WHERE a.cycle_id = v_cycle_id
        AND (a.role_applied = 'leader' OR a.promotion_path = 'triaged_to_leader')
        AND a.leader_score IS NOT NULL
        AND a.status NOT IN ('withdrawn','rejected','cancelled','merged')
        AND public._na_avaliacao_geral(a.id)  -- #2393 fatia 3 (D2)
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'rank', live_rank,
      'applicant_name', applicant_name,
      'chapter', chapter,
      'research_score', research_score,
      'leader_score', leader_score,
      'status', status,
      'promotion_path', promotion_path,
      'pert_band_position', CASE
        WHEN leader_score IS NULL OR pert_band_lower IS NULL OR pert_band_upper IS NULL THEN NULL
        WHEN leader_score < pert_band_lower THEN 'below'
        WHEN leader_score > pert_band_upper THEN 'above'
        ELSE 'within'
      END
    ) ORDER BY live_rank), '[]'::jsonb)
    INTO v_leader
    FROM ranked;
  END IF;

  RETURN jsonb_build_object(
    'cycle_id', v_cycle_id,
    'track', p_track,
    'pert_cutoff', v_pert_cutoff,
    'rank_source', 'live_readtime',
    'researcher_track', COALESCE(v_researcher, '[]'::jsonb),
    'leader_track', COALESCE(v_leader, '[]'::jsonb),
    'formula', jsonb_build_object(
      'research_score', 'objective_pert + interview_pert',
      'leader_score', 'research_score * 0.7 + leader_extra_pert * 0.3',
      'tiebreaker', 'Standard Competition Ranking (ISO 80000-2) + applicant_name ASC'
    )
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public._selection_cutoff_pending_cron()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_app record;
  v_result jsonb;
  v_dispatched int := 0;
  v_refused int := 0;
  v_errors int := 0;
  v_cycles text[] := '{}';
  v_run_at timestamptz := now();
BEGIN
  FOR v_app IN
    SELECT a.id AS app_id, c.cycle_code
    FROM public.selection_applications a
    JOIN public.selection_cycles c ON c.id = a.cycle_id
    WHERE a.status IN ('screening', 'interview_pending')
      AND a.role_applied = 'researcher'                   -- Audit A3: objective cutoff is researcher-only
      AND a.objective_score_avg IS NOT NULL
      AND a.pert_target_score IS NOT NULL
      AND a.objective_score_avg >= a.pert_target_score   -- STRICT above-target only (NOT in_band)
      AND a.cutoff_approved_email_sent_at IS NULL          -- pre-flight idempotency
      AND c.status = 'open'
      AND public._na_avaliacao_geral(a.id)                -- #2393 fatia 3: piloto da linha não recebe o convite geral
      AND NOT public._vaga_de_apoio(a.id)  -- #3343: vaga de apoio avança pela gestão, pelo piso próprio
    ORDER BY a.objective_score_avg DESC
    LIMIT 50                                               -- runaway cap
  LOOP
    -- Subtransação por linha: uma candidatura ruim (ex.: CUTOFF_NO_BOOKING_URL) nunca aborta a volta.
    BEGIN
      v_result := public.notify_selection_cutoff_approved(v_app.app_id);

      IF COALESCE((v_result->>'email_sent')::boolean, false) THEN
        v_dispatched := v_dispatched + 1;
        IF NOT (v_app.cycle_code = ANY (v_cycles)) THEN
          v_cycles := array_append(v_cycles, v_app.cycle_code);
        END IF;
      ELSIF COALESCE((v_result->>'success')::boolean, true) IS NOT TRUE THEN
        -- #1594: recusa de gate chega por retorno, não por exceção. Contá-la como despacho seria
        -- reportar e-mail que não saiu.
        v_refused := v_refused + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_errors := v_errors + 1;
    END;
  END LOOP;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (
    NULL, 'selection.cutoff_pending_cron_run', 'system', NULL,
    jsonb_build_object('dispatched_count', v_dispatched, 'refused_count', v_refused, 'error_count', v_errors),
    jsonb_build_object(
      'dispatched_count', v_dispatched,
      'refused_count', v_refused,
      'error_count', v_errors,
      'cycle_codes_touched', to_jsonb(v_cycles),
      'run_at', v_run_at,
      'limit', 50,
      'policy', 'strict_above_target'
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'dispatched_count', v_dispatched,
    'refused_count', v_refused,
    'error_count', v_errors,
    'cycle_codes_touched', to_jsonb(v_cycles),
    'run_at', v_run_at
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public._motivo_sem_convite_cedo(p_application_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_app record;
  v_cfg jsonb;
  v_margem numeric;
  v_primeira numeric;
  v_objetivas int;
BEGIN
  SELECT c.value INTO v_cfg FROM public.site_config c WHERE c.key = 'selection_early_video_invite';
  v_margem := (v_cfg->>'margin')::numeric;
  SELECT a.id, a.email, a.status, a.role_applied, a.video_due_at, a.cutoff_approved_email_sent_at,
         a.pert_target_score, a.objective_score_avg, cy.status AS cycle_status
    INTO v_app
    FROM public.selection_applications a
    JOIN public.selection_cycles cy ON cy.id = a.cycle_id
   WHERE a.id = p_application_id;
  SELECT count(*), (array_agg(e.weighted_subtotal ORDER BY e.submitted_at))[1]
    INTO v_objetivas, v_primeira
    FROM public.selection_evaluations e
   WHERE e.application_id = p_application_id AND e.evaluation_type = 'objective' AND e.submitted_at IS NOT NULL;

  RETURN CASE
    WHEN v_app.id IS NULL THEN 'NOT_FOUND'
    WHEN NOT COALESCE((v_cfg->>'enabled')::boolean, false) THEN 'EARLY_INVITE_OFF'
    WHEN v_margem IS NULL THEN 'NO_MARGIN'
    WHEN NOT public._na_avaliacao_geral(p_application_id) THEN 'NOT_GENERAL_TRACK'
    WHEN public._vaga_de_apoio(p_application_id) THEN 'SUPPORT_POSTING'  -- #3343
    WHEN v_app.role_applied IS DISTINCT FROM 'researcher' THEN 'NOT_RESEARCHER'
    WHEN public._formato_da_entrevista(p_application_id) <> 'video' THEN 'NOT_VIDEO_FORMAT'
    WHEN v_app.cycle_status IS DISTINCT FROM 'open' THEN 'CYCLE_NOT_OPEN'
    WHEN v_app.status NOT IN ('submitted', 'screening', 'objective_eval') THEN 'APPLICATION_NOT_IN_OBJECTIVE'
    WHEN v_app.video_due_at IS NOT NULL OR v_app.cutoff_approved_email_sent_at IS NOT NULL THEN 'ALREADY_INVITED'
    WHEN v_app.email IS NULL THEN 'NO_EMAIL'
    WHEN v_app.objective_score_avg IS NOT NULL THEN 'OBJECTIVE_COMPLETE'
    WHEN v_objetivas <> 1 THEN 'NOT_ONE_OBJECTIVE'
    WHEN v_app.pert_target_score IS NULL THEN 'NO_CUTOFF'
    WHEN v_primeira IS NULL OR v_primeira < v_app.pert_target_score + v_margem THEN 'BELOW_CUTOFF_PLUS_MARGIN'
    ELSE NULL
  END;
END;
$function$;

CREATE OR REPLACE FUNCTION public.recompute_application_status(p_application_id uuid DEFAULT NULL::uuid, p_cycle_id uuid DEFAULT NULL::uuid, p_dry_run boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_changes jsonb := '[]'::jsonb;
  v_changed int := 0;
  v_suppressed int := 0;
  v_landed text;
  v_evaluated int := 0;
  v_rec record;
  -- pipeline-stage rank used for the forward-only guard
  v_ladder text[] := ARRAY['submitted','screening','objective_eval','objective_cutoff',
                           'interview_pending','interview_scheduled','interview_done','final_eval'];
BEGIN
  -- Auth: authenticated callers need manage_platform. A no-JWT context
  -- (pg_cron / service_role) is the self-healing path and is allowed; anon is
  -- blocked by the GRANT ladder below, not by reaching here.
  IF auth.uid() IS NOT NULL THEN
    SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
    IF v_caller_id IS NULL OR NOT public.can_by_member(v_caller_id, 'manage_platform') THEN
      RAISE EXCEPTION 'Unauthorized: manage_platform required';
    END IF;
  END IF;

  FOR v_rec IN
    WITH ev AS (
      SELECT application_id,
             count(*) FILTER (WHERE evaluation_type = 'objective' AND submitted_at IS NOT NULL) AS obj_n
      FROM public.selection_evaluations
      GROUP BY application_id
    ),
    iv AS (
      SELECT application_id,
             bool_or(conducted_at IS NOT NULL OR status = 'completed') AS conducted,
             bool_or(status IN ('scheduled','rescheduled'))            AS sched_active,
             bool_or(status NOT IN ('cancelled','noshow'))             AS has_live_row
      FROM public.selection_interviews
      GROUP BY application_id
    ),
    fully AS (
      -- precise: a CONDUCTED interview row whose EVERY assigned interviewer
      -- submitted an interview eval (mirrors submit_interview_scores' completion
      -- gate; avoids advancing a partial 2-interviewer interview to final_eval).
      SELECT DISTINCT a.id
      FROM public.selection_applications a
      JOIN public.selection_interviews si ON si.application_id = a.id
        AND (si.conducted_at IS NOT NULL OR si.status = 'completed')
        AND si.status NOT IN ('cancelled','noshow')
      WHERE COALESCE(array_length(si.interviewer_ids, 1), 0) >= 1
        AND NOT EXISTS (
          SELECT 1 FROM unnest(si.interviewer_ids) AS iid
          WHERE NOT EXISTS (
            SELECT 1 FROM public.selection_evaluations se
            WHERE se.application_id = a.id
              AND se.evaluator_id = iid
              AND se.evaluation_type = 'interview'
              AND se.submitted_at IS NOT NULL
          )
        )
    ),
    cyc_median AS (
      -- #1468: corte objetivo por mediana e researcher-only (alinha a A3/mig 479).
      SELECT cycle_id,
             ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY objective_score_avg))::numeric * 0.75, 2) AS cutoff
      FROM public.selection_applications
      WHERE objective_score_avg IS NOT NULL
        AND role_applied = 'researcher'
        AND public._na_avaliacao_geral(id)  -- #2393 fatia 3 (D2): mediana só da avaliação geral
        AND NOT public._vaga_de_apoio(id)  -- #3343: vaga de apoio fora da mediana
      GROUP BY cycle_id
    ),
    base AS (
      SELECT a.id, a.applicant_name, a.cycle_id, a.status AS cur,
             c.min_evaluators, cm.cutoff, a.objective_score_avg, a.interview_score,
             COALESCE(ev.obj_n, 0)        AS obj_n,
             COALESCE(iv.conducted, false) AS conducted,
             COALESCE(iv.sched_active, false) AS sched_active,
             COALESCE(iv.has_live_row, false) AS has_live_row,
             (f.id IS NOT NULL)            AS fully_scored,
      public._vaga_de_apoio(a.id) AS apoio
      FROM public.selection_applications a
      JOIN public.selection_cycles c ON c.id = a.cycle_id
      LEFT JOIN ev ON ev.application_id = a.id
      LEFT JOIN iv ON iv.application_id = a.id
      LEFT JOIN cyc_median cm ON cm.cycle_id = a.cycle_id
      LEFT JOIN fully f ON f.id = a.id
      WHERE (p_application_id IS NULL OR a.id = p_application_id)
        AND (p_cycle_id IS NULL OR a.cycle_id = p_cycle_id)
        AND public._na_avaliacao_geral(a.id)  -- #2393 fatia 3: piloto da linha fora das transições automáticas
    ),
    canon AS (
      SELECT *,
        CASE
          WHEN fully_scored OR (interview_score IS NOT NULL AND NOT has_live_row) THEN 'final_eval'
          WHEN conducted    THEN 'interview_done'
          WHEN sched_active THEN 'interview_scheduled'
          WHEN obj_n >= min_evaluators AND objective_score_avg IS NOT NULL AND NOT apoio THEN  -- #3343: apoio não sai da objetiva sozinho
            CASE WHEN cutoff > 0 AND objective_score_avg < cutoff THEN 'objective_cutoff'
                 ELSE 'interview_pending' END
          ELSE NULL
        END AS canonical
      FROM base
    ),
    ranked AS (
      SELECT *,
             array_position(v_ladder, cur)       AS cur_r,
             array_position(v_ladder, canonical) AS can_r
      FROM canon
    )
    SELECT id, applicant_name, cycle_id, cur, canonical, obj_n, objective_score_avg,
           interview_score, conducted, sched_active, fully_scored, cutoff
    FROM ranked
    WHERE cur NOT IN ('approved','rejected','converted','withdrawn','cancelled','waitlist','interview_noshow')
      AND canonical IS NOT NULL
      AND canonical <> cur
      AND ( can_r > cur_r
            OR (can_r = cur_r AND cur IN ('objective_cutoff','interview_pending')) )
  LOOP
    IF NOT p_dry_run THEN
      UPDATE public.selection_applications
         SET status = v_rec.canonical, updated_at = now()
       WHERE id = v_rec.id
         AND status = v_rec.cur   -- snapshot guard: skip if changed concurrently
      RETURNING status INTO v_landed;

      IF FOUND THEN
        -- #1613 — o gate de entrada pode ter SUPRIMIDO a transição devolvendo OLD.status.
        -- O UPDATE encontra a linha do mesmo jeito, então ler o status GRAVADO é o que
        -- separa "aplicou" de "foi recusado". O trigger já registrou o porquê.
        IF v_landed IS DISTINCT FROM v_rec.canonical THEN
          v_suppressed := v_suppressed + 1;
          v_changes := v_changes || jsonb_build_object(
            'application_id', v_rec.id,
            'applicant_name', v_rec.applicant_name,
            'cycle_id',       v_rec.cycle_id,
            'from',           v_rec.cur,
            'to',             v_rec.canonical,
            'landed',         v_landed,
            'suppressed',     true
          );
          CONTINUE;
        END IF;

        v_changed := v_changed + 1;
        v_changes := v_changes || jsonb_build_object(
          'application_id', v_rec.id,
          'applicant_name', v_rec.applicant_name,
          'cycle_id',       v_rec.cycle_id,
          'from',           v_rec.cur,
          'to',             v_rec.canonical
        );

        INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
        VALUES (
          v_caller_id,
          'selection.status_recomputed',
          'selection_application',
          v_rec.id,
          jsonb_build_object('status', jsonb_build_object('from', v_rec.cur, 'to', v_rec.canonical)),
          jsonb_build_object(
            'source',   'recompute_application_status',
            'cycle_id', v_rec.cycle_id,
            'facts', jsonb_build_object(
              'objective_evals',        v_rec.obj_n,
              'objective_score_avg',    v_rec.objective_score_avg,
              'interview_score',        v_rec.interview_score,
              'interview_conducted',    v_rec.conducted,
              'interview_scheduled',    v_rec.sched_active,
              'interview_fully_scored', v_rec.fully_scored,
              'objective_cutoff',       v_rec.cutoff
            )
          )
        );
      END IF;
    ELSE
      v_changed := v_changed + 1;
      v_changes := v_changes || jsonb_build_object(
        'application_id', v_rec.id,
        'applicant_name', v_rec.applicant_name,
        'cycle_id',       v_rec.cycle_id,
        'from',           v_rec.cur,
        'to',             v_rec.canonical
      );
    END IF;
  END LOOP;

  SELECT count(*) INTO v_evaluated
  FROM public.selection_applications a
  WHERE (p_application_id IS NULL OR a.id = p_application_id)
    AND (p_cycle_id IS NULL OR a.cycle_id = p_cycle_id);

  RETURN jsonb_build_object(
    'success',    true,
    'dry_run',    p_dry_run,
    'evaluated',  v_evaluated,
    'changed',    v_changed,
    'suppressed', v_suppressed,
    'changes',    v_changes
  );
END;
$function$;

-- Carimbos de corte de pesquisador gravados antes nas candidaturas de apoio dos ciclos ativos: limpos, para
-- a tela não mostrar a faixa de pesquisador nelas. Ciclos encerrados guardam o registro como estava.
UPDATE public.selection_applications sa
SET pert_target_score = NULL, pert_band_lower = NULL, pert_band_upper = NULL,
    pert_cutoff_method = NULL, pert_cohort_n = NULL, pert_calc_at = NULL,
    final_score_pert_target = NULL, final_score_pert_band_lower = NULL, final_score_pert_band_upper = NULL,
    final_score_pert_cutoff_method = NULL, final_score_pert_cohort_n = NULL, final_score_pert_calc_at = NULL
FROM public.selection_cycles c
WHERE c.id = sa.cycle_id
  AND c.phase IN ('evaluating', 'interviews', 'applications_open')
  AND public._vaga_de_apoio(sa.id);

NOTIFY pgrst, 'reload schema';
