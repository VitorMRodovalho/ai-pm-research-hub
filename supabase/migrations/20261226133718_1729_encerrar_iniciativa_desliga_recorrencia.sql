-- #1729: iniciativa encerrada parava de aparecer, mas a regra de repetição seguia ativa e o cron
-- reconcile-recurring-meetings-weekly criava uma reunião nova por semana.
-- A regra vale na mudança de status, por qualquer caminho (tela, MCP ou SQL).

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
     AND date > (now() AT TIME ZONE 'America/Sao_Paulo')::date
     AND status IS DISTINCT FROM 'cancelled'
     AND (recurrence_group IS NOT NULL OR type = 'tribo');
  GET DIAGNOSTICS v_eventos = ROW_COUNT;

  RETURN jsonb_build_object('regras_arquivadas', v_regras, 'reunioes_canceladas', v_eventos);
END;
$function$;

CREATE OR REPLACE FUNCTION public._trg_iniciativa_encerrada_desliga_agenda()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  PERFORM public._encerrar_agenda_da_iniciativa(NEW.id);
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public._trg_regra_ativa_exige_iniciativa_aberta()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF NEW.status = 'active' AND EXISTS (
    SELECT 1 FROM public.initiatives i
     WHERE i.id = NEW.initiative_id AND i.status IN ('archived', 'concluded')
  ) THEN
    RAISE EXCEPTION 'Iniciativa encerrada não aceita regra de reunião ativa'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public._encerrar_agenda_da_iniciativa(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._trg_iniciativa_encerrada_desliga_agenda() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._trg_regra_ativa_exige_iniciativa_aberta() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_iniciativa_encerrada_desliga_agenda ON public.initiatives;
CREATE TRIGGER trg_iniciativa_encerrada_desliga_agenda
  AFTER UPDATE OF status ON public.initiatives
  FOR EACH ROW
  WHEN (NEW.status IN ('archived', 'concluded') AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public._trg_iniciativa_encerrada_desliga_agenda();

-- As que já estavam encerradas (OK do GP em 26/12/2026: 2 regras, 8 reuniões). Antes do gatilho da regra.
SELECT public._encerrar_agenda_da_iniciativa(i.id)
  FROM public.initiatives i
 WHERE i.status IN ('archived', 'concluded');

DROP TRIGGER IF EXISTS trg_regra_ativa_exige_iniciativa_aberta ON public.recurring_meeting_rules;
CREATE TRIGGER trg_regra_ativa_exige_iniciativa_aberta
  BEFORE INSERT OR UPDATE ON public.recurring_meeting_rules
  FOR EACH ROW
  EXECUTE FUNCTION public._trg_regra_ativa_exige_iniciativa_aberta();
