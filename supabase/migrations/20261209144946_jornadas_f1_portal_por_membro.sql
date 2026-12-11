-- Jornadas fatia F1: o portal por token trabalha pelo membro da jornada, não pela candidatura.
-- A renovação aprovada de quem já tinha jornada não ganha linha própria, e o portal listava 0 etapas e não deixava
-- marcar nenhuma. Uma regra só (_application_journey_member) passa a servir a barra do /admin/selection, a lista e a
-- marcação do portal. Nenhuma linha é escrita.

CREATE OR REPLACE FUNCTION public._application_journey_member(p_application_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  -- Jornadas fatia F1: o membro cuja jornada uma candidatura enxerga. Primeiro o das linhas da própria candidatura;
  -- sem elas (a renovação aprovada de quem já tinha jornada: o seed pula a etapa que o membro já tem), o do
  -- resolvedor do portal, só para candidatura aprovada. Uma regra, três leitores: a barra do /admin/selection
  -- (get_application_onboarding_pct), a lista do portal (consume_onboarding_token) e a marcação do portal
  -- (update_pmi_onboarding_step).
  SELECT COALESCE(
    (SELECT op.member_id FROM public.onboarding_progress op
      WHERE op.application_id = p_application_id LIMIT 1),
    (SELECT public._portal_member_for_application(sa.id) FROM public.selection_applications sa
      WHERE sa.id = p_application_id AND sa.status = 'approved')
  );
$$;

REVOKE ALL ON FUNCTION public._application_journey_member(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._application_journey_member(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.get_application_onboarding_pct(p_application_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_id uuid;
  v_result integer;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  -- #1838: manage_platform e administracao da plataforma, e esta RPC devolve UM INTEIRO de
  -- progresso de onboarding de uma candidatura. A exigencia era desproporcional ao que ela
  -- entrega. E LEITURA, entao qualquer papel do comite do ciclo DESTA candidatura passa, com
  -- view_pii. O EXISTS falha fechado se a candidatura nao existir.
  IF v_caller_id IS NULL OR NOT (
       public.can_by_member(v_caller_id, 'manage_platform')
    OR (EXISTS (SELECT 1 FROM public.selection_applications sa
                 WHERE sa.id = p_application_id
                   AND public.is_selection_committee_member(v_caller_id, sa.cycle_id))
        AND public.can_by_member(v_caller_id, 'view_pii'))
  ) THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_platform, or selection committee membership with view_pii';
  END IF;

  -- #1997: antes havia aqui `AND metadata->>'phase' = 'pre_onboarding'`. Nenhuma das 899 linhas
  -- de onboarding_progress carrega a chave `phase` (quem a escreveria, seed_pre_onboarding_steps,
  -- nao tem chamador), entao o filtro devolvia -1 para as 71 candidaturas com jornada e a coluna
  -- "Onboarding" do /admin/selection ficava "--" para todas. A porcentagem passa a medir a
  -- jornada que a candidatura REALMENTE tem. 'skipped' conta como resolvido, igual ao
  -- update_pmi_onboarding_step, senao um passo dispensado derruba a barra para sempre.
  -- Jornadas fatia E: a candidatura sem jornada continua -1; com jornada, a barra é a régua única do membro dela
  -- (_onboarding_member_steps), a mesma do /workspace. Sem etapa no papel, nada pendente: 100.
  SELECT CASE
    WHEN v.member_id IS NULL THEN -1
    WHEN count(h.step_key) = 0 THEN 100
    ELSE round(100.0 * count(*) FILTER (WHERE h.status IN ('completed', 'skipped')) / count(h.step_key))::int
  END INTO v_result
  -- Jornadas fatia E2/F1: o membro da jornada vem de _application_journey_member (linhas da candidatura; sem elas,
  -- o resolvedor do portal, só para candidatura aprovada). A mesma regra serve o portal por token.
  FROM (SELECT public._application_journey_member(p_application_id) AS member_id) v
  LEFT JOIN LATERAL public._onboarding_member_steps(v.member_id) h ON true
  GROUP BY v.member_id;

  RETURN v_result;
END;
$$;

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
      'notes', op.notes,
      'sla_deadline', op.sla_deadline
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

CREATE OR REPLACE FUNCTION public.update_pmi_onboarding_step(p_token text, p_step_key text, p_status text DEFAULT 'completed'::text, p_evidence_url text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_token_row onboarding_tokens%ROWTYPE;
  v_application_id uuid;
  v_journey_member uuid;
  v_step record;
  v_total int;
  v_completed int;
  v_all_done boolean;
BEGIN
  -- 1. Validate token + scope
  SELECT * INTO v_token_row
  FROM onboarding_tokens
  WHERE token = p_token
    AND expires_at > now()
    AND 'profile_completion' = ANY(scopes);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid token or missing profile_completion scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF v_token_row.source_type <> 'pmi_application' THEN
    RAISE EXCEPTION 'Token source_type % does not support PMI onboarding step update', v_token_row.source_type;
  END IF;

  v_application_id := v_token_row.source_id;

  -- 2. Validate status
  IF p_status NOT IN ('completed', 'skipped', 'in_progress') THEN
    RAISE EXCEPTION 'Invalid status: must be completed, skipped, or in_progress';
  END IF;

  -- 2b. Jornadas fatia B: etapa que fecha por fato (onboarding_steps.closed_by) não fecha pelo portal.
  IF EXISTS (SELECT 1 FROM public.onboarding_steps s WHERE s.id = p_step_key AND s.closed_by = 'fact') THEN
    RAISE EXCEPTION 'Step % closes by fact, not by self-declaration', p_step_key
      USING ERRCODE = 'check_violation';
  END IF;

  -- 3. Verify step exists in this application's journey. Jornadas fatia F1: a etapa é do membro (único por
  -- member_id + step_key), achado por _application_journey_member, a mesma regra da lista do portal.
  v_journey_member := public._application_journey_member(v_application_id);
  SELECT * INTO v_step
  FROM public.onboarding_progress
  WHERE member_id = v_journey_member AND step_key = p_step_key;
  IF v_step IS NULL THEN
    RAISE EXCEPTION 'Onboarding step not found for application';
  END IF;

  -- 4. Update step
  UPDATE public.onboarding_progress
  SET status = p_status,
      completed_at = CASE WHEN p_status IN ('completed', 'skipped') THEN now() ELSE NULL END,
      evidence_url = COALESCE(p_evidence_url, evidence_url)
  WHERE id = v_step.id;

  -- 5. Check if all steps are done. Jornadas fatia E: pela régua única do membro (_onboarding_member_steps).
  SELECT COUNT(*),
         COUNT(*) FILTER (WHERE h.status IN ('completed', 'skipped'))
    INTO v_total, v_completed
    FROM public._onboarding_member_steps(v_step.member_id) h;

  v_all_done := (v_completed = v_total);

  -- Note: R8 wrapper does NOT auto-activate member or update application.status.
  -- The candidate via token only marks their own click steps; the exception for a
  -- fact step is admin_complete_onboarding_step (GP, with a written reason).

  RETURN jsonb_build_object(
    'success', true,
    'step_key', p_step_key,
    'new_status', p_status,
    'all_done', v_all_done,
    'completed_steps', v_completed,
    'total_steps', v_total
  );
END;
$function$
;

NOTIFY pgrst, 'reload schema';
