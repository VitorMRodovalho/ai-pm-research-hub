-- #3301 fatia 3: a proposta de decisão do piloto informa o formato do fit de cada candidatura (fit_format).
-- Base: 20261205212312 (= corpo vivo, md5 f32664e1).

CREATE OR REPLACE FUNCTION public.get_pilot_decision_proposal(p_opportunity_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  -- Pesos da regra de decisão do GP de 05/12/2026 (piloto sem vídeo): 65% objetiva, 35% fit.
  c_peso_objetiva constant numeric := 0.65;
  c_peso_fit constant numeric := 0.35;
  v_caller uuid;
  v_vo record;
  v_base jsonb;
  v_coorte record;
  v_alvo numeric;
  v_corte numeric;
  v_provisorio boolean;
  v_linhas jsonb;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active;
  IF v_caller IS NULL OR NOT public.can_by_member(v_caller, 'manage_platform') THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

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
  IF v_coorte.n > 0 THEN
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
             WHEN NOT b.completa OR b.media IS NULL OR v_corte IS NULL THEN 'pendente'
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
           'reasons', (SELECT COALESCE(jsonb_agg(r.x), '[]'::jsonb) FROM unnest(ARRAY[
             CASE WHEN NOT p.completa THEN jsonb_build_object('code', 'objetiva_incompleta',
                    'submitted', p.enviadas, 'assigned', p.atribuidas) END,
             CASE WHEN p.completa AND v_corte IS NULL THEN jsonb_build_object('code', 'sem_corte') END,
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
                                 'value', round(v_corte, 4), 'provisional', v_provisorio),
    'applications', v_linhas);
END;
$function$;
