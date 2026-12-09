-- #3261 (piloto de linha, ADR-0134): lacunas 3, 5 e 6. Funções partem do corpo vivo em 09/12/2026 (hash
-- normalizado conferido contra as capturas 20261204204351, 20261204232709, 20261204222555, 20261121000630 e
-- 20261121051419). Grants, SECURITY DEFINER e search_path ficam como estão (CREATE OR REPLACE preserva o ACL).
--
-- Lacuna 3: o recado de "fit fechado" seguia só a regra com vídeo. A regra de abertura passa a morar num helper
--   (_fit_abre_pela_objetiva), lido por _fit_aberto e pela mensagem de get_evaluation_form e submit_evaluation.
-- Lacuna 5: a atribuição de fit nascia com due_at nulo. O fit herda o prazo do resultado da candidatura
--   (ADR-0134 §8: 45 dias, _prazo_do_resultado_do_piloto), contado da emissão do link do portal, a mesma conta do
--   result_by que o candidato vê; vence às 23:59 de Brasília daquele dia. Sem link, conta da candidatura.
--   As atribuições que já existem NÃO são tocadas aqui (decisão à parte do GP).
-- Lacuna 6: get_my_pending_evaluations contava o piloto na fila e não nos contadores. Agora um conjunto só alimenta
--   fila, concluídas e total, e pending_count = total_count - completed_count também no piloto.
-- #3250 item 5: _selection_opening_new_applications_cron (captura 20261102223830, hash = vivo 20b6396c): na vaga
--   line_pilot o aviso de candidatura nova leva a /minhas-avaliacoes e diz que a avaliação está lá; nas demais, igual.

-- ── Helpers ─────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public._fit_abre_pela_objetiva(p_application_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT EXISTS (SELECT 1 FROM public.selection_applications sa
                   JOIN public.vep_opportunities vo ON vo.opportunity_id = sa.vep_opportunity_id
                  WHERE sa.id = p_application_id AND vo.evaluation_track = 'line_pilot'
                    AND vo.video_invite_by IS NULL);
$function$;
REVOKE ALL ON FUNCTION public._fit_abre_pela_objetiva(uuid) FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION public._fit_abre_pela_objetiva(uuid) IS
  '#3261: vaga line_pilot sem vídeo (video_invite_by nulo): o fit abre com a objetiva completa, não com a nota de vídeo. Regra única para _fit_aberto e para a mensagem do fit fechado.';

CREATE OR REPLACE FUNCTION public._fit_aberto(p_application_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT CASE
           WHEN public._fit_abre_pela_objetiva(p_application_id)
             THEN public._objetiva_completa(p_application_id)
           ELSE EXISTS (SELECT 1 FROM public.selection_evaluations e
                         WHERE e.application_id = p_application_id AND e.evaluation_type = 'video' AND e.submitted_at IS NOT NULL)
         END;
$function$;

CREATE OR REPLACE FUNCTION public._prazo_do_fit(p_application_id uuid)
 RETURNS timestamptz
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT (((coalesce((SELECT min(t.issued_at) FROM public.onboarding_tokens t
                       WHERE t.source_type = 'pmi_application' AND t.source_id = sa.id
                         AND t.scopes && ARRAY['profile_completion', 'consent_giving']::text[]),
                     sa.created_at)
            + public._prazo_do_resultado_do_piloto())::date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo')
         - interval '1 minute'
    FROM public.selection_applications sa
   WHERE sa.id = p_application_id;
$function$;
REVOKE ALL ON FUNCTION public._prazo_do_fit(uuid) FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION public._prazo_do_fit(uuid) IS
  '#3261: prazo da atribuição de fit = 23:59 (Brasília) do dia do resultado prometido à candidatura (emissão do link do portal + _prazo_do_resultado_do_piloto, a conta do result_by; sem link, a data da candidatura).';

-- ── Lacuna 3 ────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.get_evaluation_form(p_application_id uuid, p_evaluation_type text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller record;
  v_app record;
  v_cycle record;
  v_committee record;
  v_draft record;
  v_criteria jsonb;
  v_criteria_enriched jsonb;
  v_max_weighted numeric := 0;
  v_returning_match record;
  v_app_core jsonb;
  v_app_body jsonb;
  v_app_profile jsonb;
  v_app_pmi_history jsonb;
  v_app_returning jsonb;
  v_app_ai jsonb;
  v_piloto_atribuido boolean := false;  -- #2393 M2
BEGIN
  SELECT * INTO v_caller FROM public.members WHERE auth_id = auth.uid();
  IF v_caller IS NULL THEN RAISE EXCEPTION 'Unauthorized: member not found'; END IF;

  SELECT * INTO v_app FROM public.selection_applications WHERE id = p_application_id;
  IF v_app IS NULL THEN RAISE EXCEPTION 'Application not found: %', p_application_id; END IF;

  SELECT * INTO v_cycle FROM public.selection_cycles WHERE id = v_app.cycle_id;

  SELECT * INTO v_committee FROM public.selection_committee
  WHERE cycle_id = v_app.cycle_id AND member_id = v_caller.id;

  -- #2393 M2: quem tem atribuição válida no piloto (a mesma regra da fila e do envio, em _avaliador_do_piloto).
  v_piloto_atribuido := NOT public._na_avaliacao_geral(p_application_id)
    AND public._avaliador_do_piloto(v_caller.id, p_application_id, p_evaluation_type);

  IF v_committee IS NULL AND NOT public.can_by_member(v_caller.id, 'manage_platform'::text) AND NOT v_piloto_atribuido THEN
    RAISE EXCEPTION 'Unauthorized: not a committee member';
  END IF;

  -- #2393 fatia 3 (D1) e M2: piloto fora da avaliação geral, salvo o avaliador atribuído a ele.
  IF NOT public._na_avaliacao_geral(p_application_id) AND NOT v_piloto_atribuido THEN
    RAISE EXCEPTION 'Unauthorized: pilot_track application is not evaluated through the general committee (ADR-0134)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- #3120 (ADR-0134 §3): vídeo e fit são do piloto e leem a rubrica da vaga. Sem rubrica, não há o que avaliar; o
  -- fit abre pela regra de _fit_aberto: na vaga sem vídeo, com as objetivas atribuídas todas enviadas; nas demais,
  -- com a 1ª nota de vídeo enviada (GP, 20/11 e 05/12/2026). Antes do registro de acesso: a recusa não lê a candidatura.
  IF p_evaluation_type IN ('video', 'fit') THEN
    IF public._rubrica_vigente_id(p_application_id, p_evaluation_type) IS NULL THEN
      RAISE EXCEPTION 'A vaga desta candidatura ainda não tem rubrica de %', p_evaluation_type
        USING ERRCODE = 'check_violation';
    END IF;
    IF p_evaluation_type = 'fit' AND NOT public._fit_aberto(p_application_id) THEN
      -- #3261: a mensagem segue a mesma regra de abertura de _fit_aberto (_fit_abre_pela_objetiva).
      IF public._fit_abre_pela_objetiva(p_application_id) THEN
        RAISE EXCEPTION 'O fit abre quando todas as notas objetivas atribuídas a esta candidatura forem enviadas (vaga sem vídeo, ADR-0134 §3)'
          USING ERRCODE = 'check_violation';
      END IF;
      RAISE EXCEPTION 'O fit abre depois da primeira nota de vídeo enviada desta candidatura (ADR-0134 §3)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  PERFORM public._log_application_pii_access(
    p_application_id, v_caller.id,
    -- #2393 M2 (D23), revista pelo GP em 04/12/2026 (#3250): ao avaliador do piloto não saem nome nem e-mail;
    -- LinkedIn e telefone saem, e o registro os lista.
    CASE WHEN v_piloto_atribuido THEN ARRAY['linkedin_url','phone'] ELSE ARRAY['email','applicant_name','linkedin_url','phone'] END || ARRAY[
      'resume_url','resume_storage_path','cv_extracted_text',
      'motivation_letter','leadership_experience','academic_background','reason_for_applying',
      'profile_about_me','profile_specialties','profile_company','profile_designation',
      'profile_industry','profile_certifications','profile_linkedin_url',
      'service_history_chapters','pmi_memberships','previous_cycles','linkedin_relevant_posts'
    ],
    'get_evaluation_form:' || p_evaluation_type
  );

  v_criteria := CASE p_evaluation_type
    WHEN 'objective' THEN v_cycle.objective_criteria
    WHEN 'interview' THEN v_cycle.interview_criteria
    WHEN 'leader_extra' THEN v_cycle.leader_extra_criteria
    WHEN 'video' THEN public._criterios_da_rubrica(p_application_id, 'video')  -- #3120
    WHEN 'fit' THEN public._criterios_da_rubrica(p_application_id, 'fit')      -- #3120
    ELSE '[]'::jsonb
  END;

  SELECT * INTO v_draft FROM public.selection_evaluations
  WHERE application_id = p_application_id
    AND evaluator_id = v_caller.id
    AND evaluation_type = p_evaluation_type;

  SELECT jsonb_agg(
    jsonb_build_object(
      'key', c->>'key', 'label', c->>'label', 'guide', c->>'guide',
      'weight', COALESCE((c->>'weight')::numeric, 1),
      'max', COALESCE((c->>'max')::numeric, 10),
      'max_weighted_contribution', COALESCE((c->>'weight')::numeric, 1) * COALESCE((c->>'max')::numeric, 10),
      'your_score', CASE WHEN v_draft.scores IS NOT NULL AND v_draft.scores ? (c->>'key')
                          THEN (v_draft.scores->>(c->>'key'))::numeric ELSE NULL END,
      'your_weighted_contribution', CASE WHEN v_draft.scores IS NOT NULL AND v_draft.scores ? (c->>'key')
                                          THEN COALESCE((c->>'weight')::numeric, 1) * (v_draft.scores->>(c->>'key'))::numeric ELSE NULL END,
      'your_criterion_note', CASE WHEN v_draft.criterion_notes IS NOT NULL AND v_draft.criterion_notes ? (c->>'key')
                                   THEN v_draft.criterion_notes->>(c->>'key') ELSE NULL END
    )
    -- #3120: na rubrica da vaga, a escala de 3 níveis com a âncora de cada um e, no fit, o mínimo do critério.
    -- Nos critérios do ciclo as três chaves não existem e saem nulas.
    || jsonb_build_object('scale_min', c->'scale_min', 'anchors', c->'anchors', 'min_level', c->'min_level')
  ) INTO v_criteria_enriched
  FROM jsonb_array_elements(v_criteria) c;

  SELECT SUM(COALESCE((c->>'weight')::numeric, 1) * COALESCE((c->>'max')::numeric, 10))
  INTO v_max_weighted
  FROM jsonb_array_elements(v_criteria) c;

  SELECT id, name, member_status, operational_role, offboarded_at
  INTO v_returning_match
  FROM public.members WHERE lower(email) = lower(v_app.email) LIMIT 1;

  -- Build application object in chunks (PG jsonb_build_object 100-arg cap workaround)
  v_app_core := jsonb_build_object(
    'id', v_app.id,
    'applicant_name', v_app.applicant_name,
    'email', v_app.email,
    'chapter', v_app.chapter,
    'role_applied', v_app.role_applied,
    'promotion_path', v_app.promotion_path,
    'certifications', v_app.certifications,
    'linkedin_url', v_app.linkedin_url,
    'phone', v_app.phone,  -- #3250: telefone e link de WhatsApp para quem avalia (GP, 04/12/2026)
    'resume_url', v_app.resume_url,
    'resume_storage_path', v_app.resume_storage_path,
    'resume_synced_at', v_app.resume_synced_at,
    'cv_extracted_text', v_app.cv_extracted_text,
    'membership_status', v_app.membership_status,
    'status', v_app.status,
    'credly_url', v_app.credly_url,
    'is_open_to_volunteer', v_app.is_open_to_volunteer
  );

  v_app_body := jsonb_build_object(
    'motivation_letter', v_app.motivation_letter,
    'reason_for_applying', v_app.reason_for_applying,
    'chapter_affiliation', v_app.chapter_affiliation,
    'non_pmi_experience', v_app.non_pmi_experience,
    'areas_of_interest', v_app.areas_of_interest,
    'availability_declared', v_app.availability_declared,
    'proposed_theme', v_app.proposed_theme,
    'leadership_experience', v_app.leadership_experience,
    'academic_background', v_app.academic_background
  );

  v_app_profile := jsonb_build_object(
    'profile_about_me', v_app.profile_about_me,
    'profile_specialties', v_app.profile_specialties,
    'profile_company', v_app.profile_company,
    'profile_designation', v_app.profile_designation,
    'profile_industry', v_app.profile_industry,
    'profile_certifications', v_app.profile_certifications,
    'profile_volunteer_interest', v_app.profile_volunteer_interest,
    'profile_location', v_app.profile_location,
    'profile_state', v_app.profile_state,
    'profile_country', v_app.profile_country,
    'profile_linkedin_url', v_app.profile_linkedin_url,
    'linkedin_relevant_posts', v_app.linkedin_relevant_posts,
    'ai_pm_focus_tags', v_app.ai_pm_focus_tags
  );

  v_app_pmi_history := jsonb_build_object(
    'service_history_count', v_app.service_history_count,
    'service_history_chapters', v_app.service_history_chapters,
    'service_first_start_date', v_app.service_first_start_date,
    'service_latest_end_date', v_app.service_latest_end_date,
    'pmi_memberships', v_app.pmi_memberships
  );

  v_app_returning := jsonb_build_object(
    'is_returning_member', v_app.is_returning_member,
    'previous_cycles', v_app.previous_cycles,
    'application_count', v_app.application_count,
    'returning_member_match', CASE WHEN v_returning_match.id IS NOT NULL THEN jsonb_build_object(
      'member_id', v_returning_match.id,
      'name', v_returning_match.name,
      'member_status', v_returning_match.member_status,
      'operational_role', v_returning_match.operational_role,
      'offboarded_at', v_returning_match.offboarded_at
    ) ELSE NULL END
  );

  v_app_ai := jsonb_build_object(
    'consent_ai_analysis_at', v_app.consent_ai_analysis_at,
    'ai_analysis', v_app.ai_analysis,
    'ai_triage_score', v_app.ai_triage_score,
    'ai_triage_reasoning', v_app.ai_triage_reasoning,
    'ai_triage_confidence', v_app.ai_triage_confidence,
    'ai_triage_at', v_app.ai_triage_at,
    'ai_triage_model', v_app.ai_triage_model,
    'last_briefing_jsonb', v_app.last_briefing_jsonb,
    'last_briefing_at', v_app.last_briefing_at,
    'last_briefing_model', v_app.last_briefing_model
  );

  -- #2393 M2 (D23 e D3), revista pelo GP em 04/12/2026 (#3250): o avaliador do piloto não recebe nome nem e-mail e
  -- não vê a triagem por IA antes da própria nota. LinkedIn e telefone passam a sair: o PDF do currículo já o
  -- identifica (decisão do GP, opção a), e o contato serve à conversa de fit.
  IF v_piloto_atribuido THEN
    v_app_core := v_app_core || jsonb_build_object('applicant_name', 'Candidatura ' || left(v_app.id::text, 8),
                                                   'email', NULL);
    v_app_ai := '{}'::jsonb;  -- opção A: nem antes nem depois da nota; a gestão e o líder (depois do fit) seguem vendo
  END IF;

  RETURN jsonb_build_object(
    'application', v_app_core || v_app_body || v_app_profile || v_app_pmi_history || v_app_returning || v_app_ai,
    'criteria', v_criteria,
    'criteria_with_weights', COALESCE(v_criteria_enriched, '[]'::jsonb),
    'max_weighted_subtotal', v_max_weighted,
    'pert_cutoff', jsonb_build_object(
      'target_score', v_app.pert_target_score,
      'band_lower', v_app.pert_band_lower,
      'band_upper', v_app.pert_band_upper,
      'cohort_n', v_app.pert_cohort_n,
      'method', v_app.pert_cutoff_method,
      'calc_at', v_app.pert_calc_at,
      -- #3063: a coorte é ciclo + função, não a vaga. Dito aqui para o avaliador não ler o corte como o da vaga.
      'cohort_scope', 'ciclo_e_funcao'
    ),
    -- #3063: a vaga do VEP e as perguntas dela. role_applied não diz a vaga (Onboarding, Comunicação e Curadoria
    -- chegam como 'researcher'), e cada candidatura é avaliada pela régua da própria vaga (decisão do GP, 14/11/2026).
    'vaga', public._vaga_da_candidatura(p_application_id, true),
    'evaluation_type', p_evaluation_type,
    'rubric_version', CASE WHEN p_evaluation_type IN ('video', 'fit') THEN (SELECT r.version FROM public.selection_opening_rubrics r
                        WHERE r.id = public._rubrica_vigente_id(p_application_id, p_evaluation_type)) END,  -- #3120
    'committee_role', COALESCE(v_committee.role, 'platform_admin'),
    'draft', CASE WHEN v_draft IS NOT NULL THEN jsonb_build_object(
      'id', v_draft.id, 'scores', v_draft.scores, 'notes', v_draft.notes,
      'criterion_notes', COALESCE(v_draft.criterion_notes, '{}'::jsonb),
      'weighted_subtotal', v_draft.weighted_subtotal, 'submitted_at', v_draft.submitted_at
    ) ELSE NULL END,
    'is_locked', CASE WHEN v_draft.submitted_at IS NOT NULL THEN true ELSE false END
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.submit_evaluation(p_application_id uuid, p_evaluation_type text, p_scores jsonb, p_notes text DEFAULT NULL::text, p_criterion_notes jsonb DEFAULT NULL::jsonb, p_ai_suggestion_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_caller record;
  v_app record;
  v_cycle record;
  v_committee record;
  v_criteria jsonb;
  v_criterion jsonb;
  v_key text;
  v_score numeric;
  v_weight numeric;
  v_max numeric;
  v_weighted_sum numeric := 0;
  v_eval_id uuid;
  v_total_evaluators int;
  v_submitted_count int;
  v_all_subtotals numeric[];
  v_pert_score numeric;
  v_min_sub numeric;
  v_max_sub numeric;
  v_avg_sub numeric;
  v_cutoff numeric;
  v_median numeric;
  v_new_status text;
  v_piloto_atribuido boolean := false;  -- #2393 M2
  v_rubrica uuid;                        -- #3120
  v_minimo numeric;                      -- #3120
BEGIN
  SELECT * INTO v_caller FROM public.members WHERE auth_id = auth.uid();
  IF v_caller IS NULL THEN RAISE EXCEPTION 'Unauthorized: member not found'; END IF;

  SELECT * INTO v_app FROM public.selection_applications WHERE id = p_application_id;
  IF v_app IS NULL THEN RAISE EXCEPTION 'Application not found'; END IF;

  SELECT * INTO v_cycle FROM public.selection_cycles WHERE id = v_app.cycle_id;

  SELECT * INTO v_committee FROM public.selection_committee
  WHERE cycle_id = v_app.cycle_id AND member_id = v_caller.id;
  -- #2393 M2: quem tem atribuição válida no piloto (a mesma regra da fila e do envio, em _avaliador_do_piloto).
  v_piloto_atribuido := NOT public._na_avaliacao_geral(p_application_id)
    AND public._avaliador_do_piloto(v_caller.id, p_application_id, p_evaluation_type);

  IF v_committee IS NULL AND NOT public.can_by_member(v_caller.id, 'manage_platform'::text) AND NOT v_piloto_atribuido THEN
    RAISE EXCEPTION 'Unauthorized: not a committee member';
  END IF;

  -- #1591 — OBSERVADOR OBSERVA, nao avalia.
  -- Ate aqui estar no comite bastava: nem esta funcao nem `get_my_pending_evaluations` olhavam o
  -- `role`. Na pratica os 4 observadores do ciclo vivo nunca submeteram (455 avaliacoes, TODAS de
  -- `evaluator`), entao o comportamento estava certo por HABITO das pessoas, nao por trava. Uma
  -- capacidade que so nao e exercida por costume nao e uma regra.
  -- Decisao do PM (07/08/2026): peer review aberto a todo o comite, EXCETO observadores.
  -- O escape de `manage_platform` continua, para nao mudar a autoridade de quem administra.
  IF v_committee.role = 'observer'
     AND NOT public.can_by_member(v_caller.id, 'manage_platform'::text)
     AND NOT v_piloto_atribuido THEN
    RAISE EXCEPTION 'Unauthorized: observer role does not evaluate'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- #2393 fatia 3 (D1) e M2: piloto fora da avaliação geral, salvo o avaliador atribuído a ele.
  IF NOT public._na_avaliacao_geral(p_application_id) AND NOT v_piloto_atribuido THEN
    RAISE EXCEPTION 'Unauthorized: pilot_track application is not evaluated through the general committee (ADR-0134)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- #3120 (ADR-0134 §3): vídeo e fit leem a rubrica vigente da vaga; o fit abre pela regra de _fit_aberto (#3261).
  IF p_evaluation_type IN ('video', 'fit') THEN
    v_rubrica := public._rubrica_vigente_id(p_application_id, p_evaluation_type);
    IF v_rubrica IS NULL THEN
      RAISE EXCEPTION 'A vaga desta candidatura ainda não tem rubrica de %', p_evaluation_type
        USING ERRCODE = 'check_violation';
    END IF;
    IF p_evaluation_type = 'fit' AND NOT public._fit_aberto(p_application_id) THEN
      -- #3261: a mensagem segue a mesma regra de abertura de _fit_aberto (_fit_abre_pela_objetiva).
      IF public._fit_abre_pela_objetiva(p_application_id) THEN
        RAISE EXCEPTION 'O fit abre quando todas as notas objetivas atribuídas a esta candidatura forem enviadas (vaga sem vídeo, ADR-0134 §3)'
          USING ERRCODE = 'check_violation';
      END IF;
      RAISE EXCEPTION 'O fit abre depois da primeira nota de vídeo enviada desta candidatura (ADR-0134 §3)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.selection_evaluations
    WHERE application_id = p_application_id
      AND evaluator_id = v_caller.id
      AND evaluation_type = p_evaluation_type
      AND submitted_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Evaluation already submitted and locked';
  END IF;

  -- #3250: o parecer geral é obrigatório; a nota enviada não muda depois, e ele é o registro do porquê.
  IF length(btrim(coalesce(p_notes, ''))) < 30 THEN
    RAISE EXCEPTION 'Escreva o parecer geral, com ao menos 30 caracteres: ele explica as notas e não pode ser alterado depois do envio'
      USING ERRCODE = 'check_violation';
  END IF;

  v_criteria := CASE p_evaluation_type
    WHEN 'objective' THEN v_cycle.objective_criteria
    WHEN 'interview' THEN v_cycle.interview_criteria
    WHEN 'leader_extra' THEN v_cycle.leader_extra_criteria
    WHEN 'video' THEN public._criterios_da_rubrica(p_application_id, 'video')  -- #3120
    WHEN 'fit' THEN public._criterios_da_rubrica(p_application_id, 'fit')      -- #3120
    ELSE '[]'::jsonb
  END;

  FOR v_criterion IN SELECT * FROM jsonb_array_elements(v_criteria)
  LOOP
    v_key := v_criterion ->> 'key';
    v_weight := COALESCE((v_criterion ->> 'weight')::numeric, 1);
    v_max := COALESCE((v_criterion ->> 'max')::numeric, 10);
    IF NOT (p_scores ? v_key) THEN RAISE EXCEPTION 'Missing score for criterion: %', v_key; END IF;
    v_score := (p_scores ->> v_key)::numeric;
    IF v_score IS NULL THEN RAISE EXCEPTION 'Score for % must be numeric', v_key; END IF;
    IF v_score < 0 OR v_score > v_max THEN
      RAISE EXCEPTION 'Score % for criterion "%" must be between 0 and % (schema max)', v_score, v_key, v_max;
    END IF;
    -- #3120: na rubrica, só os 3 níveis (fraco 1, médio 2, forte 3). No fit, nota abaixo do mínimo do critério
    -- exige justificativa escrita NAQUELE critério; não bloqueia a decisão, só a nota sem motivo (decisão do GP).
    IF v_rubrica IS NOT NULL THEN
      IF v_score NOT IN (1, 2, 3) THEN
        RAISE EXCEPTION 'A nota de "%" é 1 (fraco), 2 (médio) ou 3 (forte)', v_key USING ERRCODE = 'check_violation';
      END IF;
      v_minimo := (v_criterion ->> 'min_level')::numeric;
      IF p_evaluation_type = 'fit' AND v_minimo IS NOT NULL AND v_score < v_minimo
         AND coalesce(btrim(p_criterion_notes ->> v_key), '') = '' THEN
        RAISE EXCEPTION 'A nota de "%" está abaixo do mínimo do critério: escreva a justificativa nele', v_key
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    v_weighted_sum := v_weighted_sum + (v_weight * v_score);
  END LOOP;

  INSERT INTO public.selection_evaluations (
    application_id, evaluator_id, evaluation_type,
    scores, weighted_subtotal, notes, criterion_notes, submitted_at, rubric_id
  ) VALUES (
    p_application_id, v_caller.id, p_evaluation_type,
    p_scores, ROUND(v_weighted_sum, 2), p_notes,
    COALESCE(p_criterion_notes, '{}'::jsonb), now(), v_rubrica
  )
  ON CONFLICT (application_id, evaluator_id, evaluation_type)
  DO UPDATE SET
    rubric_id = EXCLUDED.rubric_id,  -- #3120: a versão da rubrica com que a nota foi dada
    scores = EXCLUDED.scores,
    weighted_subtotal = EXCLUDED.weighted_subtotal,
    notes = EXCLUDED.notes,
    criterion_notes = EXCLUDED.criterion_notes,
    submitted_at = now()
  RETURNING id INTO v_eval_id;

  SELECT COUNT(*) INTO v_total_evaluators FROM public.selection_committee
  WHERE cycle_id = v_app.cycle_id AND role IN ('evaluator', 'lead');

  SELECT COUNT(*) INTO v_submitted_count FROM public.selection_evaluations
  WHERE application_id = p_application_id AND evaluation_type = p_evaluation_type AND submitted_at IS NOT NULL;

  IF v_submitted_count >= v_cycle.min_evaluators THEN
    SELECT ARRAY_AGG(weighted_subtotal ORDER BY weighted_subtotal) INTO v_all_subtotals
    FROM public.selection_evaluations
    WHERE application_id = p_application_id AND evaluation_type = p_evaluation_type AND submitted_at IS NOT NULL;

    v_min_sub := v_all_subtotals[1];
    v_max_sub := v_all_subtotals[array_upper(v_all_subtotals, 1)];
    SELECT AVG(unnest) INTO v_avg_sub FROM unnest(v_all_subtotals);
    v_pert_score := ROUND((2 * v_min_sub + 4 * v_avg_sub + 2 * v_max_sub) / 8, 2);

    IF p_evaluation_type = 'objective' THEN
      UPDATE public.selection_applications SET objective_score_avg = v_pert_score, updated_at = now() WHERE id = p_application_id;
      -- #2393 M2: a candidatura piloto guarda a média (a parte objetiva da nota do piloto) e fica fora do corte do
      -- ciclo, nem como candidata nem na mediana. A decisão dela sai da avaliação do piloto.
      IF public._na_avaliacao_geral(p_application_id) THEN
        SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY objective_score_avg) INTO v_median
        FROM public.selection_applications WHERE cycle_id = v_app.cycle_id AND objective_score_avg IS NOT NULL
          AND public._na_avaliacao_geral(id);
        v_cutoff := ROUND(COALESCE(v_median, 0) * 0.75, 2);
        IF v_pert_score < v_cutoff AND v_cutoff > 0 THEN v_new_status := 'objective_cutoff'; ELSE v_new_status := 'interview_pending'; END IF;
        UPDATE public.selection_applications SET status = v_new_status, updated_at = now()
        WHERE id = p_application_id AND status IN ('submitted', 'screening', 'objective_eval');
      END IF;
    ELSIF p_evaluation_type = 'interview' THEN
      UPDATE public.selection_applications
        SET interview_score = v_pert_score,
            status = 'final_eval',
            updated_at = now()
      WHERE id = p_application_id;
      PERFORM public.compute_application_scores(p_application_id);
    ELSIF p_evaluation_type = 'leader_extra' THEN
      UPDATE public.selection_applications
        SET leader_extra_pert_score = v_pert_score,
            updated_at = now()
      WHERE id = p_application_id;
      PERFORM public.compute_application_scores(p_application_id);
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'success', true, 'evaluation_id', v_eval_id, 'weighted_subtotal', ROUND(v_weighted_sum, 2),
    'all_submitted', v_submitted_count >= v_cycle.min_evaluators,
    'pert_score', v_pert_score, 'new_status', v_new_status
  );
END;
$function$;

-- ── Lacuna 5 ────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public._atribui_equipe_da_vaga(
  p_opportunity_id text,
  p_application_id uuid DEFAULT NULL,
  p_actor uuid DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_vo record;
  v_app record;
  v_part text;
  v_cand record;
  v_cap int;
  v_total int := 0;
  v_por_membro jsonb := '{}'::jsonb;
  v_chave text;
  v_n int;
  v_prazo timestamptz;
  v_partes jsonb;
BEGIN
  SELECT vo.opportunity_id, vo.organization_id INTO v_vo
    FROM public.vep_opportunities vo
   WHERE vo.opportunity_id = p_opportunity_id AND vo.evaluation_track = 'line_pilot';
  IF v_vo.opportunity_id IS NULL THEN
    RETURN 0;
  END IF;

  FOR v_app IN
    SELECT sa.id, sa.cycle_id
      FROM public.selection_applications sa
     WHERE sa.vep_opportunity_id = p_opportunity_id
       AND (p_application_id IS NULL OR sa.id = p_application_id)
       AND sa.status NOT IN ('rejected', 'withdrawn', 'cancelled', 'approved', 'converted')
  LOOP
    FOR v_part IN
      SELECT DISTINCT c.part FROM public.selection_evaluator_calibrations c WHERE c.opportunity_id = p_opportunity_id
    LOOP
      v_cap := CASE WHEN v_part = 'fit' THEN 1 ELSE 2 END;
      FOR v_cand IN
        SELECT c.member_id
          FROM public.selection_evaluator_calibrations c
          JOIN public.members m ON m.id = c.member_id AND m.is_active
         WHERE c.opportunity_id = p_opportunity_id AND c.part = v_part
           AND NOT EXISTS (SELECT 1 FROM public.selection_evaluation_assignments a
                            WHERE a.application_id = v_app.id AND a.part = v_part
                              AND a.evaluator_member_id = c.member_id AND a.withdrawn_at IS NULL)
         ORDER BY (SELECT count(*) FROM public.selection_evaluation_assignments a2
                    WHERE a2.evaluator_member_id = c.member_id AND a2.withdrawn_at IS NULL
                      AND NOT EXISTS (SELECT 1 FROM public.selection_evaluations e
                                       WHERE e.application_id = a2.application_id AND e.evaluator_id = c.member_id
                                         AND e.evaluation_type = a2.part AND e.submitted_at IS NOT NULL)),
                  c.calibrated_at
      LOOP
        EXIT WHEN (SELECT count(*) FROM public.selection_evaluation_assignments a
                    WHERE a.application_id = v_app.id AND a.part = v_part AND a.withdrawn_at IS NULL) >= v_cap;
        CONTINUE WHEN NOT public.can_by_member(v_cand.member_id, 'evaluate_assigned_application');
        CONTINUE WHEN public.selection_coi_recused(v_cand.member_id, v_app.cycle_id);
        CONTINUE WHEN public._impedimento_na_linha(v_cand.member_id, v_app.id, v_part) IS NOT NULL;

        -- D22: 7 dias para a objetiva, contados da atribuição. O prazo do vídeo conta do envio do vídeo (M3).
        -- #3261: o fit herda o prazo do resultado da candidatura no calendário da vaga (_prazo_do_fit).
        v_prazo := CASE WHEN v_part = 'objective' THEN now() + interval '7 days'
                        WHEN v_part = 'fit' THEN public._prazo_do_fit(v_app.id) END;
        INSERT INTO public.selection_evaluation_assignments
          (organization_id, application_id, part, evaluator_member_id, assigned_by, due_at)
        VALUES (v_vo.organization_id, v_app.id, v_part, v_cand.member_id, p_actor, v_prazo)
        ON CONFLICT (application_id, part, evaluator_member_id) DO UPDATE
          SET withdrawn_at = NULL, withdrawn_reason = NULL, assigned_by = EXCLUDED.assigned_by,
              assigned_at = now(), due_at = EXCLUDED.due_at;

        v_total := v_total + 1;
        v_chave := v_cand.member_id::text;
        v_partes := coalesce(v_por_membro -> v_chave, '{}'::jsonb);
        v_partes := jsonb_set(v_partes, ARRAY[v_part], to_jsonb(coalesce((v_partes ->> v_part)::int, 0) + 1));
        v_por_membro := jsonb_set(v_por_membro, ARRAY[v_chave], v_partes);
      END LOOP;
    END LOOP;
  END LOOP;

  -- Um aviso por pessoa e parte, sem nome de candidato (ADR-0022, emendas B e C).
  FOR v_chave, v_partes IN SELECT key, value FROM jsonb_each(v_por_membro) LOOP
    FOR v_part, v_n IN SELECT key, value::int FROM jsonb_each_text(v_partes) LOOP
      PERFORM public.create_notification(
        v_chave::uuid, 'selection_evaluator_assigned',
        v_n || CASE WHEN v_n = 1 THEN ' candidatura atribuída a você' ELSE ' candidaturas atribuídas a você' END,
        'Vaga ' || p_opportunity_id || ', parte '
          || CASE v_part WHEN 'objective' THEN 'objetiva, prazo de 7 dias' WHEN 'video' THEN 'do vídeo' ELSE 'de fit' END
          || '. A lista está em Minhas avaliações.',
        '/minhas-avaliacoes', 'vep_opportunity', NULL
      );
    END LOOP;
  END LOOP;

  IF v_total > 0 THEN
    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
    VALUES (p_actor, 'selection_evaluator.auto_assigned', 'vep_opportunity', NULL,
            jsonb_build_object('opportunity_id', p_opportunity_id, 'application_id', p_application_id,
                               'assigned', v_total, 'by_member', v_por_membro));
  END IF;
  RETURN v_total;
END;
$$;

CREATE OR REPLACE FUNCTION public.assign_selection_evaluators(
  p_opportunity_id text, p_part text, p_member_id uuid, p_application_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_caller uuid;
  v_vo record;
  v_member record;
  v_app record;
  v_motivos text[] := ARRAY[]::text[];
  v_prazo timestamptz;
  v_n int := 0;
  v_impedimento text;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active;
  IF v_caller IS NULL OR NOT public.can_by_member(v_caller, 'manage_platform') THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  IF p_part NOT IN ('objective', 'video', 'fit') OR p_application_ids IS NULL OR cardinality(p_application_ids) = 0 THEN
    RETURN jsonb_build_object('error', 'Parte (objective, video ou fit) e ao menos uma candidatura são obrigatórias.');
  END IF;
  SELECT vo.opportunity_id, vo.title, vo.initiative_id, vo.organization_id INTO v_vo FROM public.vep_opportunities vo
   WHERE vo.opportunity_id = p_opportunity_id AND vo.evaluation_track = 'line_pilot';
  IF v_vo.opportunity_id IS NULL THEN
    RETURN jsonb_build_object('error', 'A vaga não existe ou não é piloto da linha.');
  END IF;
  SELECT m.id, m.person_id, m.is_active INTO v_member FROM public.members m WHERE m.id = p_member_id;

  -- Tudo ou nada: a gestão vê todos os motivos de uma vez e nenhuma atribuição pela metade fica.
  IF v_member.id IS NULL OR NOT v_member.is_active THEN v_motivos := v_motivos || 'membro inexistente ou inativo'::text; END IF;
  IF NOT public.can_by_member(p_member_id, 'evaluate_assigned_application') THEN
    v_motivos := v_motivos || 'sem o vínculo de avaliador'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.selection_evaluator_calibrations c
                  WHERE c.member_id = p_member_id AND c.opportunity_id = p_opportunity_id AND c.part = p_part) THEN
    v_motivos := v_motivos || 'sem calibragem desta vaga e parte'::text;
  END IF;
  FOR v_app IN
    SELECT u.id AS pedido, sa.id, sa.cycle_id, sa.status, sa.vep_opportunity_id
      FROM unnest(p_application_ids) AS u(id) LEFT JOIN public.selection_applications sa ON sa.id = u.id
  LOOP
    -- ADR-0134 §4, emenda de 06/11/2026: o vínculo na linha é julgado por candidatura, pela mesma regra da fila e do envio.
    v_impedimento := public._impedimento_na_linha(p_member_id, v_app.id, p_part);
    IF v_app.id IS NULL OR v_app.vep_opportunity_id IS DISTINCT FROM p_opportunity_id THEN
      v_motivos := v_motivos || (left(v_app.pedido::text, 8) || ': não é candidatura desta vaga');
    ELSIF v_app.status IN ('rejected', 'withdrawn', 'cancelled', 'approved', 'converted') THEN
      v_motivos := v_motivos || (left(v_app.id::text, 8) || ': candidatura encerrada');
    ELSIF public.selection_coi_recused(p_member_id, v_app.cycle_id) THEN
      v_motivos := v_motivos || (left(v_app.id::text, 8) || ': conflito de interesse');
    -- #3119 (ADR-0134 §3): o fit tem 1 avaliador, o líder da vaga.
    ELSIF p_part = 'fit' AND (SELECT count(*) FROM public.selection_evaluation_assignments a
            WHERE a.application_id = v_app.id AND a.part = 'fit' AND a.withdrawn_at IS NULL
              AND a.evaluator_member_id <> p_member_id) >= 1 THEN
      v_motivos := v_motivos || (left(v_app.id::text, 8) || ': o fit já tem avaliador');
    ELSIF (SELECT count(*) FROM public.selection_evaluation_assignments a
            WHERE a.application_id = v_app.id AND a.part = p_part AND a.withdrawn_at IS NULL
              AND a.evaluator_member_id <> p_member_id) >= 2 THEN
      v_motivos := v_motivos || (left(v_app.id::text, 8) || ': já tem 2 avaliadores nesta parte');
    ELSIF v_impedimento IS NOT NULL THEN
      v_motivos := v_motivos || (left(v_app.id::text, 8) || ': ' || v_impedimento);
    END IF;
  END LOOP;
  IF cardinality(v_motivos) > 0 THEN
    RETURN jsonb_build_object('error', 'Atribuição recusada: ' || array_to_string(v_motivos, '; ') || '.', 'reasons', to_jsonb(v_motivos));
  END IF;

  -- D22: 7 dias para a objetiva, contados da atribuição. O prazo do vídeo conta do envio do vídeo (M3).
  -- #3261: o fit herda, por candidatura, o prazo do resultado no calendário da vaga (_prazo_do_fit); v_prazo
  -- guarda o mais próximo do lote, para o aviso e o histórico.
  v_prazo := CASE WHEN p_part = 'objective' THEN now() + interval '7 days'
                  WHEN p_part = 'fit' THEN (SELECT min(public._prazo_do_fit(u.id)) FROM unnest(p_application_ids) AS u(id)) END;
  INSERT INTO public.selection_evaluation_assignments (organization_id, application_id, part, evaluator_member_id, assigned_by, due_at)
  SELECT v_vo.organization_id, u.id, p_part, p_member_id, v_caller,
         CASE WHEN p_part = 'fit' THEN public._prazo_do_fit(u.id) ELSE v_prazo END
    FROM unnest(p_application_ids) AS u(id)
  ON CONFLICT (application_id, part, evaluator_member_id) DO UPDATE
    SET withdrawn_at = NULL, withdrawn_reason = NULL, assigned_by = EXCLUDED.assigned_by, assigned_at = now(), due_at = EXCLUDED.due_at;
  GET DIAGNOSTICS v_n = ROW_COUNT;

  -- Um aviso por lote, sem nome de candidato (ADR-0022, emendas B e C).
  PERFORM public.create_notification(
    p_member_id, 'selection_evaluator_assigned',
    v_n || CASE WHEN v_n = 1 THEN ' candidatura atribuída a você' ELSE ' candidaturas atribuídas a você' END,
    'Vaga ' || v_vo.opportunity_id || ', parte ' || CASE p_part WHEN 'objective' THEN 'objetiva' WHEN 'video' THEN 'do vídeo' ELSE 'de fit' END
      || CASE WHEN v_prazo IS NOT NULL
              THEN CASE WHEN p_part = 'fit' AND v_n > 1 THEN ', primeiro prazo ' ELSE ', prazo ' END
                   || to_char(v_prazo AT TIME ZONE 'America/Sao_Paulo', 'DD/MM') ELSE '' END
      || '. A lista está em Minhas avaliações.',
    '/minhas-avaliacoes', 'vep_opportunity', NULL
  );
  -- #3119: o histórico da tela de avaliadores.
  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
  VALUES (v_caller, 'selection_evaluator.assigned', 'member', p_member_id,
          jsonb_build_object('opportunity_id', p_opportunity_id, 'part', p_part, 'application_ids', to_jsonb(p_application_ids),
                             'assigned', v_n, 'due_at', v_prazo));
  RETURN jsonb_build_object('success', true, 'assigned', v_n, 'due_at', v_prazo);
END;
$function$;

-- ── Lacuna 6 ────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.get_my_pending_evaluations()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_member_id uuid;
  v_cycle record;
  v_pending jsonb;
  v_completed_count int;
  v_total_count int;
  -- #705 Bug 1/3 — terminais NÃO são avaliáveis: excluídos da fila, do numerador
  -- (completed) E do denominador (total) para o indicador fechar (pending +
  -- completed = total; progress_pct <= 100).
  v_terminal constant text[] := ARRAY['rejected','withdrawn','cancelled','approved','converted','waitlist','interview_noshow'];
  v_piloto jsonb;  -- #2393 M2
  v_piloto_concluidas int := 0;  -- #3261: itens do piloto já enviados, do mesmo conjunto que alimenta v_piloto
  v_piloto_total int := 0;       -- #3261: itens válidos do piloto (pendentes + enviados)
BEGIN
  -- Authenticate caller
  SELECT m.id INTO v_caller_member_id
  FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active = true;
  IF v_caller_member_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- #2393 M2: as candidaturas piloto atribuídas a quem chama, válidas pela mesma regra do formulário e do envio,
  -- sem nome (D23), com o prazo da parte (D22). A parte do vídeo entra na fila com o vídeo da linha (M3).
  -- #3261: UM conjunto só (atribuição ativa, parte aberta, status não terminal, avaliador válido). A fila é o
  -- recorte "não enviado" dele; concluídas e total contam o mesmo conjunto, e pending + completed = total.
  SELECT jsonb_agg(jsonb_build_object(
    'application_id', sa.id,
    'applicant_name', 'Candidatura ' || left(sa.id::text, 8),
    'role_applied', sa.role_applied,
    'promotion_path', sa.promotion_path,
    'created_at', sa.created_at,
    'evaluation_track', 'line_pilot',
    'vaga', public._vaga_da_candidatura(sa.id, false),  -- #3063
    'part', a.part,
    'due_at', a.due_at,
    'has_my_evaluation_in_progress',
      EXISTS (SELECT 1 FROM public.selection_evaluations se
              WHERE se.application_id = sa.id AND se.evaluator_id = v_caller_member_id
                AND se.evaluation_type = a.part AND se.submitted_at IS NULL)
  ) ORDER BY a.due_at NULLS LAST, sa.created_at) FILTER (WHERE NOT env.enviada),
         count(*) FILTER (WHERE env.enviada),
         count(*)
  INTO v_piloto, v_piloto_concluidas, v_piloto_total
  FROM public.selection_evaluation_assignments a
  JOIN public.selection_applications sa ON sa.id = a.application_id
  CROSS JOIN LATERAL (
    SELECT EXISTS (
      SELECT 1 FROM public.selection_evaluations se
      WHERE se.application_id = sa.id AND se.evaluator_id = v_caller_member_id
        AND se.evaluation_type = a.part AND se.submitted_at IS NOT NULL
    ) AS enviada
  ) env
  WHERE a.evaluator_member_id = v_caller_member_id
    AND a.withdrawn_at IS NULL
    -- #3120: vídeo e fit entram quando a vaga tem rubrica da parte; o fit, só depois da 1ª nota de vídeo enviada.
    AND (a.part = 'objective'
         OR (a.part IN ('video', 'fit') AND public._rubrica_vigente_id(sa.id, a.part) IS NOT NULL
             AND (a.part <> 'fit' OR public._fit_aberto(sa.id))))
    AND sa.status <> ALL (v_terminal)
    AND public._avaliador_do_piloto(v_caller_member_id, sa.id, a.part);

  -- Pick the evaluating cycle deterministically (fix #298 A+ part 1), por ESTADO (#1801):
  -- `created_at` é a data de escrita da linha e só entra como último desempate.
  SELECT * INTO v_cycle FROM public.selection_cycles
  WHERE phase = 'evaluating'
    AND status <> 'closed'
  ORDER BY (status = 'open') DESC,
           open_date DESC NULLS LAST,
           created_at DESC
  LIMIT 1;

  -- No evaluating cycle -> return empty consistently (no info leak)
  IF v_cycle.id IS NULL THEN
    RETURN jsonb_build_object('cycle', null, 'pending', COALESCE(v_piloto, '[]'::jsonb),
      'pending_count', COALESCE(jsonb_array_length(v_piloto), 0),
      'completed_count', v_piloto_concluidas, 'total_count', v_piloto_total,  -- #3261
      'progress_pct', CASE WHEN v_piloto_total > 0 THEN round((v_piloto_concluidas::numeric / v_piloto_total) * 100, 1) ELSE 0 END);
  END IF;

  -- Gate scoped to picked cycle's committee OR admin manage_member bypass (fix #298 A+ part 2)
  IF NOT EXISTS (
    SELECT 1 FROM public.selection_committee sc
    WHERE sc.member_id = v_caller_member_id AND sc.cycle_id = v_cycle.id
  ) AND NOT public.can_by_member(v_caller_member_id, 'manage_member') THEN
    -- #2393 M2: fora do comitê, quem tem atribuição no piloto vê só ela; quem não tem, segue recusado.
    -- #3130: atribuição ATIVA sem item aberto agora (o fit espera a 1ª nota de vídeo; o vídeo, a rubrica) é fila
    -- vazia, não recusa. A recusa fica para quem não tem atribuição ativa nenhuma.
    IF v_piloto IS NULL AND NOT EXISTS (
         SELECT 1 FROM public.selection_evaluation_assignments a
          WHERE a.evaluator_member_id = v_caller_member_id AND a.withdrawn_at IS NULL) THEN
      RAISE EXCEPTION 'Unauthorized: caller is not on this cycle committee'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_piloto := COALESCE(v_piloto, '[]'::jsonb);
    RETURN jsonb_build_object(
      'cycle_code', v_cycle.cycle_code, 'cycle_phase', v_cycle.phase,
      'pending', v_piloto, 'pending_count', jsonb_array_length(v_piloto),
      'completed_count', v_piloto_concluidas, 'total_count', v_piloto_total,  -- #3261
      'progress_pct', CASE WHEN v_piloto_total > 0 THEN round((v_piloto_concluidas::numeric / v_piloto_total) * 100, 1) ELSE 0 END);
  END IF;

  -- Pending = EVALUÁVEIS (não-terminais) do ciclo onde o avaliador ainda não submeteu.
  -- #705 Bug 1: faltava o filtro de status -> terminais poluíam a fila.
  SELECT jsonb_agg(jsonb_build_object(
    'application_id', sa.id,
    'applicant_name', sa.applicant_name,
    'role_applied', sa.role_applied,
    'promotion_path', sa.promotion_path,
    'created_at', sa.created_at,
    'vaga', public._vaga_da_candidatura(sa.id, false),  -- #3063: a régua é a da vaga, e role_applied não a diz
    'has_my_evaluation_in_progress',
      EXISTS (SELECT 1 FROM public.selection_evaluations se
              WHERE se.application_id = sa.id AND se.evaluator_id = v_caller_member_id
                AND se.submitted_at IS NULL)
  ) ORDER BY sa.created_at)
  INTO v_pending
  FROM public.selection_applications sa
  WHERE sa.cycle_id = v_cycle.id
    AND public._na_avaliacao_geral(sa.id)  -- #2393 fatia 3: piloto da linha fora da fila geral
    AND sa.status <> ALL (v_terminal)
    AND NOT EXISTS (
      SELECT 1 FROM public.selection_evaluations se
      WHERE se.application_id = sa.id
        AND se.evaluator_id = v_caller_member_id
        AND se.submitted_at IS NOT NULL
    );

  -- Completed = apps avaliáveis DISTINTOS que o avaliador já submeteu.
  -- #705 Bug 3: era count(*) sobre o JOIN de evals -> fan-out fazia completed > total.
  SELECT count(DISTINCT sa.id)
  INTO v_completed_count
  FROM public.selection_applications sa
  JOIN public.selection_evaluations se ON se.application_id = sa.id
  WHERE sa.cycle_id = v_cycle.id
    AND public._na_avaliacao_geral(sa.id)  -- #2393 fatia 3
    AND sa.status <> ALL (v_terminal)
    AND se.evaluator_id = v_caller_member_id
    AND se.submitted_at IS NOT NULL;

  -- Total = apps avaliáveis do ciclo (denominador alinhado com a fila).
  SELECT count(*) INTO v_total_count
  FROM public.selection_applications
  WHERE cycle_id = v_cycle.id
    AND public._na_avaliacao_geral(id)  -- #2393 fatia 3
    AND status <> ALL (v_terminal);

  RETURN jsonb_build_object(
    'cycle_code', v_cycle.cycle_code,
    'cycle_phase', v_cycle.phase,
    'pending', COALESCE(v_pending, '[]'::jsonb) || COALESCE(v_piloto, '[]'::jsonb),  -- #2393 M2
    'pending_count', COALESCE(jsonb_array_length(v_pending), 0) + COALESCE(jsonb_array_length(v_piloto), 0),
    'completed_count', v_completed_count + v_piloto_concluidas,  -- #3261: o piloto conta, do mesmo conjunto da fila
    'total_count', v_total_count + v_piloto_total,
    'progress_pct', CASE WHEN v_total_count + v_piloto_total > 0
                         THEN round(((v_completed_count + v_piloto_concluidas)::numeric / (v_total_count + v_piloto_total)) * 100, 1)
                         ELSE 0 END
  );
END;
$function$;

-- ── #3250 item 5: o aviso de candidatura nova na vaga piloto leva a Minhas avaliações ───────────────
CREATE OR REPLACE FUNCTION public._selection_opening_new_applications_cron()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_ids uuid[];
  v_grupo record;
  v_dest record;
  v_titulo text;
  v_corpo text;
  v_link text;  -- #3250 item 5
  v_vagas int := 0;
  v_destinatarios int := 0;
  v_tratadas int := 0;
BEGIN
  -- O retrato desta rodada: só estas linhas são carimbadas no fim.
  SELECT array_agg(sa.id) INTO v_ids
  FROM public.selection_applications sa
  WHERE sa.opening_alert_processed_at IS NULL;

  IF v_ids IS NULL THEN
    RETURN jsonb_build_object('success', true, 'vagas', 0, 'destinatarios', 0, 'tratadas', 0);
  END IF;

  FOR v_grupo IN
    SELECT vo.id AS vaga_id, vo.opportunity_id, vo.title, vo.initiative_id, vo.cycle_id, vo.evaluation_track, count(*)::int AS n
    FROM public.selection_applications sa
    JOIN public.vep_opportunities vo ON vo.opportunity_id = sa.vep_opportunity_id
    WHERE sa.id = ANY (v_ids)
      AND vo.initiative_id IS NOT NULL
      AND sa.anonymized_at IS NULL
      AND sa.status IN ('submitted', 'screening')
    GROUP BY vo.id, vo.opportunity_id, vo.title, vo.initiative_id, vo.cycle_id, vo.evaluation_track
  LOOP
    v_vagas := v_vagas + 1;
    v_titulo := CASE WHEN v_grupo.n = 1 THEN '1 candidatura nova na sua vaga'
                     ELSE v_grupo.n || ' candidaturas novas na sua vaga' END;
    -- #3250 item 5: na vaga piloto da linha a nota se dá em Minhas avaliações; nas demais, a lista é em Minhas vagas.
    IF v_grupo.evaluation_track = 'line_pilot' THEN
      v_corpo := 'Vaga ' || v_grupo.opportunity_id || ': ' || COALESCE(v_grupo.title, '') || '. A avaliação está em Minhas avaliações.';
      v_link := '/minhas-avaliacoes';
    ELSE
      v_corpo := 'Vaga ' || v_grupo.opportunity_id || ': ' || COALESCE(v_grupo.title, '') || '. A lista está em Minhas vagas.';
      v_link := '/minhas-vagas?vaga=' || v_grupo.opportunity_id;
    END IF;

    FOR v_dest IN
      SELECT m.id
      FROM public.members m
      WHERE m.is_active = true
        AND public.can_by_member(m.id, 'view_opening_applications', 'initiative', v_grupo.initiative_id)
        AND NOT public.selection_coi_recused(m.id, v_grupo.cycle_id)
    LOOP
      PERFORM public.create_notification(
        v_dest.id, 'selection_opening_new_applications', v_titulo, v_corpo,
        v_link, 'vep_opportunity', v_grupo.vaga_id
      );
      v_destinatarios := v_destinatarios + 1;
    END LOOP;
  END LOOP;

  UPDATE public.selection_applications
  SET opening_alert_processed_at = now()
  WHERE id = ANY (v_ids)
    AND opening_alert_processed_at IS NULL;
  GET DIAGNOSTICS v_tratadas = ROW_COUNT;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (
    NULL, 'selection.opening_new_applications_cron_run', 'system', NULL,
    jsonb_build_object('vagas', v_vagas, 'destinatarios', v_destinatarios, 'tratadas', v_tratadas),
    jsonb_build_object('run_at', now(), 'source', '_selection_opening_new_applications_cron')
  );

  RETURN jsonb_build_object('success', true, 'vagas', v_vagas, 'destinatarios', v_destinatarios, 'tratadas', v_tratadas);
END;
$function$;
