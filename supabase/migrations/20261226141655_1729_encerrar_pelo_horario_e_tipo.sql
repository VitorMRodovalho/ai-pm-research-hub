-- #1729, revisão da PR: webinar, entrevista e evento externo ficam mesmo quando se repetem, e a reunião de hoje
-- que ainda não começou também é cancelada.
CREATE OR REPLACE FUNCTION public._encerrar_agenda_da_iniciativa(p_initiative_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_actor  uuid;
  v_regras int;
  v_eventos int;
BEGIN
  SELECT m.id INTO v_actor FROM public.members m WHERE m.auth_id = auth.uid();

  UPDATE public.tribe_meeting_slots s
     SET is_active = false, updated_at = now()
    FROM public.recurring_meeting_rules r
   WHERE r.initiative_id = p_initiative_id AND r.tribe_id = s.tribe_id AND s.is_active;

  UPDATE public.recurring_meeting_rules
     SET status = 'archived'
   WHERE initiative_id = p_initiative_id AND status <> 'archived';
  GET DIAGNOSTICS v_regras = ROW_COUNT;

  -- Só reunião de rotina: webinar, entrevista e evento externo podem seguir depois do encerramento.
  UPDATE public.events
     SET status = 'cancelled', cancelled_at = now(), cancelled_by = v_actor,
         cancellation_reason = 'Iniciativa encerrada (#1729)', updated_at = now()
   WHERE initiative_id = p_initiative_id
     AND (date + COALESCE(time_start, time '23:59')) AT TIME ZONE COALESCE(timezone, 'America/Sao_Paulo') > now()
     AND status IS DISTINCT FROM 'cancelled'
     AND (recurrence_group IS NOT NULL OR type = 'tribo')
     AND type NOT IN ('webinar', 'entrevista', 'evento_externo');
  GET DIAGNOSTICS v_eventos = ROW_COUNT;

  RETURN jsonb_build_object('regras_arquivadas', v_regras, 'reunioes_canceladas', v_eventos);
END;
$function$;
