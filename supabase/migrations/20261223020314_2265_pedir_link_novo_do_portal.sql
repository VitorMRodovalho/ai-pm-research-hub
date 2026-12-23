-- #2265, segunda parte: a pessoa pede o link novo na tela de link vencido, sem depender da gestão.
--
-- 1. request_new_portal_link: o link vencido identifica a candidatura e nada mais. Ele não abre o portal, a função
--    não aceita e-mail por parâmetro, e o link novo vai só para o e-mail da candidatura. A resposta é a mesma para
--    link desconhecido, candidatura encerrada e pedido repetido. Teto: 5 pedidos por hora por IP, 1 link por dia e
--    3 por 30 dias por candidatura, contados na auditoria.
-- 2. O e-mail do link novo e o de candidatura recebida, com o consentimento, os próximos passos e a validade real
--    do link (45 dias, _prazo_do_resultado_do_piloto). Textos aprovados pelo GP em 22/12/2026.

CREATE OR REPLACE FUNCTION public.request_new_portal_link(p_token text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_recebido constant jsonb := jsonb_build_object('success', true, 'state', 'received');
  v_app record;
  v_token text;
  v_hash text;
BEGIN
  IF NOT public.rl_check_and_bump('request_new_portal_link', 5, 3600) THEN
    RETURN jsonb_build_object('success', false, 'state', 'rate_limited');
  END IF;

  SELECT sa.id, sa.applicant_name, sa.email, sa.role_applied, sa.organization_id, vo.title
    INTO v_app
    FROM public.onboarding_tokens t
    JOIN public.selection_applications sa ON sa.id = t.source_id
    LEFT JOIN public.vep_opportunities vo ON vo.opportunity_id = sa.vep_opportunity_id
   WHERE t.token = p_token
     AND t.source_type = 'pmi_application'
     AND t.scopes && ARRAY['profile_completion', 'consent_giving']::text[]
     AND sa.status NOT IN ('withdrawn', 'rejected', 'cancelled', 'converted')
     AND sa.anonymized_at IS NULL
     AND nullif(btrim(sa.email), '') IS NOT NULL;
  IF NOT FOUND THEN
    RETURN v_recebido;
  END IF;

  -- Dois cliques juntos não viram dois e-mails: o segundo espera e encontra o pedido do primeiro na auditoria.
  PERFORM pg_advisory_xact_lock(hashtextextended('request_new_portal_link:' || v_app.id::text, 0));
  IF EXISTS (SELECT 1 FROM public.admin_audit_log l
              WHERE l.target_type = 'selection_application' AND l.target_id = v_app.id
                AND l.action = 'portal.new_link_requested' AND l.created_at > now() - interval '24 hours')
     OR (SELECT count(*) FROM public.admin_audit_log l
          WHERE l.target_type = 'selection_application' AND l.target_id = v_app.id
            AND l.action = 'portal.new_link_requested' AND l.created_at > now() - interval '30 days') >= 3 THEN
    RETURN v_recebido;
  END IF;

  v_token := translate(regexp_replace(encode(extensions.gen_random_bytes(32), 'base64'), '=+$', '', 'g'), '+/', '-_');
  v_hash := encode(extensions.digest(v_token, 'sha256'), 'hex');

  -- O escopo de vídeo só fica para quem foi convidado: quem decide é o trigger da #3371.
  INSERT INTO public.onboarding_tokens (token, source_type, source_id, scopes, issued_at, expires_at, organization_id)
  VALUES (v_token, 'pmi_application', v_app.id, ARRAY['profile_completion', 'video_screening', 'consent_giving'],
          now(), now() + public._prazo_do_resultado_do_piloto(), v_app.organization_id);

  PERFORM public.campaign_send_one_off(
    'pmi_portal_new_link', v_app.email,
    jsonb_build_object(
      'first_name', split_part(btrim(v_app.applicant_name), ' ', 1),
      'role_label', public._rotulo_da_vaga(v_app.title, v_app.role_applied),
      'onboarding_url', public._portal_origin() || '/pmi-onboarding/' || v_token),
    jsonb_build_object('source', 'request_new_portal_link', 'application_id', v_app.id, 'onboarding_token_hash', v_hash));

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (NULL, 'portal.new_link_requested', 'selection_application', v_app.id,
          jsonb_build_object('token_hash', v_hash),
          jsonb_build_object('source', 'request_new_portal_link', 'issue', 2265));

  RETURN v_recebido;
END;
$function$;

REVOKE ALL ON FUNCTION public.request_new_portal_link(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.request_new_portal_link(text) TO anon, authenticated, service_role;

COMMENT ON FUNCTION public.request_new_portal_link(text) IS
  '#2265: a pessoa com o link do portal vencido pede um novo. Vai só para o e-mail da candidatura, com resposta neutra e teto por IP e por candidatura.';

INSERT INTO public.campaign_templates (name, slug, subject, body_html, body_text, target_audience, category, theme, variables)
SELECT 'Link novo do portal, pedido pela pessoa', 'pmi_portal_new_link',
  jsonb_build_object('pt', 'Seu novo link do portal, vaga {{role_label}}', 'en', 'Your new portal link, {{role_label}} opening', 'es', 'Su nuevo enlace del portal, vacante {{role_label}}'),
  jsonb_build_object('pt', '<p>Olá, <b>{{first_name}}</b>!</p><p>Aqui está o novo link do seu portal:</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Abrir o portal</a></p><p>Ele vale por 45 dias ou até sua candidatura ser encerrada. Se você não pediu este link, pode ignorar este e-mail.</p><p>Equipe do Núcleo IA & GP</p>', 'en', '<p>Hi, <b>{{first_name}}</b>!</p><p>Here is the new link to your portal:</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Open the portal</a></p><p>It is valid for 45 days or until your application is closed. If you did not request this link, you can ignore this email.</p><p>Núcleo IA & GP team</p>', 'es', '<p>¡Hola, <b>{{first_name}}</b>!</p><p>Aquí está el nuevo enlace de su portal:</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Abrir el portal</a></p><p>Vale por 45 días o hasta que su candidatura se cierre. Si usted no pidió este enlace, puede ignorar este correo.</p><p>Equipo del Núcleo IA & GP</p>'),
  jsonb_build_object('pt', 'Olá, {{first_name}}!

Aqui está o novo link do seu portal:
{{onboarding_url}}

Ele vale por 45 dias ou até sua candidatura ser encerrada. Se você não pediu este link, pode ignorar este e-mail.

Equipe do Núcleo IA & GP', 'en', 'Hi, {{first_name}}!

Here is the new link to your portal:
{{onboarding_url}}

It is valid for 45 days or until your application is closed. If you did not request this link, you can ignore this email.

Núcleo IA & GP team', 'es', '¡Hola, {{first_name}}!

Aquí está el nuevo enlace de su portal:
{{onboarding_url}}

Vale por 45 días o hasta que su candidatura se cierre. Si usted no pidió este enlace, puede ignorar este correo.

Equipo del Núcleo IA & GP'),
  t.target_audience, t.category, t.theme, '{"first_name": {"type": "text", "required": true}, "role_label": {"type": "text", "required": true}, "onboarding_url": {"type": "text", "required": true}}'::jsonb
  FROM public.campaign_templates t
 WHERE t.slug = 'pmi_welcome_with_token'
   AND NOT EXISTS (SELECT 1 FROM public.campaign_templates WHERE slug = 'pmi_portal_new_link');

UPDATE public.campaign_templates
   SET subject = jsonb_build_object('pt', 'Recebemos sua candidatura à vaga {{role_label}}', 'en', 'We received your application for {{role_label}}', 'es', 'Recibimos su candidatura a la vacante {{role_label}}'),
       body_html = jsonb_build_object('pt', '<p>Olá, <b>{{first_name}}</b>!</p><p>Recebemos sua candidatura à vaga <b>{{role_label}}</b>, do Núcleo IA & GP.</p><p><b>O que fazer agora:</b> complete seu cadastro e decida sobre o consentimento de análise por IA.</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Abrir o portal</a></p><p><b>Sobre o consentimento:</b></p><ul><li>É opcional. Com ou sem ele, sua avaliação e a decisão final seguem normalmente.</li><li>Se você autorizar, a IA gera uma sugestão inicial. Quem avalia e decide são pessoas.</li><li>Vale só para esta candidatura, e você pode revogar no portal.</li></ul><p><b>Próximos passos:</b></p><ol><li>A equipe avalia seu currículo e suas respostas.</li><li>Se você avançar, recebe por e-mail o convite para a próxima etapa, em vídeo ou ao vivo.</li><li>O resultado também chega por e-mail.</li></ol><p>O link vale por 45 dias ou até sua candidatura ser encerrada.</p><p>Equipe do Núcleo IA & GP</p>', 'en', '<p>Hi, <b>{{first_name}}</b>!</p><p>We received your application for <b>{{role_label}}</b> at Núcleo IA & GP.</p><p><b>What to do now:</b> complete your registration and decide on the AI analysis consent.</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Open the portal</a></p><p><b>About the consent:</b></p><ul><li>It is optional. With or without it, your evaluation and the final decision proceed as usual.</li><li>If you authorize it, AI generates an initial suggestion. People evaluate and decide.</li><li>It applies only to this application, and you can revoke it on the portal.</li></ul><p><b>Next steps:</b></p><ol><li>The team evaluates your résumé and your answers.</li><li>If you move forward, you receive an email invitation to the next stage, by video or live.</li><li>The result also arrives by email.</li></ol><p>The link is valid for 45 days or until your application is closed.</p><p>Núcleo IA & GP team</p>', 'es', '<p>¡Hola, <b>{{first_name}}</b>!</p><p>Recibimos su candidatura a la vacante <b>{{role_label}}</b>, del Núcleo IA & GP.</p><p><b>Qué hacer ahora:</b> complete su registro y decida sobre el consentimiento de análisis por IA.</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Abrir el portal</a></p><p><b>Sobre el consentimiento:</b></p><ul><li>Es opcional. Con o sin él, su evaluación y la decisión final siguen normalmente.</li><li>Si usted lo autoriza, la IA genera una sugerencia inicial. Quienes evalúan y deciden son personas.</li><li>Vale solo para esta candidatura, y puede revocarlo en el portal.</li></ul><p><b>Próximos pasos:</b></p><ol><li>El equipo evalúa su currículum y sus respuestas.</li><li>Si usted avanza, recibe por correo electrónico la invitación a la próxima etapa, en video o en vivo.</li><li>El resultado también llega por correo electrónico.</li></ol><p>El enlace vale por 45 días o hasta que su candidatura se cierre.</p><p>Equipo del Núcleo IA & GP</p>'),
       body_text = jsonb_build_object('pt', 'Olá, {{first_name}}!

Recebemos sua candidatura à vaga {{role_label}}, do Núcleo IA & GP.

O que fazer agora: complete seu cadastro e decida sobre o consentimento de análise por IA.
{{onboarding_url}}

Sobre o consentimento:
- É opcional. Com ou sem ele, sua avaliação e a decisão final seguem normalmente.
- Se você autorizar, a IA gera uma sugestão inicial. Quem avalia e decide são pessoas.
- Vale só para esta candidatura, e você pode revogar no portal.

Próximos passos:
1. A equipe avalia seu currículo e suas respostas.
2. Se você avançar, recebe por e-mail o convite para a próxima etapa, em vídeo ou ao vivo.
3. O resultado também chega por e-mail.

O link vale por 45 dias ou até sua candidatura ser encerrada.

Equipe do Núcleo IA & GP', 'en', 'Hi, {{first_name}}!

We received your application for {{role_label}} at Núcleo IA & GP.

What to do now: complete your registration and decide on the AI analysis consent.
{{onboarding_url}}

About the consent:
- It is optional. With or without it, your evaluation and the final decision proceed as usual.
- If you authorize it, AI generates an initial suggestion. People evaluate and decide.
- It applies only to this application, and you can revoke it on the portal.

Next steps:
1. The team evaluates your résumé and your answers.
2. If you move forward, you receive an email invitation to the next stage, by video or live.
3. The result also arrives by email.

The link is valid for 45 days or until your application is closed.

Núcleo IA & GP team', 'es', '¡Hola, {{first_name}}!

Recibimos su candidatura a la vacante {{role_label}}, del Núcleo IA & GP.

Qué hacer ahora: complete su registro y decida sobre el consentimiento de análisis por IA.
{{onboarding_url}}

Sobre el consentimiento:
- Es opcional. Con o sin él, su evaluación y la decisión final siguen normalmente.
- Si usted lo autoriza, la IA genera una sugerencia inicial. Quienes evalúan y deciden son personas.
- Vale solo para esta candidatura, y puede revocarlo en el portal.

Próximos pasos:
1. El equipo evalúa su currículum y sus respuestas.
2. Si usted avanza, recibe por correo electrónico la invitación a la próxima etapa, en video o en vivo.
3. El resultado también llega por correo electrónico.

El enlace vale por 45 días o hasta que su candidatura se cierre.

Equipo del Núcleo IA & GP'),
       updated_at = now()
 WHERE slug = 'pmi_welcome_with_token';

UPDATE public.campaign_templates
   SET subject = jsonb_build_object('pt', 'Recebemos sua candidatura à vaga {{role_label}}', 'en', 'We received your application for {{role_label}}', 'es', 'Recibimos su candidatura a la vacante {{role_label}}'),
       body_html = jsonb_build_object('pt', '<p>Olá, <b>{{first_name}}</b>!</p><p>Recebemos sua candidatura à vaga <b>{{role_label}}</b>, do Núcleo IA & GP.</p><p>Você já é membro, então não precisa refazer o cadastro. No portal, falta só decidir sobre o consentimento de análise por IA.</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Abrir o portal</a></p><p><b>Sobre o consentimento:</b></p><ul><li>É opcional. Com ou sem ele, sua avaliação e a decisão final seguem normalmente.</li><li>Se você autorizar, a IA gera uma sugestão inicial. Quem avalia e decide são pessoas.</li><li>Vale só para esta candidatura, e você pode revogar no portal.</li></ul><p><b>Próximos passos:</b></p><ol><li>A equipe avalia seu currículo e suas respostas.</li><li>Se você avançar, recebe por e-mail o convite para a próxima etapa, em vídeo ou ao vivo.</li><li>O resultado também chega por e-mail.</li></ol><p>O link vale por 45 dias ou até sua candidatura ser encerrada.</p><p>Equipe do Núcleo IA & GP</p>', 'en', '<p>Hi, <b>{{first_name}}</b>!</p><p>We received your application for <b>{{role_label}}</b> at Núcleo IA & GP.</p><p>You are already a member, so there is no registration to redo. On the portal, you only need to decide on the AI analysis consent.</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Open the portal</a></p><p><b>About the consent:</b></p><ul><li>It is optional. With or without it, your evaluation and the final decision proceed as usual.</li><li>If you authorize it, AI generates an initial suggestion. People evaluate and decide.</li><li>It applies only to this application, and you can revoke it on the portal.</li></ul><p><b>Next steps:</b></p><ol><li>The team evaluates your résumé and your answers.</li><li>If you move forward, you receive an email invitation to the next stage, by video or live.</li><li>The result also arrives by email.</li></ol><p>The link is valid for 45 days or until your application is closed.</p><p>Núcleo IA & GP team</p>', 'es', '<p>¡Hola, <b>{{first_name}}</b>!</p><p>Recibimos su candidatura a la vacante <b>{{role_label}}</b>, del Núcleo IA & GP.</p><p>Usted ya es miembro, así que no necesita rehacer el registro. En el portal, solo falta decidir sobre el consentimiento de análisis por IA.</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Abrir el portal</a></p><p><b>Sobre el consentimiento:</b></p><ul><li>Es opcional. Con o sin él, su evaluación y la decisión final siguen normalmente.</li><li>Si usted lo autoriza, la IA genera una sugerencia inicial. Quienes evalúan y deciden son personas.</li><li>Vale solo para esta candidatura, y puede revocarlo en el portal.</li></ul><p><b>Próximos pasos:</b></p><ol><li>El equipo evalúa su currículum y sus respuestas.</li><li>Si usted avanza, recibe por correo electrónico la invitación a la próxima etapa, en video o en vivo.</li><li>El resultado también llega por correo electrónico.</li></ol><p>El enlace vale por 45 días o hasta que su candidatura se cierre.</p><p>Equipo del Núcleo IA & GP</p>'),
       body_text = jsonb_build_object('pt', 'Olá, {{first_name}}!

Recebemos sua candidatura à vaga {{role_label}}, do Núcleo IA & GP.

Você já é membro, então não precisa refazer o cadastro. No portal, falta só decidir sobre o consentimento de análise por IA.
{{onboarding_url}}

Sobre o consentimento:
- É opcional. Com ou sem ele, sua avaliação e a decisão final seguem normalmente.
- Se você autorizar, a IA gera uma sugestão inicial. Quem avalia e decide são pessoas.
- Vale só para esta candidatura, e você pode revogar no portal.

Próximos passos:
1. A equipe avalia seu currículo e suas respostas.
2. Se você avançar, recebe por e-mail o convite para a próxima etapa, em vídeo ou ao vivo.
3. O resultado também chega por e-mail.

O link vale por 45 dias ou até sua candidatura ser encerrada.

Equipe do Núcleo IA & GP', 'en', 'Hi, {{first_name}}!

We received your application for {{role_label}} at Núcleo IA & GP.

You are already a member, so there is no registration to redo. On the portal, you only need to decide on the AI analysis consent.
{{onboarding_url}}

About the consent:
- It is optional. With or without it, your evaluation and the final decision proceed as usual.
- If you authorize it, AI generates an initial suggestion. People evaluate and decide.
- It applies only to this application, and you can revoke it on the portal.

Next steps:
1. The team evaluates your résumé and your answers.
2. If you move forward, you receive an email invitation to the next stage, by video or live.
3. The result also arrives by email.

The link is valid for 45 days or until your application is closed.

Núcleo IA & GP team', 'es', '¡Hola, {{first_name}}!

Recibimos su candidatura a la vacante {{role_label}}, del Núcleo IA & GP.

Usted ya es miembro, así que no necesita rehacer el registro. En el portal, solo falta decidir sobre el consentimiento de análisis por IA.
{{onboarding_url}}

Sobre el consentimiento:
- Es opcional. Con o sin él, su evaluación y la decisión final siguen normalmente.
- Si usted lo autoriza, la IA genera una sugerencia inicial. Quienes evalúan y deciden son personas.
- Vale solo para esta candidatura, y puede revocarlo en el portal.

Próximos pasos:
1. El equipo evalúa su currículum y sus respuestas.
2. Si usted avanza, recibe por correo electrónico la invitación a la próxima etapa, en video o en vivo.
3. El resultado también llega por correo electrónico.

El enlace vale por 45 días o hasta que su candidatura se cierre.

Equipo del Núcleo IA & GP'),
       updated_at = now()
 WHERE slug = 'pmi_application_member_received';
