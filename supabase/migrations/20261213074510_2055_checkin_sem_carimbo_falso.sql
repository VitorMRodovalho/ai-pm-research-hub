-- #2055 parte 2: attendance.checked_in_at deixa de inventar carimbo de check-in.
--
-- O defeito: a coluna tem DEFAULT now(), e quem insere em attendance sem nomear checked_in_at
-- recebe da coluna um horario de check-in que nao aconteceu. Corpo VIVO lido em 13/12/2026
-- (pg_proc): bulk_mark_excused, mark_member_excused, mark_member_present,
-- register_attendance_batch e o ramo de falta de admin_bulk_mark_attendance inserem sem nomear a
-- coluna. As cinco passam a gravar NULL explicito. O unico caminho que carimba e o check-in
-- proprio (register_own_presence), que nao muda aqui.
--
-- Corpos de partida: md5(prosrc vivo) == md5(captura mais nova no repo) nas seis funcoes, medido
-- em 13/12/2026 (UTC). Cada bloco abaixo e a captura com SO as trocas de INSERT/leitura citadas;
-- cabecalho (SECURITY DEFINER, search_path, defaults) igual ao vivo. CREATE OR REPLACE preserva os
-- grants vivos, entao nenhum GRANT/REVOKE e emitido.
--
-- Leitor que quebraria com NULL: detect_inactive_members le MAX(checked_in_at) de presenca
-- (present = true) como "ultima presenca". Presenca lancada por lider (mark_member_present,
-- register_attendance_batch) passa a ter checked_in_at NULL, e sem ajuste viraria "sem presenca"
-- no alerta de inatividade. Passa a ler COALESCE(checked_in_at, created_at), que devolve para essas
-- linhas exatamente o instante que o DEFAULT gravava: comportamento do alerta inalterado.
--
-- Backfill (idempotente: so toca linha com checked_in_at preenchido, e zera a coluna):
--   present = false
--   AND checked_in_at IS NOT NULL
--   AND |checked_in_at - created_at| < 2 s          (carimbo nasceu com a linha, ou seja, do DEFAULT)
--   AND nenhum credito de presenca no ledger para o par (indicio de que a linha ja foi presenca,
--       e entao o carimbo pode ter sido check-in real)
-- O check-in proprio sempre grava present = true, entao linha que nasceu ausente/justificada nao
-- tem check-in real. Medido em 2026-12-13 04:07:09 UTC (read-only): 287 linhas (161 justificadas,
-- 126 faltas simples; 63 membros, 130 eventos). Ficam de fora: 2 linhas com carimbo diferente do
-- created_at (check-in real sobre linha existente, o defeito da parte 1) e 3 com credito no ledger.
-- Presenca (present = true) NAO e corrigida: nao ha discriminador confiavel entre check-in proprio
-- e lancamento de lider (registered_by/marked_by nao separam; mark_member_present nao grava
-- nenhum dos dois). RE-MEDIR antes de aplicar.
--
-- Por ultimo, DROP DEFAULT: depois disso, INSERT novo que esquecer a coluna grava NULL em vez de
-- inventar um horario.

-- bulk_mark_excused (base: 20260696000000_p189_bulk_mark_excused_v4_data_filter.sql)
CREATE OR REPLACE FUNCTION public.bulk_mark_excused(
  p_member_id uuid,
  p_date_from date,
  p_date_to date,
  p_reason text DEFAULT NULL::text,
  p_override_existing boolean DEFAULT false
) RETURNS json
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_caller_person_id uuid;
  v_member_person_id uuid;
  v_caller_has_org_scope boolean;
  v_count int := 0;
  v_skipped int := 0;
BEGIN
  -- Resolve caller (members table — attendance.member_id FK still members)
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;

  -- Caller's V4 person_id for engagement lookups
  SELECT person_id INTO v_caller_person_id FROM public.members WHERE id = v_caller_id;

  -- Top gate (already V4 in p178/p179): caller must have manage_event somewhere
  IF NOT public.can_by_member(v_caller_id, 'manage_event') THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_event permission';
  END IF;

  -- Resolve target's V4 person_id (for engagement-based data filtering)
  SELECT person_id INTO v_member_person_id FROM public.members WHERE id = p_member_id;
  IF v_member_person_id IS NULL THEN RAISE EXCEPTION 'Member not found'; END IF;

  -- V4 scope check (preserves V3 hard-fail semantics):
  -- If caller has org-scope manage_event, unrestricted. Otherwise, caller is
  -- initiative-scoped only and must share at least one active initiative with target.
  SELECT EXISTS (
    SELECT 1 FROM public.auth_engagements ae
    JOIN public.engagement_kind_permissions ekp
      ON ekp.kind = ae.kind AND ekp.role = ae.role AND ekp.action = 'manage_event'
    WHERE ae.person_id = v_caller_person_id
      AND ae.is_authoritative
      AND ekp.scope IN ('organization', 'global')
  ) INTO v_caller_has_org_scope;

  IF NOT v_caller_has_org_scope THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.auth_engagements ae_c
      JOIN public.engagement_kind_permissions ekp
        ON ekp.kind = ae_c.kind AND ekp.role = ae_c.role AND ekp.action = 'manage_event'
      JOIN public.engagements eg_t ON eg_t.initiative_id = ae_c.initiative_id
      WHERE ae_c.person_id = v_caller_person_id
        AND ae_c.is_authoritative
        AND ekp.scope = 'initiative'
        AND eg_t.person_id = v_member_person_id
        AND eg_t.status = 'active'
        AND eg_t.revoked_at IS NULL
    ) THEN
      RAISE EXCEPTION 'Unauthorized: caller can only manage members of own initiative';
    END IF;
  END IF;

  -- Diagnostic count: how many events match criteria but already have non-excused attendance
  -- (would be skipped unless override=true). When p_override_existing=true,
  -- v_skipped stays at 0 (initialized at decl) — semantically "N/A in override
  -- mode" because override forces upsert of ALL matching events without skipping.
  -- Callers that display events_skipped should interpret 0 in override mode
  -- as informational-only, not as "nothing was skipped".
  IF NOT p_override_existing THEN
    SELECT COUNT(*) INTO v_skipped
    FROM public.events e
    WHERE e.date >= p_date_from AND e.date <= p_date_to
      AND e.type IN ('geral', 'tribo', 'lideranca', 'kickoff', 'comms')
      AND (
        -- All-org events apply to everyone
        e.type IN ('geral', 'kickoff')
        -- Tribo events: only if target has active engagement on the event's initiative (V4 source)
        OR (e.type = 'tribo' AND EXISTS (
          SELECT 1 FROM public.engagements eg
          WHERE eg.person_id = v_member_person_id
            AND eg.initiative_id = e.initiative_id
            AND eg.status = 'active'
            AND eg.revoked_at IS NULL
        ))
        -- Lideranca events: only if target has any leader-tier engagement (V4 catalog-driven)
        OR (e.type = 'lideranca' AND public.can_by_member(p_member_id, 'manage_event'))
      )
      AND EXISTS (SELECT 1 FROM attendance a WHERE a.event_id = e.id AND a.member_id = p_member_id AND a.excused = false);
  END IF;

  -- Apply: insert excused attendance for all qualifying events
  INSERT INTO public.attendance (event_id, member_id, present, excused, excuse_reason, checked_in_at)
  SELECT e.id, p_member_id, false, true, p_reason, NULL
  FROM public.events e
  WHERE e.date >= p_date_from AND e.date <= p_date_to
    AND e.type IN ('geral', 'tribo', 'lideranca', 'kickoff', 'comms')
    AND (
      e.type IN ('geral', 'kickoff')
      OR (e.type = 'tribo' AND EXISTS (
        SELECT 1 FROM public.engagements eg
        WHERE eg.person_id = v_member_person_id
          AND eg.initiative_id = e.initiative_id
          AND eg.status = 'active'
          AND eg.revoked_at IS NULL
      ))
      OR (e.type = 'lideranca' AND public.can_by_member(p_member_id, 'manage_event'))
    )
    AND (
      p_override_existing
      OR NOT EXISTS (SELECT 1 FROM attendance a WHERE a.event_id = e.id AND a.member_id = p_member_id AND a.excused = false)
    )
  ON CONFLICT (event_id, member_id) DO UPDATE SET
    present = false,
    excused = true,
    excuse_reason = p_reason,
    updated_at = now();

  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN json_build_object(
    'success', true,
    'events_marked', v_count,
    'events_skipped', v_skipped,
    'date_from', p_date_from,
    'date_to', p_date_to,
    'override_used', p_override_existing
  );
END;
$function$;

-- mark_member_excused (base: 20260805000444_1383_p0a_event_manage_resource_scope.sql)
CREATE OR REPLACE FUNCTION public.mark_member_excused(p_event_id uuid, p_member_id uuid, p_excused boolean DEFAULT true, p_reason text DEFAULT NULL::text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller_id uuid;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;

  -- #1383: scope manage_event to this event's initiative (was resourceless).
  IF NOT public._manage_event_scope_ok(v_caller_id, p_event_id) THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_event permission for this event';
  END IF;

  IF p_excused THEN
    INSERT INTO public.attendance (event_id, member_id, present, excused, excuse_reason, checked_in_at)
    VALUES (p_event_id, p_member_id, false, true, p_reason, NULL)
    ON CONFLICT (event_id, member_id) DO UPDATE SET
      present = false,
      excused = true,
      excuse_reason = p_reason,
      updated_at = now();
  ELSE
    UPDATE public.attendance SET excused = false, excuse_reason = NULL, updated_at = now()
    WHERE event_id = p_event_id AND member_id = p_member_id;
  END IF;

  RETURN json_build_object('success', true, 'excused', p_excused);
END;
$function$;

-- mark_member_present (base: 20261113025324_3052_autoatendimento_so_a_capacidade_escopada_escapa.sql)
CREATE OR REPLACE FUNCTION public.mark_member_present(p_event_id uuid, p_member_id uuid, p_present boolean)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller_id uuid;
  v_gate      json;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;

  IF v_caller_id = p_member_id THEN
    -- #3052: autoatendimento de presenca segue a regra do check-in proprio. So a capacidade
    -- escopada escapa dela: o Path Y de _can_manage_event (pesquisador na propria tribo) nao.
    IF p_present AND NOT public._manage_event_scope_ok(v_caller_id, p_event_id) THEN
      v_gate := public.register_own_presence(p_event_id);
      IF NOT COALESCE((v_gate ->> 'success')::boolean, false) THEN
        RETURN v_gate;
      END IF;
    END IF;
  ELSIF NOT public._can_manage_event(p_event_id) THEN
    RAISE EXCEPTION 'Unauthorized: can only mark own presence or requires manage_event permission for this event';
  END IF;

  IF p_present THEN
    INSERT INTO public.attendance (event_id, member_id, present, excused, checked_in_at)
    VALUES (p_event_id, p_member_id, true, false, NULL)
    ON CONFLICT (event_id, member_id) DO UPDATE SET
      present = true, excused = false, updated_at = now();
  ELSE
    -- #1660 (2026-08-09): p_present=false volta a GRAVAR a falta simples (era DELETE desde o
    -- p199-c). Desfazer o registro continua existindo, com nome proprio:
    -- clear_member_attendance(). A justificativa e limpada junto porque o front so chega aqui
    -- vindo de 'excused' depois de confirmar com o usuario que o motivo sera removido.
    INSERT INTO public.attendance (event_id, member_id, present, excused, excuse_reason, checked_in_at)
    VALUES (p_event_id, p_member_id, false, false, NULL, NULL)
    ON CONFLICT (event_id, member_id) DO UPDATE SET
      present = false, excused = false, excuse_reason = NULL, updated_at = now();
  END IF;

  RETURN json_build_object('success', true);
END;
$function$;

-- register_attendance_batch (base: 20260805000444_1383_p0a_event_manage_resource_scope.sql)
CREATE OR REPLACE FUNCTION public.register_attendance_batch(p_event_id uuid, p_member_ids uuid[], p_registered_by uuid DEFAULT NULL::uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller_id uuid;
  inserted integer;
BEGIN
  SELECT m.id INTO v_caller_id
  FROM public.members m WHERE m.auth_id = auth.uid();

  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  -- #1383: scope manage_event to this event's initiative (was resourceless).
  IF NOT public._manage_event_scope_ok(v_caller_id, p_event_id) THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_event for this event';
  END IF;

  INSERT INTO public.attendance (event_id, member_id, present, registered_by, checked_in_at)
  SELECT p_event_id, unnest(p_member_ids), true, v_caller_id, NULL
  ON CONFLICT (event_id, member_id)
  DO UPDATE SET present = true, registered_by = v_caller_id, updated_at = now();
  GET DIAGNOSTICS inserted = ROW_COUNT;
  RETURN inserted;
END;
$function$;

-- admin_bulk_mark_attendance (base: 20260809162030_1660_falta_simples_volta_a_ser_gravavel.sql)
CREATE OR REPLACE FUNCTION public.admin_bulk_mark_attendance(p_event_id uuid, p_member_ids uuid[], p_present boolean)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_count int := 0;
  v_mid uuid;
BEGIN
  SELECT m.id INTO v_caller_id FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('success', false, 'error', 'not_authenticated');
  END IF;

  -- V4: delegate to _can_manage_event (covers org admin + tribe-scoped leader)
  IF NOT public._can_manage_event(p_event_id) THEN
    RETURN json_build_object('success', false, 'error', 'permission_denied');
  END IF;

  IF p_present THEN
    FOREACH v_mid IN ARRAY p_member_ids LOOP
      INSERT INTO public.attendance (event_id, member_id, present, excused, checked_in_at, marked_by)
      VALUES (p_event_id, v_mid, true, false, now(), v_caller_id)
      ON CONFLICT (event_id, member_id)
      DO UPDATE SET present = true, excused = false, checked_in_at = now(), marked_by = v_caller_id;
      v_count := v_count + 1;
    END LOOP;
  ELSE
    -- #1660: era DELETE em lote. Grava a falta, como o ato por membro.
    FOREACH v_mid IN ARRAY p_member_ids LOOP
      INSERT INTO public.attendance (event_id, member_id, present, excused, excuse_reason, marked_by, checked_in_at)
      VALUES (p_event_id, v_mid, false, false, NULL, v_caller_id, NULL)
      ON CONFLICT (event_id, member_id)
      DO UPDATE SET present = false, excused = false, excuse_reason = NULL, marked_by = v_caller_id;
      v_count := v_count + 1;
    END LOOP;
  END IF;

  RETURN json_build_object('success', true, 'marked', v_count);
END;
$function$;

-- detect_inactive_members (base: 20260805000473_1170_dedup_arm9_inactivity_alert_weekly.sql)
CREATE OR REPLACE FUNCTION public.detect_inactive_members(p_dry_run boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_threshold int;
  v_candidates jsonb := '[]'::jsonb;
  v_count int := 0;
  v_notified int := 0;
  v_cron_context boolean;
BEGIN
  -- #684: role-GUC discriminator (current_user is always the SECDEF owner under SECDEF).
  v_cron_context := NOT public._request_is_rest_caller();

  IF NOT v_cron_context AND auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;

  IF NOT v_cron_context THEN
    PERFORM 1 FROM public.members
    WHERE auth_id = auth.uid()
      AND public.can_by_member(id, 'manage_member');
    IF NOT FOUND THEN RAISE EXCEPTION 'Unauthorized: requires manage_member'; END IF;
  END IF;

  SELECT COALESCE((value::text)::int, 180) INTO v_threshold
  FROM public.site_config WHERE key = 'inactivity_threshold_days';
  v_threshold := COALESCE(v_threshold, 180);

  WITH inactive AS (
    SELECT
      m.id AS member_id,
      m.name,
      m.email,
      m.tribe_id,
      m.chapter,
      m.created_at AS member_created_at,
      (SELECT MAX(COALESCE(a.checked_in_at, a.created_at)) FROM public.attendance a
        WHERE a.member_id = m.id AND a.present = true) AS last_attendance_at,
      m.updated_at AS last_member_update_at
    FROM public.members m
    WHERE m.member_status = 'active'
      AND m.is_active = true
      AND m.anonymized_at IS NULL
      AND m.name <> 'VP Desenvolvimento Profissional (PMI-GO)'
      -- Exclude very recent joins (need at least threshold days history)
      AND m.created_at < (now() - make_interval(days => v_threshold))
      -- Either no attendance ever, OR last attendance older than threshold
      AND NOT EXISTS (
        SELECT 1 FROM public.attendance a
        WHERE a.member_id = m.id AND a.present = true
          AND COALESCE(a.checked_in_at, a.created_at) > (now() - make_interval(days => v_threshold))
      )
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'member_id', member_id,
    'name', name,
    'chapter', chapter,
    'tribe_id', tribe_id,
    'last_attendance_at', last_attendance_at,
    'days_since_last_attendance',
      CASE WHEN last_attendance_at IS NULL
        THEN EXTRACT(DAY FROM now() - member_created_at)::int
        ELSE EXTRACT(DAY FROM now() - last_attendance_at)::int
      END
  )), '[]'::jsonb), COALESCE(COUNT(*), 0)
  INTO v_candidates, v_count
  FROM inactive;

  -- p179 ADR-0011 V4: notify admins via manage_platform capability
  -- (replaces operational_role IN ('manager','deputy_manager')).
  IF NOT p_dry_run AND v_count > 0 THEN
    INSERT INTO public.notifications (recipient_id, type, title, body, link, source_type, source_id)
    SELECT mgr.id,
           'arm9_inactivity_alert',
           v_count || ' membro(s) sem atividade há mais de ' || v_threshold || ' dias',
           'Considerar transição para status inactive. Lista disponível em /admin/members?filter=inactive_candidates',
           '/admin/members?filter=inactive_candidates',
           'arm9_inactivity_detection',
           NULL
    FROM public.members mgr
    WHERE mgr.is_active = true
      AND can_by_member(mgr.id, 'manage_platform')
      -- #1170: collapse to the weekly cadence. Suppress if this recipient already
      -- received an arm9 alert in the last 6 days, so a runaway caller cannot spam
      -- the in-app inbox (was 5-57 alerts/day/admin). 6 (not 7) days keeps the weekly
      -- Monday cron alert from clipping itself at the exact 7-day boundary.
      AND NOT EXISTS (
        SELECT 1 FROM public.notifications n
        WHERE n.recipient_id = mgr.id
          AND n.type = 'arm9_inactivity_alert'
          AND n.created_at > (now() - interval '6 days')
      );
    GET DIAGNOSTICS v_notified = ROW_COUNT;

    -- p180 fix: target_type='system_event' explicit. p179 passed NULL which
    -- overrides column DEFAULT 'member' and triggers NOT NULL violation.
    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
    VALUES (
      NULL, 'arm9.inactivity_detection_run', 'system_event', NULL,
      jsonb_build_object('threshold_days', v_threshold, 'candidates_count', v_count, 'managers_notified', v_notified),
      jsonb_build_object('dry_run', false, 'source', 'cron_or_manual')
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'threshold_days', v_threshold,
    'candidates_count', v_count,
    'candidates', v_candidates,
    'managers_notified', v_notified,
    'dry_run', p_dry_run
  );
END $function$;

-- Backfill dos carimbos fabricados (ver predicado no cabecalho).
UPDATE public.attendance a
   SET checked_in_at = NULL
 WHERE a.present = false
   AND a.checked_in_at IS NOT NULL
   AND abs(extract(epoch FROM (a.checked_in_at - a.created_at))) < 2
   AND NOT EXISTS (
     SELECT 1 FROM public.gamification_points gp
      WHERE gp.member_id = a.member_id
        AND gp.category = 'attendance'
        AND gp.ref_id IN (a.id, a.event_id)
   );

ALTER TABLE public.attendance ALTER COLUMN checked_in_at DROP DEFAULT;

NOTIFY pgrst, 'reload schema';
