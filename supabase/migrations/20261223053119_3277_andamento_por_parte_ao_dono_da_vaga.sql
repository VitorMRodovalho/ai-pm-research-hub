-- #3277: o dono da vaga vê em que pé está cada candidatura, por parte, em Minhas vagas.
--
-- Leitura própria, e não chaves novas em list_opening_applications: as duas leituras da ADR-0134 §6 têm as chaves
-- decididas pelo GP (D2 (a), 01/11/2026) e não citam avaliação. Aqui saem só contagens e prazo por parte: quantas
-- notas foram pedidas, quantas foram enviadas, até quando, e se a de quem lê está pendente. Nunca uma nota, nunca
-- quem avaliou. O portão, o conflito de interesse e o registro em pii_access_log são os da leitura por vaga.

CREATE OR REPLACE FUNCTION public.get_opening_progress(p_opportunity_id text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_caller_id uuid;
  v_org uuid;
  v_app record;
  v_rows jsonb := '{}'::jsonb;
BEGIN
  SELECT m.id INTO v_caller_id
  FROM public.members m
  WHERE m.auth_id = auth.uid() AND m.is_active = true;
  v_org := public.auth_org();
  IF v_caller_id IS NULL OR v_org IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  FOR v_app IN
    SELECT sa.id, sa.video_due_at,
           (SELECT min(si.created_at) FROM public.selection_interviews si
             WHERE si.application_id = sa.id AND si.format = 'video') AS video_em
    FROM public.vep_opportunities vo
    JOIN public.selection_applications sa
      ON sa.vep_opportunity_id = vo.opportunity_id
     AND sa.cycle_id = vo.cycle_id
    WHERE vo.initiative_id IS NOT NULL
      AND vo.evaluation_track = 'line_pilot'
      AND vo.organization_id = v_org
      AND sa.organization_id = v_org
      AND sa.anonymized_at IS NULL
      AND sa.status NOT IN ('approved', 'rejected', 'converted', 'withdrawn', 'cancelled')
      AND (p_opportunity_id IS NULL OR vo.opportunity_id = p_opportunity_id)
      AND public.can_by_member(v_caller_id, 'view_opening_applications', 'initiative', vo.initiative_id)
      AND public.rls_can_see_initiative(vo.initiative_id)
      AND NOT public.selection_coi_recused(v_caller_id, sa.cycle_id)
  LOOP
    PERFORM public._log_opening_application_access(
      v_app.id, v_caller_id, ARRAY['evaluation_progress', 'video_due_at'], 'get_opening_progress');

    v_rows := v_rows || jsonb_build_object(v_app.id::text, jsonb_build_object(
      'video_due_at', v_app.video_due_at,
      'video_submitted_at', v_app.video_em,
      'parts', COALESCE((
        SELECT jsonb_object_agg(p.part, jsonb_build_object(
                 'assigned', p.pedidas, 'submitted', p.enviadas,
                 'open', p.aberta, 'due_at', p.prazo,
                 'mine', CASE WHEN p.minha_enviada THEN 'done'
                              WHEN p.minha AND p.aberta THEN 'pending'
                              WHEN p.minha THEN 'waiting' END))
          FROM (
            SELECT a.part, count(*) AS pedidas, count(*) FILTER (WHERE a.enviada) AS enviadas,
                   (a.part <> 'fit' OR public._fit_aberto(v_app.id)) AS aberta,
                   min(a.due_at) FILTER (WHERE NOT a.enviada) AS prazo,
                   bool_or(a.evaluator_member_id = v_caller_id
                           AND public._avaliador_do_piloto(v_caller_id, v_app.id, a.part)) AS minha,
                   bool_or(a.evaluator_member_id = v_caller_id AND a.enviada) AS minha_enviada
              FROM (
                SELECT s.part, s.evaluator_member_id, s.due_at,
                       EXISTS (SELECT 1 FROM public.selection_evaluations e
                                WHERE e.application_id = s.application_id AND e.evaluator_id = s.evaluator_member_id
                                  AND e.evaluation_type = s.part AND e.submitted_at IS NOT NULL) AS enviada
                  FROM public.selection_evaluation_assignments s
                 WHERE s.application_id = v_app.id AND s.withdrawn_at IS NULL
              ) a
             GROUP BY a.part
          ) p), '{}'::jsonb)
    ));
  END LOOP;

  RETURN jsonb_build_object('progress', v_rows);
END;
$function$;

REVOKE ALL ON FUNCTION public.get_opening_progress(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_opening_progress(text) TO authenticated;

COMMENT ON FUNCTION public.get_opening_progress(text) IS
  '#3277: contagem e prazo por parte das candidaturas da vaga piloto, para quem lidera a linha. Sem nota e sem quem avaliou.';
