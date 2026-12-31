-- #1358: the operational role `chapter_liaison` covers two groups, the chapter board and the program focal points.
-- `role_label_key` returns the key a screen or report DISPLAYS for a person. It is not a gate: the stored role, the
-- engagements and every authority check stay as they are. Never use it in RLS or in a permission predicate.
CREATE OR REPLACE FUNCTION public.role_label_key(p_role text, p_designations text[])
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  SELECT CASE
    WHEN p_role = 'chapter_liaison'
     AND coalesce('chapter_board' = ANY (p_designations), false)
     AND NOT coalesce('chapter_liaison' = ANY (p_designations), false)
    THEN 'chapter_board'
    ELSE p_role
  END;
$function$;

REVOKE ALL ON FUNCTION public.role_label_key(text, text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.role_label_key(text, text[]) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_team_by_function()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_rows jsonb;
  v_lines jsonb;
  v_initiatives jsonb;
BEGIN
  -- só membro com vínculo vigente; anon nem chega aqui (sem EXECUTE)
  IF NOT public.rls_is_authoritative_member() THEN
    RAISE EXCEPTION 'get_team_by_function: só para membro com vínculo vigente' USING ERRCODE = 'insufficient_privilege';
  END IF;

  WITH active_members AS (
    SELECT m.id, m.operational_role, coalesce(m.designations, '{}'::text[]) AS designations
    FROM public.members m
    WHERE m.is_active = true AND m.current_cycle_active = true
  ),
  live_engagements AS (
    SELECT e.person_id, e.role, i.id AS initiative_id, i.legacy_tribe_id, i.kind, i.metadata
    FROM public.engagements e
    JOIN public.initiatives i ON i.id = e.initiative_id
    WHERE e.status = 'active'
      AND e.start_date <= CURRENT_DATE
      AND (e.end_date IS NULL OR e.end_date >= CURRENT_DATE)
      AND i.status = 'active'
      AND coalesce(i.visibility, 'standard') <> 'confidential'
      AND public.rls_can_see_initiative(i.id)
  ),
  roster AS (
    -- who é a mesma chave que a home conta em cada grupo: o membro nos grupos lidos de members, a pessoa nos grupos
    -- lidos de engagements, e coalesce(pessoa, membro) no comitê de curadoria
    SELECT 'management'::text AS team_group, a.id AS who, a.id AS member_id, NULL::uuid AS person_id,
           CASE WHEN a.operational_role IN ('manager', 'deputy_manager') THEN a.operational_role ELSE 'co_gp' END AS role,
           NULL::integer AS tribe_id, NULL::uuid AS initiative_id
    FROM active_members a
    WHERE a.operational_role IN ('manager', 'deputy_manager') OR 'co_gp' = ANY (a.designations)
    UNION ALL
    SELECT 'line_leaders', le.person_id, NULL, le.person_id, le.role, le.legacy_tribe_id, le.initiative_id
    FROM live_engagements le
    WHERE le.legacy_tribe_id IS NOT NULL AND le.role IN ('leader', 'co_leader')
    UNION ALL
    SELECT 'initiative_leaders', le.person_id, NULL, le.person_id, le.role, NULL, le.initiative_id
    FROM live_engagements le
    WHERE le.legacy_tribe_id IS NULL AND le.kind <> 'community_vertical'
        AND le.role IN ('leader', 'co_leader', 'coordinator', 'owner')
    UNION ALL
    SELECT 'curators', le.person_id, NULL, le.person_id, 'curator', NULL, le.initiative_id
    FROM live_engagements le WHERE le.role = 'curator'
    UNION ALL
    SELECT 'curators', coalesce(m.person_id, m.id), m.id, m.person_id, 'committee', NULL, NULL
    FROM public.members m WHERE m.id IN (SELECT public._wiki_committee_ids())
    UNION ALL
    SELECT 'hub_members', le.person_id, NULL, le.person_id, le.role, NULL, le.initiative_id
    FROM live_engagements le
    WHERE le.kind = 'workgroup' AND coalesce((le.metadata->>'landing_arm')::boolean, false) = true
    UNION ALL
    SELECT 'chapter_focal_points', a.id, a.id, NULL,
           CASE WHEN a.operational_role = 'sponsor' OR 'sponsor' = ANY (a.designations) THEN 'sponsor'
                ELSE public.role_label_key('chapter_liaison', a.designations) END,
           NULL, NULL
    FROM active_members a
    WHERE a.operational_role IN ('sponsor', 'chapter_liaison')
         OR a.designations && ARRAY['sponsor', 'chapter_liaison']::text[]
    UNION ALL
    SELECT 'researchers', om.id, om.id, NULL, om.operational_role, om.tribe_id, NULL
    FROM public.v_operational_members om
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'group', r.team_group,
           'role', r.role,
           'key', md5(r.who::text),
           'name', coalesce(d.name, p.name),
           'photo_url', coalesce(d.photo_url, p.photo_url),
           'chapter', d.chapter,
           'tribe_id', r.tribe_id,
           'initiative_id', r.initiative_id
         ) ORDER BY r.team_group, coalesce(d.name, p.name), r.tribe_id, r.initiative_id), '[]'::jsonb)
  INTO v_rows
  FROM roster r
  LEFT JOIN LATERAL (
    SELECT mm.name, mm.photo_url, mm.chapter
    FROM public.members mm
    WHERE mm.id = r.member_id OR (r.member_id IS NULL AND mm.person_id = r.person_id)
    ORDER BY mm.is_active DESC, mm.id
    LIMIT 1
  ) d ON true
  LEFT JOIN public.persons p ON p.id = r.person_id;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', t.id,
           'name_i18n', coalesce(t.name_i18n, jsonb_build_object('pt', t.name))
         ) ORDER BY t.id), '[]'::jsonb)
  INTO v_lines
  FROM public.tribes t
  WHERE t.is_active = true;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', i.id,
           'kind', i.kind,
           'name_i18n', coalesce(i.metadata->'name_i18n', jsonb_build_object('pt', i.title)),
           'front', (i.kind = 'workgroup' AND coalesce((i.metadata->>'landing_arm')::boolean, false)),
           'description', CASE WHEN i.kind = 'workgroup' AND coalesce((i.metadata->>'landing_arm')::boolean, false)
                               THEN i.description END,
           'has_openings', CASE WHEN i.kind = 'workgroup' AND coalesce((i.metadata->>'landing_arm')::boolean, false)
                                THEN coalesce((i.metadata->>'has_openings')::boolean, true) END
         ) ORDER BY i.title), '[]'::jsonb)
  INTO v_initiatives
  FROM public.initiatives i
  WHERE i.status = 'active'
    AND coalesce(i.visibility, 'standard') <> 'confidential'
    AND public.rls_can_see_initiative(i.id)
    AND (
      i.id IN (SELECT (e->>'initiative_id')::uuid FROM jsonb_array_elements(v_rows) e WHERE e->>'initiative_id' IS NOT NULL)
      OR (i.kind = 'workgroup' AND coalesce((i.metadata->>'landing_arm')::boolean, false) = true)
    );

  RETURN jsonb_build_object(
    'counts', public.get_public_home_team(),
    'rows', v_rows,
    'lines', v_lines,
    'initiatives', v_initiatives
  );
END;
$function$;

-- unchanged: CREATE OR REPLACE keeps the grants; restated so this file reads complete.
REVOKE ALL ON FUNCTION public.get_team_by_function() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_team_by_function() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_adoption_dashboard()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_result jsonb;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  -- ADR-0042: V4 catalog (manage_platform writes; view_chapter_dashboards reads)
  IF NOT (public.can_by_member(v_caller_id, 'manage_platform')
          OR public.can_by_member(v_caller_id, 'view_chapter_dashboards')) THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_platform or view_chapter_dashboards permission';
  END IF;

  WITH tier_stats AS (
    SELECT public.role_label_key(operational_role, designations) AS role_key, count(*)::integer as total,
      count(*) FILTER (WHERE last_seen_at > now() - interval '7 days')::integer as seen_7d,
      count(*) FILTER (WHERE last_seen_at > now() - interval '30 days')::integer as seen_30d,
      count(*) FILTER (WHERE last_seen_at IS NULL)::integer as never,
      ROUND(AVG(total_sessions)::numeric, 1) as avg_sessions
    FROM members WHERE is_active = true GROUP BY 1
  ),
  tribe_stats AS (
    SELECT t.id as tribe_id, t.name as tribe_name,
      count(m.id)::integer as total,
      count(m.id) FILTER (WHERE m.last_seen_at > now() - interval '7 days')::integer as seen_7d,
      count(m.id) FILTER (WHERE m.last_seen_at > now() - interval '30 days')::integer as seen_30d,
      count(m.id) FILTER (WHERE m.last_seen_at IS NULL)::integer as never,
      ROUND(AVG(m.total_sessions)::numeric, 1) as avg_sessions
    FROM tribes t
    LEFT JOIN members m ON public.get_member_tribe(m.id) = t.id AND m.is_active = true
    WHERE t.is_active = true GROUP BY t.id, t.name
  ),
  daily AS (
    SELECT session_date, count(DISTINCT member_id)::integer as cnt, sum(pages_visited)::integer as pvs
    FROM member_activity_sessions WHERE session_date > CURRENT_DATE - 30 GROUP BY session_date
  )
  SELECT jsonb_build_object(
    'generated_at', now(),
    'summary', jsonb_build_object(
      'total_active', (SELECT count(*) FROM members WHERE is_active = true AND current_cycle_active = true),
      'total_registered', (SELECT count(*) FROM members),
      'ever_logged_in', (SELECT count(*) FROM members WHERE is_active = true AND auth_id IS NOT NULL),
      'seen_last_7d', (SELECT count(*) FROM members WHERE is_active = true AND last_seen_at > now() - interval '7 days'),
      'seen_last_30d', (SELECT count(*) FROM members WHERE is_active = true AND last_seen_at > now() - interval '30 days'),
      'never_seen', (SELECT count(*) FROM members WHERE is_active = true AND last_seen_at IS NULL),
      'adoption_pct_7d', (SELECT ROUND(count(*) FILTER (WHERE last_seen_at > now() - interval '7 days')::numeric / NULLIF(count(*) FILTER (WHERE is_active = true), 0) * 100, 1) FROM members),
      'adoption_pct_30d', (SELECT ROUND(count(*) FILTER (WHERE last_seen_at > now() - interval '30 days')::numeric / NULLIF(count(*) FILTER (WHERE is_active = true), 0) * 100, 1) FROM members),
      'avg_sessions_per_member', (SELECT ROUND(AVG(total_sessions)::numeric, 1) FROM members WHERE is_active = true AND total_sessions > 0)
    ),
    'lifecycle', jsonb_build_object(
      'total_ever', (SELECT count(*) FROM members),
      'active_c3', (SELECT count(*) FROM members WHERE is_active AND current_cycle_active),
      -- #1022-A: canonical alumni = member_status='alumni' (was a loose OR that pulled in
      -- inactive/observer/guest → 22 vs canonical 21; matches get_cycle_report/get_chapter_dashboard).
      'alumni', (SELECT count(*) FROM members WHERE member_status = 'alumni'),
      -- #1022-B: removed dead metric observers_active — (is_active AND operational_role='observer') is
      -- structurally impossible (sync_member_status_consistency forces observer ⇒ is_active=false).
      'founders_total', (SELECT count(*) FROM members WHERE 'founder' = ANY(designations)),
      'founders_active', (SELECT count(*) FROM members WHERE 'founder' = ANY(designations) AND is_active AND current_cycle_active),
      'founders_with_auth', (SELECT count(*) FROM members WHERE 'founder' = ANY(designations) AND auth_id IS NOT NULL),
      'sponsors_total', (SELECT count(*) FROM members WHERE operational_role = 'sponsor' AND is_active),
      'sponsors_with_auth', (SELECT count(*) FROM members WHERE operational_role = 'sponsor' AND is_active AND auth_id IS NOT NULL),
      'liaisons_total', (SELECT count(*) FROM members WHERE operational_role = 'chapter_liaison' AND is_active),
      'liaisons_with_auth', (SELECT count(*) FROM members WHERE operational_role = 'chapter_liaison' AND is_active AND auth_id IS NOT NULL),
      -- #692: canonical cohort-survival (last closed transition), SSOT-driven (was hardcoded cycle_2/cycle_3).
      'retention_c2_c3', (public.get_member_retention_canonical() -> 'headline' ->> 'survival_pct')::numeric,
      'retention_basis', (public.get_member_retention_canonical() -> 'headline' ->> 'basis')
    ),
    'by_tier', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'tier', ts.role_key, 'total', ts.total, 'seen_7d', ts.seen_7d,
      'seen_30d', ts.seen_30d, 'never', ts.never, 'avg_sessions', ts.avg_sessions
    )), '[]'::jsonb) FROM tier_stats ts),
    'by_tribe', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'tribe_id', ts.tribe_id, 'tribe_name', ts.tribe_name, 'total', ts.total,
      'seen_7d', ts.seen_7d, 'seen_30d', ts.seen_30d, 'never', ts.never,
      'avg_sessions', ts.avg_sessions
    ) ORDER BY ts.tribe_id), '[]'::jsonb) FROM tribe_stats ts),
    'daily_activity', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'date', d.dt::text, 'unique_members', COALESCE(dy.cnt, 0),
      'total_pageviews', COALESCE(dy.pvs, 0)
    ) ORDER BY d.dt), '[]'::jsonb)
    FROM generate_series(CURRENT_DATE - 30, CURRENT_DATE, '1 day') d(dt)
    LEFT JOIN daily dy ON dy.session_date = d.dt),
    'members', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', m.id, 'name', m.name, 'tier', m.operational_role,
      'designations', m.designations,
      'tribe_id', public.get_member_tribe(m.id), 'tribe_name', t.name,
      'has_auth', m.auth_id IS NOT NULL, 'last_seen', m.last_seen_at,
      'total_sessions', m.total_sessions, 'last_pages', m.last_active_pages,
      'is_founder', 'founder' = ANY(m.designations),
      'status', CASE
        WHEN m.last_seen_at IS NULL THEN 'never'
        WHEN m.last_seen_at > now() - interval '7 days' THEN 'active'
        WHEN m.last_seen_at > now() - interval '30 days' THEN 'inactive'
        ELSE 'dormant' END
    ) ORDER BY m.last_seen_at DESC NULLS LAST), '[]'::jsonb)
    FROM members m LEFT JOIN tribes t ON t.id = public.get_member_tribe(m.id)
    WHERE m.is_active = true),
    'mcp_usage', (SELECT get_mcp_adoption_stats()),
    'auth_providers', (SELECT get_auth_provider_stats()),
    'designation_counts', (
      SELECT COALESCE(jsonb_object_agg(d, cnt), '{}'::jsonb) FROM (
        SELECT unnest(designations) as d, count(*) as cnt
        FROM members WHERE is_active = true AND designations != '{}'
        GROUP BY d
      ) x
    )
  ) INTO v_result;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_chapter_dashboard(p_chapter text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller_id uuid;
  v_caller_chapter text;
  v_chapter text;
  v_result jsonb;
  v_hub_members int;
  v_hub_avg_xp numeric;
  v_hub_certs int;
  v_ch_members int;
  v_current_cycle record;
BEGIN
  SELECT m.id, m.chapter INTO v_caller_id, v_caller_chapter
  FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Not authenticated');
  END IF;

  -- V4 gate (Path Y per ADR-0030 precedent):
  -- Cross-chapter institutional access OR own-chapter member access
  IF public.can_by_member(v_caller_id, 'view_internal_analytics') THEN
    v_chapter := COALESCE(p_chapter, v_caller_chapter);
  ELSIF p_chapter IS NULL OR p_chapter = v_caller_chapter THEN
    v_chapter := v_caller_chapter;
  ELSE
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  IF v_chapter IS NULL THEN
    RETURN jsonb_build_object('error', 'No chapter specified');
  END IF;

  -- #106 PR1 bug fix: derive the current cycle from cycles.is_current (was hardcoded 'cycle', 3).
  SELECT cycle_code, cycle_label INTO v_current_cycle
  FROM public.cycles WHERE is_current = true LIMIT 1;

  SELECT count(*) INTO v_hub_members FROM public.members WHERE is_active AND current_cycle_active;
  SELECT count(*) INTO v_ch_members FROM public.members WHERE chapter = v_chapter AND is_active;
  SELECT COALESCE(avg(t.xp), 0) INTO v_hub_avg_xp FROM (SELECT sum(points) AS xp FROM public.gamification_points GROUP BY member_id) t;
  SELECT count(*) INTO v_hub_certs FROM public.gamification_points WHERE category IN ('cert_pmi_senior','cert_cpmai','cert_pmi_mid','cert_pmi_practitioner','cert_pmi_entry');

  SELECT jsonb_build_object(
    'chapter', v_chapter,
    'cycle', v_current_cycle.cycle_label,
    'cycle_code', v_current_cycle.cycle_code,
    'cycle_label', v_current_cycle.cycle_label,
    'people', (SELECT jsonb_build_object(
      'active', count(*) FILTER (WHERE member_status = 'active'),
      'observers', count(*) FILTER (WHERE member_status = 'observer'),
      'alumni', count(*) FILTER (WHERE member_status = 'alumni'),
      'hub_total', v_hub_members,
      'by_role', (SELECT jsonb_object_agg(role, cnt) FROM (SELECT public.role_label_key(operational_role, designations) AS role, count(*) AS cnt FROM public.members WHERE chapter = v_chapter AND member_status = 'active' GROUP BY 1) r),
      -- #106 PR1 Bloco 1: snapshot por tribo. Bucket '__none__' p/ membros sem tribo (ux R6);
      -- sum(by_tribe) == active (invariante de display checada no contrato).
      'by_tribe', (SELECT jsonb_object_agg(COALESCE(tname, '__none__'), cnt) FROM (
        SELECT tr.name AS tname, count(*) AS cnt
        FROM public.members m2
        LEFT JOIN public.tribes tr ON tr.id = m2.tribe_id
        WHERE m2.chapter = v_chapter AND m2.member_status = 'active'
        GROUP BY tr.name
      ) bt)
    ) FROM public.members WHERE chapter = v_chapter),
    'output', jsonb_build_object(
      'board_cards_completed', (SELECT count(*) FROM public.board_items bi JOIN public.board_item_assignments bia ON bia.item_id = bi.id JOIN public.members m ON m.id = bia.member_id WHERE m.chapter = v_chapter AND bi.status = 'done'),
      'publications_submitted', (SELECT count(*) FROM public.publication_submissions ps JOIN public.members m ON m.id = ps.primary_author_id WHERE m.chapter = v_chapter)
    ),
    -- p277 #419 m3 PR5b: chapter attendance = canonical engagement (headline, Participacao) + reliability
    -- (ops diagnostic, raw counts). Chapter cohort = member_status='active' (carve-out KEPT). The volume
    -- helpers now share the {geral,kickoff,tribo,lideranca} type set + the cycles.is_current window (was a
    -- 90-day rolling window with no type filter — leaked entrevista/1on1/parceria/iniciativa).
    'attendance', jsonb_build_object(
      'engagement', public.get_attendance_engagement_summary('chapter', NULL, NULL, v_chapter),
      'reliability', public.get_attendance_reliability_summary('chapter', NULL, NULL, v_chapter),
      'hub_engagement_pct', ROUND(COALESCE((public.get_attendance_engagement_summary('global') ->> 'avg_rate')::numeric, 0) * 100, 1),
      'avg_events_per_member', (SELECT ROUND(COUNT(a.id)::numeric / NULLIF(v_ch_members, 0), 1) FROM public.attendance a JOIN public.members m ON a.member_id = m.id JOIN public.events e ON a.event_id = e.id WHERE m.chapter = v_chapter AND m.is_active AND a.present AND e.type IN ('geral','kickoff','tribo','lideranca') AND e.status IS DISTINCT FROM 'cancelled' AND e.date >= (SELECT cycle_start FROM public.cycles WHERE is_current = true LIMIT 1)),
      'total_events_attended', (SELECT COUNT(a.id) FROM public.attendance a JOIN public.members m ON a.member_id = m.id JOIN public.events e ON a.event_id = e.id WHERE m.chapter = v_chapter AND m.is_active AND a.present AND e.type IN ('geral','kickoff','tribo','lideranca') AND e.status IS DISTINCT FROM 'cancelled' AND e.date >= (SELECT cycle_start FROM public.cycles WHERE is_current = true LIMIT 1))
    ),
    'hours', (SELECT jsonb_build_object(
      'total_hours', COALESCE(round(sum(CASE WHEN a.present THEN COALESCE(e.duration_minutes, 60) / 60.0 ELSE 0 END)::numeric, 1), 0),
      'pdu_equivalent', LEAST(COALESCE(round(sum(CASE WHEN a.present THEN COALESCE(e.duration_minutes, 60) / 60.0 ELSE 0 END)::numeric, 1), 0), 25)
    ) FROM public.attendance a JOIN public.events e ON e.id = a.event_id JOIN public.members m ON m.id = a.member_id WHERE m.chapter = v_chapter AND m.member_status = 'active'),
    'certifications', (SELECT jsonb_build_object(
      'pmp', count(*) FILTER (WHERE gp.category = 'cert_pmi_senior'),
      'cpmai', count(*) FILTER (WHERE gp.category = 'cert_cpmai'),
      'total_certs', count(*) FILTER (WHERE gp.category IN ('cert_pmi_senior','cert_cpmai','cert_pmi_mid','cert_pmi_practitioner','cert_pmi_entry')),
      'hub_total_certs', v_hub_certs
    ) FROM public.gamification_points gp JOIN public.members m ON m.id = gp.member_id WHERE m.chapter = v_chapter AND m.member_status = 'active'),
    'partnerships', (SELECT jsonb_build_object(
      'active', count(*) FILTER (WHERE pe.status = 'active'),
      'negotiation', count(*) FILTER (WHERE pe.status = 'negotiation'),
      'total', count(*)
    ) FROM public.partner_entities pe WHERE pe.chapter = v_chapter),
    'gamification', (SELECT jsonb_build_object(
      'avg_xp', COALESCE(round(avg(total_xp)), 0),
      'hub_avg_xp', round(v_hub_avg_xp),
      'top_contributors', (SELECT jsonb_agg(row_to_json(tc) ORDER BY tc.total_xp DESC) FROM (
        SELECT m.name, m.photo_url, sum(gp.points) AS total_xp
        FROM public.gamification_points gp JOIN public.members m ON m.id = gp.member_id
        WHERE m.chapter = v_chapter AND m.member_status = 'active'
        GROUP BY m.id, m.name, m.photo_url
        ORDER BY total_xp DESC LIMIT 3
      ) tc)
    ) FROM (SELECT sum(gp.points) AS total_xp FROM public.gamification_points gp JOIN public.members m ON m.id = gp.member_id WHERE m.chapter = v_chapter AND m.member_status = 'active' GROUP BY gp.member_id) t),
    'members', (SELECT jsonb_agg(row_to_json(ml) ORDER BY ml.total_xp DESC) FROM (
      SELECT m.id, m.name, m.photo_url, m.operational_role, m.designations,
        COALESCE((SELECT sum(points) FROM public.gamification_points WHERE member_id = m.id), 0) AS total_xp,
        COALESCE(ROUND(public.get_attendance_engagement_rate(m.id) * 100), 0) AS attendance_pct,
        (SELECT count(*) FROM public.gamification_points WHERE member_id = m.id AND category = 'trail') AS trail_count
      FROM public.members m WHERE m.chapter = v_chapter AND m.member_status = 'active'
    ) ml),
    -- #106 PR1 Bloco 2: movimentações 30d. LGPD ver header. Entradas = members.created_at 30d;
    -- saídas = member_offboarding_records (chapter_at_offboard snapshot) c/ categoria neutralizada.
    'movements', jsonb_build_object(
      'joined_30d', (SELECT count(*) FROM public.members m WHERE m.chapter = v_chapter AND m.created_at >= now() - interval '30 days' AND m.anonymized_at IS NULL),
      'left_30d', (SELECT count(*) FROM public.member_offboarding_records r JOIN public.members m ON m.id = r.member_id WHERE r.chapter_at_offboard = v_chapter AND r.offboarded_at >= now() - interval '30 days' AND m.anonymized_at IS NULL AND NOT public._membro_sintetico(m.id)),
      'entries', (SELECT COALESCE(jsonb_agg(jsonb_build_object('name', m.name, 'created_at', m.created_at, 'operational_role', m.operational_role) ORDER BY m.created_at DESC), '[]'::jsonb)
        FROM public.members m WHERE m.chapter = v_chapter AND m.created_at >= now() - interval '30 days' AND m.anonymized_at IS NULL),
      'exits', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'name', m.name,
          'offboarded_at', r.offboarded_at,
          'reason_code', CASE WHEN r.reason_category_code IN ('health','policy_violation') THEN 'other' ELSE COALESCE(r.reason_category_code, 'other') END,
          'return_interest', r.return_interest
        ) ORDER BY r.offboarded_at DESC), '[]'::jsonb)
        FROM public.member_offboarding_records r JOIN public.members m ON m.id = r.member_id
        WHERE r.chapter_at_offboard = v_chapter AND r.offboarded_at >= now() - interval '30 days' AND m.anonymized_at IS NULL AND NOT public._membro_sintetico(m.id))
    ),
    'available_chapters', (SELECT jsonb_agg(DISTINCT m.chapter ORDER BY m.chapter) FROM public.members m WHERE m.chapter IS NOT NULL AND m.member_status = 'active')
  ) INTO v_result;

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.exec_cycle_report(p_cycle_code text DEFAULT 'cycle3-2026'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_result jsonb; v_kpis jsonb; v_members jsonb; v_tribes jsonb;
  v_production jsonb; v_engagement jsonb; v_curation jsonb; v_cycle jsonb; v_attendance jsonb; v_att_by_tribe jsonb;
  v_total_members int; v_active_members int;
  v_start date := '2026-01-01';
  v_end date := '2026-06-30';
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  -- ADR-0042: V4 catalog (manage_platform writes; view_chapter_dashboards reads)
  IF NOT (public.can_by_member(v_caller_id, 'manage_platform')
          OR public.can_by_member(v_caller_id, 'view_chapter_dashboards')) THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_platform or view_chapter_dashboards permission';
  END IF;

  SELECT jsonb_build_object(
    'code', COALESCE(c.cycle_code, p_cycle_code),
    'name', COALESCE(c.cycle_label, 'Ciclo 3 — 2026/1'),
    'start_date', c.cycle_start, 'end_date', c.cycle_end
  ) INTO v_cycle FROM public.cycles c WHERE c.cycle_code = p_cycle_code OR c.is_current = true LIMIT 1;
  IF v_cycle IS NULL THEN v_cycle := jsonb_build_object('code', p_cycle_code, 'name', 'Ciclo 3', 'start_date', v_start, 'end_date', v_end); END IF;

  v_kpis := public.get_kpi_dashboard(v_start, v_end);

  SELECT COUNT(*) INTO v_total_members FROM public.members;
  SELECT COUNT(*) INTO v_active_members FROM public.members WHERE current_cycle_active = true;

  SELECT jsonb_build_object(
    'total', v_total_members, 'active', v_active_members,
    'by_chapter', COALESCE((SELECT jsonb_agg(jsonb_build_object('chapter', chapter, 'count', cnt) ORDER BY cnt DESC) FROM (SELECT chapter, count(*) AS cnt FROM public.members WHERE current_cycle_active = true AND chapter IS NOT NULL GROUP BY chapter) sub), '[]'::jsonb),
    'by_role', COALESCE((SELECT jsonb_agg(jsonb_build_object('role', operational_role, 'count', cnt) ORDER BY cnt DESC) FROM (SELECT COALESCE(public.role_label_key(operational_role, designations), 'none') AS operational_role, count(*) AS cnt FROM public.members WHERE current_cycle_active = true GROUP BY 1) sub), '[]'::jsonb),
    -- #692: this is RECURRING members (active members who have been in >1 cycle), NOT retention.
    -- Renamed from retention_rate; the canonical cohort-survival retention ships alongside.
    'recurring_members_pct', ROUND(COALESCE((SELECT COUNT(*) FILTER (WHERE COALESCE(array_length(cycles, 1), 0) > 1)::numeric * 100 / NULLIF(COUNT(*), 0) FROM public.members WHERE current_cycle_active = true AND cycles IS NOT NULL), 0)),
    'retention_cohort_survival_pct', (public.get_member_retention_canonical() -> 'headline' ->> 'survival_pct')::numeric,
    'retention_basis', (public.get_member_retention_canonical() -> 'headline' ->> 'basis'),
    'new_this_cycle', (SELECT COUNT(*) FROM public.members WHERE current_cycle_active = true AND (cycles IS NULL OR COALESCE(array_length(cycles, 1), 0) <= 1))
  ) INTO v_members;

  SELECT COALESCE(jsonb_agg(tribe_data ORDER BY tribe_data->>'name'), '[]'::jsonb) INTO v_tribes
  FROM (SELECT jsonb_build_object('id', t.id, 'name', t.name,
    'leader', COALESCE((SELECT m.name FROM public.members m WHERE m.tribe_id = t.id AND m.operational_role = 'tribe_leader' LIMIT 1), '—'),
    'member_count', (SELECT count(*) FROM public.v_tribe_active_members v WHERE v.legacy_tribe_id = t.id),
    'board_items_total', COALESCE((SELECT COUNT(*) FROM public.board_items bi JOIN public.project_boards pb ON pb.id = bi.board_id JOIN public.initiatives i ON i.id = pb.initiative_id WHERE i.legacy_tribe_id = t.id AND bi.status != 'archived'), 0),
    'board_items_completed', COALESCE((SELECT COUNT(*) FROM public.board_items bi JOIN public.project_boards pb ON pb.id = bi.board_id JOIN public.initiatives i ON i.id = pb.initiative_id WHERE i.legacy_tribe_id = t.id AND bi.status = 'done'), 0),
    'completion_pct', COALESCE((SELECT ROUND(COUNT(*) FILTER (WHERE bi.status = 'done')::numeric * 100 / NULLIF(COUNT(*), 0)) FROM public.board_items bi JOIN public.project_boards pb ON pb.id = bi.board_id JOIN public.initiatives i ON i.id = pb.initiative_id WHERE i.legacy_tribe_id = t.id AND bi.status != 'archived'), 0),
    'articles_produced', COALESCE((SELECT COUNT(*) FROM public.board_items bi JOIN public.project_boards pb ON pb.id = bi.board_id JOIN public.initiatives i ON i.id = pb.initiative_id WHERE i.legacy_tribe_id = t.id AND bi.status IN ('done', 'published') AND (pb.domain_key ILIKE '%publication%' OR pb.domain_key ILIKE '%artigo%')), 0)
  ) AS tribe_data FROM public.tribes t WHERE t.is_active = true) sub;

  SELECT jsonb_build_object(
    'articles_submitted', COALESCE((SELECT COUNT(*) FROM public.board_items bi JOIN public.project_boards pb ON pb.id = bi.board_id WHERE (pb.domain_key ILIKE '%publication%' OR pb.domain_key ILIKE '%artigo%')), 0),
    'articles_published', COALESCE((SELECT COUNT(*) FROM public.board_items bi JOIN public.project_boards pb ON pb.id = bi.board_id WHERE (pb.domain_key ILIKE '%publication%' OR pb.domain_key ILIKE '%artigo%') AND bi.status IN ('done', 'published')), 0),
    'articles_in_review', COALESCE((SELECT COUNT(*) FROM public.board_items bi JOIN public.project_boards pb ON pb.id = bi.board_id WHERE (pb.domain_key ILIKE '%publication%' OR pb.domain_key ILIKE '%artigo%') AND bi.status IN ('review', 'in_progress')), 0),
    'webinars_completed', public.get_webinars_count(NULL, NULL, 'realized'),
    'webinars_planned', public.get_webinars_count(NULL, NULL, 'planned')
  ) INTO v_production;

  SELECT jsonb_build_object(
    'total_events', (SELECT COUNT(*) FROM public.events WHERE date BETWEEN v_start AND v_end),
    'total_attendance_hours', COALESCE((SELECT round(sum(COALESCE(e.duration_actual, e.duration_minutes, 60)::numeric * (SELECT count(*) FROM attendance a WHERE a.event_id = e.id AND a.present)) / 60) FROM events e WHERE e.date BETWEEN v_start AND v_end), 0),
    'avg_attendance_per_event', COALESCE((SELECT ROUND(AVG(ac)) FROM (SELECT COUNT(*) AS ac FROM public.attendance a JOIN events e ON e.id = a.event_id WHERE a.present = true AND e.date BETWEEN v_start AND v_end GROUP BY a.event_id) sub), 0),
    'total_attendance_records', (SELECT COUNT(*) FROM public.attendance WHERE present = true),
    'certification_completion_rate', ROUND(COALESCE((SELECT COUNT(*) FILTER (WHERE cpmai_certified = true)::numeric * 100 / NULLIF(COUNT(*), 0) FROM public.members WHERE current_cycle_active = true), 0))
  ) INTO v_engagement;

  SELECT jsonb_build_object(
    'items_submitted', COALESCE((SELECT COUNT(*) FROM public.curation_review_log), 0),
    'items_approved', COALESCE((SELECT COUNT(*) FROM public.curation_review_log WHERE decision = 'approved'), 0),
    'items_in_review', COALESCE((SELECT COUNT(*) FROM public.board_items WHERE status = 'review'), 0),
    'avg_review_days', COALESCE((SELECT ROUND(AVG(EXTRACT(EPOCH FROM (completed_at - created_at)) / 86400)::numeric, 1) FROM public.curation_review_log), 0),
    'sla_compliance_rate', COALESCE((SELECT ROUND(COUNT(*) FILTER (WHERE completed_at <= due_date)::numeric * 100 / NULLIF(COUNT(*) FILTER (WHERE due_date IS NOT NULL), 0)) FROM public.curation_review_log), 0)
  ) INTO v_curation;

  -- p277 #419 m3 PR5a: attendance DECOUPLED from get_attendance_summary (D9 — drop the hidden 0.4/0.6
  -- combined_pct weighting). Per-tribe headline = ENGAGEMENT (present/eligible, cycles.is_current window);
  -- the RELIABILITY diagnostic ships alongside WITH raw present/absent/excused counts. at_risk_count now
  -- counts engagement < 0.50 (genuine no-show), not the old combined_pct band.
  SELECT COALESCE(jsonb_agg(att_row ORDER BY att_row->>'tribe_name'), '[]'::jsonb) INTO v_att_by_tribe
  FROM (SELECT jsonb_build_object('tribe_id', t.id, 'tribe_name', t.name,
    'members_count', (SELECT count(*) FROM public.v_tribe_active_members v WHERE v.legacy_tribe_id = t.id),
    'engagement_pct', ROUND(COALESCE((eng.j ->> 'avg_rate')::numeric, 0) * 100, 1),
    'reliability_pct', ROUND(COALESCE((rel.j ->> 'avg_rate')::numeric, 0) * 100, 1),
    'present_total', COALESCE((rel.j ->> 'present_total')::int, 0),
    'absent_total', COALESCE((rel.j ->> 'absent_total')::int, 0),
    'excused_total', COALESCE((rel.j ->> 'excused_total')::int, 0),
    'at_risk_count', COALESCE((eng.j ->> 'at_risk_count')::int, 0)
  ) AS att_row
  FROM tribes t
  CROSS JOIN LATERAL (SELECT public.get_attendance_engagement_summary('tribe', t.id) AS j) eng
  CROSS JOIN LATERAL (SELECT public.get_attendance_reliability_summary('tribe', t.id) AS j) rel
  WHERE t.is_active = true) sub;

  v_attendance := jsonb_build_object(
    'engagement', public.get_attendance_engagement_summary('global'),
    'reliability', public.get_attendance_reliability_summary('global'),
    'by_tribe', v_att_by_tribe
  );

  v_result := jsonb_build_object('cycle', v_cycle, 'kpis', v_kpis, 'members', v_members, 'tribes', v_tribes, 'production', v_production, 'engagement', v_engagement, 'curation', v_curation, 'attendance', v_attendance);
  RETURN v_result;
END; $function$;

CREATE OR REPLACE FUNCTION public.bulk_issue_certificates(
  p_type text, p_title text, p_period_start text, p_period_end text,
  p_language text, p_cycle integer, p_member_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id uuid;
  v_member record;
  v_count int := 0;
  v_code text;
  v_function_role text;
  v_cert_id uuid;
  v_results jsonb := '[]'::jsonb;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized: only GP/Deputy can bulk issue');
  END IF;
  IF NOT public.can_by_member(v_caller_id, 'manage_platform') THEN
    RETURN jsonb_build_object('error', 'Unauthorized: only GP/Deputy can bulk issue');
  END IF;

  IF p_type NOT IN ('participation', 'completion') THEN
    RETURN jsonb_build_object('error', 'Bulk issuance only for participation/completion types');
  END IF;

  IF array_length(p_member_ids, 1) IS NULL OR array_length(p_member_ids, 1) = 0 THEN
    RETURN jsonb_build_object('error', 'No members selected');
  END IF;

  FOR v_member IN
    SELECT m.id, m.name, m.operational_role, m.designations, m.tribe_id, t.name as tribe_name
    FROM public.members m
    LEFT JOIN public.tribes t ON m.tribe_id = t.id
    WHERE m.id = ANY(p_member_ids)
    AND m.is_active = true
  LOOP
    v_code := 'CERT-' || to_char(now(), 'YYYY') || '-' || upper(substr(md5(random()::text), 1, 6));

    v_function_role := CASE public.role_label_key(v_member.operational_role, v_member.designations)
      WHEN 'tribe_leader' THEN 'Líder de Tribo — ' || COALESCE(v_member.tribe_name, '')
      WHEN 'researcher' THEN 'Pesquisador(a) — ' || COALESCE(v_member.tribe_name, '')
      WHEN 'manager' THEN 'Gestor do Projeto'
      WHEN 'deputy_manager' THEN 'Vice-Gestor do Projeto'
      WHEN 'chapter_board' THEN 'Diretoria do Capítulo'
      WHEN 'chapter_liaison' THEN 'Ponto Focal do Capítulo'
      ELSE COALESCE(v_member.operational_role, 'Voluntário(a)') ||
           CASE WHEN v_member.tribe_name IS NOT NULL THEN ' — ' || v_member.tribe_name ELSE '' END
    END;

    INSERT INTO public.certificates (
      member_id, type, title, description, period_start, period_end,
      function_role, language, cycle, verification_code, status,
      issued_by, issued_at
    ) VALUES (
      v_member.id, p_type, p_title, NULL, p_period_start, p_period_end,
      v_function_role, p_language, COALESCE(p_cycle, 3), v_code, 'issued',
      v_caller_id, now()
    ) RETURNING id INTO v_cert_id;

    PERFORM public.create_notification(
      v_member.id, 'certificate_issued',
      'Certificado emitido: ' || p_title,
      'Você recebeu: ' || p_title,
      '/gamification',
      'certificate',
      v_cert_id
    );

    v_count := v_count + 1;
    v_results := v_results || jsonb_build_object(
      'member_id', v_member.id, 'name', v_member.name, 'code', v_code
    );
  END LOOP;

  RETURN jsonb_build_object('issued', v_count, 'certificates', v_results);
END;
$$;

NOTIFY pgrst, 'reload schema';
