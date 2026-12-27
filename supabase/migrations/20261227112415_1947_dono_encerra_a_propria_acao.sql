-- #1947: o dono encerra a própria ação de reunião, por execução ('done') ou sem execução ('cancelled', com motivo).
-- resolve_action_item segue igual, para quem gere a reunião. Encerrar sem execução não dá pontos.

CREATE OR REPLACE FUNCTION public.close_my_action_item(p_action_item_id uuid, p_outcome text, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller uuid;
  v_note text := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_id uuid;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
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

  -- A autoridade é ser o dono: ação de outra pessoa e ação já encerrada dão a mesma resposta.
  UPDATE public.meeting_action_items a
     SET status = p_outcome,
         resolved_at = now(),
         resolved_by = v_caller,
         resolution_note = v_note,
         updated_at = now()
   WHERE a.id = p_action_item_id
     AND a.assignee_id = v_caller
     AND a.status = 'open'
  RETURNING a.id INTO v_id;

  IF v_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'not_found_or_closed');
  END IF;
  RETURN jsonb_build_object('success', true, 'action_item_id', v_id, 'status', p_outcome);
END;
$function$;

REVOKE ALL ON FUNCTION public.close_my_action_item(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.close_my_action_item(uuid, text, text) TO authenticated, service_role;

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
