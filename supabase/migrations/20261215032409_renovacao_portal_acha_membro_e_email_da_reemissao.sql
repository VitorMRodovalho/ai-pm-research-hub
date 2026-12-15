-- Renovacao 2027 (item interno 66): o portal acha o membro pelo pmi_id e a reemissao em candidatura aprovada
-- deixa de mandar "Recebemos sua candidatura".
-- (1) _portal_member_for_application ganha o ramo (c), pelo pmi_id, so com um membro.
-- (2) modelo novo pmi_portal_link_approved (pt/en/es), com os mesmos publico, categoria, tema e variaveis do
--     de boas-vindas.
-- (3) reissue_onboarding_link escolhe o modelo pelo status. Escopos, portao, auditoria e contagem de links vivos
--     ficam como estavam.

CREATE OR REPLACE FUNCTION public._portal_member_for_application(p_application_id uuid)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_member_id uuid;
BEGIN
  -- (a) vinculo ESTRUTURAL: candidatura -> engagement -> person -> member. Imune ao e-mail velho.
  SELECT m.id INTO v_member_id
    FROM public.engagements e
    JOIN public.members m ON m.person_id = e.person_id
   WHERE e.selection_application_id = p_application_id
   ORDER BY e.created_at
   LIMIT 1;

  IF v_member_id IS NOT NULL THEN
    RETURN v_member_id;
  END IF;

  -- (b) fallback por e-mail. Alcanca as candidaturas aprovadas antes de o engagement existir
  -- (medido: 7 de 105 so resolvem por aqui).
  SELECT m.id INTO v_member_id
    FROM public.selection_applications sa
    JOIN public.members m ON lower(m.email) = lower(sa.email)
   WHERE sa.id = p_application_id
   LIMIT 1;

  IF v_member_id IS NOT NULL THEN
    RETURN v_member_id;
  END IF;

  -- (c) #renovacao: fallback pelo pmi_id, so quando ele aponta UM membro. A renovacao de quem trocou de
  -- e-mail no VEP chegava aqui sem engagement e sem e-mail igual: o portal dizia "Criar meu acesso" a quem
  -- ja tinha conta (medido em 15/12: 1 candidatura aprovada nesse estado, e o pmi_id resolve as 1).
  SELECT min(m.id::text)::uuid INTO v_member_id
    FROM public.selection_applications sa
    JOIN public.members m ON m.pmi_id IS NOT NULL AND m.pmi_id::text = sa.pmi_id::text
   WHERE sa.id = p_application_id
  HAVING count(*) = 1;

  RETURN v_member_id;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public._portal_member_for_application(uuid) FROM PUBLIC, anon, authenticated;

INSERT INTO public.campaign_templates (name, slug, subject, body_html, body_text, target_audience, category, theme, variables)
SELECT 'Link do portal para candidatura aprovada', 'pmi_portal_link_approved',
  jsonb_build_object(
    'pt', 'Seu link do portal do Núcleo IA & GP',
    'en', 'Your Núcleo IA & GP portal link',
    'es', 'Su enlace al portal del Núcleo IA & GP'),
  jsonb_build_object(
    'pt', '<p>Olá, <b>{{first_name}}</b>!</p><p>Aqui está o link do seu portal no Núcleo IA & GP, da vaga <b>{{role_label}}</b>. Sua candidatura já está aprovada.</p><p>No portal você vê com qual e-mail entrar na plataforma e o que falta, se faltar algo.</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Abrir o portal</a></p><p><small>O link expira em {{expires_in_days}} dias.</small></p><p>Equipe do Núcleo IA & GP</p>',
    'en', '<p>Hi, <b>{{first_name}}</b>!</p><p>Here is the link to your Núcleo IA & GP portal, for the <b>{{role_label}}</b> opening. Your application is already approved.</p><p>The portal shows which e-mail to sign in with and what is left to do, if anything.</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Open the portal</a></p><p><small>The link expires in {{expires_in_days}} days.</small></p><p>Núcleo IA & GP team</p>',
    'es', '<p>¡Hola, <b>{{first_name}}</b>!</p><p>Aquí está el enlace a su portal del Núcleo IA & GP, de la vacante <b>{{role_label}}</b>. Su candidatura ya está aprobada.</p><p>En el portal verá con qué correo ingresar a la plataforma y lo que falta, si falta algo.</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Abrir el portal</a></p><p><small>El enlace expira en {{expires_in_days}} días.</small></p><p>Equipo del Núcleo IA & GP</p>'),
  jsonb_build_object(
    'pt', E'Olá, {{first_name}}!\n\nAqui está o link do seu portal no Núcleo IA & GP, da vaga {{role_label}}. Sua candidatura já está aprovada.\n\nNo portal você vê com qual e-mail entrar na plataforma e o que falta, se faltar algo:\n{{onboarding_url}}\n\nO link expira em {{expires_in_days}} dias.\n\nEquipe do Núcleo IA & GP',
    'en', E'Hi, {{first_name}}!\n\nHere is the link to your Núcleo IA & GP portal, for the {{role_label}} opening. Your application is already approved.\n\nThe portal shows which e-mail to sign in with and what is left to do, if anything:\n{{onboarding_url}}\n\nThe link expires in {{expires_in_days}} days.\n\nNúcleo IA & GP team',
    'es', E'¡Hola, {{first_name}}!\n\nAquí está el enlace a su portal del Núcleo IA & GP, de la vacante {{role_label}}. Su candidatura ya está aprobada.\n\nEn el portal verá con qué correo ingresar a la plataforma y lo que falta, si falta algo:\n{{onboarding_url}}\n\nEl enlace expira en {{expires_in_days}} días.\n\nEquipo del Núcleo IA & GP'),
  t.target_audience, t.category, t.theme, t.variables
FROM public.campaign_templates t
WHERE t.slug = 'pmi_welcome_with_token'
  AND NOT EXISTS (SELECT 1 FROM public.campaign_templates WHERE slug = 'pmi_portal_link_approved');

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
  SELECT count(*) INTO v_ativos
  FROM public.onboarding_tokens t
  WHERE t.source_id = v_app.id
    AND t.source_type = 'pmi_application'
    AND t.scopes @> ARRAY['profile_completion']::text[]
    AND t.expires_at > now();

  IF v_ativos > 0 AND NOT p_dry_run THEN
    RETURN jsonb_build_object(
      'success', false,
      'reason', 'link_ativo_existente',
      'detail', format('%s link(s) de onboarding ainda valido(s); reemitir criaria ambiguidade', v_ativos),
      'application_id', v_app.id
    );
  END IF;

  v_first_name := split_part(v_app.applicant_name, ' ', 1);
  -- Mesmo rótulo do e-mail de boas-vindas do worker (openingLabel, #2847): o título da vaga sem o sufixo do
  -- Núcleo; sem vaga, o mapa por role_applied.
  v_role_label := public._rotulo_da_vaga(v_app.opportunity_title, v_app.role_applied);
  v_expires := now() + (p_ttl_days || ' days')::interval;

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
    -- #renovacao: candidatura ja aprovada nao recebe "Recebemos sua candidatura". O modelo de boas-vindas e de
    -- quem acabou de se candidatar; a reemissao em aprovada (12/12) mandou esse texto a membro que estava renovando.
    p_template_slug := CASE WHEN v_app.status = 'approved' THEN 'pmi_portal_link_approved' ELSE 'pmi_welcome_with_token' END,
    p_to_email := v_app.email,
    p_variables := jsonb_build_object(
      'first_name', v_first_name,
      'role_label', v_role_label,
      'chapter', COALESCE(v_app.chapter, 'Núcleo IA & GP'),
      'onboarding_url', v_url,
      'expires_in_days', p_ttl_days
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
      'expires_in_days', p_ttl_days,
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
