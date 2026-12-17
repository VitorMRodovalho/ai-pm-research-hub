-- #3371 fase 1b: o convite do vídeo pode sair depois da PRIMEIRA objetiva, quando ela passa do corte com folga
-- (decisão do GP em 17/12/2026).
--
-- Medido em 17/12/2026, nas 166 candidaturas da trilha geral com as duas objetivas: a 1ª e a 2ª diferem 12,3 pontos
-- em média. Com o convite cedo a partir de corte + 12, 53 das 68 que passaram no fim teriam começado o vídeo em
-- paralelo, e 1 teria gravado e caído abaixo do corte.
--
-- Regras (as 4 do GP):
--   1. folga sobre o corte da candidatura (pert_target_score) no momento do convite: site_config
--      'selection_early_video_invite'.margin, 12 na decisão;
--   2. o e-mail diz que a candidatura ainda depende da segunda avaliação (template próprio);
--   3. o avaliador só avalia o vídeo depois que a 2ª objetiva confirma o corte: a confirmação é carimbada aqui
--      (cutoff_approved_email_sent_at), e o aviso ao avaliador é a fase 3;
--   4. a entrevista ao vivo segue condicionada às duas objetivas: nada aqui toca o caminho do ao vivo.
--
-- Escopo: trilha geral, papel 'researcher' (o mesmo do corte automático), formato 'video'.
-- A chave nasce DESLIGADA: o GP liga depois de aprovar o texto do e-mail.

INSERT INTO public.site_config (key, value)
SELECT 'selection_early_video_invite', '{"enabled": false, "margin": 12}'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM public.site_config WHERE key = 'selection_early_video_invite');

INSERT INTO public.campaign_templates (name, slug, subject, body_html, body_text, target_audience, category, theme, variables)
SELECT 'Convite cedo para a entrevista em vídeo (depois da 1ª objetiva)', 'selection_video_invite_early',
       jsonb_build_object(
         'pt', '{{first_name}}, você já pode gravar a entrevista em vídeo da vaga {{role_label}}',
         'en', '{{first_name}}, you can already record the video interview for {{role_label}}',
         'es', '{{first_name}}, ya puede grabar la entrevista en video de la vacante {{role_label}}'),
       jsonb_build_object(
         'pt', '<p>Olá, {{first_name}}!</p><p>Sua candidatura à vaga <strong>{{role_label}}</strong> passou bem na primeira avaliação objetiva. Ela ainda depende da segunda avaliação, que confirma se você segue no processo.</p><p>Para ganhar tempo, você já pode responder às perguntas da entrevista em vídeo, pelo portal do candidato, no horário que for melhor para você. Se a segunda avaliação não confirmar, o vídeo não é usado, e você recebe o resultado do processo como todos os candidatos.</p><p><strong>Prazo:</strong> até {{due_date}}.</p><p><a href="{{onboarding_url}}" style="display:inline-block;padding:12px 24px;background:#003B5C;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Abrir o portal</a></p><p><strong>Prefere conversar ao vivo?</strong> No mesmo portal, escolha a entrevista ao vivo. Não precisa justificar. A conversa ao vivo é marcada depois da segunda avaliação.</p><p>O link é pessoal e vale até {{due_date}}. Se ele não abrir, copie e cole no navegador:<br><code>{{onboarding_url}}</code></p><p style="font-size:13px;color:#666;">Caso não tenha mais interesse em seguir no processo seletivo, registre a desistência (withdraw) desta vaga no portal do PMI, em <a href="https://volunteer.pmi.org">volunteer.pmi.org</a>.</p><p>Atenciosamente,<br>Equipe de Seleção, Núcleo IA &amp; GP</p>',
         'en', '<p>Hi, {{first_name}}!</p><p>Your application for <strong>{{role_label}}</strong> did well in the first objective review. It still depends on the second review, which confirms whether you move on in the process.</p><p>To save time, you can already answer the interview questions on video, in the candidate portal, at the time that suits you best. If the second review does not confirm it, the video is not used, and you receive the result of the process like every other candidate.</p><p><strong>Deadline:</strong> by {{due_date}} (day/month/year).</p><p><a href="{{onboarding_url}}" style="display:inline-block;padding:12px 24px;background:#003B5C;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Open the portal</a></p><p><strong>Would you rather talk live?</strong> In the same portal, choose the live interview. No reason needed. The live conversation is scheduled after the second review.</p><p>The link is personal and valid until {{due_date}}. If it does not open, copy and paste it into your browser:<br><code>{{onboarding_url}}</code></p><p style="font-size:13px;color:#666;">If you are no longer interested in the selection process, please withdraw from this opening in the PMI portal at <a href="https://volunteer.pmi.org">volunteer.pmi.org</a>.</p><p>Best regards,<br>Selection Team, Núcleo IA &amp; GP</p>',
         'es', '<p>¡Hola, {{first_name}}!</p><p>Su candidatura a la vacante <strong>{{role_label}}</strong> tuvo un buen resultado en la primera evaluación objetiva. Todavía depende de la segunda evaluación, que confirma si usted sigue en el proceso.</p><p>Para ganar tiempo, ya puede responder las preguntas de la entrevista en video, en el portal del candidato, en el horario que le resulte mejor. Si la segunda evaluación no lo confirma, el video no se usa, y usted recibe el resultado del proceso como todos los candidatos.</p><p><strong>Plazo:</strong> hasta el {{due_date}} (día/mes/año).</p><p><a href="{{onboarding_url}}" style="display:inline-block;padding:12px 24px;background:#003B5C;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Abrir el portal</a></p><p><strong>¿Prefiere conversar en vivo?</strong> En el mismo portal, elija la entrevista en vivo. No necesita justificarlo. La conversación en vivo se agenda después de la segunda evaluación.</p><p>El enlace es personal y vale hasta el {{due_date}}. Si no abre, cópielo y péguelo en el navegador:<br><code>{{onboarding_url}}</code></p><p style="font-size:13px;color:#666;">Si ya no tiene interés en seguir en el proceso de selección, registre el retiro (withdraw) de esta vacante en el portal del PMI, en <a href="https://volunteer.pmi.org">volunteer.pmi.org</a>.</p><p>Atentamente,<br>Equipo de Selección, Núcleo IA &amp; GP</p>'),
       jsonb_build_object(
         'pt', E'Olá, {{first_name}}!\n\nSua candidatura à vaga {{role_label}} passou bem na primeira avaliação objetiva. Ela ainda depende da segunda avaliação, que confirma se você segue no processo.\n\nPara ganhar tempo, você já pode responder às perguntas da entrevista em vídeo, pelo portal do candidato: {{onboarding_url}}\n\nSe a segunda avaliação não confirmar, o vídeo não é usado, e você recebe o resultado do processo como todos os candidatos.\n\nPrazo: até {{due_date}}.\n\nPrefere conversar ao vivo? No mesmo portal, escolha a entrevista ao vivo. Não precisa justificar. A conversa ao vivo é marcada depois da segunda avaliação.\n\nSe não tiver mais interesse, faça a desistência (withdraw) da vaga em volunteer.pmi.org.',
         'en', E'Hi, {{first_name}}!\n\nYour application for {{role_label}} did well in the first objective review. It still depends on the second review, which confirms whether you move on in the process.\n\nTo save time, you can already answer the interview questions on video, in the candidate portal: {{onboarding_url}}\n\nIf the second review does not confirm it, the video is not used, and you receive the result of the process like every other candidate.\n\nDeadline: by {{due_date}} (day/month/year).\n\nWould you rather talk live? In the same portal, choose the live interview. No reason needed. The live conversation is scheduled after the second review.\n\nIf you are no longer interested, withdraw from the opening at volunteer.pmi.org.',
         'es', E'¡Hola, {{first_name}}!\n\nSu candidatura a la vacante {{role_label}} tuvo un buen resultado en la primera evaluación objetiva. Todavía depende de la segunda evaluación, que confirma si usted sigue en el proceso.\n\nPara ganar tiempo, ya puede responder las preguntas de la entrevista en video, en el portal del candidato: {{onboarding_url}}\n\nSi la segunda evaluación no lo confirma, el video no se usa, y usted recibe el resultado del proceso como todos los candidatos.\n\nPlazo: hasta el {{due_date}} (día/mes/año).\n\n¿Prefiere conversar en vivo? En el mismo portal, elija la entrevista en vivo. No necesita justificarlo. La conversación en vivo se agenda después de la segunda evaluación.\n\nSi ya no tiene interés, registre el retiro (withdraw) de la vacante en volunteer.pmi.org.'),
       '{"audience": "selection_candidate"}'::jsonb, 'operational', 'selecao',
       '{"first_name": {"type": "text", "required": true}, "role_label": {"type": "text", "required": true}, "onboarding_url": {"type": "text", "required": true}, "due_date": {"type": "text", "required": true}}'::jsonb
 WHERE NOT EXISTS (SELECT 1 FROM public.campaign_templates WHERE slug = 'selection_video_invite_early');

-- O portão do convite cedo. Devolve o código da recusa, ou NULL quando a candidatura pode ser convidada.
CREATE OR REPLACE FUNCTION public._motivo_sem_convite_cedo(p_application_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_app record;
  v_cfg jsonb;
  v_margem numeric;
  v_primeira numeric;
  v_objetivas int;
BEGIN
  SELECT c.value INTO v_cfg FROM public.site_config c WHERE c.key = 'selection_early_video_invite';
  v_margem := (v_cfg->>'margin')::numeric;
  SELECT a.id, a.email, a.status, a.role_applied, a.video_due_at, a.cutoff_approved_email_sent_at,
         a.pert_target_score, a.objective_score_avg, cy.status AS cycle_status
    INTO v_app
    FROM public.selection_applications a
    JOIN public.selection_cycles cy ON cy.id = a.cycle_id
   WHERE a.id = p_application_id;
  SELECT count(*), (array_agg(e.weighted_subtotal ORDER BY e.submitted_at))[1]
    INTO v_objetivas, v_primeira
    FROM public.selection_evaluations e
   WHERE e.application_id = p_application_id AND e.evaluation_type = 'objective' AND e.submitted_at IS NOT NULL;

  RETURN CASE
    WHEN v_app.id IS NULL THEN 'NOT_FOUND'
    WHEN NOT COALESCE((v_cfg->>'enabled')::boolean, false) THEN 'EARLY_INVITE_OFF'
    WHEN v_margem IS NULL THEN 'NO_MARGIN'
    WHEN NOT public._na_avaliacao_geral(p_application_id) THEN 'NOT_GENERAL_TRACK'
    WHEN v_app.role_applied IS DISTINCT FROM 'researcher' THEN 'NOT_RESEARCHER'
    WHEN public._formato_da_entrevista(p_application_id) <> 'video' THEN 'NOT_VIDEO_FORMAT'
    WHEN v_app.cycle_status IS DISTINCT FROM 'open' THEN 'CYCLE_NOT_OPEN'
    WHEN v_app.status NOT IN ('submitted', 'screening', 'objective_eval') THEN 'APPLICATION_NOT_IN_OBJECTIVE'
    WHEN v_app.video_due_at IS NOT NULL OR v_app.cutoff_approved_email_sent_at IS NOT NULL THEN 'ALREADY_INVITED'
    WHEN v_app.email IS NULL THEN 'NO_EMAIL'
    WHEN v_app.objective_score_avg IS NOT NULL THEN 'OBJECTIVE_COMPLETE'
    WHEN v_objetivas <> 1 THEN 'NOT_ONE_OBJECTIVE'
    WHEN v_app.pert_target_score IS NULL THEN 'NO_CUTOFF'
    WHEN v_primeira IS NULL OR v_primeira < v_app.pert_target_score + v_margem THEN 'BELOW_CUTOFF_PLUS_MARGIN'
    ELSE NULL
  END;
END;
$function$;

REVOKE ALL ON FUNCTION public._motivo_sem_convite_cedo(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._motivo_sem_convite_cedo(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public._convidar_cedo_para_video(p_application_id uuid, p_actor_id uuid, p_source text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_app record;
  v_codigo text;
  v_prazo interval;
  v_due timestamptz;
  v_token text;
  v_token_hash text;
  v_url text;
  v_vencidos int;
BEGIN
  SELECT a.id, a.email, a.first_name, a.applicant_name, a.role_applied, a.organization_id, a.cycle_id,
         a.pert_target_score, vo.title AS opportunity_title
    INTO v_app
  FROM public.selection_applications a
  LEFT JOIN public.vep_opportunities vo ON vo.opportunity_id = a.vep_opportunity_id
  WHERE a.id = p_application_id;
  IF v_app.id IS NULL THEN
    RAISE EXCEPTION 'Application not found';
  END IF;

  -- Recusa por RETORNO, com registro em gate_attempts (#1594): nenhum link, e-mail ou carimbo sai.
  v_codigo := public._motivo_sem_convite_cedo(v_app.id);
  IF v_codigo IS NOT NULL THEN
    INSERT INTO public.gate_attempts (application_id, rpc_name, caller_id, gate_passed, gate_failed_code,
                                      gate_failed_reason, payload, attempted_at, organization_id)
    VALUES (v_app.id, '_convidar_cedo_para_video', p_actor_id, false, v_codigo,
            'convite cedo ao vídeo recusado', jsonb_build_object('source', p_source), now(), v_app.organization_id);
    RETURN jsonb_build_object('success', false, 'application_id', v_app.id, 'email_sent', false,
                              'reason', 'gate_refused', 'format', 'video', 'gate_failed_code', v_codigo);
  END IF;

  SELECT value_interval INTO v_prazo FROM public.sla_policies WHERE policy_key = 'selection_video_due';
  IF v_prazo IS NULL THEN
    RAISE EXCEPTION 'sla_policies.selection_video_due ausente: o convite do vídeo não sai sem prazo';
  END IF;
  v_due := now() + v_prazo;

  -- Regra 3: o convite cedo grava só o prazo do vídeo. O carimbo do corte (cutoff_approved_email_sent_at) fica
  -- para quando a 2ª objetiva confirmar, em _convidar_para_video. O prazo vem ANTES do token: é ele que faz o
  -- trigger de onboarding_tokens manter o escopo de vídeo.
  UPDATE public.selection_applications
     SET video_due_at = v_due,
         updated_at = now()
   WHERE id = v_app.id;

  UPDATE public.onboarding_tokens t
     SET expires_at = now()
   WHERE t.source_type = 'pmi_application'
     AND t.source_id = v_app.id
     AND t.scopes @> ARRAY['profile_completion']::text[]
     AND t.expires_at > now();
  GET DIAGNOSTICS v_vencidos = ROW_COUNT;

  v_token := translate(
    regexp_replace(encode(extensions.gen_random_bytes(32), 'base64'), '=+$', '', 'g'),
    '+/', '-_'
  );
  v_token_hash := encode(extensions.digest(v_token, 'sha256'), 'hex');

  INSERT INTO public.onboarding_tokens (
    token, source_type, source_id, scopes, issued_at, expires_at, issued_by, organization_id
  ) VALUES (
    v_token, 'pmi_application', v_app.id,
    ARRAY['profile_completion', 'video_screening', 'consent_giving'],
    now(), v_due, p_actor_id, v_app.organization_id
  );

  v_url := public._portal_origin() || '/pmi-onboarding/' || v_token;

  PERFORM public.campaign_send_one_off(
    p_template_slug := 'selection_video_invite_early',
    p_to_email := v_app.email,
    p_variables := jsonb_build_object(
      'first_name', COALESCE(NULLIF(trim(v_app.first_name), ''), NULLIF(split_part(v_app.applicant_name, ' ', 1), ''), 'candidato(a)'),
      'role_label', public._rotulo_da_vaga(v_app.opportunity_title, v_app.role_applied),
      'onboarding_url', v_url,
      'due_date', to_char(v_due AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY')
    ),
    p_metadata := jsonb_build_object(
      'source', '_convidar_cedo_para_video',
      'application_id', v_app.id,
      'onboarding_token_hash', v_token_hash,
      'video_due_at', v_due
    )
  );

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (
    p_actor_id, 'selection.video_invite_early_dispatched', 'selection_application', v_app.id,
    jsonb_build_object('video_due_at', v_due, 'token_hash', v_token_hash, 'links_vencidos', v_vencidos,
                       'pert_target_score', v_app.pert_target_score),
    jsonb_build_object('cycle_id', v_app.cycle_id, 'dispatch_source', p_source, 'format', 'video',
                       'rpc_version', '3371_fase_1b')
  );

  RETURN jsonb_build_object('success', true, 'application_id', v_app.id, 'email_sent', true, 'format', 'video',
                            'video_due_at', v_due, 'links_vencidos', v_vencidos, 'early', true);
END;
$function$;

REVOKE ALL ON FUNCTION public._convidar_cedo_para_video(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._convidar_cedo_para_video(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public._convidar_para_video(p_application_id uuid, p_actor_id uuid, p_source text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_app record;
  v_prazo interval;
  v_due timestamptz;
  v_token text;
  v_token_hash text;
  v_url text;
  v_vencidos int;
  v_portao jsonb;
BEGIN
  SELECT a.id, a.email, a.first_name, a.applicant_name, a.role_applied, a.organization_id, a.cycle_id,
         a.video_due_at, vo.title AS opportunity_title
    INTO v_app
  FROM public.selection_applications a
  LEFT JOIN public.vep_opportunities vo ON vo.opportunity_id = a.vep_opportunity_id
  WHERE a.id = p_application_id;
  IF v_app.id IS NULL THEN
    RAISE EXCEPTION 'Application not found';
  END IF;

  -- Fatia 3b: os mesmos portões do convite ao vivo (#1450, #1594, #1595: revisão por pares, nota objetiva, piloto),
  -- pela mesma função, só avaliando. Recusa por RETORNO, como no #1594: o registro em gate_attempts sobrevive e
  -- nenhum link, e-mail ou carimbo sai.
  v_portao := public._issue_interview_booking_token_core(v_app.id, false, p_actor_id, false, true);
  IF COALESCE((v_portao->>'success')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object(
      'success', false,
      'application_id', v_app.id,
      'email_sent', false,
      'reason', 'gate_refused',
      'format', 'video',
      'gate_failed_code', v_portao->>'gate_failed_code',
      'gate_failed_reason', v_portao->>'gate_failed_reason',
      'message', v_portao->>'message'
    );
  END IF;

  -- #3371 fase 1b: a candidatura convidada cedo (depois da 1ª objetiva) chega aqui quando a 2ª objetiva confirma o
  -- corte, porque o portão acima passou. Não reenvia o convite nem troca o link: só carimba a confirmação, que é o
  -- que libera a avaliação do vídeo (regra 3) e mantém a idempotência do corte.
  IF v_app.video_due_at IS NOT NULL THEN
    UPDATE public.selection_applications
       SET cutoff_approved_email_sent_at = now(),
           updated_at = now()
     WHERE id = v_app.id;
    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
    VALUES (p_actor_id, 'selection.video_invite_early_confirmed', 'selection_application', v_app.id,
            jsonb_build_object('video_due_at', v_app.video_due_at),
            jsonb_build_object('cycle_id', v_app.cycle_id, 'dispatch_source', p_source, 'format', 'video',
                               'rpc_version', '3371_fase_1b'));
    RETURN jsonb_build_object('success', true, 'application_id', v_app.id, 'email_sent', false,
                              'reason', 'early_invite_confirmed', 'format', 'video');
  END IF;

  -- O prazo é configuração (sla_policies), não número no código. Sem ele, o convite não sai.
  SELECT value_interval INTO v_prazo FROM public.sla_policies WHERE policy_key = 'selection_video_due';
  IF v_prazo IS NULL THEN
    RAISE EXCEPTION 'sla_policies.selection_video_due ausente: o convite do vídeo não sai sem prazo';
  END IF;
  v_due := now() + v_prazo;

  -- #3371 fase 1: o carimbo vem ANTES do token, como no piloto (#3301). É ele que faz o trigger de
  -- onboarding_tokens manter o escopo de vídeo: sem convite, o escopo sai do token em qualquer trilha.
  UPDATE public.selection_applications
     SET video_due_at = v_due,
         cutoff_approved_email_sent_at = now(),
         updated_at = now()
   WHERE id = v_app.id;

  -- Um link vivo por pessoa: os links de portal ainda válidos desta candidatura vencem agora, e o novo vale até o
  -- prazo do vídeo.
  UPDATE public.onboarding_tokens t
     SET expires_at = now()
   WHERE t.source_type = 'pmi_application'
     AND t.source_id = v_app.id
     AND t.scopes @> ARRAY['profile_completion']::text[]
     AND t.expires_at > now();
  GET DIAGNOSTICS v_vencidos = ROW_COUNT;

  v_token := translate(
    regexp_replace(encode(extensions.gen_random_bytes(32), 'base64'), '=+$', '', 'g'),
    '+/', '-_'
  );
  v_token_hash := encode(extensions.digest(v_token, 'sha256'), 'hex');

  INSERT INTO public.onboarding_tokens (
    token, source_type, source_id, scopes, issued_at, expires_at, issued_by, organization_id
  ) VALUES (
    v_token, 'pmi_application', v_app.id,
    ARRAY['profile_completion', 'video_screening', 'consent_giving'],
    now(), v_due, p_actor_id, v_app.organization_id
  );

  v_url := public._portal_origin() || '/pmi-onboarding/' || v_token;

  PERFORM public.campaign_send_one_off(
    p_template_slug := 'selection_video_invite',
    p_to_email := v_app.email,
    p_variables := jsonb_build_object(
      'first_name', COALESCE(NULLIF(trim(v_app.first_name), ''), NULLIF(split_part(v_app.applicant_name, ' ', 1), ''), 'candidato(a)'),
      'role_label', public._rotulo_da_vaga(v_app.opportunity_title, v_app.role_applied),
      'onboarding_url', v_url,
      'due_date', to_char(v_due AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY')
    ),
    p_metadata := jsonb_build_object(
      'source', '_convidar_para_video',
      'application_id', v_app.id,
      'onboarding_token_hash', v_token_hash,
      'video_due_at', v_due
    )
  );

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (
    p_actor_id, 'selection.video_invite_dispatched', 'selection_application', v_app.id,
    jsonb_build_object('video_due_at', v_due, 'token_hash', v_token_hash, 'links_vencidos', v_vencidos),
    jsonb_build_object('cycle_id', v_app.cycle_id, 'dispatch_source', p_source, 'format', 'video',
                       'rpc_version', 'video_fatia_2')
  );

  RETURN jsonb_build_object(
    'success', true,
    'application_id', v_app.id,
    'email_sent', true,
    'format', 'video',
    'video_due_at', v_due,
    'links_vencidos', v_vencidos
  );
END;
$function$;

-- A volta diária, depois do corte automático (14:00 UTC). Uma candidatura ruim nunca aborta a volta.
CREATE OR REPLACE FUNCTION public._convidar_cedo_para_video_cron()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_app record;
  v_result jsonb;
  v_enviados int := 0;
  v_recusados int := 0;
  v_erros int := 0;
BEGIN
  IF NOT COALESCE((SELECT (c.value->>'enabled')::boolean FROM public.site_config c
                    WHERE c.key = 'selection_early_video_invite'), false) THEN
    RETURN jsonb_build_object('success', true, 'skipped', 'early_invite_off');
  END IF;

  FOR v_app IN
    SELECT a.id
      FROM public.selection_applications a
     WHERE a.status IN ('submitted', 'screening', 'objective_eval')
       AND a.role_applied = 'researcher'
       AND a.video_due_at IS NULL
       AND a.cutoff_approved_email_sent_at IS NULL
       AND a.objective_score_avg IS NULL
       AND a.pert_target_score IS NOT NULL
       AND public._na_avaliacao_geral(a.id)
       AND public._motivo_sem_convite_cedo(a.id) IS NULL
     ORDER BY a.created_at
     LIMIT 50
  LOOP
    BEGIN
      v_result := public._convidar_cedo_para_video(v_app.id, NULL, 'cron');
      IF COALESCE((v_result->>'email_sent')::boolean, false) THEN
        v_enviados := v_enviados + 1;
      ELSE
        v_recusados := v_recusados + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_erros := v_erros + 1;
    END;
  END LOOP;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (NULL, 'selection.video_invite_early_cron_run', 'system', NULL,
          jsonb_build_object('dispatched_count', v_enviados, 'refused_count', v_recusados, 'error_count', v_erros),
          jsonb_build_object('limit', 50, 'rpc_version', '3371_fase_1b'));

  RETURN jsonb_build_object('success', true, 'dispatched_count', v_enviados, 'refused_count', v_recusados,
                            'error_count', v_erros);
END;
$function$;

REVOKE ALL ON FUNCTION public._convidar_cedo_para_video_cron() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._convidar_cedo_para_video_cron() TO service_role;

SELECT cron.schedule('selection-early-video-daily', '5 14 * * *', 'SELECT public._convidar_cedo_para_video_cron()');
