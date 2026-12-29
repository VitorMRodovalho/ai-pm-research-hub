-- #1356: o link de reunião trocado na agenda recorrente chega à tribo e à iniciativa dela.
--
-- A regra (recurring_meeting_rules) é a fonte do link, mas public.tribes e initiatives.metadata guardam cópia, e nada
-- as atualizava: a tribo 7 ficou com o link anterior. O gatilho cobre criar, editar e reativar, e o p_dry_run de
-- update_recurring_meeting_rule o desfaz junto com o resto.
--  - Só regra ativa de iniciativa ativa com tribo. Regra pausada leva o link quando volta a ficar ativa.
--  - Com outra regra ativa na mesma iniciativa, só troca se a tribo estava vazia ou com o link antigo desta regra.
--  - Esvaziar o link na regra limpa a tribo só quando ela tinha aquele link.
--  - Link novo precisa começar com http:// ou https://, como na edição da iniciativa.
-- ROLLBACK: DROP TRIGGER trg_regra_leva_link_a_tribo ON public.recurring_meeting_rules;
--           DROP FUNCTION public._trg_regra_leva_link_a_tribo();

CREATE OR REPLACE FUNCTION public._trg_regra_leva_link_a_tribo()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_novo   text := NULLIF(btrim(NEW.meeting_link), '');
  v_antigo text;
  v_tribo  integer;
  v_atual  text;
  v_membro uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_antigo := NULLIF(btrim(OLD.meeting_link), '');
    IF v_novo IS NOT DISTINCT FROM v_antigo AND NEW.status = OLD.status THEN
      RETURN NULL;
    END IF;
  END IF;

  IF v_novo IS DISTINCT FROM v_antigo AND v_novo !~* '^https?://' THEN
    RAISE EXCEPTION 'O link de reunião precisa começar com http:// ou https://'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.status <> 'active' THEN
    RETURN NULL;
  END IF;

  SELECT t.id, NULLIF(btrim(t.meeting_link), '') INTO v_tribo, v_atual
  FROM public.initiatives i
  JOIN public.tribes t ON t.id = i.legacy_tribe_id
  WHERE i.id = NEW.initiative_id AND i.status = 'active';

  IF v_tribo IS NULL OR v_atual IS NOT DISTINCT FROM v_novo THEN
    RETURN NULL;
  END IF;

  IF NOT (
    v_atual IS NULL
    OR v_atual IS NOT DISTINCT FROM v_antigo
    OR (v_novo IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.recurring_meeting_rules o
      WHERE o.initiative_id = NEW.initiative_id AND o.status = 'active' AND o.id <> NEW.id
    ))
  ) THEN
    RETURN NULL;
  END IF;

  SELECT m.id INTO v_membro FROM public.members m WHERE m.auth_id = auth.uid();

  UPDATE public.tribes
  SET meeting_link = v_novo, updated_at = now(), updated_by = COALESCE(v_membro, updated_by)
  WHERE id = v_tribo;

  UPDATE public.initiatives
  SET metadata = CASE WHEN v_novo IS NULL THEN COALESCE(metadata, '{}'::jsonb) - 'meeting_link'
                      ELSE COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('meeting_link', v_novo) END,
      updated_at = now()
  WHERE id = NEW.initiative_id;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (v_membro, 'tribe.meeting_link_aligned', 'initiative', NEW.initiative_id,
          jsonb_build_object('tribe_id', v_tribo, 'antes', v_atual, 'depois', v_novo),
          jsonb_build_object('source', 'recurring_meeting_rule', 'rule_id', NEW.id));

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public._trg_regra_leva_link_a_tribo() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_regra_leva_link_a_tribo
AFTER INSERT OR UPDATE OF meeting_link, status ON public.recurring_meeting_rules
FOR EACH ROW EXECUTE FUNCTION public._trg_regra_leva_link_a_tribo();
