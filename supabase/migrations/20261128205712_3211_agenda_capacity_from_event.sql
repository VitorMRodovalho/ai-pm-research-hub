-- #3211: a capacidade da Agenda Viva era 90 min fixos ("the event is 90 min") em três funções. A
-- Reunião Geral de 03/12/2026 tem 120 min no cadastro, e a agenda dizia "esgotada" com 30 min livres.
-- Agora a capacidade é a duração do próprio evento (events.duration_minutes), por um helper único;
-- sem duração cadastrada, vale 90, o padrão anterior. A mudança só ABRE espaço: todos os eventos com
-- agenda têm duração >= 90 (medido em 28/11/2026), então nenhuma reserva existente passa do limite.
CREATE OR REPLACE FUNCTION public._agenda_capacity_min(p_event_id uuid)
 RETURNS integer
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT COALESCE((SELECT NULLIF(e.duration_minutes, 0) FROM public.events e WHERE e.id = p_event_id), 90);
$function$;
REVOKE ALL ON FUNCTION public._agenda_capacity_min(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.reserve_agenda_block(p_event_id uuid, p_format_slug text, p_title text, p_duration_min integer, p_guest_name text DEFAULT NULL::text, p_material_url text DEFAULT NULL::text, p_external_guest boolean DEFAULT false, p_guest_email text DEFAULT NULL::text, p_guest_language text DEFAULT NULL::text, p_copresenter_ids uuid[] DEFAULT NULL::uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller   uuid;
  v_event    record;
  v_rn       int;
  v_used     int;
  v_cap      int;
  v_existing record;
  v_block_id uuid;
  v_sort     int;
  v_external boolean := COALESCE(p_external_guest, false);
  v_email    text := NULLIF(lower(btrim(COALESCE(p_guest_email, ''))), '');
  v_person   uuid;
  v_lang     text := public.normalize_platform_language(p_guest_language);
  v_problem  text;
BEGIN
  -- Caller resolves from the session; reservations are always self-scoped.
  SELECT id INTO v_caller FROM public.members WHERE auth_id = auth.uid();
  IF v_caller IS NULL THEN
    RETURN jsonb_build_object('error', 'not_authenticated');
  END IF;
  IF NOT public.can_by_member(v_caller, 'reserve_agenda_block') THEN
    RETURN jsonb_build_object('error', 'access_denied', 'required', 'reserve_agenda_block');
  END IF;

  IF p_title IS NULL OR btrim(p_title) = '' THEN
    RETURN jsonb_build_object('error', 'title_required');
  END IF;
  IF p_duration_min IS NULL OR p_duration_min <= 0 OR p_duration_min % 5 <> 0 THEN
    RETURN jsonb_build_object('error', 'invalid_duration', 'detail', 'must be a positive multiple of 5');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.agenda_block_formats WHERE slug = p_format_slug AND active) THEN
    RETURN jsonb_build_object('error', 'invalid_format', 'received', p_format_slug);
  END IF;
  -- #2593: convidado externo precisa de nome e e-mail, senão a plataforma não consegue avisá-lo nem convidá-lo
  IF v_external THEN
    IF p_guest_name IS NULL OR btrim(p_guest_name) = '' THEN
      RETURN jsonb_build_object('error', 'guest_name_required');
    END IF;
    IF v_email IS NULL THEN
      RETURN jsonb_build_object('error', 'guest_email_required');
    END IF;
    IF length(v_email) > 254 OR v_email !~ '^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$' THEN
      RETURN jsonb_build_object('error', 'invalid_guest_email');
    END IF;
  END IF;
  -- #2593 fatia 6: guest_name é só do convidado externo; membro que apresenta junto entra como coapresentador
  IF NOT v_external AND NULLIF(btrim(COALESCE(p_guest_name, '')), '') IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'guest_name_requires_external');
  END IF;
  v_problem := public._agenda_copresenter_ids_problem(p_copresenter_ids, v_caller);
  IF v_problem IS NOT NULL THEN
    RETURN jsonb_build_object('error', v_problem);
  END IF;

  -- Lock the event row: serializes concurrent reservations for the capacity check.
  SELECT e.id, e.type, e.status, e.time_start,
         (e.date + COALESCE(e.time_start,'00:00'::time)) AT TIME ZONE COALESCE(e.timezone,'America/Sao_Paulo') AS start_at
    INTO v_event
    FROM public.events e
    WHERE e.id = p_event_id
    FOR UPDATE;
  IF v_event.id IS NULL OR v_event.type <> 'geral' OR v_event.status IS NOT DISTINCT FROM 'cancelled' THEN
    RETURN jsonb_build_object('error', 'event_not_reservable');
  END IF;
  -- Fail-close on unconfigured start time (the COALESCE-to-midnight fallback would silently
  -- close the window at 00:00 local on the event day); a geral event must have time_start set.
  IF v_event.time_start IS NULL THEN
    RETURN jsonb_build_object('error', 'event_not_reservable', 'detail', 'event time_start not configured');
  END IF;

  -- Must be one of the next 2 upcoming `geral` meetings (this also enforces now < start).
  SELECT rn INTO v_rn FROM (
    SELECT e.id,
           row_number() OVER (
             ORDER BY (e.date + COALESCE(e.time_start,'00:00'::time)) AT TIME ZONE COALESCE(e.timezone,'America/Sao_Paulo')
           ) AS rn
    FROM public.events e
    WHERE e.type = 'geral'
      AND e.status IS DISTINCT FROM 'cancelled'
      AND (e.date + COALESCE(e.time_start,'00:00'::time)) AT TIME ZONE COALESCE(e.timezone,'America/Sao_Paulo') > now()
  ) up WHERE up.id = p_event_id;
  IF v_rn IS NULL OR v_rn > 2 THEN
    RETURN jsonb_build_object('error', 'reservation_window_closed', 'detail', 'event is not among the next 2 open Reuniões Gerais');
  END IF;

  -- Capacity: reserved+confirmed must fit the event's own duration (#3211; it was a fixed constant).
  v_cap := public._agenda_capacity_min(p_event_id);
  SELECT COALESCE(SUM(duration_min), 0) INTO v_used
    FROM public.event_agenda_blocks
    WHERE event_id = p_event_id AND status IN ('reserved','confirmed');
  IF v_used + p_duration_min > v_cap THEN
    RETURN jsonb_build_object('error', 'capacity_exceeded', 'used_min', v_used, 'requested_min', p_duration_min, 'cap_min', v_cap);
  END IF;

  -- One block per person per event. A prior cancelled row is reused (UNIQUE is unconditional).
  SELECT id, status INTO v_existing
    FROM public.event_agenda_blocks
    WHERE event_id = p_event_id AND owner_member_id = v_caller;
  -- Only a 'cancelled' row is reactivatable; reserved/confirmed/no_show all block a re-reserve.
  IF v_existing.id IS NOT NULL AND v_existing.status IN ('reserved','confirmed','no_show') THEN
    RETURN jsonb_build_object('error', 'already_reserved', 'block_id', v_existing.id, 'status', v_existing.status);
  END IF;

  SELECT COALESCE(MAX(sort_order), 0) + 1 INTO v_sort
    FROM public.event_agenda_blocks WHERE event_id = p_event_id;

  IF v_existing.id IS NOT NULL THEN
    -- Reactivate the cancelled row.
    UPDATE public.event_agenda_blocks
       SET format_slug = p_format_slug, title = p_title, duration_min = p_duration_min,
           guest_name = CASE WHEN v_external THEN p_guest_name END, material_url = p_material_url, external_guest = v_external,
           status = 'reserved', reserved_at = now(), confirmed_at = NULL,
           cancelled_by = NULL, cancelled_reason = NULL, sort_order = v_sort, created_by = v_caller
     WHERE id = v_existing.id
     RETURNING id INTO v_block_id;
  ELSE
    INSERT INTO public.event_agenda_blocks (
      event_id, owner_member_id, format_slug, title, duration_min,
      guest_name, material_url, external_guest, sort_order, status, created_by
    ) VALUES (
      p_event_id, v_caller, p_format_slug, p_title, p_duration_min,
      CASE WHEN v_external THEN p_guest_name END, p_material_url, v_external, v_sort, 'reserved', v_caller
    ) RETURNING id INTO v_block_id;
  END IF;

  -- #2593: a pessoa do convidado vem do caminho único de pessoa externa, com vínculo até evento + 1 ano.
  -- Linha reativada pode ter vínculo antigo: sai antes, e só o convidado de agora fica ligado ao bloco.
  PERFORM public._agenda_guest_detach(v_block_id);
  IF v_external THEN
    v_person := public._agenda_guest_attach(v_block_id, p_guest_name, v_email);
  END IF;
  UPDATE public.event_agenda_blocks SET guest_person_id = v_person, guest_notified_at = NULL, guest_language = v_lang
   WHERE id = v_block_id;

  -- #2593 fatia 6: a linha reativada traz os coapresentadores de antes; ficam só os de agora
  DELETE FROM public.event_agenda_block_copresenters WHERE block_id = v_block_id;
  INSERT INTO public.event_agenda_block_copresenters (block_id, member_id, added_by)
  SELECT DISTINCT v_block_id, x, v_caller FROM unnest(COALESCE(p_copresenter_ids, '{}'::uuid[])) AS x;

  RETURN jsonb_build_object(
    'success', true, 'block_id', v_block_id, 'event_id', p_event_id,
    'status', 'reserved', 'duration_min', p_duration_min,
    'capacity_used_min', v_used + p_duration_min, 'capacity_remaining_min', v_cap - (v_used + p_duration_min)
  );
END
$function$;

CREATE OR REPLACE FUNCTION public.update_agenda_block(p_block_id uuid, p_title text DEFAULT NULL::text, p_format_slug text DEFAULT NULL::text, p_duration_min integer DEFAULT NULL::integer, p_guest_name text DEFAULT NULL::text, p_material_url text DEFAULT NULL::text, p_external_guest boolean DEFAULT NULL::boolean, p_guest_email text DEFAULT NULL::text, p_guest_language text DEFAULT NULL::text, p_clear_guest boolean DEFAULT false, p_clear_material boolean DEFAULT false, p_copresenter_ids uuid[] DEFAULT NULL::uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller   uuid;
  v_is_admin boolean;
  v_block    record;
  v_start    timestamptz;
  v_used     int;
  v_cap      int;
  v_new_dur  int;
  v_external boolean;
  v_name     text;
  v_cur_email text;
  v_email    text;
  v_person   uuid;
  v_problem  text;
BEGIN
  SELECT id INTO v_caller FROM public.members WHERE auth_id = auth.uid();
  IF v_caller IS NULL THEN RETURN jsonb_build_object('error', 'not_authenticated'); END IF;
  v_is_admin := public.can_by_member(v_caller, 'manage_event');

  SELECT b.*, (e.date + COALESCE(e.time_start,'00:00'::time)) AT TIME ZONE COALESCE(e.timezone,'America/Sao_Paulo') AS start_at
    INTO v_block
    FROM public.event_agenda_blocks b JOIN public.events e ON e.id = b.event_id
    WHERE b.id = p_block_id
    FOR UPDATE OF b;
  IF v_block.id IS NULL THEN RETURN jsonb_build_object('error', 'block_not_found'); END IF;

  IF NOT v_is_admin THEN
    IF v_block.owner_member_id <> v_caller THEN RETURN jsonb_build_object('error', 'access_denied'); END IF;
    IF now() >= v_block.start_at THEN RETURN jsonb_build_object('error', 'edit_window_closed'); END IF;
  END IF;
  IF v_block.status NOT IN ('reserved','confirmed') THEN
    RETURN jsonb_build_object('error', 'block_not_editable', 'status', v_block.status);
  END IF;

  v_new_dur := COALESCE(p_duration_min, v_block.duration_min);
  IF v_new_dur <= 0 OR v_new_dur % 5 <> 0 THEN
    RETURN jsonb_build_object('error', 'invalid_duration', 'detail', 'must be a positive multiple of 5');
  END IF;
  IF p_format_slug IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.agenda_block_formats WHERE slug = p_format_slug AND active) THEN
    RETURN jsonb_build_object('error', 'invalid_format', 'received', p_format_slug);
  END IF;

  -- Re-check capacity when duration grows (exclude this block's current contribution).
  IF v_new_dur <> v_block.duration_min THEN
    -- Acquire the event-row lock first, the same lock reserve_agenda_block holds, so the
    -- capacity SUM cannot race a concurrent reservation on the same event.
    PERFORM 1 FROM public.events WHERE id = v_block.event_id FOR UPDATE;
    SELECT COALESCE(SUM(duration_min), 0) INTO v_used
      FROM public.event_agenda_blocks
      WHERE event_id = v_block.event_id AND status IN ('reserved','confirmed') AND id <> p_block_id;
    v_cap := public._agenda_capacity_min(v_block.event_id);
    IF v_used + v_new_dur > v_cap THEN
      RETURN jsonb_build_object('error', 'capacity_exceeded', 'used_min', v_used, 'requested_min', v_new_dur, 'cap_min', v_cap);
    END IF;
  END IF;

  -- #2593: remover convidado ou material é explícito (p_clear_*); sem a marca, campo nulo mantém o atual
  v_external := CASE WHEN COALESCE(p_clear_guest, false) THEN false
                     ELSE COALESCE(p_external_guest, v_block.external_guest) END;
  v_name := CASE WHEN COALESCE(p_clear_guest, false) THEN NULL
                 ELSE COALESCE(NULLIF(btrim(p_guest_name), ''), v_block.guest_name) END;
  -- #2593 fatia 6: guest_name é só do convidado externo; bloco que deixa de ter externo perde o nome junto
  IF NOT v_external AND NULLIF(btrim(COALESCE(p_guest_name, '')), '') IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'guest_name_requires_external');
  END IF;
  IF NOT v_external THEN
    v_name := NULL;
  END IF;
  v_problem := public._agenda_copresenter_ids_problem(p_copresenter_ids, v_block.owner_member_id);
  IF v_problem IS NOT NULL THEN
    RETURN jsonb_build_object('error', v_problem);
  END IF;
  -- o e-mail atual é o que foi digitado (no vínculo do bloco), nunca o principal da pessoa
  SELECT l.contact_email INTO v_cur_email FROM public.person_external_links l
  WHERE l.purpose = 'agenda_guest' AND l.source_id = p_block_id
  ORDER BY l.updated_at DESC LIMIT 1;
  v_email := COALESCE(NULLIF(lower(btrim(COALESCE(p_guest_email, ''))), ''), v_cur_email);
  IF v_external THEN
    IF v_name IS NULL OR btrim(v_name) = '' THEN
      RETURN jsonb_build_object('error', 'guest_name_required');
    END IF;
    IF v_email IS NULL THEN
      RETURN jsonb_build_object('error', 'guest_email_required');
    END IF;
    IF length(v_email) > 254 OR v_email !~ '^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$' THEN
      RETURN jsonb_build_object('error', 'invalid_guest_email');
    END IF;
  END IF;

  UPDATE public.event_agenda_blocks
     SET title          = COALESCE(p_title, title),
         format_slug    = COALESCE(p_format_slug, format_slug),
         duration_min   = v_new_dur,
         guest_name     = v_name,
         material_url   = CASE WHEN COALESCE(p_clear_material, false) THEN NULL
                               ELSE COALESCE(p_material_url, material_url) END,
         external_guest = v_external,
         guest_language = CASE WHEN p_guest_language IS NULL THEN guest_language
                               ELSE public.normalize_platform_language(p_guest_language) END,
         -- convidado diferente (nome, e-mail, ou deixou de ser externo) ainda não foi avisado
         guest_notified_at = CASE WHEN v_external AND v_name IS NOT DISTINCT FROM v_block.guest_name
                                       AND v_email IS NOT DISTINCT FROM v_cur_email
                                  THEN guest_notified_at ELSE NULL END
   WHERE id = p_block_id;

  -- a pessoa só troca quando o convidado troca (e-mail novo, ou passou a ser externo); deixar de ser externo
  -- ou remover o convidado apaga o vínculo do bloco, e a varredura leva a pessoa se não houver outro laço
  IF v_external THEN
    IF v_block.guest_person_id IS NULL OR v_email IS DISTINCT FROM v_cur_email THEN
      PERFORM public._agenda_guest_detach(p_block_id);
      v_person := public._agenda_guest_attach(p_block_id, v_name, v_email);
      UPDATE public.event_agenda_blocks SET guest_person_id = v_person WHERE id = p_block_id;
    END IF;
  ELSIF v_block.guest_person_id IS NOT NULL THEN
    PERFORM public._agenda_guest_detach(p_block_id);
    UPDATE public.event_agenda_blocks SET guest_person_id = NULL WHERE id = p_block_id;
  END IF;

  -- #2593 fatia 6: lista de coapresentadores informada substitui a atual (vazia remove todos; nula mantém).
  -- No bloco já confirmado, quem sai recebe o estorno do crédito e quem entra é creditado se estava presente.
  IF p_copresenter_ids IS NOT NULL THEN
    PERFORM public._reverse_agenda_block_member_xp(p_block_id, c.member_id, v_caller, 'removido do bloco')
       FROM public.event_agenda_block_copresenters c
      WHERE c.block_id = p_block_id AND NOT (c.member_id = ANY (p_copresenter_ids))
        AND v_block.status = 'confirmed';
    DELETE FROM public.event_agenda_block_copresenters c
     WHERE c.block_id = p_block_id AND NOT (c.member_id = ANY (p_copresenter_ids));
    INSERT INTO public.event_agenda_block_copresenters (block_id, member_id, added_by)
    SELECT DISTINCT p_block_id, x, v_caller FROM unnest(p_copresenter_ids) AS x
    ON CONFLICT (block_id, member_id) DO NOTHING;
    IF v_block.status = 'confirmed' THEN
      PERFORM public._grant_agenda_block_copresenters_xp(p_block_id);
    END IF;
  END IF;

  RETURN jsonb_build_object('success', true, 'block_id', p_block_id);
END
$function$;

CREATE OR REPLACE FUNCTION public.get_geral_agenda_viva(p_limit_events integer DEFAULT 2, p_member_id uuid DEFAULT NULL::uuid, p_window text DEFAULT 'upcoming'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller   uuid;
  v_is_admin boolean := false;
  v_limit    int := LEAST(GREATEST(COALESCE(p_limit_events, 2), 1), 6);
  v_window   text := lower(COALESCE(p_window, 'upcoming'));
  v_result   jsonb;
BEGIN
  IF v_window NOT IN ('upcoming','past_recent','both') THEN
    v_window := 'upcoming';
  END IF;

  -- p_member_id is part of the spec signature, reserved for a future admin "view as member"
  -- mode (slice 3); the caller is always resolved from auth.uid() here (no impersonation yet).
  SELECT id INTO v_caller FROM public.members WHERE auth_id = auth.uid();
  IF v_caller IS NOT NULL THEN
    v_is_admin := public._can_anywhere_by_member(v_caller, 'manage_event');
  END IF;

  WITH all_geral AS (
    SELECT e.id, e.title, e.date, e.time_start, e.timezone,
           (e.date + COALESCE(e.time_start,'00:00'::time)) AT TIME ZONE COALESCE(e.timezone,'America/Sao_Paulo') AS start_at
    FROM public.events e
    WHERE e.type = 'geral'
      AND e.status IS DISTINCT FROM 'cancelled'
  ),
  upcoming AS (
    SELECT ag.id, ag.title, ag.date, ag.time_start, ag.timezone, ag.start_at, false AS is_past
    FROM all_geral ag
    WHERE v_window IN ('upcoming','both')
      AND ag.start_at > now()
    ORDER BY ag.start_at
    LIMIT v_limit
  ),
  past AS (
    SELECT ag.id, ag.title, ag.date, ag.time_start, ag.timezone, ag.start_at, true AS is_past
    FROM all_geral ag
    WHERE v_window IN ('past_recent','both')
      AND ag.start_at <= now()
    ORDER BY ag.start_at DESC
    LIMIT 1
  ),
  selected AS (
    SELECT * FROM past
    UNION ALL
    SELECT * FROM upcoming
  ),
  blocks AS (
    SELECT s.is_past, b.event_id, b.id, b.format_slug, b.title, b.duration_min, b.status, b.sort_order,
           b.external_guest, b.owner_member_id, b.guest_name, b.material_url,
           split_part(m.name, ' ', 1) AS owner_first_name,
           m.name AS owner_full_name,
           b.guest_notified_at,
           b.guest_language,
           gl.contact_email AS guest_email
    FROM selected s
    JOIN public.event_agenda_blocks b ON b.event_id = s.id
    JOIN public.members m ON m.id = b.owner_member_id
    -- #2593: o e-mail mostrado é o digitado para este bloco (vínculo), nunca o principal da pessoa
    LEFT JOIN LATERAL (
      SELECT l.contact_email FROM public.person_external_links l
      WHERE l.purpose = 'agenda_guest' AND l.source_id = b.id
      ORDER BY l.updated_at DESC LIMIT 1
    ) gl ON true
    -- upcoming: reserved+confirmed (futuro reservável); past: confirmed+no_show (realizado/falta).
    -- #1071: past 'reserved' also visible to admins (manage_event) so they can confirm/
    -- no-show a block whose meeting already ended (protagonism never confirmed live).
    WHERE (NOT s.is_past AND b.status IN ('reserved','confirmed'))
       OR (s.is_past     AND b.status IN ('confirmed','no_show'))
       OR (s.is_past AND v_is_admin AND b.status = 'reserved')
  )
  SELECT jsonb_build_object(
    'viewer', jsonb_build_object('is_authenticated', v_caller IS NOT NULL, 'is_admin', v_is_admin),
    'window', v_window,
    'events', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', s.id, 'title', s.title, 'date', s.date, 'time_start', s.time_start,
          'timezone', s.timezone, 'start_at', s.start_at,
          'is_past', s.is_past,
          'capacity_total_min', public._agenda_capacity_min(s.id),
          'capacity_used_min', COALESCE((SELECT SUM(duration_min) FROM blocks bk WHERE bk.event_id = s.id), 0),
          'capacity_remaining_min', public._agenda_capacity_min(s.id) - COALESCE((SELECT SUM(duration_min) FROM blocks bk WHERE bk.event_id = s.id), 0),
          'blocks', COALESCE((
            SELECT jsonb_agg(
              jsonb_build_object(
                'id', bk.id, 'format_slug', bk.format_slug, 'title', bk.title,
                'duration_min', bk.duration_min, 'status', bk.status, 'sort_order', bk.sort_order,
                'external_guest', bk.external_guest,
                -- LGPD PD-5 (#1548): a regra vive em _agenda_block_owner_visible, nao aqui.
                'owner_first_name', CASE
                  WHEN public._agenda_block_owner_visible(
                         bk.status,
                         (v_caller IS NOT NULL AND bk.owner_member_id = v_caller),
                         v_is_admin)
                    THEN bk.owner_first_name
                  ELSE NULL
                END,
                'is_mine', (v_caller IS NOT NULL AND bk.owner_member_id = v_caller),
                -- #2593 fatia 6: coapresentador membro segue a mesma regra do primeiro nome do dono (PD-5)
                'copresenter_first_names', CASE
                  WHEN public._agenda_block_owner_visible(
                         bk.status,
                         (v_caller IS NOT NULL AND bk.owner_member_id = v_caller),
                         v_is_admin)
                    THEN public._agenda_block_copresenters_json(bk.id, false)
                  ELSE '[]'::jsonb
                END
              )
              -- #2593 (decisão do GP): o nome do convidado EXTERNO é público, mas só no bloco confirmado e depois
              -- que ele recebeu o convite com o aviso de privacidade. guest_name cru segue protegido abaixo.
              || CASE WHEN bk.external_guest AND bk.status = 'confirmed' AND bk.guest_notified_at IS NOT NULL
                       AND bk.guest_name IS NOT NULL
                      THEN jsonb_build_object('guest_public_name', bk.guest_name)
                      ELSE '{}'::jsonb END
              -- #2593: o dono vê o convidado que cadastrou (a edição abria vazia), inclusive o e-mail
              || CASE WHEN v_caller IS NOT NULL AND bk.owner_member_id = v_caller
                      THEN jsonb_build_object('guest_name', bk.guest_name, 'guest_email', bk.guest_email,
                                              'guest_language', bk.guest_language)
                      ELSE '{}'::jsonb END
              -- #2593 fatia 6: o dono e manage_event veem quem coapresenta, com o id, para editar
              || CASE WHEN (v_caller IS NOT NULL AND bk.owner_member_id = v_caller) OR v_is_admin
                      THEN jsonb_build_object('copresenters', public._agenda_block_copresenters_json(bk.id, true))
                      ELSE '{}'::jsonb END
              -- authenticated (non-admin) additionally see the material link
              || CASE WHEN v_caller IS NOT NULL
                      THEN jsonb_build_object('material_url', bk.material_url)
                      ELSE '{}'::jsonb END
              -- manage_event sees full detail (owner id + full name + guest PII + raw fields)
              || CASE WHEN v_is_admin
                      THEN jsonb_build_object(
                             'owner_member_id', bk.owner_member_id,
                             'owner_full_name', bk.owner_full_name,
                             'guest_name', bk.guest_name,
                             'guest_email', bk.guest_email,
                             'guest_language', bk.guest_language)
                      ELSE '{}'::jsonb END
              ORDER BY bk.sort_order, bk.duration_min DESC
            ) FROM blocks bk WHERE bk.event_id = s.id
          ), '[]'::jsonb)
        ) ORDER BY s.start_at
      ) FROM selected s
    ), '[]'::jsonb)
  ) INTO v_result;

  RETURN v_result;
END
$function$;
