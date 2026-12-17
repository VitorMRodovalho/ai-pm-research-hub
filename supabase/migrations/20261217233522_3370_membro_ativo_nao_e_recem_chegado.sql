-- #3370: membro ativo que se candidata a outra vaga deixa de ser tratado como recem-chegado.
-- (1) _application_active_member: o membro ativo dono da candidatura, pela mesma identificacao do portal.
-- (2) modelos pmi_application_member_received (geral) e _pilot (vaga de linha), pt/en/es: confirmam a candidatura
--     e dizem o proximo passo, sem boas-vindas nem cadastro. O worker do VEP escolhe por (1).
-- (3) consume_onboarding_token devolve member_context (membro ativo, consentimento anterior, perfil do cadastro).
--     O consentimento de IA continua por candidatura (decisao do GP, 17/12/2026, opcao a): nada e herdado.
-- (4) _dispatch_consent_nudge_core deixa membro ativo de fora do lembrete de consentimento.

CREATE OR REPLACE FUNCTION public._application_active_member(p_application_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  -- #3370: o membro ATIVO dono da candidatura, ou NULL. A identificacao e a do portal
  -- (_portal_member_for_application: vinculo, e-mail, pmi_id com um membro so); aqui so se exige is_active.
  SELECT m.id FROM public.members m
   WHERE m.id = public._portal_member_for_application(p_application_id)
     AND m.is_active IS TRUE;
$function$;

REVOKE ALL ON FUNCTION public._application_active_member(uuid) FROM PUBLIC, anon, authenticated;
-- O worker do VEP (service_role) pergunta antes de escolher o e-mail da candidatura nova.
GRANT EXECUTE ON FUNCTION public._application_active_member(uuid) TO service_role;

INSERT INTO public.campaign_templates (name, slug, subject, body_html, body_text, target_audience, category, theme, variables)
SELECT 'Candidatura recebida de membro ativo', 'pmi_application_member_received',
  jsonb_build_object(
    'pt', 'Recebemos sua candidatura à vaga {{role_label}}',
    'en', 'We received your application for {{role_label}}',
    'es', 'Recibimos su candidatura a la vacante {{role_label}}'),
  jsonb_build_object(
    'pt', '<p>Olá, <b>{{first_name}}</b>!</p><p>Recebemos sua candidatura à vaga <b>{{role_label}}</b>. Como você já é membro do Núcleo IA & GP, não há cadastro a refazer: seu perfil e seu acesso continuam os mesmos.</p><p>O próximo passo desta vaga está no portal da candidatura. Lá também fica o consentimento opcional, que vale por candidatura.</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Abrir o portal</a></p><p><small>O link expira em {{expires_in_days}} dias.</small></p><p>Equipe do Núcleo IA & GP</p>',
    'en', '<p>Hi, <b>{{first_name}}</b>!</p><p>We received your application for <b>{{role_label}}</b>. Since you are already a member of Núcleo IA & GP, there is no registration to redo: your profile and your access stay the same.</p><p>The next step for this opening is on the application portal. The optional consent is there too. It applies to each application.</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Open the portal</a></p><p><small>The link expires in {{expires_in_days}} days.</small></p><p>Núcleo IA & GP team</p>',
    'es', '<p>¡Hola, <b>{{first_name}}</b>!</p><p>Recibimos su candidatura a la vacante <b>{{role_label}}</b>. Como usted ya es miembro del Núcleo IA & GP, no hay registro que rehacer: su perfil y su acceso siguen iguales.</p><p>El próximo paso de esta vacante está en el portal de la candidatura. Allí también está el consentimiento opcional, que vale por candidatura.</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Abrir el portal</a></p><p><small>El enlace expira en {{expires_in_days}} días.</small></p><p>Equipo del Núcleo IA & GP</p>'),
  jsonb_build_object(
    'pt', E'Olá, {{first_name}}!\n\nRecebemos sua candidatura à vaga {{role_label}}. Como você já é membro do Núcleo IA & GP, não há cadastro a refazer: seu perfil e seu acesso continuam os mesmos.\n\nO próximo passo desta vaga está no portal da candidatura:\n{{onboarding_url}}\n\nLá também fica o consentimento opcional, que vale por candidatura.\n\nO link expira em {{expires_in_days}} dias.\n\nEquipe do Núcleo IA & GP',
    'en', E'Hi, {{first_name}}!\n\nWe received your application for {{role_label}}. Since you are already a member of Núcleo IA & GP, there is no registration to redo: your profile and your access stay the same.\n\nThe next step for this opening is on the application portal:\n{{onboarding_url}}\n\nThe optional consent is there too. It applies to each application.\n\nThe link expires in {{expires_in_days}} days.\n\nNúcleo IA & GP team',
    'es', E'¡Hola, {{first_name}}!\n\nRecibimos su candidatura a la vacante {{role_label}}. Como usted ya es miembro del Núcleo IA & GP, no hay registro que rehacer: su perfil y su acceso siguen iguales.\n\nEl próximo paso de esta vacante está en el portal de la candidatura:\n{{onboarding_url}}\n\nAllí también está el consentimiento opcional, que vale por candidatura.\n\nEl enlace expira en {{expires_in_days}} días.\n\nEquipo del Núcleo IA & GP'),
  t.target_audience, t.category, t.theme, t.variables
FROM public.campaign_templates t
WHERE t.slug = 'pmi_welcome_with_token'
  AND NOT EXISTS (SELECT 1 FROM public.campaign_templates WHERE slug = 'pmi_application_member_received');

INSERT INTO public.campaign_templates (name, slug, subject, body_html, body_text, target_audience, category, theme, variables)
SELECT 'Candidatura recebida de membro ativo, vaga de linha', 'pmi_application_member_received_pilot',
  jsonb_build_object(
    'pt', 'Recebemos sua candidatura à vaga {{role_label}}',
    'en', 'We received your application for {{role_label}}',
    'es', 'Recibimos su candidatura a la vacante {{role_label}}'),
  jsonb_build_object(
    'pt', '<p>Olá, {{first_name}}!</p><p>Recebemos sua candidatura à vaga {{role_label}}. Como você já é membro do Núcleo IA & GP, não há cadastro a refazer: seu perfil e seu acesso continuam os mesmos.</p><p>Nesta vaga, a seleção é feita junto com a linha de pesquisa:</p><p>1. Até {{video_invite_by}}: você recebe por e-mail o convite para um vídeo curto, com perguntas da linha. Se preferir, a mesma etapa pode ser feita ao vivo.<br>2. Depois do vídeo: uma conversa com o líder da linha.<br>3. Resultado: em até 45 dias a partir de hoje, por e-mail.</p><p>O portal da candidatura acompanha os passos e traz o consentimento opcional, que vale por candidatura:</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Abrir o portal</a></p><p>O link vale durante todo o processo.</p><p>Equipe do Núcleo IA & GP</p>',
    'en', '<p>Hi, {{first_name}}!</p><p>We received your application for {{role_label}}. Since you are already a member of Núcleo IA & GP, there is no registration to redo: your profile and your access stay the same.</p><p>For this opening, selection is run together with the research line:</p><p>1. By {{video_invite_by}}: you receive by email the invitation to a short video with the line''s questions. If you prefer, the same step can be done live.<br>2. After the video: a conversation with the line leader.<br>3. Result: within 45 days from today, by email.</p><p>The application portal follows the steps and holds the optional consent, which applies to each application:</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Open the portal</a></p><p>The link stays valid for the whole process.</p><p>Núcleo IA & GP team</p>',
    'es', '<p>¡Hola, {{first_name}}!</p><p>Recibimos su candidatura a la vacante {{role_label}}. Como usted ya es miembro del Núcleo IA & GP, no hay registro que rehacer: su perfil y su acceso siguen iguales.</p><p>En esta vacante, la selección se hace junto con la línea de investigación:</p><p>1. Hasta el {{video_invite_by}}: recibe por correo electrónico la invitación a un video corto, con preguntas de la línea. Si lo prefiere, la misma etapa puede hacerse en vivo.<br>2. Después del video: una conversación con quien lidera la línea.<br>3. Resultado: en hasta 45 días a partir de hoy, por correo electrónico.</p><p>El portal de la candidatura acompaña los pasos y trae el consentimiento opcional, que vale por candidatura:</p><p><a href="{{onboarding_url}}" style="background:#0066cc;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;">Abrir el portal</a></p><p>El enlace vale durante todo el proceso.</p><p>Equipo del Núcleo IA & GP</p>'),
  jsonb_build_object(
    'pt', E'Olá, {{first_name}}!\n\nRecebemos sua candidatura à vaga {{role_label}}. Como você já é membro do Núcleo IA & GP, não há cadastro a refazer: seu perfil e seu acesso continuam os mesmos.\n\nNesta vaga, a seleção é feita junto com a linha de pesquisa:\n\n1. Até {{video_invite_by}}: você recebe por e-mail o convite para um vídeo curto, com perguntas da linha. Se preferir, a mesma etapa pode ser feita ao vivo.\n2. Depois do vídeo: uma conversa com o líder da linha.\n3. Resultado: em até 45 dias a partir de hoje, por e-mail.\n\nO portal da candidatura acompanha os passos e traz o consentimento opcional, que vale por candidatura:\n{{onboarding_url}}\n\nO link vale durante todo o processo.\n\nEquipe do Núcleo IA & GP',
    'en', E'Hi, {{first_name}}!\n\nWe received your application for {{role_label}}. Since you are already a member of Núcleo IA & GP, there is no registration to redo: your profile and your access stay the same.\n\nFor this opening, selection is run together with the research line:\n\n1. By {{video_invite_by}}: you receive by email the invitation to a short video with the line\'s questions. If you prefer, the same step can be done live.\n2. After the video: a conversation with the line leader.\n3. Result: within 45 days from today, by email.\n\nThe application portal follows the steps and holds the optional consent, which applies to each application:\n{{onboarding_url}}\n\nThe link stays valid for the whole process.\n\nNúcleo IA & GP team',
    'es', E'¡Hola, {{first_name}}!\n\nRecibimos su candidatura a la vacante {{role_label}}. Como usted ya es miembro del Núcleo IA & GP, no hay registro que rehacer: su perfil y su acceso siguen iguales.\n\nEn esta vacante, la selección se hace junto con la línea de investigación:\n\n1. Hasta el {{video_invite_by}}: recibe por correo electrónico la invitación a un video corto, con preguntas de la línea. Si lo prefiere, la misma etapa puede hacerse en vivo.\n2. Después del video: una conversación con quien lidera la línea.\n3. Resultado: en hasta 45 días a partir de hoy, por correo electrónico.\n\nEl portal de la candidatura acompaña los pasos y trae el consentimiento opcional, que vale por candidatura:\n{{onboarding_url}}\n\nEl enlace vale durante todo el proceso.\n\nEquipo del Núcleo IA & GP'),
  t.target_audience, t.category, t.theme, t.variables
FROM public.campaign_templates t
WHERE t.slug = 'pmi_welcome_line_pilot'
  AND NOT EXISTS (SELECT 1 FROM public.campaign_templates WHERE slug = 'pmi_application_member_received_pilot');

CREATE OR REPLACE FUNCTION public.consume_onboarding_token(p_token text)
 RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_token_row onboarding_tokens%ROWTYPE;
  v_app selection_applications%ROWTYPE;
  v_cycle selection_cycles%ROWTYPE;
  v_progress jsonb;
  v_video_screenings jsonb;
  v_step_catalog jsonb;
  v_member_id uuid;
  v_journey_member uuid;
  v_member_auth_id uuid;
  v_primary_email text;
  v_active_member uuid;
  v_result jsonb;
BEGIN
  UPDATE onboarding_tokens
     SET consumed_at = COALESCE(consumed_at, now()),
         last_accessed_at = now(),
         access_count = access_count + 1
   WHERE token = p_token
     AND expires_at > now()
  RETURNING * INTO v_token_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid or expired token'
      USING ERRCODE = 'invalid_authorization_specification';
  END IF;

  IF v_token_row.source_type = 'pmi_application' THEN
    SELECT * INTO v_app
    FROM selection_applications
    WHERE id = v_token_row.source_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Token references missing application';
    END IF;

    SELECT * INTO v_cycle
    FROM selection_cycles
    WHERE id = v_app.cycle_id;

    v_journey_member := public._application_journey_member(v_app.id);

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'step_key', op.step_key,
      'status', op.status,
      'completed_at', op.completed_at,
      'evidence_url', op.evidence_url,
      'notes', op.notes
    ) ORDER BY op.created_at), '[]'::jsonb)
    INTO v_progress
    FROM onboarding_progress op
    -- Jornadas fatia F1: a jornada é do membro, não da candidatura. A renovação aprovada não tem linha própria e o
    -- portal mostrava 0 etapas; agora lista as do membro (_application_journey_member). Sem membro, lista vazia.
    WHERE op.member_id = v_journey_member;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'pillar', vs.pillar,
      'question_index', vs.question_index,
      'status', vs.status,
      'uploaded_at', vs.uploaded_at
    ) ORDER BY vs.question_index, vs.created_at), '[]'::jsonb)
    INTO v_video_screenings
    FROM pmi_video_screenings vs
    WHERE vs.application_id = v_app.id;

    -- #2273 defeito A — o CATALOGO, que e onde os rotulos sempre estiveram.
    -- Vai inteiro, sem filtrar por papel: quem decide quais passos a pessoa tem e
    -- `onboarding_progress`, ja semeado. Filtrar aqui duplicaria a regra de elegibilidade em
    -- dois lugares, e a copia e que envelhece.
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'key', os.id,
      'step_order', os.step_order,
      'icon', os.icon,
      'is_required', os.is_required,
      'applies_to_role', os.applies_to_role,
      'closed_by', os.closed_by,
      'label', jsonb_build_object(
        'pt-BR', os.label_pt, 'en-US', os.label_en, 'es-LATAM', os.label_es
      ),
      'description', jsonb_build_object(
        'pt-BR', os.description_pt, 'en-US', os.description_en, 'es-LATAM', os.description_es
      )
    ) ORDER BY os.step_order), '[]'::jsonb)
    INTO v_step_catalog
    FROM onboarding_steps os;

    -- #2273 defeito B — o estado de conta, para o portal poder dizer COM QUAL e-mail entrar.
    v_member_id := public._portal_member_for_application(v_app.id);
    IF v_member_id IS NOT NULL THEN
      SELECT m.auth_id,
             COALESCE(
               (SELECT me.email::text FROM public.member_emails me
                 WHERE me.member_id = m.id AND me.is_primary IS TRUE LIMIT 1),
               m.email
             )
        INTO v_member_auth_id, v_primary_email
      FROM public.members m WHERE m.id = v_member_id;
    END IF;

    -- #3370: quem ja e membro ativo nao e recem-chegado. O portal abre com "voce ja e membro", traz o perfil do
    -- cadastro e mostra o consentimento de IA em forma curta, com a data do consentimento da candidatura anterior.
    -- O consentimento continua por candidatura (politica de privacidade, secoes 4 e 5): nada aqui o herda.
    v_active_member := public._application_active_member(v_app.id);

    v_result := jsonb_build_object(
      'source_type', 'pmi_application',
      'scopes', v_token_row.scopes,
      'application', jsonb_build_object(
        'id', v_app.id,
        'applicant_name', v_app.applicant_name,
        'email', v_app.email,
        'phone', v_app.phone,
        'linkedin_url', v_app.linkedin_url,
        'credly_url', v_app.credly_url,
        'role_applied', v_app.role_applied,
        'cycle_id', v_app.cycle_id,
        'has_consent', v_app.consent_ai_analysis_at IS NOT NULL
                       AND v_app.consent_ai_analysis_revoked_at IS NULL,
        'has_revoked', v_app.consent_ai_analysis_revoked_at IS NOT NULL,
        'has_voice_biometric_consent', v_app.consent_voice_biometric_at IS NOT NULL
                       AND v_app.consent_voice_biometric_revoked_at IS NULL,
        'has_voice_biometric_revoked', v_app.consent_voice_biometric_revoked_at IS NOT NULL,
        'status', v_app.status,
        -- Vídeo no lugar da entrevista (fatia 3): formato efetivo, prazo e entrega, para o portal.
        'interview_format', public._formato_da_entrevista(v_app.id),
        'video_due_at', v_app.video_due_at,
        'video_submitted_at', (SELECT min(si.created_at) FROM public.selection_interviews si
                                WHERE si.application_id = v_app.id AND si.format = 'video')
      ),
      'cycle', jsonb_build_object(
        'id', v_cycle.id,
        'cycle_code', v_cycle.cycle_code,
        'title', v_cycle.title,
        'phase', v_cycle.phase,
        'onboarding_steps', v_cycle.onboarding_steps
      ),
      'step_catalog', v_step_catalog,
      -- #2393 A2: a vaga da candidatura, para o portal mostrar o período e os passos da trilha no lugar do ciclo.
      'opening', (SELECT jsonb_build_object(
                    'opportunity_id', vo.opportunity_id, 'title', vo.title,
                    'start_date', vo.start_date, 'end_date', vo.end_date,
                    'evaluation_track', vo.evaluation_track, 'video_invite_by', vo.video_invite_by,
                    -- o prazo do resultado do piloto, contado da emissão deste token (a mesma regra do prazo do link)
                    'result_by', CASE WHEN vo.evaluation_track = 'line_pilot'
                                      THEN (v_token_row.issued_at + public._prazo_do_resultado_do_piloto())::date END)
                  FROM public.vep_opportunities vo WHERE vo.opportunity_id = v_app.vep_opportunity_id),
      'account_state', jsonb_build_object(
        'member_exists',     v_member_id IS NOT NULL,
        'has_account',       v_member_auth_id IS NOT NULL,
        'masked_email',      public._mask_email(v_primary_email),
        'can_request_setup', v_member_id IS NOT NULL
                             AND v_member_auth_id IS NULL
                             AND v_app.status = 'approved'
      ),
      'member_context', CASE WHEN v_active_member IS NULL THEN NULL ELSE (
        SELECT jsonb_build_object(
          'is_active_member', true,
          'prior_consent_at', (SELECT max(p.consent_ai_analysis_at) FROM public.selection_applications p
                                WHERE p.id <> v_app.id
                                  AND lower(p.email) IN (lower(v_app.email), lower(m.email))
                                  AND p.consent_ai_analysis_at IS NOT NULL
                                  AND p.consent_ai_analysis_revoked_at IS NULL),
          'profile', jsonb_build_object('linkedin_url', m.linkedin_url, 'phone', m.phone, 'credly_url', m.credly_url))
        FROM public.members m WHERE m.id = v_active_member) END,
      'onboarding_progress', v_progress,
      'video_screenings', v_video_screenings,
      -- #3301 fatia 2: no piloto convidado ao vídeo do fit, as perguntas da linha (índice = question_index do vídeo).
      -- Fora disso, lista vazia, e o portal segue com os pilares gerais.
      'fit_questions', CASE WHEN public._piloto_convidado_ao_video_do_fit(v_app.id)
                            THEN public._perguntas_do_fit_em_video(v_app.id)
                            ELSE '[]'::jsonb END,
      'token_metadata', jsonb_build_object(
        'access_count', v_token_row.access_count,
        'expires_at', v_token_row.expires_at,
        'first_access', v_token_row.consumed_at = v_token_row.last_accessed_at
      )
    );

  ELSIF v_token_row.source_type IN ('initiative_invitation', 'direct_assignment') THEN
    v_result := jsonb_build_object(
      'source_type', v_token_row.source_type,
      'scopes', v_token_row.scopes,
      'pending_implementation', true,
      'message', 'Esse fluxo ainda não está ativo. Aguarde comunicação.'
    );

  ELSE
    RAISE EXCEPTION 'Unknown source_type: %', v_token_row.source_type;
  END IF;

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public._dispatch_consent_nudge_core(
  p_actor_id uuid,
  p_dry_run boolean,
  p_max_count integer,
  p_ttl_days integer,
  p_source text
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_app record;
  v_token text;
  v_token_hash text;
  v_onboarding_url text;
  v_first_name text;
  v_role_label text;
  v_dispatched int := 0;
  v_skipped int := 0;
  v_processed jsonb := '[]'::jsonb;
  v_errors jsonb := '[]'::jsonb;
  v_count int := 0;
  v_existing_token record;
  v_path text;
  v_role_labels jsonb := jsonb_build_object(
    'leader', 'Líder de Tribo',
    'researcher', 'Pesquisador',
    'manager', 'Gerente de Projeto',
    'both', 'Pesquisador / Líder'
  );
BEGIN
  FOR v_app IN
    SELECT a.id, a.applicant_name, a.email, a.role_applied, a.chapter,
           a.organization_id, a.cycle_id
    FROM public.selection_applications a
    JOIN public.selection_cycles c ON c.id = a.cycle_id
    WHERE a.status = 'submitted'
      AND c.status = 'open'
      AND a.consent_ai_analysis_at IS NULL
      AND a.consent_ai_analysis_revoked_at IS NULL
      -- At least one token was issued (ensures phase F dispatcher already covered this app)
      AND EXISTS (
        SELECT 1 FROM public.onboarding_tokens t
        WHERE t.source_id = a.id AND t.source_type = 'pmi_application'
      )
      -- NEVER accessed any token (excludes "declined at portal" intentional opt-out signal)
      AND NOT EXISTS (
        SELECT 1 FROM public.onboarding_tokens t
        WHERE t.source_id = a.id AND t.source_type = 'pmi_application'
          AND t.last_accessed_at IS NOT NULL
      )
      -- No nudge in last 7 days (idempotency)
      AND NOT EXISTS (
        SELECT 1 FROM public.admin_audit_log al
        WHERE al.target_type = 'selection_application'
          AND al.target_id = a.id
          AND al.action = 'selection.consent_nudge_dispatched'
          AND al.created_at > now() - interval '7 days'
      )
      -- #3370: membro ativo nao recebe o lembrete de recem-chegado; o consentimento dele fica no portal, opcional.
      AND public._application_active_member(a.id) IS NULL
    ORDER BY a.created_at ASC
  LOOP
    v_count := v_count + 1;
    IF p_max_count IS NOT NULL AND v_count > p_max_count THEN
      EXIT;
    END IF;

    v_first_name := split_part(v_app.applicant_name, ' ', 1);
    v_role_label := COALESCE(v_role_labels->>v_app.role_applied, v_app.role_applied, 'Voluntário');

    -- Prefer reusing a still-valid token; else re-issue
    SELECT t.token, t.expires_at INTO v_existing_token
    FROM public.onboarding_tokens t
    WHERE t.source_id = v_app.id AND t.source_type = 'pmi_application'
      AND t.expires_at > now()
      AND t.consumed_at IS NULL
    ORDER BY t.expires_at DESC
    LIMIT 1;

    IF v_existing_token.token IS NOT NULL THEN
      v_path := 'reuse_valid_token';
      v_token := v_existing_token.token;
      v_onboarding_url := public._portal_origin() || '/pmi-onboarding/' || v_token;
      v_token_hash := encode(extensions.digest(v_token, 'sha256'), 'hex');
    ELSE
      v_path := 'reissue_expired_token';
      v_token := translate(
        regexp_replace(encode(extensions.gen_random_bytes(32), 'base64'), '=+$', '', 'g'),
        '+/',
        '-_'
      );
      v_token_hash := encode(extensions.digest(v_token, 'sha256'), 'hex');
      v_onboarding_url := public._portal_origin() || '/pmi-onboarding/' || v_token;
    END IF;

    IF p_dry_run THEN
      v_processed := v_processed || jsonb_build_object(
        'application_id', v_app.id,
        'applicant_name', v_app.applicant_name,
        'email', v_app.email,
        'chapter', v_app.chapter,
        'path', v_path,
        'would_dispatch', true
      );
      v_dispatched := v_dispatched + 1;
      CONTINUE;
    END IF;

    BEGIN
      -- Re-issue token if needed
      IF v_path = 'reissue_expired_token' THEN
        INSERT INTO public.onboarding_tokens (
          token, source_type, source_id, scopes,
          issued_at, expires_at, issued_by, organization_id
        ) VALUES (
          v_token,
          'pmi_application',
          v_app.id,
          ARRAY['profile_completion', 'video_screening', 'consent_giving'],
          now(),
          now() + (p_ttl_days || ' days')::interval,
          p_actor_id,
          v_app.organization_id
        );
      END IF;

      PERFORM public.campaign_send_one_off(
        p_template_slug := 'pmi_consent_nudge',
        p_to_email := v_app.email,
        p_variables := jsonb_build_object(
          'first_name', v_first_name,
          'role_label', v_role_label,
          'chapter', COALESCE(v_app.chapter, 'Núcleo IA & GP'),
          'onboarding_url', v_onboarding_url,
          'expires_in_days', p_ttl_days
        ),
        p_metadata := jsonb_build_object(
          'source', p_source,
          'application_id', v_app.id,
          'onboarding_token_hash', v_token_hash,
          'path', v_path,
          'rpc_version', 'p117_consent_nudge_v2'
        )
      );

      v_dispatched := v_dispatched + 1;
      v_processed := v_processed || jsonb_build_object(
        'application_id', v_app.id,
        'applicant_name', v_app.applicant_name,
        'email', v_app.email,
        'token_hash', v_token_hash,
        'path', v_path,
        'dispatched', true
      );

      INSERT INTO public.admin_audit_log (
        actor_id, action, target_type, target_id, changes, metadata
      ) VALUES (
        p_actor_id,
        'selection.consent_nudge_dispatched',
        'selection_application',
        v_app.id,
        jsonb_build_object(
          'token_hash', v_token_hash,
          'path', v_path,
          'expires_in_days', p_ttl_days,
          'email', v_app.email
        ),
        jsonb_build_object(
          'source', p_source,
          'rpc_version', 'p117_consent_nudge_v2',
          'cycle_id', v_app.cycle_id
        )
      );

      -- Resend rate-limit guard (5 req/sec hard cap; 0.3s = 3.3 req/sec safe)
      PERFORM pg_sleep(0.3);

    EXCEPTION WHEN OTHERS THEN
      v_skipped := v_skipped + 1;
      v_errors := v_errors || jsonb_build_object(
        'application_id', v_app.id,
        'applicant_name', v_app.applicant_name,
        'path', v_path,
        'error', SQLERRM
      );
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'success', true,
    'dry_run', p_dry_run,
    'dispatched', v_dispatched,
    'skipped', v_skipped,
    'processed', v_processed,
    'errors', v_errors,
    'run_at', now()
  );
END;
$function$;
