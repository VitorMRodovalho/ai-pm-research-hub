-- #3341 fatia 2: estender a validade do link do portal ainda valido, sem e-mail novo.
--
-- Ate aqui so dava por UPDATE direto em onboarding_tokens (feito em 15/12/2026 para candidatos com prazo de
-- video em aberto), porque `reissue_onboarding_link` recusa por cima de link vivo, e com razao: dois links
-- validos para a mesma pessoa. Estender o link que a pessoa JA tem e o caminho certo nesse caso.
--
-- Regras: mesmo portao da reemissao (manage_member); so estende link VIVO (link vencido = reemissao); nunca
-- encurta; teto de 90 dias a partir de agora, o mesmo da reemissao; ensaio por padrao; registro em auditoria
-- com de-quando-para-quando. Nao manda e-mail: a pessoa continua com o mesmo link.
CREATE OR REPLACE FUNCTION public.extend_onboarding_link(p_application_id uuid, p_days integer DEFAULT 7, p_dry_run boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_caller record;
  v_app record;
  v_ativos int;
  v_vigente_ate timestamptz;
  v_novo timestamptz;
  v_alterados int;
BEGIN
  SELECT * INTO v_caller FROM public.members WHERE auth_id = auth.uid();
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: member not found';
  END IF;
  IF NOT public.can_by_member(v_caller.id, 'manage_member'::text) THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_member';
  END IF;

  IF p_days IS NULL OR p_days < 1 OR p_days > 90 THEN
    RAISE EXCEPTION 'p_days fora da faixa 1..90: %', p_days;
  END IF;

  SELECT a.id, a.status INTO v_app FROM public.selection_applications a WHERE a.id = p_application_id;
  IF v_app IS NULL THEN
    RAISE EXCEPTION 'Candidatura nao encontrada: %', p_application_id;
  END IF;
  IF v_app.status NOT IN ('submitted', 'approved') THEN
    RAISE EXCEPTION 'Extensao so vale para candidatura submitted ou approved; esta esta em %', v_app.status;
  END IF;

  -- Vivo e o que o portal aceita (#3302): expires_at > now(), com ou sem consumed_at. Mesmo recorte da reemissao.
  SELECT count(*), max(t.expires_at) INTO v_ativos, v_vigente_ate
  FROM public.onboarding_tokens t
  WHERE t.source_id = v_app.id
    AND t.source_type = 'pmi_application'
    AND t.scopes @> ARRAY['profile_completion']::text[]
    AND t.expires_at > now();

  IF v_ativos = 0 THEN
    RETURN jsonb_build_object(
      'success', false,
      'reason', 'sem_link_vivo',
      'detail', 'nenhum link de onboarding valido para estender; use a reemissao (reissue_onboarding)',
      'dry_run', p_dry_run,
      'application_id', v_app.id
    );
  END IF;

  -- Conta a partir do vencimento atual, com teto de 90 dias a partir de agora; nunca encurta.
  v_novo := LEAST(v_vigente_ate + make_interval(days => p_days), now() + interval '90 days');
  IF v_novo <= v_vigente_ate THEN
    RETURN jsonb_build_object(
      'success', false,
      'reason', 'teto_de_90_dias',
      'detail', format('o link ja vale ate %s UTC, no teto de 90 dias a partir de agora',
                       to_char(v_vigente_ate AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI')),
      'dry_run', p_dry_run,
      'application_id', v_app.id
    );
  END IF;

  IF p_dry_run THEN
    RETURN jsonb_build_object(
      'success', true,
      'dry_run', true,
      'application_id', v_app.id,
      'links_ativos_hoje', v_ativos,
      'vigente_ate', v_vigente_ate,
      'would_expire_at', v_novo
    );
  END IF;

  UPDATE public.onboarding_tokens t
     SET expires_at = v_novo
   WHERE t.source_id = v_app.id
     AND t.source_type = 'pmi_application'
     AND t.scopes @> ARRAY['profile_completion']::text[]
     AND t.expires_at > now()
     AND t.expires_at < v_novo;
  GET DIAGNOSTICS v_alterados = ROW_COUNT;

  INSERT INTO public.admin_audit_log (
    actor_id, action, target_type, target_id, changes, metadata
  ) VALUES (
    v_caller.id,
    'selection.onboarding_link_extended',
    'selection_application',
    v_app.id,
    jsonb_build_object('de', v_vigente_ate, 'para', v_novo, 'tokens', v_alterados),
    jsonb_build_object('source', 'extend_onboarding_link', 'issue', 3341)
  );

  RETURN jsonb_build_object(
    'success', true,
    'dry_run', false,
    'application_id', v_app.id,
    'tokens', v_alterados,
    'de', v_vigente_ate,
    'expires_at', v_novo
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.extend_onboarding_link(uuid, integer, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.extend_onboarding_link(uuid, integer, boolean) TO authenticated, service_role;
