-- #3275 item 4: membro sintetico de teste (dominio reservado, RFC 2606) fora das rotinas
-- de saida: varredura do Drive (cron e gatilho), visao de desligamento do Drive, painel e
-- lista de saidas, e movimentacoes do painel do capitulo. Os membros e o pii_access_log ficam
-- intocados (decisao do GP, 21/12/2026).

CREATE OR REPLACE FUNCTION public._membro_sintetico(p_member_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.members m
    WHERE m.id = p_member_id
      AND lower(split_part(m.email, '@', 2)) IN ('example.com', 'example.org', 'example.net')
  );
$function$;

REVOKE ALL ON FUNCTION public._membro_sintetico(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._membro_sintetico(uuid) TO service_role;
COMMENT ON FUNCTION public._membro_sintetico(uuid) IS '#3275: true para membro de teste em dominio reservado (example.com/.org/.net). Rotinas de saida o ignoram.';

CREATE OR REPLACE FUNCTION public.get_offboarded_member_emails()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE v_rows jsonb; v_member_ids uuid[];
BEGIN
  IF public.current_caller_role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'service-role only'; END IF;

  WITH emails AS (
    SELECT m.id AS member_id, lower(m.email) AS email
    FROM public.members m
    WHERE m.member_status IN ('inactive','alumni') AND m.offboarded_at IS NOT NULL
      AND NOT public._membro_sintetico(m.id)
      AND m.email IS NOT NULL AND m.email <> ''
    UNION
    SELECT me.member_id, lower(me.email::text) AS email
    FROM public.member_emails me
    JOIN public.members m ON m.id = me.member_id
    WHERE m.member_status IN ('inactive','alumni') AND m.offboarded_at IS NOT NULL
      AND NOT public._membro_sintetico(m.id)
      AND me.email IS NOT NULL
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('member_id', member_id, 'email', email)), '[]'::jsonb),
         coalesce(array_agg(DISTINCT member_id), ARRAY[]::uuid[])
  INTO v_rows, v_member_ids
  FROM emails;

  -- LGPD: system (cron) read of ex-member emails for the Drive scan.
  -- #2185: a intencao "isto e automacao" ja estava neste comentario e nao estava no DADO. Agora esta.
  IF cardinality(v_member_ids) > 0 THEN
    INSERT INTO public.pii_access_log (accessor_id, target_member_id, fields_accessed, context, reason, actor_kind)
    SELECT NULL, mid, ARRAY['email'], 'audit_drive_offboarding_access',
           'weekly drive permission scan: offboarded email match set', 'automation'
    FROM unnest(v_member_ids) AS mid;
  END IF;

  RETURN v_rows;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_offboarded_member_emails(p_member_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE v_rows jsonb; v_member_ids uuid[];
BEGIN
  IF public.current_caller_role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'service-role only'; END IF;

  WITH emails AS (
    SELECT m.id AS member_id, lower(m.email) AS email
    FROM public.members m
    WHERE m.id = p_member_id
      AND m.member_status IN ('inactive','alumni') AND m.offboarded_at IS NOT NULL
      AND NOT public._membro_sintetico(m.id)
      AND m.email IS NOT NULL AND m.email <> ''
    UNION
    SELECT me.member_id, lower(me.email::text) AS email
    FROM public.member_emails me
    JOIN public.members m ON m.id = me.member_id
    WHERE m.id = p_member_id
      AND m.member_status IN ('inactive','alumni') AND m.offboarded_at IS NOT NULL
      AND NOT public._membro_sintetico(m.id)
      AND me.email IS NOT NULL
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('member_id', member_id, 'email', email)), '[]'::jsonb),
         coalesce(array_agg(DISTINCT member_id), ARRAY[]::uuid[])
  INTO v_rows, v_member_ids
  FROM emails;

  -- LGPD Art.37: system (event-trigger) read of an ex-member's emails for the targeted Drive scan.
  -- #2185: mesma declaracao explicita da irma sem argumento.
  IF cardinality(v_member_ids) > 0 THEN
    INSERT INTO public.pii_access_log (accessor_id, target_member_id, fields_accessed, context, reason, actor_kind)
    SELECT NULL, mid, ARRAY['email'], 'audit_drive_offboarding_access',
           'event-triggered drive permission scan: offboarded email match set', 'automation'
    FROM unnest(v_member_ids) AS mid;
  END IF;

  RETURN v_rows;
END;
$function$;

CREATE OR REPLACE FUNCTION public._drive_teardown_enqueue_scan()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE v_key text;
BEGIN
  -- #3275: membro sintetico de teste (dominio reservado) nao dispara varredura do Drive.
  IF public._membro_sintetico(NEW.id) THEN RETURN NEW; END IF;
  BEGIN
    SELECT decrypted_secret INTO v_key FROM vault.decrypted_secrets WHERE name = 'service_role_key' LIMIT 1;
    IF v_key IS NULL THEN
      RAISE EXCEPTION 'service_role_key not in vault';
    END IF;
    PERFORM net.http_post(
      url := 'https://ldrfrvwhxsmgaabwmaik.supabase.co/functions/v1/audit-drive-offboarding-access',
      body := jsonb_build_object('member_id', NEW.id, 'source', 'event'),
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || v_key
      ),
      timeout_milliseconds := 150000
    );
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes)
    VALUES (NULL, 'drive_teardown_trigger_dispatch_error', 'member', NEW.id,
            jsonb_build_object('error', SQLERRM, 'sqlstate', SQLSTATE));
  END;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_drive_teardown_overview()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_members jsonb;
  v_member_ids uuid[];
  v_summary jsonb;
BEGIN
  v_caller_id := (SELECT id FROM public.members WHERE auth_id = auth.uid());
  IF v_caller_id IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  IF NOT public.can_by_member(v_caller_id, 'manage_member') THEN
    RAISE EXCEPTION 'Unauthorized: manage_member required';
  END IF;

  WITH offboarded AS (
    SELECT m.id AS member_id, m.name, m.member_status, m.offboarded_at
    FROM public.members m
    WHERE m.member_status IN ('alumni','inactive') AND m.offboarded_at IS NOT NULL
      AND NOT public._membro_sintetico(m.id)
  ),
  queue AS (
    SELECT member_id,
      count(*) FILTER (WHERE status = 'pending_revoke') AS pending_revoke,
      count(*) FILTER (WHERE status = 'approved')       AS approved,
      count(*) FILTER (WHERE status = 'approved' AND approval_mode = 'auto') AS auto_approved,
      count(*) FILTER (WHERE status = 'revoked')        AS revoked,
      count(*) FILTER (WHERE status = 'already_absent') AS already_absent,
      count(*) FILTER (WHERE status = 'failed')         AS failed,
      count(*) FILTER (WHERE status = 'skipped')        AS skipped
    FROM public.drive_offboarding_audit
    GROUP BY member_id
  ),
  latest_scan AS (
    SELECT DISTINCT ON (member_id) member_id, scanned_at, grants_found, scan_source
    FROM public.drive_teardown_scans
    WHERE member_id IS NOT NULL
    ORDER BY member_id, scanned_at DESC
  ),
  rows AS (
    SELECT
      o.member_id, o.name, o.member_status, o.offboarded_at,
      ls.scanned_at AS latest_scan_at, ls.grants_found AS latest_grants_found, ls.scan_source AS latest_scan_source,
      coalesce(q.pending_revoke, 0) AS pending_revoke,
      coalesce(q.approved, 0)       AS approved,
      coalesce(q.auto_approved, 0)  AS auto_approved,
      coalesce(q.revoked, 0)        AS revoked,
      coalesce(q.already_absent, 0) AS already_absent,
      coalesce(q.failed, 0)         AS failed,
      coalesce(q.skipped, 0)        AS skipped,
      (coalesce(q.pending_revoke,0) + coalesce(q.approved,0) + coalesce(q.failed,0)) AS open_count,
      (ls.member_id IS NOT NULL) AS scanned,
      (ls.member_id IS NOT NULL AND (coalesce(q.pending_revoke,0) + coalesce(q.approved,0) + coalesce(q.failed,0)) = 0) AS verified_clean
    FROM offboarded o
    LEFT JOIN queue q ON q.member_id = o.member_id
    LEFT JOIN latest_scan ls ON ls.member_id = o.member_id
  )
  SELECT
    coalesce(jsonb_agg(jsonb_build_object(
      'member_id', member_id, 'name', name, 'member_status', member_status, 'offboarded_at', offboarded_at,
      'latest_scan_at', latest_scan_at, 'latest_grants_found', latest_grants_found, 'latest_scan_source', latest_scan_source,
      'pending_revoke', pending_revoke, 'approved', approved, 'auto_approved', auto_approved, 'revoked', revoked,
      'already_absent', already_absent, 'failed', failed, 'skipped', skipped,
      'open_count', open_count, 'scanned', scanned, 'verified_clean', verified_clean,
      'verified_clean_at', CASE WHEN verified_clean THEN latest_scan_at ELSE NULL END,
      'bucket', CASE WHEN open_count > 0 THEN 'needs_action'
                     WHEN verified_clean THEN 'attested_clean'
                     ELSE 'not_scanned' END
    ) ORDER BY (open_count > 0) DESC, offboarded_at DESC), '[]'::jsonb),
    coalesce(array_agg(DISTINCT member_id), ARRAY[]::uuid[])
  INTO v_members, v_member_ids
  FROM rows;

  SELECT jsonb_build_object(
    'total_offboarded', jsonb_array_length(v_members),
    'attested_clean', (SELECT count(*) FROM jsonb_array_elements(v_members) e WHERE (e->>'bucket') = 'attested_clean'),
    'needs_action',   (SELECT count(*) FROM jsonb_array_elements(v_members) e WHERE (e->>'bucket') = 'needs_action'),
    'not_scanned',    (SELECT count(*) FROM jsonb_array_elements(v_members) e WHERE (e->>'bucket') = 'not_scanned'),
    'open_pending',   (SELECT coalesce(sum((e->>'pending_revoke')::int), 0) FROM jsonb_array_elements(v_members) e),
    'open_approved',  (SELECT coalesce(sum((e->>'approved')::int), 0) FROM jsonb_array_elements(v_members) e),
    'auto_approved',  (SELECT coalesce(sum((e->>'auto_approved')::int), 0) FROM jsonb_array_elements(v_members) e),
    'open_failed',    (SELECT coalesce(sum((e->>'failed')::int), 0) FROM jsonb_array_elements(v_members) e)
  ) INTO v_summary;

  -- LGPD Art.37: GP read of offboarded member names for the teardown panel.
  IF cardinality(v_member_ids) > 0 THEN
    PERFORM public.log_pii_access_batch(v_member_ids, ARRAY['name'],
      'get_drive_teardown_overview', 'GP review of Drive teardown status per offboarded member');
  END IF;

  RETURN jsonb_build_object('summary', v_summary, 'members', v_members);
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_offboarding_dashboard()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_total int;
  v_with_interview int;
  v_return_interest int;
  v_by_category jsonb;
  v_by_chapter jsonb;
  v_by_cycle jsonb;
  v_recent jsonb;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: not authenticated';
  END IF;

  IF NOT public.can_by_member(v_caller_id, 'manage_member') THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_member action';
  END IF;

  SELECT
    count(*),
    count(*) FILTER (WHERE exit_interview_full_text IS NOT NULL),
    count(*) FILTER (WHERE return_interest = true)
  INTO v_total, v_with_interview, v_return_interest
  FROM public.member_offboarding_records
  WHERE NOT public._membro_sintetico(member_id);

  SELECT jsonb_agg(jsonb_build_object(
    'reason_category_code', sub.reason_category_code,
    'reason_category_label_pt', sub.label_pt,
    'count', sub.cnt
  ) ORDER BY sub.cnt DESC, sub.reason_category_code)
  INTO v_by_category
  FROM (
    SELECT r.reason_category_code, c.label_pt, count(*)::int AS cnt
    FROM public.member_offboarding_records r
    LEFT JOIN public.offboard_reason_categories c ON c.code = r.reason_category_code
    WHERE NOT public._membro_sintetico(r.member_id)
    GROUP BY r.reason_category_code, c.label_pt
  ) sub;

  SELECT jsonb_agg(jsonb_build_object('chapter', sub.chapter, 'count', sub.cnt) ORDER BY sub.cnt DESC, sub.chapter)
  INTO v_by_chapter
  FROM (
    SELECT chapter_at_offboard AS chapter, count(*)::int AS cnt
    FROM public.member_offboarding_records
    WHERE chapter_at_offboard IS NOT NULL AND NOT public._membro_sintetico(member_id)
    GROUP BY chapter_at_offboard
  ) sub;

  SELECT jsonb_agg(jsonb_build_object('cycle_code', sub.cycle, 'count', sub.cnt) ORDER BY sub.cycle DESC NULLS LAST)
  INTO v_by_cycle
  FROM (
    SELECT cycle_code_at_offboard AS cycle, count(*)::int AS cnt
    FROM public.member_offboarding_records
    WHERE NOT public._membro_sintetico(member_id)
    GROUP BY cycle_code_at_offboard
  ) sub;

  SELECT jsonb_agg(jsonb_build_object(
    'member_id', r.member_id,
    'member_name', m.name,
    'chapter', m.chapter,
    'offboarded_at', r.offboarded_at,
    'reason_category_code', r.reason_category_code,
    'has_full_interview', r.exit_interview_full_text IS NOT NULL
  ) ORDER BY r.offboarded_at DESC)
  INTO v_recent
  FROM public.member_offboarding_records r
  JOIN public.members m ON m.id = r.member_id
  WHERE r.offboarded_at >= now() - interval '90 days' AND NOT public._membro_sintetico(m.id);

  RETURN jsonb_build_object(
    'total_records', v_total,
    'with_full_interview', v_with_interview,
    'with_return_interest', v_return_interest,
    'interview_completion_pct', ROUND(100.0 * v_with_interview / NULLIF(v_total, 0), 1),
    'by_reason_category', COALESCE(v_by_category, '[]'::jsonb),
    'by_chapter', COALESCE(v_by_chapter, '[]'::jsonb),
    'by_cycle', COALESCE(v_by_cycle, '[]'::jsonb),
    'recent_90d', COALESCE(v_recent, '[]'::jsonb),
    'generated_at', now()
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.list_offboarding_records(p_reason_category text DEFAULT NULL::text, p_since timestamp with time zone DEFAULT NULL::timestamp with time zone, p_until timestamp with time zone DEFAULT NULL::timestamp with time zone, p_limit integer DEFAULT 50)
 RETURNS TABLE(record_id uuid, member_id uuid, member_name text, member_chapter text, member_status text, offboarded_at timestamp with time zone, offboarded_by uuid, reason_category_code text, reason_category_label_pt text, has_full_interview boolean, return_interest boolean, tribe_id_at_offboard integer, cycle_code_at_offboard text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: not authenticated';
  END IF;

  IF NOT public.can_by_member(v_caller_id, 'manage_member') THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_member action';
  END IF;

  RETURN QUERY
  SELECT
    r.id AS record_id,
    r.member_id,
    m.name AS member_name,
    m.chapter AS member_chapter,
    m.member_status,
    r.offboarded_at,
    r.offboarded_by,
    r.reason_category_code,
    c.label_pt AS reason_category_label_pt,
    (r.exit_interview_full_text IS NOT NULL) AS has_full_interview,
    r.return_interest,
    r.tribe_id_at_offboard,
    r.cycle_code_at_offboard
  FROM public.member_offboarding_records r
  JOIN public.members m ON m.id = r.member_id
  LEFT JOIN public.offboard_reason_categories c ON c.code = r.reason_category_code
  WHERE NOT public._membro_sintetico(m.id)
    AND (p_reason_category IS NULL OR r.reason_category_code = p_reason_category)
    AND (p_since IS NULL OR r.offboarded_at >= p_since)
    AND (p_until IS NULL OR r.offboarded_at <= p_until)
  ORDER BY r.offboarded_at DESC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 500));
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
      'by_role', (SELECT jsonb_object_agg(role, cnt) FROM (SELECT operational_role AS role, count(*) AS cnt FROM public.members WHERE chapter = v_chapter AND member_status = 'active' GROUP BY operational_role) r),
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

NOTIFY pgrst, 'reload schema';
