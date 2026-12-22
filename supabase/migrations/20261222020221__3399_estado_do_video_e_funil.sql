-- #3399 fatia C: o estado do vídeo por candidatura e o funil por vaga, para o MCP e para a gestão.
--
-- O MCP só dizia que existia uma entrevista em vídeo. Faltavam convite, prazo, o que chegou, o que travou e o que
-- espera avaliação. As duas funções devolvem ESTADO, nunca conteúdo: arquivo e transcrição seguem só em
-- get_application_video_screenings, com o portão, a trava do corte e o registro de acesso dela.

CREATE FUNCTION public._estado_do_video(p_application_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
  WITH b AS (
    SELECT sa.id, sa.status, sa.video_due_at, sa.cutoff_approved_email_sent_at,
           public._formato_da_entrevista(sa.id) AS formato,
           public._na_avaliacao_geral(sa.id) AS geral,
           (SELECT min(si.created_at) FROM public.selection_interviews si
             WHERE si.application_id = sa.id AND si.format = 'video') AS entregue_em,
           (SELECT max(t.last_accessed_at) FROM public.onboarding_tokens t
             WHERE t.source_type = 'pmi_application' AND t.source_id = sa.id
               AND 'video_screening' = ANY (t.scopes)) AS portal_em
      FROM public.selection_applications sa
     WHERE sa.id = p_application_id
  ), c AS (
    SELECT b.*,
           CASE WHEN b.geral THEN 5
                ELSE COALESCE(jsonb_array_length(public._perguntas_do_fit_em_video(b.id)), 0) END AS pedidos,
           (SELECT count(DISTINCT (v.pillar, v.question_index))::int FROM public.pmi_video_screenings v
             WHERE v.application_id = b.id AND v.status IN ('uploaded', 'transcribing', 'transcribed')
               AND (v.pillar = 'fit') = (NOT b.geral)) AS recebidos,
           (SELECT count(*)::int FROM public.pmi_video_screenings v
             WHERE v.application_id = b.id AND v.transcription IS NOT NULL) AS transcritos,
           -- Avaliado = nota da parte enviada DEPOIS da entrega: a anterior não considerou o vídeo.
           EXISTS (SELECT 1 FROM public.selection_evaluations e
                    WHERE e.application_id = b.id AND e.submitted_at >= b.entregue_em
                      AND e.evaluation_type = CASE WHEN b.geral THEN 'interview' ELSE 'fit' END) AS avaliado,
           EXISTS (SELECT 1 FROM public.selection_evaluations e
                    WHERE e.application_id = b.id AND e.submitted_at < b.entregue_em
                      AND e.evaluation_type = 'fit' AND NOT b.geral) AS nota_antes
      FROM b
  )
  SELECT jsonb_build_object(
    'format', c.formato,
    'invited', c.video_due_at IS NOT NULL,
    'due_at', c.video_due_at,
    'portal_last_opened_at', c.portal_em,
    'videos_required', c.pedidos,
    'videos_received', c.recebidos,
    'videos_transcribed', c.transcritos,
    'delivered_at', c.entregue_em,
    'evaluated_after_delivery', c.avaliado,
    'fit_before_video', c.nota_antes,
    'locked_until_cut', c.geral AND c.video_due_at IS NOT NULL AND c.cutoff_approved_email_sent_at IS NULL,
    'stage', CASE
      WHEN c.avaliado THEN 'evaluated'
      WHEN c.entregue_em IS NOT NULL THEN 'delivered'
      WHEN c.video_due_at IS NOT NULL AND c.formato = 'live' THEN 'chose_live'
      -- Vídeo recebido sem convite: a pessoa enviou pela inscrição antiga, e não há entrega a cobrar.
      WHEN c.video_due_at IS NULL AND c.recebidos > 0 THEN 'received_without_invite'
      WHEN c.video_due_at IS NULL THEN 'not_invited'
      WHEN c.video_due_at <= now() THEN 'overdue'
      WHEN c.recebidos > 0 THEN 'partial'
      WHEN c.portal_em IS NOT NULL THEN 'opened_portal'
      ELSE 'invited' END)
  FROM c
$function$;

REVOKE ALL ON FUNCTION public._estado_do_video(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._estado_do_video(uuid) TO service_role;

COMMENT ON FUNCTION public._estado_do_video(uuid) IS
  '#3399: estado do vídeo de uma candidatura (convite, prazo, entrega, avaliação), sem conteúdo. Interna: quem chama tem o portão.';

CREATE FUNCTION public.get_application_video_status(p_application_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF NOT public._passa_no_portao_do_video(p_application_id) THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  RETURN jsonb_build_object('application_id', p_application_id) || public._estado_do_video(p_application_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.get_application_video_status(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_application_video_status(uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.get_application_video_status(uuid) IS
  '#3399: estado do vídeo da candidatura para quem passa no portão do vídeo (atribuição, comitê ou gestão).';

CREATE FUNCTION public.get_selection_video_funnel(p_cycle_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_caller uuid;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active = true;
  IF v_caller IS NULL OR NOT (
    public.can_by_member(v_caller, 'manage_platform')
    OR EXISTS (SELECT 1 FROM public.selection_committee sc
                WHERE sc.cycle_id = p_cycle_id AND sc.member_id = v_caller AND sc.role IN ('lead', 'evaluator'))
  ) THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  IF public.selection_coi_recused(v_caller, p_cycle_id) THEN
    RETURN jsonb_build_object('error', 'recused_conflict_of_interest');
  END IF;

  RETURN (
    WITH a AS (
      SELECT sa.id, sa.vep_opportunity_id AS vaga, vo.title AS titulo, public._estado_do_video(sa.id) AS e
        FROM public.selection_applications sa
        LEFT JOIN public.vep_opportunities vo ON vo.opportunity_id = sa.vep_opportunity_id
       WHERE sa.cycle_id = p_cycle_id
         AND sa.organization_id = public.auth_org()
         AND sa.anonymized_at IS NULL
         AND sa.status NOT IN ('approved', 'rejected', 'converted', 'withdrawn', 'cancelled')
         AND (sa.video_due_at IS NOT NULL
              OR EXISTS (SELECT 1 FROM public.pmi_video_screenings v
                          WHERE v.application_id = sa.id AND v.status IN ('uploaded', 'transcribing', 'transcribed')))
         -- O comitê do ciclo não lê o piloto da linha: vale o portão de cada candidatura, o mesmo do vídeo.
         AND public._passa_no_portao_do_video(sa.id)
    ), g AS (
      SELECT a.vaga, max(a.titulo) AS titulo,
             count(*) FILTER (WHERE (a.e ->> 'invited')::boolean)::int AS convidadas,
             count(*) FILTER (WHERE a.e ->> 'delivered_at' IS NOT NULL)::int AS entregues,
             count(*) FILTER (WHERE a.e ->> 'stage' = 'evaluated')::int AS avaliadas,
             count(*) FILTER (WHERE a.e ->> 'stage' = 'chose_live')::int AS ao_vivo,
             count(*) FILTER (WHERE a.e ->> 'stage' IN ('invited', 'opened_portal', 'partial'))::int AS aguardando,
             count(*) FILTER (WHERE a.e ->> 'stage' = 'overdue')::int AS vencidas,
             min((a.e ->> 'due_at')::timestamptz)
               FILTER (WHERE a.e ->> 'stage' IN ('invited', 'opened_portal', 'partial')) AS proximo_prazo,
             jsonb_agg(jsonb_build_object('application_id', a.id, 'stage', a.e ->> 'stage', 'due_at', a.e -> 'due_at',
                                          'videos_received', a.e -> 'videos_received',
                                          'videos_required', a.e -> 'videos_required',
                                          'fit_before_video', a.e -> 'fit_before_video')
                       ORDER BY a.e ->> 'due_at', a.id) AS candidaturas
        FROM a GROUP BY a.vaga
    )
    SELECT jsonb_build_object('cycle_id', p_cycle_id, 'postings', COALESCE(jsonb_agg(jsonb_build_object(
             'opportunity_id', g.vaga, 'title', g.titulo, 'invited', g.convidadas, 'delivered', g.entregues,
             'evaluated', g.avaliadas, 'chose_live', g.ao_vivo, 'waiting', g.aguardando, 'overdue', g.vencidas,
             'next_due_at', g.proximo_prazo, 'applications', g.candidaturas)
             ORDER BY g.proximo_prazo NULLS LAST, g.vaga), '[]'::jsonb))
      FROM g);
END;
$function$;

REVOKE ALL ON FUNCTION public.get_selection_video_funnel(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_selection_video_funnel(uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.get_selection_video_funnel(uuid) IS
  '#3399: funil do vídeo por vaga do ciclo (convidadas, entregues, avaliadas, vencidas), sem nome nem conteúdo. Gestão ou comitê do ciclo; impedido por conflito não lê.';
