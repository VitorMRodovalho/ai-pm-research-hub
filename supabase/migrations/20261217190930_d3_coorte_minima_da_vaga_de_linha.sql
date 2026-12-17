-- D3 (decisão do GP de 17/12/2026): coorte mínima nas vagas piloto da linha.
--
-- Medido em 17/12/2026: 4 vagas de linha têm uma candidatura só (77724, 77726, 77727, 77729). Com uma, o PERT da vaga
-- usa a mesma nota como mínimo, média e máximo, e o piso sai abaixo dela: a candidatura sempre passa.
--
-- Abaixo da coorte mínima de médias objetivas completas (site_config 'selection_line_cohort'.min_cohort, 2 por decisão
-- do GP em 17/12/2026: com 3, 8 das 10 vagas de linha virariam decisão manual), a
-- proposta não calcula piso: cada candidatura com objetiva completa recebe 'decisao_manual', com o motivo 'sem_coorte'
-- e a referência do piso das vagas de apoio (reference_floor, 113). A referência é informativa: não corta ninguém.
-- O painel de entrevistas do dono da vaga mostra o aviso.

INSERT INTO public.site_config (key, value)
SELECT 'selection_line_cohort', '{"min_cohort": 2, "reference_floor": 113}'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM public.site_config WHERE key = 'selection_line_cohort');

CREATE OR REPLACE FUNCTION public._pilot_decision_proposal(p_opportunity_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  -- Pesos da regra de decisão do GP de 05/12/2026 (piloto sem vídeo): 65% objetiva, 35% fit.
  c_peso_objetiva constant numeric := 0.65;
  c_peso_fit constant numeric := 0.35;
  v_vo record;
  v_base jsonb;
  v_coorte record;
  v_alvo numeric;
  v_corte numeric;
  v_provisorio boolean;
  v_linhas jsonb;
  v_cfg jsonb;
  v_coorte_minima int;
  v_referencia numeric;
  v_sem_coorte boolean := false;
BEGIN
  -- #3261 (GP 16/12/2026): o cálculo da proposta sem portão. Interna: quem chama é get_pilot_decision_proposal
  -- (gestão) e get_opening_interview_panel (dono da vaga, depois do próprio fit), cada uma com o seu portão.
  SELECT vo.opportunity_id, vo.positions_available, vo.video_invite_by, vo.cycle_id INTO v_vo
    FROM public.vep_opportunities vo
   WHERE vo.opportunity_id = p_opportunity_id AND vo.evaluation_track = 'line_pilot';
  IF v_vo.opportunity_id IS NULL THEN
    RETURN jsonb_build_object('error', 'A vaga não é piloto da linha');
  END IF;
  IF v_vo.video_invite_by IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'A regra de decisão de vaga piloto com vídeo não foi definida');
  END IF;

  -- Uma linha por candidatura no processo, com o que a decisão lê. Guardada em jsonb para o piso e a proposta lerem
  -- a mesma base (função STABLE não cria tabela temporária).
  SELECT COALESCE(jsonb_agg(to_jsonb(b)), '[]'::jsonb) INTO v_base
    FROM (
      SELECT sa.id AS application_id,
             (SELECT count(*) FROM public.selection_evaluation_assignments x
               WHERE x.application_id = sa.id AND x.part = 'objective' AND x.withdrawn_at IS NULL)::int AS atribuidas,
             (SELECT count(*) FROM public.selection_evaluation_assignments x
               WHERE x.application_id = sa.id AND x.part = 'objective' AND x.withdrawn_at IS NULL
                 AND EXISTS (SELECT 1 FROM public.selection_evaluations e
                              WHERE e.application_id = sa.id AND e.evaluator_id = x.evaluator_member_id
                                AND e.evaluation_type = 'objective' AND e.submitted_at IS NOT NULL))::int AS enviadas,
             public._objetiva_completa(sa.id) AS completa,
             (SELECT avg(e.weighted_subtotal) FROM public.selection_evaluations e
               WHERE e.application_id = sa.id AND e.evaluation_type = 'objective' AND e.submitted_at IS NOT NULL) AS media,
             (SELECT sum(COALESCE((c ->> 'weight')::numeric, 1) * COALESCE((c ->> 'max')::numeric, 10))
                FROM public.selection_cycles sc, jsonb_array_elements(sc.objective_criteria) c
               WHERE sc.id = sa.cycle_id) AS maximo,
             (SELECT count(*) FROM public.selection_evaluations e
               WHERE e.application_id = sa.id AND e.evaluation_type = 'fit' AND e.submitted_at IS NOT NULL)::int AS n_fit,
             (SELECT avg((e.weighted_subtotal / jsonb_array_length(r.items) - 1) / 2)
                FROM public.selection_evaluations e
                JOIN public.selection_opening_rubrics r ON r.id = e.rubric_id AND jsonb_array_length(r.items) > 0
               WHERE e.application_id = sa.id AND e.evaluation_type = 'fit' AND e.submitted_at IS NOT NULL) AS fit_norm,
             (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                       'criterion', i ->> 'key',
                       'score', (e.scores ->> (i ->> 'key'))::numeric,
                       'min_level', (i ->> 'min_level')::numeric,
                       'justification', btrim(e.criterion_notes ->> (i ->> 'key')))), '[]'::jsonb)
                FROM public.selection_evaluations e
                JOIN public.selection_opening_rubrics r ON r.id = e.rubric_id,
                     jsonb_array_elements(r.items) i
               WHERE e.application_id = sa.id AND e.evaluation_type = 'fit' AND e.submitted_at IS NOT NULL
                 AND (i ->> 'min_level') IS NOT NULL
                 AND (e.scores ->> (i ->> 'key'))::numeric < (i ->> 'min_level')::numeric
                 AND COALESCE(btrim(e.criterion_notes ->> (i ->> 'key')), '') <> '') AS eliminatorios
        FROM public.selection_applications sa
       WHERE sa.vep_opportunity_id = v_vo.opportunity_id
         AND sa.status NOT IN ('rejected', 'withdrawn', 'cancelled', 'objective_cutoff', 'merged')
    ) b;

  -- O piso: a faixa inferior do PERT (alvo * 0.75) sobre as médias objetivas COMPLETAS da coorte da vaga, nunca o
  -- alvo. Provisório enquanto alguma candidatura da coorte ainda tem objetiva incompleta.
  SELECT count(*)::int AS n, min(x.media) AS mn, avg(x.media) AS av, max(x.media) AS mx INTO v_coorte
    FROM jsonb_to_recordset(v_base) AS x(completa boolean, media numeric)
   WHERE x.completa AND x.media IS NOT NULL;
  -- D3 (GP 17/12/2026): abaixo da coorte mínima de médias objetivas completas, o PERT da vaga não diz nada (com 1
  -- candidatura, mínimo, média e máximo são a mesma nota e ela sempre passa). A proposta vira decisão manual e mostra
  -- a referência do piso de apoio. Os dois números são configuração (site_config 'selection_line_cohort').
  SELECT c.value INTO v_cfg FROM public.site_config c WHERE c.key = 'selection_line_cohort';
  v_coorte_minima := COALESCE((v_cfg->>'min_cohort')::int, 2);
  v_referencia := (v_cfg->>'reference_floor')::numeric;
  v_sem_coorte := v_coorte.n > 0 AND v_coorte.n < v_coorte_minima;

  IF v_coorte.n > 0 AND NOT v_sem_coorte THEN
    SELECT f.alvo, f.faixa_inferior INTO v_alvo, v_corte
      FROM public._faixa_pert_do_corte(v_coorte.mn, v_coorte.av, v_coorte.mx) f;
  END IF;
  SELECT EXISTS (SELECT 1 FROM jsonb_to_recordset(v_base) AS x(completa boolean) WHERE NOT x.completa) INTO v_provisorio;

  WITH b AS (
    SELECT * FROM jsonb_to_recordset(v_base) AS x(application_id uuid, atribuidas int, enviadas int, completa boolean,
                                                   media numeric, maximo numeric, n_fit int, fit_norm numeric,
                                                   eliminatorios jsonb)
  ), c AS (
    SELECT b.*,
           CASE WHEN b.completa AND b.media IS NOT NULL AND b.maximo > 0 THEN b.media / b.maximo END AS obj_norm,
           CASE
             WHEN NOT b.completa OR b.media IS NULL THEN 'pendente'
             WHEN v_sem_coorte THEN 'decisao_manual'
             WHEN v_corte IS NULL THEN 'pendente'
             WHEN b.media < v_corte THEN 'convidar_comunidade'
             WHEN b.n_fit = 0 OR b.fit_norm IS NULL THEN 'pendente'
             WHEN jsonb_array_length(b.eliminatorios) > 0 THEN 'convidar_comunidade'
             ELSE 'ranquear'
           END AS etapa
      FROM b
  ), f AS (
    SELECT c.*,
           CASE WHEN c.obj_norm IS NOT NULL AND c.fit_norm IS NOT NULL
                THEN c_peso_objetiva * c.obj_norm + c_peso_fit * c.fit_norm END AS final
      FROM c
  ), k AS (
    SELECT f.*,
           CASE WHEN f.etapa = 'ranquear'
                THEN row_number() OVER (PARTITION BY f.etapa = 'ranquear' ORDER BY f.final DESC, f.media DESC, f.application_id)
           END AS posicao
      FROM f
  ), p AS (
    SELECT k.*,
           CASE WHEN k.etapa <> 'ranquear' THEN k.etapa
                WHEN k.posicao <= COALESCE(v_vo.positions_available, 0) THEN 'propor_aprovacao'
                ELSE 'lista_de_espera'
           END AS proposta
      FROM k
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'application_id', p.application_id,
           'objective_average', round(p.media, 4),
           'objective_normalized', round(p.obj_norm, 4),
           'fit_normalized', round(p.fit_norm, 4),
           'final_score', round(p.final, 4),
           'cutoff', round(v_corte, 4),
           'proposal', p.proposta,
           'rank', p.posicao,
           -- #3301 fatia 3: o formato em que o fit foi feito, para a gestão ver ao aprovar e comparar notas por
           -- formato. Vídeo quando a entrega em vídeo está registrada (selection_interviews format='video').
           'fit_format', CASE WHEN EXISTS (SELECT 1 FROM public.selection_interviews si
                                            WHERE si.application_id = p.application_id AND si.format = 'video')
                              THEN 'video' ELSE 'live' END,
           -- #3352: notas enviadas (objetiva e fit) e quantas têm a declaração "não". Nota sem declaração conta só no
           -- total, para que a ausência da pergunta não passe por resposta.
           'relationship_declaration', (SELECT jsonb_build_object(
               'notes', count(*),
               'declared_no', count(*) FILTER (WHERE EXISTS (
                   SELECT 1 FROM public.selection_relationship_declarations d
                    WHERE d.application_id = e.application_id AND d.evaluator_member_id = e.evaluator_id
                      AND d.has_relation = false)))
             FROM public.selection_evaluations e
            WHERE e.application_id = p.application_id AND e.evaluation_type IN ('objective', 'fit')
              AND e.submitted_at IS NOT NULL),
           'reasons', (SELECT COALESCE(jsonb_agg(r.x), '[]'::jsonb) FROM unnest(ARRAY[
             CASE WHEN NOT p.completa THEN jsonb_build_object('code', 'objetiva_incompleta',
                    'submitted', p.enviadas, 'assigned', p.atribuidas) END,
             CASE WHEN p.completa AND v_sem_coorte
                  THEN jsonb_build_object('code', 'sem_coorte', 'cohort_n', v_coorte.n, 'min_cohort', v_coorte_minima,
                                          'objective_average', round(p.media, 4), 'reference_floor', v_referencia,
                                          'at_or_above_reference', p.media >= v_referencia) END,
             CASE WHEN p.completa AND v_corte IS NULL AND NOT v_sem_coorte THEN jsonb_build_object('code', 'sem_corte') END,
             CASE WHEN p.completa AND v_corte IS NOT NULL AND p.media < v_corte
                  THEN jsonb_build_object('code', 'abaixo_do_corte', 'objective_average', round(p.media, 4), 'cutoff', round(v_corte, 4)) END,
             CASE WHEN p.completa AND v_corte IS NOT NULL AND p.media >= v_corte
                  THEN jsonb_build_object('code', 'acima_do_corte', 'objective_average', round(p.media, 4), 'cutoff', round(v_corte, 4)) END,
             CASE WHEN p.n_fit = 0 THEN jsonb_build_object('code', 'sem_fit') END,
             CASE WHEN jsonb_array_length(p.eliminatorios) > 0
                  THEN jsonb_build_object('code', 'fit_eliminatorio', 'criteria', p.eliminatorios) END,
             CASE WHEN p.proposta = 'propor_aprovacao'
                  THEN jsonb_build_object('code', 'dentro_das_vagas', 'rank', p.posicao, 'positions_available', v_vo.positions_available) END,
             CASE WHEN p.proposta = 'lista_de_espera'
                  THEN jsonb_build_object('code', 'alem_das_vagas', 'rank', p.posicao, 'positions_available', v_vo.positions_available) END
           ]) AS r(x) WHERE r.x IS NOT NULL)
         ) ORDER BY p.posicao NULLS LAST, p.media DESC NULLS LAST, p.application_id), '[]'::jsonb)
    INTO v_linhas
    FROM p;

  RETURN jsonb_build_object(
    'opportunity_id', v_vo.opportunity_id,
    'proposal_only', true,
    'positions_available', v_vo.positions_available,
    'weights', jsonb_build_object('objective', c_peso_objetiva, 'fit', c_peso_fit),
    'cutoff', jsonb_build_object('method', 'pert_band_lower', 'floor_is', 'band_lower',
                                 'cohort_n', v_coorte.n, 'min', round(v_coorte.mn, 4),
                                 'avg', round(v_coorte.av, 4), 'max', round(v_coorte.mx, 4),
                                 'target', round(v_alvo, 4), 'band_lower', round(v_corte, 4),
                                 'value', round(v_corte, 4), 'provisional', v_provisorio,
                                 'min_cohort', v_coorte_minima, 'below_min_cohort', v_sem_coorte,
                                 'reference_floor', v_referencia),
    'applications', v_linhas);
END;
$function$;

REVOKE ALL ON FUNCTION public._pilot_decision_proposal(text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_opening_interview_panel(p_opportunity_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller uuid;
  v_org uuid;
  v_opp record;
  v_prop jsonb;
  v_app record;
  v_p jsonb;
  v_linhas jsonb := '[]'::jsonb;
  v_abertas int := 0;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active = true;
  v_org := public.auth_org();
  IF v_caller IS NULL OR v_org IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  SELECT vo.opportunity_id, vo.title, vo.initiative_id, vo.cycle_id, vo.organization_id, vo.evaluation_track
    INTO v_opp
  FROM public.vep_opportunities vo
  WHERE vo.opportunity_id = p_opportunity_id;
  IF v_opp.opportunity_id IS NULL OR v_opp.organization_id IS DISTINCT FROM v_org THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  IF v_opp.initiative_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  IF NOT public.can_by_member(v_caller, 'view_opening_applications', 'initiative', v_opp.initiative_id)
     OR NOT public.rls_can_see_initiative(v_opp.initiative_id) THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  IF public.selection_coi_recused(v_caller, v_opp.cycle_id) THEN
    RETURN jsonb_build_object('error', 'recused_conflict_of_interest',
      'detail', 'Você é candidato(a) neste ciclo: a leitura das candidaturas está impedida por conflito de interesse (ADR-0109).');
  END IF;
  IF v_opp.evaluation_track IS DISTINCT FROM 'line_pilot' THEN
    RETURN jsonb_build_object('error', 'not_line_pilot');
  END IF;

  v_prop := public._pilot_decision_proposal(v_opp.opportunity_id);

  FOR v_app IN
    SELECT sa.id, sa.applicant_name, sa.status, sa.ai_analysis,
           sa.consent_ai_analysis_at, sa.consent_ai_analysis_revoked_at
    FROM public.selection_applications sa
    WHERE sa.vep_opportunity_id = v_opp.opportunity_id
      AND sa.cycle_id = v_opp.cycle_id
      AND sa.organization_id = v_org
      AND sa.anonymized_at IS NULL
    ORDER BY sa.applicant_name, sa.id
  LOOP
    -- Emenda à D2 (a) (GP 16/12/2026): notas, IA e proposta só depois que quem lê enviou o PRÓPRIO fit desta
    -- candidatura. Antes disso volta só o que a lista já mostra.
    IF NOT EXISTS (SELECT 1 FROM public.selection_evaluations e
                    WHERE e.application_id = v_app.id AND e.evaluator_id = v_caller
                      AND e.evaluation_type = 'fit' AND e.submitted_at IS NOT NULL) THEN
      PERFORM public._log_opening_application_access(v_app.id, v_caller, ARRAY['applicant_name', 'status'],
                                                     'get_opening_interview_panel');
      v_linhas := v_linhas || jsonb_build_array(jsonb_build_object(
        'application_id', v_app.id, 'applicant_name', v_app.applicant_name, 'status', v_app.status,
        'unlocked', false));
      CONTINUE;
    END IF;

    PERFORM public._log_opening_application_access(v_app.id, v_caller,
      ARRAY['applicant_name', 'status', 'evaluations', 'ai_analysis', 'decision_proposal'],
      'get_opening_interview_panel');
    v_abertas := v_abertas + 1;
    v_p := (SELECT x FROM jsonb_array_elements(COALESCE(v_prop -> 'applications', '[]'::jsonb)) x
             WHERE x ->> 'application_id' = v_app.id::text);

    v_linhas := v_linhas || jsonb_build_array(jsonb_build_object(
      'application_id', v_app.id,
      'applicant_name', v_app.applicant_name,
      'status', v_app.status,
      'unlocked', true,
      -- Quem avaliou não sai: quem lê é "self", os demais são "Avaliador N" (N a partir de 2), na ordem do id.
      'evaluations', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                         'part', q.evaluation_type,
                         'evaluator', CASE WHEN q.proprio THEN 'self' ELSE 'other' END,
                         'evaluator_number', CASE WHEN q.proprio THEN 1 ELSE q.n + 1 END,
                         'weighted_subtotal', q.weighted_subtotal,
                         'scores', q.scores,
                         'criterion_notes', q.criterion_notes,
                         'notes', q.notes)
                       ORDER BY q.evaluation_type DESC, q.proprio DESC, q.n), '[]'::jsonb)
                      FROM (SELECT e.evaluation_type, e.weighted_subtotal, e.scores, e.criterion_notes, e.notes,
                                   e.evaluator_id = v_caller AS proprio,
                                   dense_rank() OVER (PARTITION BY e.evaluator_id = v_caller ORDER BY e.evaluator_id) AS n
                              FROM public.selection_evaluations e
                             WHERE e.application_id = v_app.id AND e.evaluation_type IN ('objective', 'fit')
                               AND e.submitted_at IS NOT NULL) q),
      -- A análise por IA só com o consentimento dado e não revogado.
      'ai_analysis', CASE WHEN v_app.consent_ai_analysis_at IS NOT NULL AND v_app.consent_ai_analysis_revoked_at IS NULL
                               AND jsonb_typeof(v_app.ai_analysis) = 'object'
                          THEN jsonb_build_object(
                                 'summary', v_app.ai_analysis -> 'summary',
                                 'key_strengths', v_app.ai_analysis -> 'key_strengths',
                                 'red_flags', v_app.ai_analysis -> 'red_flags',
                                 'areas_to_probe', v_app.ai_analysis -> 'areas_to_probe',
                                 'fit_for_role', v_app.ai_analysis -> 'fit_for_role') END,
      'objective_average', v_p -> 'objective_average',
      'fit_normalized', v_p -> 'fit_normalized',
      'final_score', v_p -> 'final_score',
      'proposal', v_p -> 'proposal',
      'rank', v_p -> 'rank',
      'reasons', v_p -> 'reasons'));
  END LOOP;

  RETURN jsonb_build_object(
    'opportunity_id', v_opp.opportunity_id,
    'opening_title', v_opp.title,
    'proposal_only', true,
    'proposal_error', v_prop ->> 'error',
    'positions_available', v_prop -> 'positions_available',
    'weights', v_prop -> 'weights',
    'cutoff', v_prop -> 'cutoff' -> 'value',
    'cutoff_provisional', v_prop -> 'cutoff' -> 'provisional',
    -- D3 (GP 17/12/2026): abaixo da coorte mínima não há piso; a tela diz "decisão manual" e mostra a referência.
    'cutoff_cohort_n', v_prop -> 'cutoff' -> 'cohort_n',
    'cutoff_min_cohort', v_prop -> 'cutoff' -> 'min_cohort',
    'cutoff_below_min_cohort', v_prop -> 'cutoff' -> 'below_min_cohort',
    'cutoff_reference_floor', v_prop -> 'cutoff' -> 'reference_floor',
    'applications', v_linhas,
    'unlocked_count', v_abertas);
END;
$function$;

REVOKE ALL ON FUNCTION public.get_opening_interview_panel(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_opening_interview_panel(text) TO authenticated;
