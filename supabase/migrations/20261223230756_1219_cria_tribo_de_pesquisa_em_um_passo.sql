-- #1219: um caminho único para criar tribo de pesquisa (decisão do GP, 23/12/2026).
-- Até aqui a criação era manual, em tabelas separadas, e o quadro foi esquecido duas vezes (tribo 12 em julho, tribo 15 em
-- outubro). A função cria tribo, iniciativa e quadro na mesma transação, com auditoria. O líder não entra aqui: o vínculo
-- vem da seleção (approve_selection_application).
-- O teto initiative_kinds.max_concurrent_per_org (10) não é aplicado: em 23/12/2026 havia 12 tribos ativas.
-- Guard: tests/contracts/1219-cria-tribo-de-pesquisa.test.mjs.

CREATE FUNCTION public.admin_create_research_tribe(p_name text, p_quadrant integer, p_description text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_actor_id uuid;
  v_org uuid;
  v_name text := nullif(btrim(p_name), '');
  v_quadrant public.quadrants%ROWTYPE;
  v_cycle text;
  v_tribe_id integer;
  v_initiative_id uuid;
  v_board_id uuid;
BEGIN
  SELECT id INTO v_actor_id FROM public.members WHERE auth_id = auth.uid();
  IF v_actor_id IS NULL OR NOT public.can_by_member(v_actor_id, 'manage_platform') THEN
    RAISE EXCEPTION 'Unauthorized: admin_create_research_tribe requires manage_platform' USING ERRCODE = '42501';
  END IF;

  IF v_name IS NULL THEN
    RAISE EXCEPTION 'O nome da tribo é obrigatório.' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_quadrant FROM public.quadrants WHERE id = p_quadrant AND is_active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Escolha um quadrante válido para a tribo.' USING ERRCODE = '22023';
  END IF;

  -- tribes.id não tem sequência: a trava evita que duas criações simultâneas peguem o mesmo número.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('admin_create_research_tribe'));
  IF EXISTS (SELECT 1 FROM public.tribes WHERE is_active AND lower(btrim(name)) = lower(v_name)) THEN
    RAISE EXCEPTION 'Já existe uma tribo ativa com esse nome.' USING ERRCODE = '23505';
  END IF;

  v_org := public.auth_org();
  SELECT cycle_code INTO v_cycle FROM public.cycles WHERE is_current ORDER BY cycle_start DESC LIMIT 1;
  SELECT coalesce(max(id), 0) + 1 INTO v_tribe_id FROM public.tribes;

  INSERT INTO public.tribes (id, name, quadrant, quadrant_name, quadrant_name_i18n, is_active, organization_id, updated_by)
  VALUES (v_tribe_id, v_name, v_quadrant.id, v_quadrant.name_en,
          jsonb_build_object('pt', v_quadrant.name_pt, 'en', v_quadrant.name_en, 'es', v_quadrant.name_es),
          true, v_org, v_actor_id);

  INSERT INTO public.initiatives (kind, title, description, status, legacy_tribe_id, organization_id, metadata)
  VALUES ('research_tribe', v_name, nullif(btrim(p_description), ''), 'active', v_tribe_id, v_org,
          jsonb_build_object('cycle', v_cycle, 'quadrant', v_quadrant.id, 'source', 'admin_create_research_tribe'))
  RETURNING id INTO v_initiative_id;

  INSERT INTO public.project_boards (board_name, initiative_id, source, board_scope, domain_key, organization_id, created_by)
  VALUES ('T' || v_tribe_id || ': ' || v_name || ' - Quadro Geral', v_initiative_id, 'manual', 'tribe', 'research_delivery',
          v_org, v_actor_id)
  RETURNING id INTO v_board_id;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
  VALUES (v_actor_id, 'research_tribe.created', 'initiative', v_initiative_id,
          jsonb_build_object('tribe_id', v_tribe_id, 'board_id', v_board_id, 'name', v_name, 'quadrant', v_quadrant.id, 'cycle', v_cycle));

  RETURN jsonb_build_object('success', true, 'tribe_id', v_tribe_id, 'initiative_id', v_initiative_id, 'board_id', v_board_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_create_research_tribe(text, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_create_research_tribe(text, integer, text) TO authenticated, service_role;

COMMENT ON FUNCTION public.admin_create_research_tribe(text, integer, text) IS
  '#1219: cria tribo, iniciativa e quadro de uma tribo de pesquisa na mesma transação, com auditoria. Gate manage_platform. O líder vem da seleção.';

-- create_initiative: só mudam o comentário e a mensagem da recusa, que citavam uma função retirada (#3419).
CREATE OR REPLACE FUNCTION public.create_initiative(p_kind text, p_title text, p_description text DEFAULT NULL::text, p_metadata jsonb DEFAULT '{}'::jsonb, p_parent_initiative_id uuid DEFAULT NULL::uuid, p_visibility text DEFAULT 'standard'::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_kind_row record;
  v_count integer;
  v_new_id uuid;
  v_legacy_tribe_id int;
  v_board_scope text;
  v_domain_key text;
BEGIN
  -- Chamador REST (GUC de role authenticated/anon) precisa de manage_platform: e a regra que o unico
  -- consumidor cliente, a tela admin/initiatives (tier manager), ja aplica. service_role e conexao
  -- direta seguem passando.
  IF public._request_is_rest_caller() THEN
    SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
    IF v_caller_id IS NULL OR NOT public.can_by_member(v_caller_id, 'manage_platform') THEN
      RAISE EXCEPTION 'Unauthorized: create_initiative requires manage_platform' USING ERRCODE = '42501';
    END IF;
  END IF;
  SELECT * INTO v_kind_row FROM public.initiative_kinds WHERE slug = p_kind;
  IF v_kind_row IS NULL THEN
    RAISE EXCEPTION 'Unknown initiative kind: %', p_kind USING ERRCODE = 'P0004';
  END IF;

  -- #785 PR-4: validate the visibility enum (the column CHECK enforces it too, but a clean
  -- ERRCODE is friendlier to callers than a constraint-violation).
  IF p_visibility IS NULL OR p_visibility NOT IN ('standard', 'confidential') THEN
    RAISE EXCEPTION 'Invalid visibility "%": must be standard or confidential', p_visibility
      USING ERRCODE = 'P0007';
  END IF;

  -- #708: research_tribe é tribe-scoped e precisa de legacy_tribe_id. create_initiative nunca
  -- seta legacy_tribe_id, então criar uma tribo por aqui produziria uma tribo cujo board
  -- nem 'tribe' (trigger exige legacy_tribe_id) nem 'global' (scope errado p/ tribo)
  -- é válido. #1219: o caminho é admin_create_research_tribe, que cria tribo, iniciativa e quadro.
  IF p_kind = 'research_tribe' THEN
    RAISE EXCEPTION 'research_tribe deve ser criada por admin_create_research_tribe, não por create_initiative'
      USING ERRCODE = 'P0006';
  END IF;

  IF v_kind_row.max_concurrent_per_org IS NOT NULL THEN
    SELECT count(*) INTO v_count
    FROM public.initiatives
    WHERE kind = p_kind
      AND organization_id = public.auth_org()
      AND status IN ('draft', 'active');

    IF v_count >= v_kind_row.max_concurrent_per_org THEN
      RAISE EXCEPTION 'Maximum concurrent initiatives of kind "%" reached (limit: %)',
        p_kind, v_kind_row.max_concurrent_per_org USING ERRCODE = 'P0005';
    END IF;
  END IF;

  INSERT INTO public.initiatives (kind, title, description, metadata, parent_initiative_id, organization_id, visibility)
  VALUES (p_kind, p_title, p_description, p_metadata, p_parent_initiative_id, public.auth_org(), p_visibility)
  RETURNING id INTO v_new_id;

  IF v_kind_row.has_board THEN
    -- #708: derivar board_scope da tribe-scoping real (um dual-write trigger pode ter
    -- setado legacy_tribe_id para kinds de tribo). Antes ficava no default 'tribe' e o
    -- trigger de taxonomy rejeitava todo board de kind não-tribo.
    SELECT legacy_tribe_id INTO v_legacy_tribe_id FROM public.initiatives WHERE id = v_new_id;
    IF v_legacy_tribe_id IS NOT NULL THEN
      v_board_scope := 'tribe';
      v_domain_key  := nullif(p_metadata->>'domain_key', '');
    ELSE
      v_board_scope := 'global';
      v_domain_key  := coalesce(nullif(p_metadata->>'domain_key', ''), 'cross_functional');
    END IF;

    INSERT INTO public.project_boards (board_name, initiative_id, source, is_active, organization_id, board_scope, domain_key)
    VALUES (p_title, v_new_id, 'manual', true, public.auth_org(), v_board_scope, v_domain_key);
  END IF;

  RETURN v_new_id;
END;
$function$;

NOTIFY pgrst, 'reload schema';
