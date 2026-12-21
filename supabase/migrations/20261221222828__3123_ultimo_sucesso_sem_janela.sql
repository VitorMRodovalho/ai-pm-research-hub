-- #3123: get_ia_selecao_health procurava o ultimo sucesso e a ultima falha so nas ultimas 24 h. Um dia sem
-- candidatura nova fazia o painel dizer "ultimo sucesso: nunca" (visto em 21/12/2026, com sucesso em 20/12).
-- So as contagens seguem na janela de 24 h.
CREATE OR REPLACE FUNCTION public.get_ia_selecao_health()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller uuid;
  v_pausa record;
  v_tipos jsonb := '[]'::jsonb;
  v_tipo text;
  v_pend int; v_esg int; v_ok24 int; v_falha24 int; v_ult_ok timestamptz; v_ult_falha timestamptz;
  v_mais_pend timestamptz; v_erro text; v_sinal text;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller IS NULL OR NOT public.can_by_member(v_caller, 'view_internal_analytics') THEN
    RETURN jsonb_build_object('error', 'Not authorized: requires view_internal_analytics');
  END IF;

  SELECT s.changed_at, s.change_reason INTO v_pausa
    FROM public.platform_settings s WHERE s.key = 'ia_selecao_reenvio_pausado';

  FOREACH v_tipo IN ARRAY ARRAY['triagem', 'analise'] LOOP
    -- Pendente = o mesmo criterio do cron de reenvio daquele tipo.
    SELECT count(*) FILTER (WHERE f.n < 3), count(*) FILTER (WHERE f.n >= 3),
           min(a.consent_ai_analysis_at) FILTER (WHERE f.n < 3)
      INTO v_pend, v_esg, v_mais_pend
      FROM public.selection_applications a
      CROSS JOIN LATERAL (SELECT public._ia_selecao_falhas_recentes(a.id, v_tipo) AS n) f
     WHERE a.consent_ai_analysis_at IS NOT NULL
       AND a.consent_ai_analysis_revoked_at IS NULL
       AND a.consent_ai_analysis_at < now() - interval '5 minutes'
       AND CASE v_tipo WHEN 'triagem' THEN a.ai_triage_at IS NULL ELSE a.ai_analysis IS NULL END;

    IF v_tipo = 'triagem' THEN
      SELECT count(*) FILTER (WHERE l.status = 'completed'), count(*) FILTER (WHERE l.status = 'failed'),
             -- O ultimo sucesso e a ultima falha sao de sempre; so as contagens sao de 24 h.
             (SELECT max(k.created_at) FROM public.ai_processing_log k WHERE k.purpose = 'triage' AND k.status = 'completed'),
             (SELECT max(k.created_at) FROM public.ai_processing_log k WHERE k.purpose = 'triage' AND k.status = 'failed')
        INTO v_ok24, v_falha24, v_ult_ok, v_ult_falha
        FROM public.ai_processing_log l
       WHERE l.purpose = 'triage' AND l.created_at >= now() - interval '24 hours';
      SELECT left(l.error_message, 120) INTO v_erro FROM public.ai_processing_log l
       WHERE l.purpose = 'triage' AND l.status = 'failed' AND l.created_at >= now() - interval '24 hours'
       GROUP BY left(l.error_message, 120) ORDER BY count(*) DESC LIMIT 1;
    ELSE
      SELECT count(*) FILTER (WHERE r.status = 'completed'), count(*) FILTER (WHERE r.status = 'failed'),
             (SELECT max(k.started_at) FROM public.ai_analysis_runs k WHERE k.status = 'completed'),
             (SELECT max(k.started_at) FROM public.ai_analysis_runs k WHERE k.status = 'failed')
        INTO v_ok24, v_falha24, v_ult_ok, v_ult_falha
        FROM public.ai_analysis_runs r WHERE r.started_at >= now() - interval '24 hours';
      SELECT left(r.error_message, 120) INTO v_erro FROM public.ai_analysis_runs r
       WHERE r.status = 'failed' AND r.started_at >= now() - interval '24 hours'
       GROUP BY left(r.error_message, 120) ORDER BY count(*) DESC LIMIT 1;
    END IF;

    v_sinal := CASE
      WHEN v_falha24 >= 5 AND v_ok24 = 0 THEN 'red'
      WHEN v_pend > 0 AND v_mais_pend < now() - interval '6 hours' THEN 'red'
      WHEN v_esg > 0 OR v_falha24 > 0 OR public._ia_selecao_reenvio_pausado() THEN 'yellow'
      ELSE 'green' END;

    v_tipos := v_tipos || jsonb_build_object(
      'tipo', v_tipo, 'pendentes', v_pend, 'esgotadas_apos_3_falhas', v_esg,
      'pendente_mais_antiga_desde', v_mais_pend,
      'concluidas_24h', COALESCE(v_ok24, 0), 'falhas_24h', COALESCE(v_falha24, 0),
      'ultimo_sucesso_em', v_ult_ok, 'ultima_falha_em', v_ult_falha,
      'erro_mais_frequente_24h', v_erro, 'sinal', v_sinal);
    v_erro := NULL;
  END LOOP;

  RETURN jsonb_build_object(
    'reenvio_pausado', public._ia_selecao_reenvio_pausado(),
    'pausa_alterada_em', v_pausa.changed_at, 'pausa_motivo', v_pausa.change_reason,
    'tipos', v_tipos, 'lido_em', now());
END;
$function$;
