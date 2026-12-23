-- #2265, terceira parte: o link reenviado pela gestão sai com o texto do link novo (pmi_portal_new_link, aprovado pelo
-- GP em 22/12/2026) e com a validade real. Até aqui saía "Recebemos sua candidatura", com pedido de cadastro mesmo a
-- quem já é membro, e o ensaio dizia 14 dias para um link que vale 45. Portão, recusas e auditoria não mudam.

CREATE OR REPLACE FUNCTION public.reissue_onboarding_link(p_application_id uuid, p_ttl_days integer DEFAULT 14, p_dry_run boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_caller record;
  v_app record;
  v_token text;
  v_token_hash text;
  v_url text;
  v_first_name text;
  v_role_label text;
  v_expires timestamptz;
  v_ativos int;
  v_vigente_ate timestamptz;
  v_dias int;
BEGIN
  -- Mesmo portao de `dispatch_pending_welcomes`: reemitir link de acesso e ato de ciclo de vida.
  SELECT * INTO v_caller FROM public.members WHERE auth_id = auth.uid();
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: member not found';
  END IF;
  IF NOT public.can_by_member(v_caller.id, 'manage_member'::text) THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_member';
  END IF;

  IF p_ttl_days IS NULL OR p_ttl_days < 1 OR p_ttl_days > 90 THEN
    RAISE EXCEPTION 'p_ttl_days fora da faixa 1..90: %', p_ttl_days;
  END IF;

  SELECT a.id, a.applicant_name, a.email, a.role_applied, a.chapter,
         a.organization_id, a.status, vo.title AS opportunity_title
    INTO v_app
  FROM public.selection_applications a
  LEFT JOIN public.vep_opportunities vo ON vo.opportunity_id = a.vep_opportunity_id
  WHERE a.id = p_application_id;

  IF v_app IS NULL THEN
    RAISE EXCEPTION 'Candidatura nao encontrada: %', p_application_id;
  END IF;

  -- Aceita `submitted` E `approved`. O recorte so-`submitted` do dispatch e exatamente o defeito:
  -- ele assume que o onboarding acontece ANTES da aprovacao, e a coorte de 13/09 mostra 4 pessoas
  -- aprovadas e travadas DEPOIS dela.
  IF v_app.status NOT IN ('submitted', 'approved') THEN
    RAISE EXCEPTION 'Reemissao so vale para candidatura submitted ou approved; esta esta em %', v_app.status;
  END IF;

  -- Nao reemite por cima de link VIVO: dois links validos para a mesma pessoa e convite para usar o
  -- errado, e o mais antigo continuaria valendo ate expirar.
  -- #3302: vivo e o que o PORTAL aceita. `consume_onboarding_token` e `update_pmi_onboarding_step`
  -- filtram so por `expires_at > now()`, entao o token ja aberto (consumed_at preenchido) segue valendo
  -- ate vencer e conta aqui, com ou sem consumed_at.
  SELECT count(*), max(t.expires_at) INTO v_ativos, v_vigente_ate
  FROM public.onboarding_tokens t
  WHERE t.source_id = v_app.id
    AND t.source_type = 'pmi_application'
    AND t.scopes @> ARRAY['profile_completion']::text[]
    AND t.expires_at > now();

  -- #3341: a recusa vale no ensaio E na emissao. O ensaio existe para prever a emissao; se ele diz
  -- sucesso onde a emissao recusa, quem decide decide sobre um resultado que nao vai acontecer.
  IF v_ativos > 0 THEN
    RETURN jsonb_build_object(
      'success', false,
      'reason', 'link_ativo_existente',
      'detail', format('%s link(s) de onboarding ainda valido(s), o mais longo ate %s UTC; reemitir criaria ambiguidade',
                       v_ativos, to_char(v_vigente_ate AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI')),
      'dry_run', p_dry_run,
      'application_id', v_app.id,
      'status', v_app.status,
      'links_ativos_hoje', v_ativos,
      'vigente_ate', v_vigente_ate
    );
  END IF;

  v_first_name := split_part(v_app.applicant_name, ' ', 1);
  -- Mesmo rótulo do e-mail de boas-vindas do worker (openingLabel, #2847): o título da vaga sem o sufixo do
  -- Núcleo; sem vaga, o mapa por role_applied.
  v_role_label := public._rotulo_da_vaga(v_app.opportunity_title, v_app.role_applied);
  -- #2265: o trigger do link garante no mínimo o prazo do resultado. A conta vem dele, para o ensaio, o e-mail e o
  -- retorno dizerem a validade que o link vai ter.
  v_dias := greatest(p_ttl_days, extract(day FROM public._prazo_do_resultado_do_piloto())::int);
  v_expires := now() + make_interval(days => v_dias);

  IF p_dry_run THEN
    RETURN jsonb_build_object(
      'success', true,
      'dry_run', true,
      'application_id', v_app.id,
      'status', v_app.status,
      'to_email', v_app.email,
      'role_label', v_role_label,
      'links_ativos_hoje', v_ativos,
      'would_expire_at', v_expires
    );
  END IF;

  v_token := translate(
    regexp_replace(encode(extensions.gen_random_bytes(32), 'base64'), '=+$', '', 'g'),
    '+/', '-_'
  );
  v_token_hash := encode(extensions.digest(v_token, 'sha256'), 'hex');

  INSERT INTO public.onboarding_tokens (
    token, source_type, source_id, scopes,
    issued_at, expires_at, issued_by, organization_id
  ) VALUES (
    v_token, 'pmi_application', v_app.id,
    ARRAY['profile_completion', 'video_screening', 'consent_giving'],
    now(), v_expires, v_caller.id, v_app.organization_id
  );

  v_url := public._portal_origin() || '/pmi-onboarding/' || v_token;

  PERFORM public.campaign_send_one_off(
    -- #renovacao: aprovada recebe o modelo próprio. #2265: em andamento recebe "aqui está o novo link", e não
    -- "recebemos sua candidatura", que pedia cadastro até a quem já é membro.
    p_template_slug := CASE WHEN v_app.status = 'approved' THEN 'pmi_portal_link_approved' ELSE 'pmi_portal_new_link' END,
    p_to_email := v_app.email,
    p_variables := jsonb_build_object(
      'first_name', v_first_name,
      'role_label', v_role_label,
      'chapter', COALESCE(v_app.chapter, 'Núcleo IA & GP'),
      'onboarding_url', v_url,
      'expires_in_days', v_dias
    ),
    p_metadata := jsonb_build_object(
      'source', 'reissue_onboarding_link',
      'application_id', v_app.id,
      'onboarding_token_hash', v_token_hash,
      'application_status', v_app.status,
      'rpc_version', 'i2265_v1'
    )
  );

  INSERT INTO public.admin_audit_log (
    actor_id, action, target_type, target_id, changes, metadata
  ) VALUES (
    v_caller.id,
    'selection.onboarding_link_reissued',
    'selection_application',
    v_app.id,
    jsonb_build_object(
      'token_hash', v_token_hash,
      'expires_in_days', v_dias,
      'application_status', v_app.status
    ),
    jsonb_build_object(
      'source', 'reissue_onboarding_link',
      'rpc_version', 'i2265_v1',
      'incident', 'i2265-sem-caminho-de-volta'
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'dry_run', false,
    'application_id', v_app.id,
    'status', v_app.status,
    'token_hash', v_token_hash,
    'expires_at', v_expires
  );
END;
$function$;
