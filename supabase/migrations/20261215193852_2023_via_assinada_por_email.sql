-- #2023 + #1952: a via assinada do Termo de Voluntariado vai por e-mail ao voluntario, com o PDF em anexo,
-- quando o Termo fica completo (contra-assinado e com o PDF ja renderizado com as duas assinaturas).
--
-- Decisoes que este arquivo segue:
--   * 27/08 (parecer + mudanca de desenho): o voluntario recebe a via por e-mail, Art. 7, V; as instituicoes
--     recebem por Drive restrito (fatia separada).
--   * 28/08 (backfill B depois C): so os termos contra-assinados DEPOIS de ligar vao automaticamente; os antigos
--     ficam para lotes monitorados. Por isso a chave `term_delivery_email` nasce DESLIGADA e com `since`: ligar
--     e um ato do GP, e o corte e o momento em que ele liga.
--   * 15/12 (#1950): o pedido de tribo pelo proprio membro e o fluxo oficial; o e-mail aponta a area de trabalho,
--     onde o pedido e feito. O e-mail NAO diz "liberado": a liberacao e a resposta do lider.
--
-- O envio reaproveita o caminho avulso (campaign_send_one_off -> send-campaign), que ja respeita o teto diario,
-- a supressao e o webhook de entrega. O anexo e montado pela EF a partir do certificado (nunca de um caminho
-- vindo de quem chamou), e o registro de entrega (#2044) e gravado so depois que o provedor aceitou.

-- (1) modelo do e-mail (pt/en/es). Texto revisado pelo GP antes de ligar a chave.
INSERT INTO public.campaign_templates (name, slug, subject, body_html, body_text, target_audience, category, theme, variables)
SELECT 'Via assinada do Termo de Voluntariado', 'volunteer_term_countersigned',
  jsonb_build_object(
    'pt', 'Seu Termo de Voluntariado está completo: a sua via segue em anexo',
    'en', 'Your Volunteer Agreement is complete: your copy is attached',
    'es', 'Su Término de Voluntariado está completo: su copia va adjunta'),
  jsonb_build_object(
    'pt', '<p>Olá, <b>{{first_name}}</b>!</p><p>O {{chapter}} contra-assinou o seu Termo de Voluntariado. Com as duas assinaturas, o Termo está completo.</p><p>A sua via assinada segue em anexo (código de verificação <b>{{verification_code}}</b>). Guarde esta cópia: ela é sua e não depende da plataforma.</p><p><b>Próximo passo:</b> na sua área de trabalho você vê o que falta. Se você ainda não tem tribo, é por lá que pede a entrada, e o líder responde.</p><p><a href="{{workspace_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Abrir minha área de trabalho</a></p><p>Equipe do Núcleo IA & GP</p>',
    'en', '<p>Hi, <b>{{first_name}}</b>!</p><p>{{chapter}} has counter-signed your Volunteer Agreement. With both signatures, the Agreement is complete.</p><p>Your signed copy is attached (verification code <b>{{verification_code}}</b>). Keep this copy: it is yours and does not depend on the platform.</p><p><b>Next step:</b> your workspace shows what is left to do. If you do not have a tribe yet, that is where you request one, and the leader answers.</p><p><a href="{{workspace_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Open my workspace</a></p><p>Núcleo IA & GP team</p>',
    'es', '<p>¡Hola, <b>{{first_name}}</b>!</p><p>{{chapter}} contrafirmó su Término de Voluntariado. Con las dos firmas, el Término está completo.</p><p>Su copia firmada va adjunta (código de verificación <b>{{verification_code}}</b>). Guarde esta copia: es suya y no depende de la plataforma.</p><p><b>Próximo paso:</b> en su área de trabajo verá lo que falta. Si aún no tiene tribu, allí solicita el ingreso, y el líder responde.</p><p><a href="{{workspace_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Abrir mi área de trabajo</a></p><p>Equipo del Núcleo IA & GP</p>'),
  jsonb_build_object(
    'pt', E'Olá, {{first_name}}!\n\nO {{chapter}} contra-assinou o seu Termo de Voluntariado. Com as duas assinaturas, o Termo está completo.\n\nA sua via assinada segue em anexo (código de verificação {{verification_code}}). Guarde esta cópia: ela é sua e não depende da plataforma.\n\nPróximo passo: na sua área de trabalho você vê o que falta. Se você ainda não tem tribo, é por lá que pede a entrada, e o líder responde:\n{{workspace_url}}\n\nEquipe do Núcleo IA & GP',
    'en', E'Hi, {{first_name}}!\n\n{{chapter}} has counter-signed your Volunteer Agreement. With both signatures, the Agreement is complete.\n\nYour signed copy is attached (verification code {{verification_code}}). Keep this copy: it is yours and does not depend on the platform.\n\nNext step: your workspace shows what is left to do. If you do not have a tribe yet, that is where you request one, and the leader answers:\n{{workspace_url}}\n\nNúcleo IA & GP team',
    'es', E'¡Hola, {{first_name}}!\n\n{{chapter}} contrafirmó su Término de Voluntariado. Con las dos firmas, el Término está completo.\n\nSu copia firmada va adjunta (código de verificación {{verification_code}}). Guarde esta copia: es suya y no depende de la plataforma.\n\nPróximo paso: en su área de trabajo verá lo que falta. Si aún no tiene tribu, allí solicita el ingreso, y el líder responde:\n{{workspace_url}}\n\nEquipo del Núcleo IA & GP'),
  t.target_audience, 'onboarding', t.theme,
  jsonb_build_object(
    'first_name', jsonb_build_object('type', 'text', 'required', true),
    'chapter', jsonb_build_object('type', 'text', 'required', true),
    'verification_code', jsonb_build_object('type', 'text', 'required', true),
    'workspace_url', jsonb_build_object('type', 'text', 'required', true),
    'certificate_id', jsonb_build_object('type', 'text', 'required', true))
FROM public.campaign_templates t
WHERE t.slug = 'pmi_portal_link_approved'
  AND NOT EXISTS (SELECT 1 FROM public.campaign_templates WHERE slug = 'volunteer_term_countersigned');

-- (2) chave: nasce desligada. Ligar = UPDATE com enabled=true e since=now(), decisao do GP.
INSERT INTO public.site_config (key, value)
VALUES ('term_delivery_email', '{"enabled": false, "since": null}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- (3) nucleo: confere o termo e enfileira UM envio. Interno (sem grant), chamado pelo gatilho e pela RPC.
CREATE OR REPLACE FUNCTION public._term_delivery_enqueue(p_certificate_id uuid, p_dry_run boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_cert record;
  v_member record;
  v_delivered_at timestamptz;
  v_recent_send timestamptz;
  v_chapter text;
  v_send jsonb;
BEGIN
  SELECT c.id, c.type, c.status, c.counter_signed_at, c.pdf_url, c.verification_code, c.language,
         c.member_id, c.content_snapshot
    INTO v_cert
  FROM public.certificates c WHERE c.id = p_certificate_id;

  IF v_cert.id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'reason', 'not_found');
  END IF;
  IF v_cert.type IS DISTINCT FROM 'volunteer_agreement' THEN
    RETURN jsonb_build_object('success', false, 'reason', 'nao_e_termo');
  END IF;
  IF v_cert.status IS DISTINCT FROM 'issued' THEN
    RETURN jsonb_build_object('success', false, 'reason', 'termo_nao_vigente', 'status', v_cert.status);
  END IF;
  -- o parecer condiciona a entrega ao documento com AS DUAS assinaturas (#2022)
  IF v_cert.counter_signed_at IS NULL THEN
    RETURN jsonb_build_object('success', false, 'reason', 'sem_contra_assinatura');
  END IF;
  -- a contra-assinatura zera pdf_url e o PDF e renderizado de novo; sem ele, nao ha o que anexar
  IF v_cert.pdf_url IS NULL THEN
    RETURN jsonb_build_object('success', false, 'reason', 'pdf_ainda_nao_gerado');
  END IF;

  SELECT max((a.changes->>'delivered_at')::timestamptz) INTO v_delivered_at
  FROM public.admin_audit_log a
  WHERE a.action = 'certificate.delivered' AND a.target_id = p_certificate_id
    AND a.changes->>'channel' = 'email' AND a.changes->>'recipient_kind' = 'volunteer';
  IF v_delivered_at IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'reason', 'ja_entregue', 'entregue_em', v_delivered_at);
  END IF;

  -- envio enfileirado nas ultimas 24 h ainda pode estar a caminho: nao duplica
  SELECT max(s.created_at) INTO v_recent_send
  FROM public.campaign_sends s
  WHERE s.audience_filter->>'source' = 'term_delivery'
    AND s.audience_filter->'variables'->>'certificate_id' = p_certificate_id::text
    AND s.created_at > now() - interval '24 hours';
  IF v_recent_send IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'reason', 'envio_recente', 'enfileirado_em', v_recent_send);
  END IF;

  SELECT m.id, m.email, m.name INTO v_member FROM public.members m WHERE m.id = v_cert.member_id;
  IF v_member.email IS NULL OR btrim(v_member.email) = '' THEN
    RETURN jsonb_build_object('success', false, 'reason', 'sem_email');
  END IF;

  v_chapter := COALESCE(
    v_cert.content_snapshot->>'contracting_chapter',
    (SELECT 'PMI-' || cr.chapter_code FROM public.chapter_registry cr
      WHERE cr.is_contracting_chapter AND cr.is_active LIMIT 1),
    'PMI-GO');

  IF p_dry_run THEN
    RETURN jsonb_build_object('success', true, 'dry_run', true, 'certificate_id', p_certificate_id,
      'member_id', v_member.id, 'verification_code', v_cert.verification_code,
      'language', COALESCE(v_cert.language, 'pt-BR'), 'chapter', v_chapter);
  END IF;

  v_send := public.campaign_send_one_off(
    p_template_slug := 'volunteer_term_countersigned',
    p_to_email := v_member.email,
    p_variables := jsonb_build_object(
      'first_name', split_part(btrim(v_member.name), ' ', 1),
      'chapter', v_chapter,
      'verification_code', v_cert.verification_code,
      'workspace_url', public._portal_origin() || '/workspace',
      'certificate_id', p_certificate_id::text),
    p_metadata := jsonb_build_object(
      'source', 'term_delivery',
      'language', COALESCE(v_cert.language, 'pt-BR'),
      'recipient_name', v_member.name,
      'certificate_id', p_certificate_id));

  RETURN jsonb_build_object('success', true, 'dry_run', false, 'certificate_id', p_certificate_id,
    'member_id', v_member.id, 'send_id', v_send->>'send_id');
END;
$function$;

REVOKE ALL ON FUNCTION public._term_delivery_enqueue(uuid, boolean) FROM PUBLIC, anon, authenticated;

-- (4) RPC da gestao: enviar a via de um termo especifico (teste de 1, reenvio, lote C do backfill).
--     Ignora a chave de proposito: e um ato nominal de quem tem manage_member, auditado.
CREATE OR REPLACE FUNCTION public.send_term_copy(p_certificate_id uuid, p_dry_run boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller uuid;
  v_res jsonb;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller IS NULL OR NOT public.can_by_member(v_caller, 'manage_member') THEN
    RETURN jsonb_build_object('success', false, 'reason', 'not_authorized');
  END IF;

  v_res := public._term_delivery_enqueue(p_certificate_id, p_dry_run);

  IF NOT p_dry_run AND (v_res->>'success')::boolean THEN
    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes)
    VALUES (v_caller, 'certificate.delivery_requested', 'certificate', p_certificate_id,
      jsonb_build_object('send_id', v_res->>'send_id', 'channel', 'email', 'recipient_kind', 'volunteer'));
  END IF;

  RETURN v_res;
END;
$function$;

REVOKE ALL ON FUNCTION public.send_term_copy(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.send_term_copy(uuid, boolean) TO authenticated, service_role;

-- (5) gatilho: o PDF com as duas assinaturas acabou de ficar pronto. So age com a chave ligada e para termo
--     contra-assinado a partir do `since` (os anteriores sao o backfill, decisao de 28/08). Falha no
--     enfileiramento nunca derruba a gravacao do PDF.
CREATE OR REPLACE FUNCTION public._trg_term_delivery_on_pdf()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_cfg jsonb;
  v_since timestamptz;
BEGIN
  SELECT c.value INTO v_cfg FROM public.site_config c WHERE c.key = 'term_delivery_email';
  IF COALESCE((v_cfg->>'enabled')::boolean, false) IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  v_since := NULLIF(v_cfg->>'since', '')::timestamptz;
  IF v_since IS NULL OR NEW.counter_signed_at < v_since THEN
    RETURN NULL;
  END IF;

  BEGIN
    PERFORM public._term_delivery_enqueue(NEW.id, false);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'term_delivery: enfileiramento falhou para o certificado %: %', NEW.id, SQLERRM;
  END;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public._trg_term_delivery_on_pdf() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER trg_term_delivery_on_pdf
  AFTER UPDATE OF pdf_url ON public.certificates
  FOR EACH ROW
  WHEN (OLD.pdf_url IS NULL AND NEW.pdf_url IS NOT NULL
        AND NEW.type = 'volunteer_agreement' AND NEW.status = 'issued'
        AND NEW.counter_signed_at IS NOT NULL)
  EXECUTE FUNCTION public._trg_term_delivery_on_pdf();
