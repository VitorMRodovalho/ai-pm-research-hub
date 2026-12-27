-- #1947: ação nova de reunião exige responsável e prazo. Decisão, acompanhamento e geral seguem como estavam.

CREATE OR REPLACE FUNCTION public.create_action_item(p_event_id uuid, p_description text, p_assignee_id uuid DEFAULT NULL::uuid, p_due_date date DEFAULT NULL::date, p_board_item_id uuid DEFAULT NULL::uuid, p_checklist_item_id uuid DEFAULT NULL::uuid, p_kind text DEFAULT 'action'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_action_id uuid;
  v_assignee_name text;
  v_event record;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN RAISE EXCEPTION 'Caller has no member record'; END IF;

  -- ADR-0105: card de iniciativa confidencial, só para quem a enxerga. Vale para o card e para o item de checklist ligados.
  IF (p_board_item_id IS NOT NULL AND NOT public.rls_can_see_item(p_board_item_id))
     OR (p_checklist_item_id IS NOT NULL AND NOT public.rls_can_see_item(
           (SELECT c.board_item_id FROM public.board_item_checklists c WHERE c.id = p_checklist_item_id))) THEN
    RAISE EXCEPTION 'Unauthorized: cannot access this card';
  END IF;

  -- V4 gate: manage_event (mirrors ADR-0045 RLS on board_item_event_links)
  IF NOT public.can_by_member(v_caller_id, 'manage_event') THEN
    RAISE EXCEPTION 'Requires manage_event permission';
  END IF;

  -- Validate event exists
  SELECT id, title INTO v_event FROM public.events WHERE id = p_event_id;
  IF v_event.id IS NULL THEN RETURN jsonb_build_object('error', 'event_not_found'); END IF;

  -- #1383 W3: scope manage_event to this event's initiative (was resourceless).
  IF NOT public._manage_event_scope_ok(v_caller_id, p_event_id) THEN
    RAISE EXCEPTION 'Requires manage_event permission for this event';
  END IF;

  -- Validate kind
  IF p_kind NOT IN ('action','decision','followup','general') THEN
    RETURN jsonb_build_object('error', 'invalid_kind',
      'valid_kinds', jsonb_build_array('action','decision','followup','general'));
  END IF;

  -- Validate description
  IF p_description IS NULL OR length(trim(p_description)) = 0 THEN
    RETURN jsonb_build_object('error', 'description_required');
  END IF;

  -- #1947: ação sem responsável não aparece no quadro de ninguém, e sem prazo nunca vence. A mensagem vai inteira em
  -- 'error' porque é a única chave que o MCP repassa a quem registra a ata.
  IF COALESCE(p_kind, 'action') = 'action' AND (p_assignee_id IS NULL OR p_due_date IS NULL) THEN
    RETURN jsonb_build_object(
      'error', 'Ação de reunião precisa de responsável (assignee_id) e prazo (due_date). Se for coletiva, indique uma '
        || 'pessoa para puxar. Confirme com quem registra a ata, sem inventar. Se ainda não houver os dois, '
        || 'registre com kind=followup.',
      'missing', to_jsonb(array_remove(ARRAY[
        CASE WHEN p_assignee_id IS NULL THEN 'assignee_id' END,
        CASE WHEN p_due_date IS NULL THEN 'due_date' END], NULL)));
  END IF;

  -- Lookup assignee name (snapshot, even if assignee gets renamed later)
  IF p_assignee_id IS NOT NULL THEN
    SELECT name INTO v_assignee_name FROM public.members WHERE id = p_assignee_id;
    IF v_assignee_name IS NULL THEN
      RETURN jsonb_build_object('error', 'assignee_not_found', 'assignee_id', p_assignee_id);
    END IF;
  END IF;

  INSERT INTO public.meeting_action_items (
    event_id, description, assignee_id, assignee_name, due_date,
    board_item_id, checklist_item_id, kind, status, created_by
  ) VALUES (
    p_event_id, trim(p_description), p_assignee_id, v_assignee_name, p_due_date,
    p_board_item_id, p_checklist_item_id, p_kind,
    CASE WHEN p_kind = 'decision' THEN 'done' ELSE 'open' END,
    v_caller_id
  )
  RETURNING id INTO v_action_id;

  -- If linked to a board_item, also create board_item_event_links entry
  IF p_board_item_id IS NOT NULL THEN
    INSERT INTO public.board_item_event_links (
      organization_id, board_item_id, event_id, link_type, author_id, note
    )
    SELECT bi.organization_id, p_board_item_id, p_event_id,
      CASE p_kind
        WHEN 'decision' THEN 'decision'
        WHEN 'action' THEN 'action_emerged'
        ELSE 'discussed'
      END,
      v_caller_id, trim(p_description)
    FROM public.board_items bi
    WHERE bi.id = p_board_item_id
    ON CONFLICT (board_item_id, event_id, link_type) DO NOTHING;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'action_item_id', v_action_id,
    'event_id', p_event_id,
    'kind', p_kind,
    'created_at', now()
  );
END;
$function$;
