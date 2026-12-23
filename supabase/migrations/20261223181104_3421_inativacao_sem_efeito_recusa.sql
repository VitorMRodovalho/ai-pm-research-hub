-- #3421. Inativação sem efeito: as duas funções mudavam só is_active, e o gatilho sync_member_status_consistency devolve o valor
-- ao que member_status manda. Respondiam sucesso e auditavam uma mudança que não acontecia. O caminho que funciona é
-- admin_offboard_member (motivo, data, registro, vínculos) e admin_reactivate_member (convite aceito, no caso de alumni).
-- As funções ficam, recusando, para que uma tela antiga em cache receba o motivo em vez de um erro de função ausente.

CREATE OR REPLACE FUNCTION public.admin_bulk_set_status(p_member_ids uuid[], p_is_active boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor_id uuid;
BEGIN
  SELECT id INTO v_actor_id FROM public.members WHERE auth_id = auth.uid();
  IF v_actor_id IS NULL THEN RAISE EXCEPTION 'authentication_required'; END IF;
  IF NOT public.can_by_member(v_actor_id, 'manage_member') THEN
    RAISE EXCEPTION 'permission_denied: manage_member required';
  END IF;
  RAISE EXCEPTION 'status_em_lote_retirado: use o desligamento ou a reativação, uma pessoa por vez, na lista de membros.'
    USING ERRCODE = 'feature_not_supported';
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_inactivate_member(p_member_id uuid, p_reason text DEFAULT NULL::text)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor_id uuid;
BEGIN
  SELECT id INTO v_actor_id FROM public.members WHERE auth_id = auth.uid();
  IF v_actor_id IS NULL OR NOT public.can_by_member(v_actor_id, 'manage_member') THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_member permission';
  END IF;
  RAISE EXCEPTION 'inativacao_retirada: use o desligamento na lista de membros, com motivo e data.'
    USING ERRCODE = 'feature_not_supported';
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_bulk_set_status(uuid[], boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_inactivate_member(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_bulk_set_status(uuid[], boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_inactivate_member(uuid, text) TO authenticated;
