-- #1947: pendências do grupo na tela da reunião. A ação aberta segue uma só, sem cópia de reunião em reunião.
-- Lê quem enxerga a reunião de origem; encerra quem gere a reunião de origem.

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

  SELECT e.id, e.date, e.initiative_id, e.visibility INTO v_event FROM public.events e WHERE e.id = p_event_id;
  IF v_event.id IS NULL
     OR NOT public.rls_can_see_initiative(v_event.initiative_id)
     OR NOT public.rls_can_see_event_tier(v_event.visibility, v_event.initiative_id, v_event.id) THEN
    RETURN jsonb_build_object('error', 'event_not_found');
  END IF;

  -- Reunião sem iniciativa não tem grupo definido: nada a listar.
  IF v_event.initiative_id IS NULL THEN
    RETURN jsonb_build_object('items', '[]'::jsonb, 'can_close', false);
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
  WHERE o.initiative_id = v_event.initiative_id
    AND o.date <= v_event.date
    AND a.status = 'open'
    AND a.kind <> 'decision'
    AND public.rls_can_see_event_tier(o.visibility, o.initiative_id, o.id)
    AND (a.board_item_id IS NULL OR public.rls_can_see_item(a.board_item_id));

  RETURN jsonb_build_object('items', v_items,
    'can_close', public._manage_event_scope_ok(v_caller, p_event_id));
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
     OR NOT public._manage_event_scope_ok(v_caller, v_origem.id) THEN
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

-- Encerrar ação sem responsável não pontua quem só clicou. Decisão registrada (INSERT) segue pontuando.
CREATE OR REPLACE FUNCTION public.trg_meeting_action_resolved_xp()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_recipient uuid;
  v_on_time boolean;
BEGIN
  -- #1947: ação sem responsável encerrada depois não tem a quem creditar
  IF TG_OP = 'UPDATE' AND NEW.assignee_id IS NULL THEN
    RETURN NEW;
  END IF;
  -- #1947: encerrada sem execução ('cancelled') não é entrega, não pontua
  IF NEW.resolved_at IS NOT NULL
     AND NEW.status IS DISTINCT FROM 'cancelled'
     AND (TG_OP = 'INSERT' OR OLD.resolved_at IS NULL) THEN
    -- "tied to a person": prefer the assignee, fall back to who resolved / created it
    v_recipient := COALESCE(NEW.assignee_id, NEW.resolved_by, NEW.created_by);
    v_on_time := CASE WHEN NEW.due_date IS NULL THEN NULL ELSE (NEW.resolved_at::date <= NEW.due_date) END;
    PERFORM public._grant_auto_xp(
      'action_resolved',
      v_recipient,
      NEW.id,
      'Ação da reunião resolvida: ' || coalesce(substring(NEW.description FROM 1 FOR 80), '(sem descrição)'),
      v_on_time
    );
  END IF;
  RETURN NEW;
END;
$function$;
