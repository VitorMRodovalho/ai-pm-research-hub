-- #3352 D1 (decisão do GP, 16/12/2026): a nota de entrevista também pede a declaração de relação do avaliador.
--
-- - submit_interview_scores: sem a declaração "não" para a candidatura da entrevista, a nota não entra. Mesmo texto
--   e mesma ordem da nota objetiva: depois do portão de quem entrevista, antes do cálculo.
-- - declare_evaluator_relationship: quem está em interviewer_ids de uma entrevista desta candidatura passa a poder
--   declarar. Sem isso, entrevistador fora do comitê do ciclo não teria como responder e ficaria sem dar a nota.
-- Grants não mudam: CREATE OR REPLACE mantém os que existem.

CREATE OR REPLACE FUNCTION public.declare_evaluator_relationship(p_application_id uuid, p_has_relation boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller uuid;
  v_app record;
  v_prev boolean;
  v_partes text[];
  v_enviadas text[];
  v_vaga text;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active;
  IF v_caller IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  IF p_has_relation IS NULL THEN
    RETURN jsonb_build_object('error', 'Responda sim ou não.');
  END IF;

  SELECT a.id, a.cycle_id, a.vep_opportunity_id INTO v_app
    FROM public.selection_applications a WHERE a.id = p_application_id;
  IF v_app.id IS NULL THEN
    RETURN jsonb_build_object('error', 'Candidatura não encontrada.');
  END IF;

  -- Declara quem pode avaliar esta candidatura: comitê do ciclo, avaliador atribuído no piloto ou a gestão.
  IF NOT (
       EXISTS (SELECT 1 FROM public.selection_committee c WHERE c.cycle_id = v_app.cycle_id AND c.member_id = v_caller)
    OR EXISTS (SELECT 1 FROM public.selection_evaluation_assignments x
                WHERE x.application_id = p_application_id AND x.evaluator_member_id = v_caller AND x.withdrawn_at IS NULL)
    OR public.can_by_member(v_caller, 'manage_platform')
    -- D1 (GP 16/12/2026): quem está designado para entrevistar esta candidatura também declara. Medido em 16/12:
    -- 6 das 20 entrevistas com entrevistador em 120 dias não tinham ninguém do comitê entre os entrevistadores.
    OR EXISTS (SELECT 1 FROM public.selection_interviews si
                WHERE si.application_id = p_application_id AND v_caller = ANY(si.interviewer_ids))
  ) THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  SELECT d.has_relation INTO v_prev
    FROM public.selection_relationship_declarations d
   WHERE d.application_id = p_application_id AND d.evaluator_member_id = v_caller;
  IF v_prev IS TRUE AND p_has_relation IS FALSE THEN
    RETURN jsonb_build_object('error', 'A declaração de relação não se desfaz pela tela. Fale com a gestão.');
  END IF;
  IF v_prev IS NOT DISTINCT FROM p_has_relation THEN
    RETURN jsonb_build_object('success', true, 'has_relation', p_has_relation, 'unchanged', true);
  END IF;

  INSERT INTO public.selection_relationship_declarations (application_id, evaluator_member_id, has_relation)
  VALUES (p_application_id, v_caller, p_has_relation)
  ON CONFLICT (application_id, evaluator_member_id)
  DO UPDATE SET has_relation = EXCLUDED.has_relation, declared_at = now(), updated_at = now();

  IF NOT p_has_relation THEN
    RETURN jsonb_build_object('success', true, 'has_relation', false);
  END IF;

  -- "Sim": a atribuição vigente sai com motivo, e a gestão é avisada para pôr outro avaliador.
  WITH w AS (
    UPDATE public.selection_evaluation_assignments x
       SET withdrawn_at = now(),
           withdrawn_reason = 'Declarou relação pessoal ou profissional com a pessoa candidata (#3352)'
     WHERE x.application_id = p_application_id AND x.evaluator_member_id = v_caller AND x.withdrawn_at IS NULL
    RETURNING x.part
  )
  SELECT COALESCE(array_agg(w.part ORDER BY w.part), ARRAY[]::text[]) INTO v_partes FROM w;

  -- Nota já enviada fica como está: o que fazer com ela é decisão da gestão, caso a caso.
  SELECT COALESCE(array_agg(DISTINCT e.evaluation_type), ARRAY[]::text[]) INTO v_enviadas
    FROM public.selection_evaluations e
   WHERE e.application_id = p_application_id AND e.evaluator_id = v_caller AND e.submitted_at IS NOT NULL;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
  VALUES (v_caller, 'selection_evaluator.relationship_declared', 'selection_application', p_application_id,
          jsonb_build_object('withdrawn_parts', to_jsonb(v_partes), 'submitted_types', to_jsonb(v_enviadas)));

  v_vaga := v_app.vep_opportunity_id;
  PERFORM public.create_notification(
    m.id, 'selection_relationship_declared',
    'Avaliador declarou relação na candidatura ' || left(p_application_id::text, 8),
    'Vaga ' || COALESCE(v_vaga, '?') || ': quem avaliava declarou relação pessoal ou profissional com a pessoa candidata.'
      || CASE WHEN cardinality(v_partes) > 0
              THEN ' A atribuição saiu (' || array_to_string(v_partes, ', ') || '): ponha outro avaliador.'
              ELSE '' END
      || CASE WHEN cardinality(v_enviadas) > 0
              THEN ' Já havia nota enviada (' || array_to_string(v_enviadas, ', ') || '): decida o caso.'
              ELSE '' END,
    '/admin/selection', 'selection_application', p_application_id
  )
  FROM public.members m
  WHERE m.is_active AND m.auth_id IS NOT NULL AND public.can_by_member(m.id, 'manage_platform');

  RETURN jsonb_build_object('success', true, 'has_relation', true,
                            'withdrawn_parts', to_jsonb(v_partes), 'submitted_types', to_jsonb(v_enviadas));
END;
$function$;

CREATE OR REPLACE FUNCTION public.submit_interview_scores(
  p_interview_id uuid,
  p_scores jsonb,
  p_theme text DEFAULT NULL::text,
  p_notes text DEFAULT NULL::text,
  p_criterion_notes jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller record;
  v_interview record;
  v_app record;
  v_cycle record;
  v_criteria jsonb;
  v_criterion jsonb;
  v_key text;
  v_score numeric;
  v_weight numeric;
  v_weighted_sum numeric := 0;
  v_eval_id uuid;
  v_all_interviewers_submitted boolean;
  v_all_subtotals numeric[];
  v_pert_score numeric;
  v_min_sub numeric;
  v_max_sub numeric;
  v_avg_sub numeric;
BEGIN
  -- 1. Auth
  SELECT * INTO v_caller FROM public.members WHERE auth_id = auth.uid();
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: member not found';
  END IF;

  -- 2. Get interview + application + cycle
  SELECT * INTO v_interview FROM public.selection_interviews WHERE id = p_interview_id;
  IF v_interview IS NULL THEN
    RAISE EXCEPTION 'Interview not found';
  END IF;

  SELECT * INTO v_app FROM public.selection_applications WHERE id = v_interview.application_id;
  SELECT * INTO v_cycle FROM public.selection_cycles WHERE id = v_app.cycle_id;

  -- 3. V4 authorization: interviewer (resource) or platform admin
  IF NOT (v_caller.id = ANY(v_interview.interviewer_ids))
     AND NOT public.can_by_member(v_caller.id, 'manage_platform'::text) THEN
    -- #1972: `x = ANY('{}')` e falso para TODOS, entao lista vazia nao designa ninguem e
    -- so quem tem manage_platform passava. O auto-agendamento
    -- (sync_calendar_booking_to_interview) cria a entrevista com ARRAY[]::uuid[] hardcoded,
    -- porque o payload do webhook nao carrega identidade de entrevistador. Quem conduziu a
    -- entrevista ficava barrado por um campo que NENHUM caminho preenchia: medido em
    -- 24/08/2026, 25 das 26 entrevistas sem entrevistador vieram dali.
    --
    -- Aqui a designacao e CRIADA, nao contornada. Exige comite DO CICLO com can_interview,
    -- grava o chamador como entrevistador e deixa rastro em admin_audit_log. So atua com a
    -- lista VAZIA: designacao existente nunca e sobrescrita, entao o vinculo
    -- entrevistador-entrevista continua sendo o que decide.
    IF cardinality(coalesce(v_interview.interviewer_ids, ARRAY[]::uuid[])) = 0
       AND EXISTS (
         SELECT 1 FROM public.selection_committee sc
         WHERE sc.member_id = v_caller.id
           AND sc.cycle_id = v_app.cycle_id
           AND sc.can_interview
       ) THEN
      UPDATE public.selection_interviews
      SET interviewer_ids = ARRAY[v_caller.id]
      WHERE id = p_interview_id;
      v_interview.interviewer_ids := ARRAY[v_caller.id];

      INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
      VALUES (
        v_caller.id, 'selection.interview_self_assigned', 'selection_interview', p_interview_id,
        jsonb_build_object('interviewer_id', v_caller.id, 'application_id', v_app.id),
        jsonb_build_object('reason', 'lista vazia criada por auto-agendamento', 'issue', 1972, 'cycle_id', v_app.cycle_id)
      );
    ELSE
      RAISE EXCEPTION 'Unauthorized: not an assigned interviewer';
    END IF;
  END IF;

  -- 3b. #2542: quem passou pelo portao com a lista AINDA vazia passou pelo manage_platform, e
  -- quem lanca a nota da entrevista e quem a conduziu. O ramo do #1972 (acima) so registra quem
  -- foi BARRADO pelo portao, entao a gestao do programa passava direto e a entrevista ficava sem
  -- entrevistador: medido em 02/10/2026, 20 de 72 entrevistas concluidas do cycle4-2026, todas
  -- avaliadas por quem tem manage_platform. O portao continua sendo a primeira pergunta; aqui so
  -- se registra, com a lista VAZIA, e designacao existente nunca e sobrescrita.
  IF cardinality(coalesce(v_interview.interviewer_ids, ARRAY[]::uuid[])) = 0 THEN
    UPDATE public.selection_interviews
    SET interviewer_ids = ARRAY[v_caller.id]
    WHERE id = p_interview_id;
    v_interview.interviewer_ids := ARRAY[v_caller.id];

    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
    VALUES (
      v_caller.id, 'selection.interview_self_assigned', 'selection_interview', p_interview_id,
      jsonb_build_object('interviewer_id', v_caller.id, 'application_id', v_app.id),
      jsonb_build_object('reason', 'lista vazia, nota lancada pela gestao do programa', 'issue', 2542, 'via', 'manage_platform', 'cycle_id', v_app.cycle_id)
    );
  END IF;

  -- 3c. #3352 D1 (GP 16/12/2026): antes da nota da entrevista, a mesma declaração de relação da nota objetiva. Ela
  -- vale por candidatura e avaliador, então quem já respondeu "não" não responde de novo. Com "sim", quem entrevista
  -- no lugar é decisão da gestão, caso a caso (o aviso sai de declare_evaluator_relationship).
  IF NOT EXISTS (SELECT 1 FROM public.selection_relationship_declarations d
                  WHERE d.application_id = v_interview.application_id AND d.evaluator_member_id = v_caller.id
                    AND d.has_relation = false) THEN
    IF EXISTS (SELECT 1 FROM public.selection_relationship_declarations d
                WHERE d.application_id = v_interview.application_id AND d.evaluator_member_id = v_caller.id
                  AND d.has_relation = true) THEN
      RAISE EXCEPTION 'Você declarou relação pessoal ou profissional com esta pessoa: a nota não pode ser enviada'
        USING ERRCODE = 'check_violation';
    END IF;
    RAISE EXCEPTION 'Antes da nota, responda se você tem relação pessoal ou profissional com esta pessoa'
      USING ERRCODE = 'check_violation';
  END IF;

  -- 4. Get interview criteria and calculate weighted subtotal
  v_criteria := v_cycle.interview_criteria;

  FOR v_criterion IN SELECT * FROM jsonb_array_elements(v_criteria)
  LOOP
    v_key := v_criterion ->> 'key';
    v_weight := COALESCE((v_criterion ->> 'weight')::numeric, 1);

    IF NOT (p_scores ? v_key) THEN
      RAISE EXCEPTION 'Missing score for criterion: %', v_key;
    END IF;

    v_score := (p_scores ->> v_key)::numeric;
    v_weighted_sum := v_weighted_sum + (v_weight * v_score);
  END LOOP;

  -- 5. Upsert evaluation (interview type) — trigger trg_recompute_application_scores
  -- fires AFTER this and writes correct research_score + final_score.
  INSERT INTO public.selection_evaluations (
    application_id, evaluator_id, evaluation_type,
    scores, weighted_subtotal, notes, criterion_notes, submitted_at
  ) VALUES (
    v_interview.application_id, v_caller.id, 'interview',
    p_scores, ROUND(v_weighted_sum, 2), p_notes, COALESCE(p_criterion_notes, '{}'::jsonb), now()
  )
  ON CONFLICT (application_id, evaluator_id, evaluation_type)
  DO UPDATE SET
    scores = EXCLUDED.scores,
    weighted_subtotal = EXCLUDED.weighted_subtotal,
    notes = EXCLUDED.notes,
    criterion_notes = EXCLUDED.criterion_notes,
    submitted_at = now()
  RETURNING id INTO v_eval_id;

  -- 6. Update interview theme if provided
  IF p_theme IS NOT NULL THEN
    UPDATE public.selection_interviews
    SET theme_of_interest = p_theme
    WHERE id = p_interview_id;
  END IF;

  -- 7. WATCH-240.A (p241): mark interview as conducted as soon as ANY interviewer
  -- submits scores. The act of submitting a scored evaluation is canonical evidence
  -- that the interview took place. Pre-WATCH-240.A this UPDATE only fired inside
  -- the all-submitted branch below, leaving partial-submit apps stuck in
  -- 'interview_pending'. The p240 trigger _trg_sync_interview_to_app_status
  -- (migration 20260805000025) keys on conducted_at + status changes of
  -- selection_interviews and is the canonical owner of app status sync to
  -- 'interview_done' (idempotent + terminal-guarded). Idempotency guard below
  -- prevents overwriting an earlier conducted_at (e.g., set by mark_interview_status
  -- or a previous submit_interview_scores call from a different evaluator).
  IF v_interview.conducted_at IS NULL THEN
    UPDATE public.selection_interviews
    SET conducted_at = now()
    WHERE id = p_interview_id;
  END IF;

  -- 8. Check if all interviewers submitted
  v_all_interviewers_submitted := NOT EXISTS (
    SELECT 1 FROM unnest(v_interview.interviewer_ids) iid
    WHERE NOT EXISTS (
      SELECT 1 FROM public.selection_evaluations
      WHERE application_id = v_interview.application_id
        AND evaluator_id = iid
        AND evaluation_type = 'interview'
        AND submitted_at IS NOT NULL
    )
  );

  -- 9. If all submitted: mark interview row complete + PERT + advance app to
  -- final_eval. (final_score recomputed by trg_recompute_application_scores via
  -- compute_application_scores when the interview evaluation INSERT fires.)
  -- conducted_at was already set in step 7 (idempotent) — only the interview
  -- lifecycle status moves to 'completed' here, signalling the row is sealed.
  IF v_all_interviewers_submitted THEN
    UPDATE public.selection_interviews
    SET status = 'completed'
    WHERE id = p_interview_id;

    SELECT ARRAY_AGG(weighted_subtotal ORDER BY weighted_subtotal)
    INTO v_all_subtotals
    FROM public.selection_evaluations
    WHERE application_id = v_interview.application_id
      AND evaluation_type = 'interview'
      AND submitted_at IS NOT NULL;

    v_min_sub := v_all_subtotals[1];
    v_max_sub := v_all_subtotals[array_upper(v_all_subtotals, 1)];
    SELECT AVG(unnest) INTO v_avg_sub FROM unnest(v_all_subtotals);

    v_pert_score := ROUND((2 * v_min_sub + 4 * v_avg_sub + 2 * v_max_sub) / 8, 2);

    -- final_score is recomputed by trg_recompute_application_scores via
    -- compute_application_scores when the interview evaluation INSERT fires.
    -- We only update interview_score (display column) and status here.
    UPDATE public.selection_applications
    SET interview_score = v_pert_score,
        status = 'final_eval',
        updated_at = now()
    WHERE id = v_interview.application_id;

    -- Re-fetch app after trigger has run, so notification reflects the corrected
    -- research_score / final_score.
    SELECT * INTO v_app FROM public.selection_applications WHERE id = v_interview.application_id;

    PERFORM public.create_notification(
      sc.member_id,
      'selection_evaluation_complete',
      'Avaliação completa: ' || v_app.applicant_name,
      'Todas as avaliações (objetiva + entrevista) de ' || v_app.applicant_name || ' foram concluídas. Nota final: ' || ROUND(COALESCE(v_app.final_score, v_app.research_score, 0), 2),
      '/admin/selection',
      'selection_application',
      v_app.id
    )
    FROM public._selection_cycle_recipients(v_app.cycle_id) sc;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'evaluation_id', v_eval_id,
    'weighted_subtotal', ROUND(v_weighted_sum, 2),
    'all_interviewers_submitted', v_all_interviewers_submitted,
    'pert_interview_score', v_pert_score
  );
END;
$function$;

-- O MCP fala com o banco com o JWT da pessoa, e selection_interviews é só por RPC (rpc_only_deny_all): ler a
-- entrevista pela tabela para achar a candidatura não devolve nada. Esta função acha a candidatura no servidor e
-- declara pela mesma regra de declare_evaluator_relationship (mesmo chamador, mesma autorização).
CREATE OR REPLACE FUNCTION public.declare_interview_relationship(p_interview_id uuid, p_has_relation boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_app uuid;
BEGIN
  SELECT si.application_id INTO v_app FROM public.selection_interviews si WHERE si.id = p_interview_id;
  IF v_app IS NULL THEN
    RETURN jsonb_build_object('error', 'Entrevista não encontrada.');
  END IF;
  RETURN public.declare_evaluator_relationship(v_app, p_has_relation);
END;
$function$;

REVOKE ALL ON FUNCTION public.declare_interview_relationship(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.declare_interview_relationship(uuid, boolean) TO authenticated;
