-- #1947: o quadro de pendências alcança as reuniões sem iniciativa (Liderança e Geral): o grupo é o tipo da reunião.
-- Nelas, encerrar pelo quadro é só da gestão (manage_platform); o responsável segue com close_my_action_item.

CREATE OR REPLACE FUNCTION public.get_group_pending_actions(p_event_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller uuid;
  v_event record;
  v_items jsonb;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller IS NULL OR NOT public.rls_is_authoritative_member() THEN
    RETURN jsonb_build_object('error', 'event_not_found');
  END IF;

  SELECT e.id, e.date, e.type, e.initiative_id, e.visibility INTO v_event FROM public.events e WHERE e.id = p_event_id;
  IF v_event.id IS NULL
     OR NOT public.rls_can_see_initiative(v_event.initiative_id)
     OR NOT public.rls_can_see_event_tier(v_event.visibility, v_event.initiative_id, v_event.id) THEN
    RETURN jsonb_build_object('error', 'event_not_found');
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', a.id,
    'description', a.description,
    'due_date', a.due_date,
    'assignee_name', COALESCE(m.name, a.assignee_name),
    'event_id', o.id,
    'event_date', o.date
  ) ORDER BY a.due_date NULLS LAST, o.date, a.created_at), '[]'::jsonb) INTO v_items
  FROM public.meeting_action_items a
  JOIN public.events o ON o.id = a.event_id
  LEFT JOIN public.members m ON m.id = a.assignee_id
  WHERE (o.initiative_id = v_event.initiative_id
         OR (v_event.initiative_id IS NULL AND o.initiative_id IS NULL
             AND v_event.type IN ('lideranca', 'geral') AND o.type = v_event.type))
    AND o.date <= v_event.date
    AND a.status = 'open'
    AND a.kind <> 'decision'
    AND public.rls_can_see_event_tier(o.visibility, o.initiative_id, o.id)
    AND (a.board_item_id IS NULL OR public.rls_can_see_item(a.board_item_id));

  RETURN jsonb_build_object('items', v_items,
    'can_close', public._manage_event_scope_ok(v_caller, p_event_id)
      AND (v_event.initiative_id IS NOT NULL OR public.can_by_member(v_caller, 'manage_platform')));
END;
$function$;

REVOKE ALL ON FUNCTION public.get_group_pending_actions(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_group_pending_actions(uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.close_group_action_item(p_action_item_id uuid, p_outcome text, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller uuid;
  v_note text := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_origem record;
  v_id uuid;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  -- Sem visão ou sem gestão da reunião de origem, a resposta é a mesma de ação inexistente.
  SELECT o.id, o.initiative_id, o.visibility, a.board_item_id INTO v_origem
  FROM public.meeting_action_items a JOIN public.events o ON o.id = a.event_id
  WHERE a.id = p_action_item_id;
  IF v_origem.id IS NULL
     OR NOT public.rls_can_see_initiative(v_origem.initiative_id)
     OR NOT public.rls_can_see_event_tier(v_origem.visibility, v_origem.initiative_id, v_origem.id)
     OR (v_origem.board_item_id IS NOT NULL AND NOT public.rls_can_see_item(v_origem.board_item_id))
     OR NOT public._manage_event_scope_ok(v_caller, v_origem.id)
     OR (v_origem.initiative_id IS NULL AND NOT public.can_by_member(v_caller, 'manage_platform')) THEN
    RETURN jsonb_build_object('success', false, 'error', 'not_found_or_closed');
  END IF;

  IF p_outcome IS NULL OR p_outcome NOT IN ('done', 'cancelled') THEN
    RETURN jsonb_build_object('success', false, 'error', 'invalid_outcome');
  END IF;
  IF p_outcome = 'cancelled' AND v_note IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'reason_required');
  END IF;
  IF length(v_note) > 500 THEN
    RETURN jsonb_build_object('success', false, 'error', 'note_too_long');
  END IF;

  UPDATE public.meeting_action_items a
     SET status = p_outcome,
         resolved_at = now(),
         resolved_by = v_caller,
         resolution_note = v_note,
         updated_at = now()
   WHERE a.id = p_action_item_id
     AND a.status = 'open'
     AND a.kind <> 'decision'
  RETURNING a.id INTO v_id;

  IF v_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'not_found_or_closed');
  END IF;
  RETURN jsonb_build_object('success', true, 'action_item_id', v_id, 'status', p_outcome);
END;
$function$;

REVOKE ALL ON FUNCTION public.close_group_action_item(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.close_group_action_item(uuid, text, text) TO authenticated, service_role;
