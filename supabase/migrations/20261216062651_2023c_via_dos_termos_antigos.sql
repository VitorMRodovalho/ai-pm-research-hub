-- #2023, opcao C (decisao de 28/08): a via dos termos contra-assinados ANTES de ligar a entrega automatica.
-- Texto aprovado pelo GP em 16/12/2026. Os termos antigos foram assinados ha meses: o e-mail nao fala em
-- contra-assinatura recem-feita nem em pedir tribo; so entrega a via e diz que nao ha nada a fazer.
-- _term_delivery_enqueue escolhe o modelo pela data: contra-assinado antes de site_config.term_delivery_email.since
-- recebe 'volunteer_term_copy_backfill'. Assinaturas das funcoes nao mudam; o gatilho e send_term_copy seguem iguais.
-- O anexo e montado pela EF a partir de audience_filter.source = 'term_delivery', independente do modelo.

INSERT INTO public.campaign_templates (name, slug, subject, body_html, body_text, target_audience, category, theme, variables)
SELECT 'Via assinada do Termo de Voluntariado (termos anteriores)', 'volunteer_term_copy_backfill',
  jsonb_build_object(
    'pt', 'A sua via do Termo de Voluntariado, assinada pelas duas partes',
    'en', 'Your copy of the Volunteer Agreement, signed by both parties',
    'es', 'Su copia del Término de Voluntariado, firmada por las dos partes'),
  jsonb_build_object(
    'pt', '<p>Olá, <b>{{first_name}}</b>!</p><p>Você assinou o Termo de Voluntariado do Núcleo IA & GP, e o {{chapter}} o contra-assinou. Até aqui, a via assinada ficava só dentro da plataforma; agora cada parte guarda a sua, e a sua segue em anexo (código de verificação <b>{{verification_code}}</b>).</p><p>Guarde esta cópia: ela é sua e não depende da plataforma. Você não precisa fazer nada.</p><p>Equipe do Núcleo IA & GP</p>',
    'en', '<p>Hi, <b>{{first_name}}</b>!</p><p>You signed the Núcleo IA & GP Volunteer Agreement, and {{chapter}} counter-signed it. Until now, the signed copy was kept only inside the platform; now each party keeps its own, and yours is attached (verification code <b>{{verification_code}}</b>).</p><p>Keep this copy: it is yours and does not depend on the platform. You do not need to do anything.</p><p>Núcleo IA & GP team</p>',
    'es', '<p>¡Hola, <b>{{first_name}}</b>!</p><p>Usted firmó el Término de Voluntariado del Núcleo IA & GP, y {{chapter}} lo contrafirmó. Hasta ahora, la copia firmada quedaba solo dentro de la plataforma; ahora cada parte guarda la suya, y la suya va adjunta (código de verificación <b>{{verification_code}}</b>).</p><p>Guarde esta copia: es suya y no depende de la plataforma. No necesita hacer nada.</p><p>Equipo del Núcleo IA & GP</p>'),
  jsonb_build_object(
    'pt', E'Olá, {{first_name}}!\n\nVocê assinou o Termo de Voluntariado do Núcleo IA & GP, e o {{chapter}} o contra-assinou. Até aqui, a via assinada ficava só dentro da plataforma; agora cada parte guarda a sua, e a sua segue em anexo (código de verificação {{verification_code}}).\n\nGuarde esta cópia: ela é sua e não depende da plataforma. Você não precisa fazer nada.\n\nEquipe do Núcleo IA & GP',
    'en', E'Hi, {{first_name}}!\n\nYou signed the Núcleo IA & GP Volunteer Agreement, and {{chapter}} counter-signed it. Until now, the signed copy was kept only inside the platform; now each party keeps its own, and yours is attached (verification code {{verification_code}}).\n\nKeep this copy: it is yours and does not depend on the platform. You do not need to do anything.\n\nNúcleo IA & GP team',
    'es', E'¡Hola, {{first_name}}!\n\nUsted firmó el Término de Voluntariado del Núcleo IA & GP, y {{chapter}} lo contrafirmó. Hasta ahora, la copia firmada quedaba solo dentro de la plataforma; ahora cada parte guarda la suya, y la suya va adjunta (código de verificación {{verification_code}}).\n\nGuarde esta copia: es suya y no depende de la plataforma. No necesita hacer nada.\n\nEquipo del Núcleo IA & GP'),
  t.target_audience, t.category, t.theme,
  jsonb_build_object(
    'first_name', jsonb_build_object('type', 'text', 'required', true),
    'chapter', jsonb_build_object('type', 'text', 'required', true),
    'verification_code', jsonb_build_object('type', 'text', 'required', true),
    'certificate_id', jsonb_build_object('type', 'text', 'required', true))
FROM public.campaign_templates t
WHERE t.slug = 'volunteer_term_countersigned'
  AND NOT EXISTS (SELECT 1 FROM public.campaign_templates WHERE slug = 'volunteer_term_copy_backfill');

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
  v_since timestamptz;
  v_template text;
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

  -- #2023 (opcao C): o termo contra-assinado ANTES de o GP ligar a entrega automatica recebe o texto dos termos
  -- antigos (assinado ha meses, nao pede tribo). Depois do corte, o texto da contra-assinatura recem-feita.
  SELECT (sc.value->>'since')::timestamptz INTO v_since
    FROM public.site_config sc WHERE sc.key = 'term_delivery_email';
  v_template := CASE WHEN v_since IS NOT NULL AND v_cert.counter_signed_at < v_since
                     THEN 'volunteer_term_copy_backfill' ELSE 'volunteer_term_countersigned' END;

  IF p_dry_run THEN
    RETURN jsonb_build_object('success', true, 'dry_run', true, 'certificate_id', p_certificate_id,
      'member_id', v_member.id, 'verification_code', v_cert.verification_code,
      'language', COALESCE(v_cert.language, 'pt-BR'), 'chapter', v_chapter, 'template', v_template);
  END IF;

  v_send := public.campaign_send_one_off(
    p_template_slug := v_template,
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

NOTIFY pgrst, 'reload schema';
