-- Jornadas fatia F3: sai o detector de atraso por passo (decisão do GP em 09/12, D5: o prazo é por ETAPA da pessoa,
-- em sla_policies, e quem o lê é a fila da jornada, não um carimbo por linha). Fecha a #2692.
--
-- DROP (destrutivo, 4 objetos):
--   1. o cron detect-onboarding-overdue-daily (jobid 39, '0 13 * * *'), por NOME;
--   2. a função public.detect_onboarding_overdue() (a ferramenta do MCP de mesmo nome sai no deploy do nucleo-mcp);
--   3. a coluna onboarding_progress.sla_deadline.
-- DELETE de linha: nenhum. As 258 notificações selection_onboarding_overdue já entregues ficam (a última é de
-- 13/09/2026).
-- Dado que some com a coluna, medido em 09/12/2026: 9 das 907 linhas tinham sla_deadline, TODAS com status
-- completed, todas com o mesmo prazo, 2026-07-09 (um lote); 8 concluídas em 07/07 e 1 em 16/09. Nenhuma aberta.
-- Nenhum guard trata a coluna como histórico; nenhuma view, índice, policy ou função SQL depende dela.
--
-- O status 'overdue' FICA no CHECK de onboarding_progress (0 linhas o usam): 7 funções o comparam, entre elas a
-- fila de filiação, e tirá-lo do domínio as deixaria com literal fora do domínio (ratchet do #1809).
--
-- Antes do DROP da coluna, os 4 leitores deixam de citá-la (CREATE OR REPLACE, mesmos grants):
--   consume_onboarding_token e get_candidate_onboarding_progress deixam de devolver 'sla_deadline' por passo;
--   get_onboarding_journey_admin idem; get_onboarding_blocked_cohort troca next_sla (que só ordenava a lista e
--   ninguém lê) por pending_since, o passo aberto mais antigo.
-- E get_selection_health deixa de monitorar o cron que sai: sem isso, o sinal de saúde da seleção ficaria vermelho
-- ("cron job not registered" liga critical_cron_down).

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
        'status', v_app.status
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
      'onboarding_progress', v_progress,
      'video_screenings', v_video_screenings,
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

CREATE OR REPLACE FUNCTION public.get_candidate_onboarding_progress(p_member_id uuid DEFAULT NULL::uuid)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_mid uuid;
  v_caller uuid;
  v_member_role text;
  v_result json;
BEGIN
  SELECT id INTO v_caller FROM members WHERE auth_id = auth.uid();
  IF v_caller IS NULL THEN
    RETURN json_build_object('error', 'Not authenticated');
  END IF;

  v_mid := COALESCE(p_member_id, v_caller);

  IF v_mid <> v_caller
     AND NOT public.can_by_member(v_caller, 'write', NULL, NULL)
     AND NOT public.can_by_member(v_caller, 'manage_member', NULL, NULL) THEN
    RETURN json_build_object('error', 'Unauthorized');
  END IF;

  -- #3156: o recorte de etapa usa o papel da jornada (#3152), não o cache de autoridade.
  v_member_role := public._onboarding_journey_role(v_mid);

  -- First run auto-detection
  PERFORM check_pre_onboarding_auto_steps(v_mid);

  -- Jornadas fatia D: saíram o agregado pre_onboarding e os campos xp e phase de cada etapa. Nenhuma linha de
  -- onboarding_progress carrega metadata.xp ou metadata.phase, então eles devolviam sempre 0 e 'onboarding'.
  SELECT json_build_object(
    'member_id', v_mid,
    'steps', coalesce((
      SELECT json_agg(json_build_object(
        'step_key', op.step_key,
        'status', op.status,
        'completed_at', op.completed_at
      ) ORDER BY
        CASE op.step_key
          WHEN 'complete_profile' THEN 2
          WHEN 'code_of_conduct' THEN 7
          WHEN 'volunteer_term' THEN 8
          WHEN 'vep_acceptance' THEN 9
          WHEN 'first_meeting' THEN 10
          WHEN 'meet_tribe' THEN 11
          WHEN 'start_trail' THEN 12
          ELSE 99
        END
      )
      FROM onboarding_progress op
      WHERE op.member_id = v_mid
    ), '[]'::json),
    'onboarding', json_build_object(
      'total', (SELECT count(*) FROM onboarding_progress WHERE member_id = v_mid
        AND step_key IN (SELECT id FROM onboarding_steps s WHERE public.onboarding_step_applies(s.applies_to_role, v_member_role))),
      'completed', (SELECT count(*) FROM onboarding_progress WHERE member_id = v_mid
        AND step_key IN (SELECT id FROM onboarding_steps s WHERE public.onboarding_step_applies(s.applies_to_role, v_member_role))
        AND status IN ('completed', 'skipped'))
    )
  ) INTO v_result;

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_onboarding_journey_admin(p_member_id uuid DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_designations text[];
  v_chapter text;
  v_global boolean;
  v_chapter_scope boolean;
  v_lines integer[];
  v_result jsonb;
BEGIN
  SELECT id, COALESCE(designations, '{}'::text[]), chapter INTO v_caller_id, v_designations, v_chapter
  FROM members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: not a member' USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_global := public.can_by_member(v_caller_id, 'manage_member')
    OR v_designations && ARRAY['voluntariado_director', 'filiacao_director', 'certificacao_director', 'deputy_manager', 'co_gp']::text[];
  v_chapter_scope := v_designations && ARRAY['sponsor', 'chapter_vice_president']::text[]
    AND COALESCE(v_chapter, '') <> '';
  SELECT array_agg(DISTINCT i.legacy_tribe_id) INTO v_lines
  FROM engagements e
  JOIN members lm ON lm.person_id = e.person_id
  JOIN initiatives i ON i.id = e.initiative_id
  WHERE lm.id = v_caller_id AND e.status = 'active' AND e.role IN ('leader', 'co_leader')
    AND i.legacy_tribe_id IS NOT NULL
    AND e.start_date <= CURRENT_DATE AND (e.end_date IS NULL OR e.end_date >= CURRENT_DATE);
  IF NOT public.can_by_member(v_caller_id, 'manage_initiative') THEN
    v_lines := NULL;
  END IF;

  IF NOT (v_global OR v_chapter_scope OR v_lines IS NOT NULL) THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_member, a director designation, a chapter presidency or an active line leadership'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  WITH mem AS (
    SELECT m.id, m.name, m.chapter, m.tribe_id, m.operational_role, m.member_status, m.email,
           public._onboarding_journey_role(m.id) AS journey_role
    FROM members m
    WHERE ((p_member_id IS NULL AND m.member_status = 'active'
            AND EXISTS (SELECT 1 FROM onboarding_progress op0 WHERE op0.member_id = m.id))
           OR m.id = p_member_id)
      AND (v_global
           OR (v_chapter_scope AND m.chapter = v_chapter)
           OR m.tribe_id = ANY (v_lines))
  ),
  jr AS (
    SELECT mem.id AS member_id, s.id AS step_key, s.step_order, s.closed_by AS step_closed_by,
           op.status, op.completed_at, op.metadata, op.application_id,
           CASE s.id
             WHEN 'complete_profile' THEN (
               -- fatia C: a mesma regra única do lote e do gatilho; sem data própria, porque o fato é o estado do perfil.
               CASE WHEN public._member_profile_ready(mem.id) THEN jsonb_build_object('kind', 'profile') END)
             WHEN 'volunteer_term' THEN (
               SELECT jsonb_build_object('kind', 'certificate', 'certificate_id', c.id,
                                         'verification_code', c.verification_code, 'at', c.issued_at)
               FROM certificates c
               WHERE c.member_id = mem.id AND c.type = 'volunteer_agreement' AND c.revoked_at IS NULL
               ORDER BY c.issued_at DESC NULLS LAST LIMIT 1)
             WHEN 'vep_acceptance' THEN (
               SELECT jsonb_build_object('kind', 'vep', 'application_id', sa.id,
                                         'vep_status', sa.vep_status_raw, 'at', sa.vep_last_seen_at)
               FROM selection_applications sa
               WHERE (sa.id = op.application_id OR lower(sa.email) = lower(mem.email))
                 AND sa.vep_status_raw IN ('Active', 'Complete')
               ORDER BY sa.vep_last_seen_at DESC NULLS LAST LIMIT 1)
             WHEN 'start_trail' THEN (
               -- a mesma regra do lote auto_detect_onboarding_completions: existe ponto de trilha.
               SELECT jsonb_build_object('kind', 'trail', 'courses', count(*),
                                         'at', min(COALESCE(gp.occurred_at, gp.created_at)))
               FROM gamification_points gp
               WHERE gp.member_id = mem.id AND gp.category = 'trail'
               HAVING count(*) > 0)
             WHEN 'first_meeting' THEN (
               -- o fato decide pela EXISTÊNCIA da presença, em qualquer evento; o título e o id só saem
               -- a quem pode ver a iniciativa do evento (ADR-0105, #785): evento de iniciativa
               -- confidencial vira 'restricted' para a presidência ou o líder de linha.
               SELECT jsonb_build_object('kind', 'attendance', 'at', e.date)
                      || CASE WHEN public.rls_can_see_initiative(e.initiative_id)
                              THEN jsonb_build_object('event_id', e.id, 'title', e.title)
                              ELSE jsonb_build_object('restricted', true)
                         END
               FROM attendance a JOIN events e ON e.id = a.event_id
               WHERE a.member_id = mem.id AND a.present
               ORDER BY e.date ASC NULLS LAST LIMIT 1)
             WHEN 'meet_tribe' THEN (
               -- a tribo atual; sem tribo hoje, qualquer tribo (quem saiu da tribo esteve nela).
               SELECT jsonb_build_object('kind', 'tribe_attendance', 'event_id', e.id, 'title', e.title,
                                         'at', e.date, 'tribe_id', i.legacy_tribe_id)
               FROM attendance a JOIN events e ON e.id = a.event_id JOIN initiatives i ON i.id = e.initiative_id
               WHERE a.member_id = mem.id AND a.present
                 AND i.legacy_tribe_id IS NOT NULL
                 AND (mem.tribe_id IS NULL OR i.legacy_tribe_id = mem.tribe_id)
               ORDER BY e.date ASC NULLS LAST LIMIT 1)
           END AS evidence
    FROM mem
    JOIN onboarding_steps s ON public.onboarding_step_applies(s.applies_to_role, mem.journey_role)
    LEFT JOIN onboarding_progress op ON op.member_id = mem.id AND op.step_key = s.id
  ),
  srcd AS (
    SELECT r.*,
           CASE
             WHEN r.status IS DISTINCT FROM 'completed' THEN NULL
             WHEN r.metadata->>'closed_by' = 'gp' THEN 'gp'
             WHEN r.step_closed_by = 'member' THEN 'clique'
             WHEN r.evidence IS NOT NULL THEN 'fato'
             ELSE 'sem_evidencia'
           END AS source
    FROM jr r
  )
  SELECT jsonb_build_object(
    'scope', jsonb_build_object('global', v_global,
                                'chapter', CASE WHEN v_chapter_scope THEN v_chapter END,
                                'lines', to_jsonb(v_lines)),
    'steps', (SELECT jsonb_agg(jsonb_build_object(
                'id', s.id, 'step_order', s.step_order, 'closed_by', s.closed_by, 'is_required', s.is_required,
                'label_pt', s.label_pt, 'label_en', s.label_en, 'label_es', s.label_es) ORDER BY s.step_order)
              FROM onboarding_steps s),
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'member_id', mem.id, 'name', mem.name, 'chapter', mem.chapter, 'tribe_id', mem.tribe_id,
               'operational_role', mem.operational_role, 'journey_role', mem.journey_role,
               'member_status', mem.member_status,
               'steps', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                           'step_key', x.step_key,
                           'status', COALESCE(x.status, 'not_seeded'),
                           'completed_at', x.completed_at,
                           'source', x.source,
                           'evidence', x.evidence,
                           'gp', CASE WHEN x.metadata->>'closed_by' = 'gp' THEN jsonb_build_object(
                                   'member_id', x.metadata->>'gp_member_id',
                                   'name', (SELECT g.name FROM members g WHERE g.id::text = x.metadata->>'gp_member_id'),
                                   'note', x.metadata->>'gp_note', 'at', x.metadata->>'gp_at') END,
                           'reopen_history', x.metadata->'reopen_history'
                         ) ORDER BY x.step_order)
                         FROM srcd x WHERE x.member_id = mem.id), '[]'::jsonb)
             ) ORDER BY mem.name)
      FROM mem), '[]'::jsonb)
  ) INTO v_result;

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_onboarding_blocked_cohort()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_id uuid;
  v_people jsonb;
BEGIN
  -- Devolve PII (nome + e-mail) de varios ciclos ao mesmo tempo, entao o portao e
  -- manage_platform inteiro -- diferente da #1838, onde o que saia era um inteiro.
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL OR NOT public.can_by_member(v_caller_id, 'manage_platform') THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_platform';
  END IF;

  SELECT COALESCE(jsonb_agg(t ORDER BY t.pending_since NULLS LAST, t.name), '[]'::jsonb)
  INTO v_people
  FROM (
    SELECT
      m.id                AS member_id,
      m.name              AS name,
      m.email             AS email,
      m.is_active         AS is_active,
      m.operational_role  AS operational_role,
      op.application_id   AS application_id,
      sa.status           AS application_status,
      sa.role_applied     AS role_applied,
      sc.cycle_code       AS cycle_code,
      count(*)                                                        AS steps_total,
      count(*) FILTER (WHERE op.status IN ('completed', 'skipped'))    AS steps_done,
      count(*) FILTER (WHERE op.status = 'overdue')                    AS steps_overdue,
      count(*) FILTER (WHERE op.status IN ('pending', 'in_progress'))  AS steps_pending,
      -- Jornadas fatia F3: o prazo por passo saiu; a ordem passa a ser quem espera há mais tempo.
      min(op.created_at) FILTER (WHERE op.status IN ('pending', 'in_progress'))
                                                                       AS pending_since,
      -- O outro caminho sem sessao: o portal /pmi-onboarding/<token>. update_pmi_onboarding_step
      -- exige escopo profile_completion e token nao vencido, entao um token vivo significa que a
      -- pessoa AINDA consegue mexer nos passos sem conta.
      EXISTS (
        SELECT 1 FROM public.onboarding_tokens tk
         WHERE tk.source_id = op.application_id
           AND tk.expires_at > now()
           AND 'profile_completion' = ANY(tk.scopes)
      ) AS has_live_profile_token
    FROM public.onboarding_progress op
    JOIN public.members m ON m.id = op.member_id
    LEFT JOIN public.selection_applications sa ON sa.id = op.application_id
    LEFT JOIN public.selection_cycles sc ON sc.id = sa.cycle_id
    WHERE m.auth_id IS NULL
      -- Jornadas fatia E: só contam as etapas da régua única (_onboarding_member_steps); linha de etapa que não
      -- se aplica mais ao papel da jornada não bloqueia ninguém.
      AND op.step_key IN (SELECT h.step_key FROM public._onboarding_member_steps(m.id) h)
    GROUP BY m.id, m.name, m.email, m.is_active, m.operational_role,
             op.application_id, sa.status, sa.role_applied, sc.cycle_code
    -- Quem ja concluiu tudo o que tinha nao esta bloqueado por nada.
    HAVING count(*) FILTER (WHERE op.status NOT IN ('completed', 'skipped')) > 0
  ) t;

  RETURN jsonb_build_object(
    'measured_at', now(),
    'people', v_people,
    'summary', jsonb_build_object(
      'people', jsonb_array_length(v_people),
      'steps_blocked', COALESCE((SELECT sum((x->>'steps_pending')::int + (x->>'steps_overdue')::int)
                                   FROM jsonb_array_elements(v_people) x), 0),
      'steps_overdue', COALESCE((SELECT sum((x->>'steps_overdue')::int)
                                   FROM jsonb_array_elements(v_people) x), 0)
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_selection_health()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_caller_id uuid;
  v_active_cycle jsonb;
  v_open_cycles integer := 0;
  v_application_counts jsonb;
  v_stale_tokens integer;
  v_welcome_backlog integer;
  v_crons jsonb;
  v_health_signal text;
  v_critical_cron_down boolean := false;
  v_decided_no_eval jsonb;
  v_unjustified_active int := 0;
  v_cron_names text[] := ARRAY[
    'send-notification-emails',
    'retry-pending-ai-analyses',
    'nudge-reschedule-pending-daily'
    -- Jornadas fatia F3: detect-onboarding-overdue-daily saiu da lista junto com o cron (senão o painel ficaria
    -- vermelho para sempre por "cron job not registered").
  ];
  v_cron_name text;
  v_cron_data jsonb;
BEGIN
  SELECT m.id INTO v_caller_id FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Not authenticated');
  END IF;
  IF NOT public.can_by_member(v_caller_id, 'view_internal_analytics') THEN
    RETURN jsonb_build_object('error', 'Not authorized: requires view_internal_analytics');
  END IF;

  -- #1801 — ciclo ativo por STATUS. `created_at` só entra como último desempate, e depois de
  -- `open_date`, para o caso de não haver nenhum ciclo aberto.
  SELECT count(*) INTO v_open_cycles FROM public.selection_cycles WHERE status = 'open';

  SELECT jsonb_build_object(
    'id', c.id,
    'cycle_code', c.cycle_code,
    'title', c.title,
    'status', c.status,
    'phase', c.phase,
    'created_at', c.created_at
  )
  INTO v_active_cycle
  FROM public.selection_cycles c
  ORDER BY (c.status = 'open') DESC,
           c.open_date  DESC NULLS LAST,
           c.created_at DESC
  LIMIT 1;

  -- ADR-0109 PR-2 COI recusal: an active candidate in the active cycle is recused from this surface.
  IF v_active_cycle IS NOT NULL AND public.selection_coi_recused(v_caller_id, (v_active_cycle->>'id')::uuid) THEN
    RETURN jsonb_build_object('error', 'recused_conflict_of_interest',
      'detail', 'Você é candidato(a) neste ciclo — as visões de seleção estão impedidas por conflito de interesse (ADR-0109).');
  END IF;

  -- Application counts no ciclo ativo
  SELECT jsonb_build_object(
    'total', count(*),
    'submitted', count(*) FILTER (WHERE status='submitted'),
    'screening', count(*) FILTER (WHERE status='screening'),
    'objective_eval', count(*) FILTER (WHERE status='objective_eval'),
    'interview_pending', count(*) FILTER (WHERE status='interview_pending'),
    'interview_scheduled', count(*) FILTER (WHERE status='interview_scheduled'),
    'interview_done', count(*) FILTER (WHERE status='interview_done'),
    'final_eval', count(*) FILTER (WHERE status='final_eval'),
    'approved', count(*) FILTER (WHERE status IN ('approved','converted')),
    'rejected', count(*) FILTER (WHERE status IN ('rejected','objective_cutoff')),
    'cancelled', count(*) FILTER (WHERE status IN ('cancelled','withdrawn')),
    'waitlist', count(*) FILTER (WHERE status='waitlist'),
    'created_last_7d', count(*) FILTER (WHERE created_at >= now() - interval '7 days')
  )
  INTO v_application_counts
  FROM public.selection_applications
  WHERE cycle_id = (v_active_cycle->>'id')::uuid;

  -- #1572 — decidido sem NENHUMA avaliação submetida, separado entre justificado (aceite antecipado
  -- carimbado) e não justificado. `rejected` é CONTADO mas não é bloqueado na escrita: o portão do
  -- #1572 cobre aprovação, e estender para rejeição é decisão do PM.
  SELECT jsonb_build_object(
    'cycle', jsonb_build_object(
      'approved_without_evaluation',            count(*) FILTER (WHERE eh_ciclo AND eh_aprovado AND n_evals = 0),
      'approved_without_evaluation_justified',  count(*) FILTER (WHERE eh_ciclo AND eh_aprovado AND n_evals = 0 AND early_acceptance_at IS NOT NULL),
      'rejected_without_evaluation',            count(*) FILTER (WHERE eh_ciclo AND NOT eh_aprovado AND n_evals = 0)
    ),
    'all_cycles', jsonb_build_object(
      'approved_without_evaluation',            count(*) FILTER (WHERE eh_aprovado AND n_evals = 0),
      'approved_without_evaluation_justified',  count(*) FILTER (WHERE eh_aprovado AND n_evals = 0 AND early_acceptance_at IS NOT NULL),
      'rejected_without_evaluation',            count(*) FILTER (WHERE NOT eh_aprovado AND n_evals = 0)
    )
  )
  INTO v_decided_no_eval
  FROM (
    SELECT a.early_acceptance_at,
           (a.cycle_id = (v_active_cycle->>'id')::uuid) AS eh_ciclo,
           (a.status IN ('approved','converted'))       AS eh_aprovado,
           (SELECT count(*) FROM public.selection_evaluations e WHERE e.application_id = a.id) AS n_evals
    FROM public.selection_applications a
    WHERE a.status IN ('approved','converted','rejected')
  ) z;

  v_unjustified_active := coalesce((v_decided_no_eval->'cycle'->>'approved_without_evaluation')::int, 0)
                        - coalesce((v_decided_no_eval->'cycle'->>'approved_without_evaluation_justified')::int, 0);

  -- Stale tokens: onboarding_tokens não consumidos há >48h
  SELECT count(*) INTO v_stale_tokens
  FROM public.onboarding_tokens t
  JOIN public.selection_applications a ON a.id = t.source_id
  WHERE t.source_type = 'pmi_application'
    AND COALESCE(t.access_count, 0) = 0
    AND t.issued_at < now() - interval '48 hours'
    AND a.cycle_id = (v_active_cycle->>'id')::uuid;

  -- Welcome backlog: approved sem token consumed (proxy para welcome não dispatched)
  SELECT count(*) INTO v_welcome_backlog
  FROM public.selection_applications a
  WHERE a.cycle_id = (v_active_cycle->>'id')::uuid
    AND a.status IN ('approved','converted')
    AND NOT EXISTS (
      SELECT 1 FROM public.onboarding_tokens t
      WHERE t.source_id = a.id AND t.source_type = 'pmi_application' AND COALESCE(t.access_count, 0) > 0
    );

  -- Cron health para cada cron relevante
  v_crons := '[]'::jsonb;
  FOREACH v_cron_name IN ARRAY v_cron_names LOOP
    SELECT jsonb_build_object(
      'jobname', v_cron_name,
      'active', j.active,
      'schedule', j.schedule,
      -- #2655 — as tres leituras andam pela PK (runid) de tras para frente e param no LIMIT.
      -- Sem indice em jobid nem em start_time, ordenar por start_time varria a tabela inteira.
      'last_run_at', (
        SELECT d.start_time FROM cron.job_run_details d
        WHERE d.jobid = j.jobid AND d.start_time IS NOT NULL
        ORDER BY d.runid DESC LIMIT 1
      ),
      'last_status', (
        SELECT d.status FROM cron.job_run_details d
        WHERE d.jobid = j.jobid
        ORDER BY d.runid DESC LIMIT 1
      ),
      'last_5_status', (
        SELECT jsonb_agg(jsonb_build_object('start', t.start_time, 'status', t.status, 'msg', t.return_message) ORDER BY t.runid DESC)
        FROM (
          SELECT d2.runid, d2.start_time, d2.status, d2.return_message FROM cron.job_run_details d2
          WHERE d2.jobid = j.jobid
          ORDER BY d2.runid DESC LIMIT 5
        ) t
      )
    )
    INTO v_cron_data
    FROM cron.job j
    WHERE j.jobname = v_cron_name;

    IF v_cron_data IS NULL THEN
      v_cron_data := jsonb_build_object(
        'jobname', v_cron_name,
        'active', false,
        'error', 'cron job not registered'
      );
      -- Critical: every monitored cron should exist
      v_critical_cron_down := true;
    END IF;

    v_crons := v_crons || jsonb_build_array(v_cron_data);
  END LOOP;

  -- Health signal
  -- #1572 — aprovação sem lastro E sem justificativa no ciclo ATIVO puxa para amarelo. Com o #1801
  -- "ativo" passou a significar o ciclo ABERTO de verdade, então o histórico de 2025 deixa de
  -- prender o sinal.
  v_health_signal := CASE
    WHEN v_critical_cron_down OR v_stale_tokens >= 5 THEN 'red'
    WHEN v_stale_tokens > 0 OR v_welcome_backlog > 0 OR v_unjustified_active > 0 THEN 'yellow'
    ELSE 'green'
  END;

  RETURN jsonb_build_object(
    'active_cycle', COALESCE(v_active_cycle, jsonb_build_object('error', 'no cycle found')),
    'open_cycles', v_open_cycles,
    'application_counts', v_application_counts,
    'decided_without_evaluation', v_decided_no_eval,
    'stale_tokens_48h', v_stale_tokens,
    'welcome_backlog', v_welcome_backlog,
    'crons', v_crons,
    'health_signal', v_health_signal,
    'fetched_at', now()
  );
END;
$function$;


-- Pos-condicao do #2655 (o guard dele le a migration da captura vigente de get_selection_health): CREATE OR REPLACE
-- nao mexe em grants, mas confere SECURITY DEFINER, search_path e EXECUTE.
DO $$
DECLARE
  v_oid oid := 'public.get_selection_health()'::regprocedure;
  v_secdef boolean;
  v_config text[];
BEGIN
  SELECT p.prosecdef, p.proconfig INTO v_secdef, v_config FROM pg_proc p WHERE p.oid = v_oid;
  IF NOT v_secdef THEN
    RAISE EXCEPTION 'F3: get_selection_health perdeu SECURITY DEFINER';
  END IF;
  IF v_config IS DISTINCT FROM ARRAY['search_path=public, pg_temp'] THEN
    RAISE EXCEPTION 'F3: search_path mudou: %', v_config;
  END IF;
  IF NOT has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'F3: authenticated perdeu EXECUTE';
  END IF;
  IF has_function_privilege('anon', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'F3: anon ganhou EXECUTE';
  END IF;
END
$$;

SELECT cron.unschedule('detect-onboarding-overdue-daily');

DROP FUNCTION public.detect_onboarding_overdue();

ALTER TABLE public.onboarding_progress DROP COLUMN sla_deadline;
