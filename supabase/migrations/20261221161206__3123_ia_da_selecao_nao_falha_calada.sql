-- #3123: a IA da selecao (triagem e analise) deixa de falhar em silencio.
--
-- MEDIDO: de 16/11 07:45Z a 20/11 19:30Z, 641 triagens falharam em 3 candidaturas (credito do
-- provedor) e o cron reenviou a cada 15 min sem avisar ninguem. retry_pending_ai_triages e
-- retry_pending_ai_analyses nao tinham limite de tentativa nem pausa. A extracao de curriculo ja
-- ganhou o limite de 3 falhas em 13/12 (#1573); aqui a triagem e a analise ganham o mesmo.
--
-- DESENHO:
--   1. _ia_selecao_falhas_recentes(app, tipo): falhas dos ultimos 7 dias DEPOIS do ultimo sucesso.
--      Com 3 ou mais, a candidatura sai do reenvio automatico; em 7 dias sem falha nova ela volta.
--      tipo 'triagem' le ai_processing_log (purpose triage); 'analise' le ai_analysis_runs.
--   2. Pausa: platform_settings.ia_selecao_reenvio_pausado. Pausado, os dois crons nao enviam nada.
--      set_ia_selecao_reenvio_pausado exige manage_platform e grava admin_audit_log.
--   3. get_ia_selecao_health(): o que a tela e o MCP leem (view_internal_analytics).
--   4. _ia_selecao_alertas(): os alertas, como funcao propria para o teste exercer sem notificar.
--      Entram no trilho de _alert_sweep_cron como Fonte D (dedupe por kind+key, resolucao, sino, e-mail
--      so do critico, resumo diario da gestao para o resto).
--
-- ROLLBACK: recriar retry_pending_ai_triages, retry_pending_ai_analyses e _alert_sweep_cron a partir
-- das capturas anteriores; DROP das 5 funcoes novas; DELETE da chave em platform_settings.

INSERT INTO public.platform_settings (key, value, description, change_reason)
VALUES ('ia_selecao_reenvio_pausado', 'false'::jsonb,
        '#3123: true pausa o reenvio automatico da triagem e da analise por IA das candidaturas.',
        '#3123: criacao da chave, nasce sem pausa')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION public._ia_selecao_reenvio_pausado()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT COALESCE((SELECT (s.value #>> '{}')::boolean FROM public.platform_settings s
                    WHERE s.key = 'ia_selecao_reenvio_pausado'), false);
$function$;

CREATE OR REPLACE FUNCTION public._ia_selecao_falhas_recentes(p_application_id uuid, p_tipo text)
 RETURNS integer
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT CASE p_tipo
    WHEN 'triagem' THEN (
      SELECT count(*)::int FROM public.ai_processing_log l
       WHERE l.application_id = p_application_id AND l.purpose = 'triage' AND l.status = 'failed'
         AND l.created_at >= now() - interval '7 days'
         AND l.created_at > COALESCE((SELECT max(k.created_at) FROM public.ai_processing_log k
                                       WHERE k.application_id = p_application_id AND k.purpose = 'triage'
                                         AND k.status = 'completed'), '-infinity'::timestamptz))
    WHEN 'analise' THEN (
      SELECT count(*)::int FROM public.ai_analysis_runs r
       WHERE r.application_id = p_application_id AND r.status = 'failed'
         AND r.started_at >= now() - interval '7 days'
         AND r.started_at > COALESCE((SELECT max(k.started_at) FROM public.ai_analysis_runs k
                                       WHERE k.application_id = p_application_id
                                         AND k.status = 'completed'), '-infinity'::timestamptz))
  END;
$function$;

CREATE OR REPLACE FUNCTION public.set_ia_selecao_reenvio_pausado(p_pausar boolean, p_motivo text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller uuid;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller IS NULL OR NOT public.can_by_member(v_caller, 'manage_platform') THEN
    RAISE EXCEPTION 'Unauthorized: manage_platform required' USING ERRCODE = '42501';
  END IF;
  IF p_pausar IS NULL OR length(btrim(COALESCE(p_motivo, ''))) < 5 THEN
    RAISE EXCEPTION 'Informe pausar (true/false) e um motivo de pelo menos 5 caracteres' USING ERRCODE = '22023';
  END IF;

  UPDATE public.platform_settings
     SET value = to_jsonb(p_pausar), changed_by = v_caller, changed_at = now(), change_reason = btrim(p_motivo)
   WHERE key = 'ia_selecao_reenvio_pausado';

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes)
  VALUES (v_caller, CASE WHEN p_pausar THEN 'ia_selecao_reenvio_pausado' ELSE 'ia_selecao_reenvio_retomado' END,
          'platform_setting', NULL, jsonb_build_object('pausado', p_pausar, 'motivo', btrim(p_motivo)));

  RETURN jsonb_build_object('pausado', public._ia_selecao_reenvio_pausado(), 'em', now());
END;
$function$;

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
             max(l.created_at) FILTER (WHERE l.status = 'completed'), max(l.created_at) FILTER (WHERE l.status = 'failed')
        INTO v_ok24, v_falha24, v_ult_ok, v_ult_falha
        FROM public.ai_processing_log l
       WHERE l.purpose = 'triage' AND l.created_at >= now() - interval '24 hours';
      SELECT left(l.error_message, 120) INTO v_erro FROM public.ai_processing_log l
       WHERE l.purpose = 'triage' AND l.status = 'failed' AND l.created_at >= now() - interval '24 hours'
       GROUP BY left(l.error_message, 120) ORDER BY count(*) DESC LIMIT 1;
    ELSE
      SELECT count(*) FILTER (WHERE r.status = 'completed'), count(*) FILTER (WHERE r.status = 'failed'),
             max(r.started_at) FILTER (WHERE r.status = 'completed'), max(r.started_at) FILTER (WHERE r.status = 'failed')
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

CREATE OR REPLACE FUNCTION public._ia_selecao_alertas()
 RETURNS TABLE(kind text, key text, severity text, title text, detail jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_tipo text;
  v_falhas2h int; v_ok2h int; v_ok6h int; v_erro text; v_pend int; v_mais_pend timestamptz;
  v_pausado boolean := public._ia_selecao_reenvio_pausado();
  v_pausa_em timestamptz;
  v_app record;
BEGIN
  FOREACH v_tipo IN ARRAY ARRAY['triagem', 'analise'] LOOP
    IF v_tipo = 'triagem' THEN
      SELECT count(*) FILTER (WHERE l.status = 'failed' AND l.created_at >= now() - interval '2 hours'),
             count(*) FILTER (WHERE l.status = 'completed' AND l.created_at >= now() - interval '2 hours'),
             count(*) FILTER (WHERE l.status = 'completed')
        INTO v_falhas2h, v_ok2h, v_ok6h
        FROM public.ai_processing_log l
       WHERE l.purpose = 'triage' AND l.created_at >= now() - interval '6 hours';
      SELECT left(l.error_message, 120) INTO v_erro FROM public.ai_processing_log l
       WHERE l.purpose = 'triage' AND l.status = 'failed' AND l.created_at >= now() - interval '2 hours'
       GROUP BY left(l.error_message, 120) ORDER BY count(*) DESC LIMIT 1;
    ELSE
      SELECT count(*) FILTER (WHERE r.status = 'failed' AND r.started_at >= now() - interval '2 hours'),
             count(*) FILTER (WHERE r.status = 'completed' AND r.started_at >= now() - interval '2 hours'),
             count(*) FILTER (WHERE r.status = 'completed')
        INTO v_falhas2h, v_ok2h, v_ok6h
        FROM public.ai_analysis_runs r WHERE r.started_at >= now() - interval '6 hours';
      SELECT left(r.error_message, 120) INTO v_erro FROM public.ai_analysis_runs r
       WHERE r.status = 'failed' AND r.started_at >= now() - interval '2 hours'
       GROUP BY left(r.error_message, 120) ORDER BY count(*) DESC LIMIT 1;
    END IF;

    -- (D1) falhando agora: 5 ou mais falhas e nenhum sucesso em 2 h. Critico: e-mail na hora.
    IF v_falhas2h >= 5 AND v_ok2h = 0 THEN
      kind := 'ia_selecao_falhando'; key := v_tipo; severity := 'critical';
      title := format('IA da selecao (%s) falhando: %s falhas e nenhum sucesso em 2 h. Erro: %s',
                      v_tipo, v_falhas2h, COALESCE(v_erro, 'sem mensagem'));
      detail := jsonb_build_object('tipo', v_tipo, 'falhas_2h', v_falhas2h, 'erro_mais_frequente', v_erro);
      RETURN NEXT;
    END IF;

    -- (D2) fila parada: pendente ha mais de 6 h e nenhum sucesso em 6 h, sem pausa.
    SELECT count(*), min(a.consent_ai_analysis_at) INTO v_pend, v_mais_pend
      FROM public.selection_applications a
     WHERE a.consent_ai_analysis_at IS NOT NULL
       AND a.consent_ai_analysis_revoked_at IS NULL
       AND a.consent_ai_analysis_at < now() - interval '5 minutes'
       AND CASE v_tipo WHEN 'triagem' THEN a.ai_triage_at IS NULL ELSE a.ai_analysis IS NULL END
       AND public._ia_selecao_falhas_recentes(a.id, v_tipo) < 3;
    IF NOT v_pausado AND v_pend > 0 AND v_mais_pend < now() - interval '6 hours' AND v_ok6h = 0 THEN
      kind := 'ia_selecao_parada'; key := v_tipo; severity := 'warning';
      title := format('IA da selecao (%s) parada: %s candidatura(s) esperando, a mais antiga desde %s',
                      v_tipo, v_pend, to_char(v_mais_pend AT TIME ZONE 'UTC', 'DD/MM HH24:MI "UTC"'));
      detail := jsonb_build_object('tipo', v_tipo, 'pendentes', v_pend, 'mais_antiga', v_mais_pend);
      RETURN NEXT;
    END IF;

    -- (D3) esgotada: saiu do reenvio automatico depois de 3 falhas. Uma linha por candidatura.
    FOR v_app IN
      SELECT a.id
        FROM public.selection_applications a
       WHERE a.consent_ai_analysis_at IS NOT NULL
         AND a.consent_ai_analysis_revoked_at IS NULL
         AND CASE v_tipo WHEN 'triagem' THEN a.ai_triage_at IS NULL ELSE a.ai_analysis IS NULL END
         AND public._ia_selecao_falhas_recentes(a.id, v_tipo) >= 3
    LOOP
      kind := 'ia_selecao_esgotada'; key := v_tipo || '|' || v_app.id::text; severity := 'warning';
      title := format('IA da selecao (%s): candidatura %s saiu do reenvio depois de 3 falhas',
                      v_tipo, left(v_app.id::text, 8));
      detail := jsonb_build_object('tipo', v_tipo, 'application_id', v_app.id);
      RETURN NEXT;
    END LOOP;
    v_erro := NULL;
  END LOOP;

  -- (D4) pausa esquecida: pausado ha mais de 24 h.
  SELECT s.changed_at INTO v_pausa_em FROM public.platform_settings s WHERE s.key = 'ia_selecao_reenvio_pausado';
  IF v_pausado AND v_pausa_em < now() - interval '24 hours' THEN
    kind := 'ia_selecao_pausada'; key := 'reenvio'; severity := 'warning';
    title := format('Reenvio da IA da selecao pausado desde %s', to_char(v_pausa_em AT TIME ZONE 'UTC', 'DD/MM HH24:MI "UTC"'));
    detail := jsonb_build_object('pausado_desde', v_pausa_em);
    RETURN NEXT;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public._ia_selecao_reenvio_pausado() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._ia_selecao_falhas_recentes(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._ia_selecao_alertas() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.set_ia_selecao_reenvio_pausado(boolean, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_ia_selecao_health() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._ia_selecao_reenvio_pausado() TO service_role;
GRANT EXECUTE ON FUNCTION public._ia_selecao_falhas_recentes(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public._ia_selecao_alertas() TO service_role;
GRANT EXECUTE ON FUNCTION public.set_ia_selecao_reenvio_pausado(boolean, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_ia_selecao_health() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.retry_pending_ai_triages()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_app record;
  v_dispatched int := 0;
  v_skipped int := 0;
  v_service_role_key text;
  v_pending_count int;
BEGIN
  -- #3123: pausado pela gestao, nada sai.
  IF public._ia_selecao_reenvio_pausado() THEN
    RETURN jsonb_build_object('pausado', true, 'dispatched', 0);
  END IF;

  -- Eligible apps: consent granted, not revoked, not yet triaged, consent older than 5min (allow lazy extract)
  SELECT count(*) INTO v_pending_count
  FROM selection_applications
  WHERE consent_ai_analysis_at IS NOT NULL
    AND consent_ai_analysis_revoked_at IS NULL
    AND ai_triage_at IS NULL
    AND consent_ai_analysis_at < now() - interval '5 minutes'
    AND public._ia_selecao_falhas_recentes(id, 'triagem') < 3;

  IF v_pending_count = 0 THEN
    RETURN jsonb_build_object('pending', 0, 'dispatched', 0);
  END IF;

  SELECT decrypted_secret INTO v_service_role_key
  FROM vault.decrypted_secrets WHERE name = 'service_role_key' LIMIT 1;

  IF v_service_role_key IS NULL THEN
    RETURN jsonb_build_object('error', 'no_service_role_key', 'pending', v_pending_count);
  END IF;

  FOR v_app IN
    SELECT id
    FROM selection_applications
    WHERE consent_ai_analysis_at IS NOT NULL
      AND consent_ai_analysis_revoked_at IS NULL
      AND ai_triage_at IS NULL
      AND consent_ai_analysis_at < now() - interval '5 minutes'
      -- #3123: 3 falhas sem sucesso em 7 dias tiram a candidatura do reenvio automatico.
      AND public._ia_selecao_falhas_recentes(id, 'triagem') < 3
    ORDER BY consent_ai_analysis_at ASC
    LIMIT 50
  LOOP
    BEGIN
      PERFORM net.http_post(
        url := 'https://ldrfrvwhxsmgaabwmaik.supabase.co/functions/v1/pmi-ai-triage',
        body := jsonb_build_object('application_id', v_app.id),
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || v_service_role_key
        )
      );
      v_dispatched := v_dispatched + 1;
    EXCEPTION WHEN OTHERS THEN
      v_skipped := v_skipped + 1;
      RAISE NOTICE 'retry_pending_ai_triages dispatch failed app_id=%: %', v_app.id, SQLERRM;
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'pending_total', v_pending_count,
    'dispatched', v_dispatched,
    'skipped', v_skipped,
    'limit_per_run', 50
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.retry_pending_ai_analyses()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_app record;
  v_dispatched int := 0;
  v_skipped int := 0;
  v_service_role_key text;
  v_pending_count int;
BEGIN
  -- #3123: pausado pela gestao, nada sai.
  IF public._ia_selecao_reenvio_pausado() THEN
    RETURN jsonb_build_object('pausado', true, 'dispatched', 0);
  END IF;

  SELECT count(*) INTO v_pending_count
  FROM selection_applications
  WHERE consent_ai_analysis_at IS NOT NULL
    AND consent_ai_analysis_revoked_at IS NULL
    AND ai_analysis IS NULL
    AND consent_ai_analysis_at < now() - interval '5 minutes'
    AND public._ia_selecao_falhas_recentes(id, 'analise') < 3;

  IF v_pending_count = 0 THEN
    RETURN jsonb_build_object('pending', 0, 'dispatched', 0);
  END IF;

  SELECT decrypted_secret INTO v_service_role_key
  FROM vault.decrypted_secrets WHERE name = 'service_role_key' LIMIT 1;

  IF v_service_role_key IS NULL THEN
    RETURN jsonb_build_object('error', 'no_service_role_key', 'pending', v_pending_count);
  END IF;

  FOR v_app IN
    SELECT id
    FROM selection_applications
    WHERE consent_ai_analysis_at IS NOT NULL
      AND consent_ai_analysis_revoked_at IS NULL
      AND ai_analysis IS NULL
      AND consent_ai_analysis_at < now() - interval '5 minutes'
      -- #3123: 3 falhas sem sucesso em 7 dias tiram a candidatura do reenvio automatico.
      AND public._ia_selecao_falhas_recentes(id, 'analise') < 3
    ORDER BY consent_ai_analysis_at ASC
    LIMIT 50
  LOOP
    BEGIN
      PERFORM net.http_post(
        url := 'https://ldrfrvwhxsmgaabwmaik.supabase.co/functions/v1/pmi-ai-analyze',
        body := jsonb_build_object('application_id', v_app.id),
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || v_service_role_key
        )
      );
      v_dispatched := v_dispatched + 1;
    EXCEPTION WHEN OTHERS THEN
      v_skipped := v_skipped + 1;
      RAISE NOTICE 'retry_pending_ai_analyses dispatch failed app_id=%: %', v_app.id, SQLERRM;
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'pending_total', v_pending_count,
    'dispatched', v_dispatched,
    'skipped', v_skipped,
    'limit_per_run', 50
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public._alert_sweep_cron(p_deliver_email boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_now         timestamptz := now();
  v_t0          timestamptz := clock_timestamp();   -- #1649: relógio de parede, não o da transação
  v_novo        int := 0;
  v_resolvidos  int := 0;
  v_abertos     int := 0;
  v_emails      int := 0;
  v_rec         record;
  v_w           record;
  v_gp          record;
  v_efeito      numeric;
  v_erros       numeric;
  v_silenciosas int;
  v_ultima_run  timestamptz;
  v_tem_critico boolean := false;
  v_txt         text := '';
  v_html        text := '';
  v_send        jsonb;
  v_duracao_ms  int;
  -- #1649 — pré-filtro por faixa de runid + guarda
  v_runid_corte   bigint;
  v_faixa_inicio  timestamptz;
  v_faixa_cobre   boolean := false;
  v_sql           text;
BEGIN
  CREATE TEMP TABLE IF NOT EXISTS _alert_seen (kind text, key text) ON COMMIT DROP;
  -- O `WHERE true` não é decorativo: o papel `service_role` roda com `safeupdate`, que RECUSA
  -- DELETE sem WHERE. Sem ele a varredura funciona pelo pg_cron (que roda como `postgres`) e
  -- falha por PostgREST — a assimetria que o teste de contrato pegou.
  DELETE FROM _alert_seen WHERE true;

  -- #1649 — corte da faixa e GUARDA. Custo medido: 0,289 ms, 9 buffers.
  -- A guarda pergunta "a faixa começa ANTES do início da janela?". Se não começar, o pré-filtro
  -- excluiria falhas reais, então ele é desligado (v_faixa_cobre = false) e a varredura corre
  -- completa, mais lenta e correta, com a degradação registrada.
  SELECT max(runid) - 20000 INTO v_runid_corte FROM cron.job_run_details;

  IF v_runid_corte IS NOT NULL THEN
    SELECT d.start_time INTO v_faixa_inicio
    FROM cron.job_run_details d
    WHERE d.runid > v_runid_corte
    ORDER BY d.runid
    LIMIT 1;

    v_faixa_cobre := (v_faixa_inicio IS NOT NULL
                      AND v_faixa_inicio <= v_now - interval '48 hours');
  END IF;

  IF NOT v_faixa_cobre THEN
    RAISE WARNING '_alert_sweep_cron: faixa de runid nao cobre 48h (inicio=%); varrendo tabela inteira. Aumentar a constante em #1649.', v_faixa_inicio;
  END IF;

  -- Fonte A — falhas registradas de cron. Agrupa por (job, dia): as 71 falhas medidas foram 3
  -- tempestades de `job startup timeout`, e alertar por execução daria 71 linhas para 3 fatos.
  -- A janela é de 48h de propósito. Um cron falhando AGORA é acionável; uma tempestade de infra
  -- que se resolveu sozinha há seis dias é arqueologia, e entregá-la no primeiro disparo
  -- ensinaria o GP a arquivar o canal sem ler. A prova de que a entrega funciona vem do teste
  -- por MUTAÇÃO, que é o que o aceite pede — não de um lote histórico.
  --
  -- ⚠️ O filtro é POSITIVO (`= 'failed'`), e isso não é estilo. `<> 'succeeded'` também casa o
  -- estado EM VOO: enquanto a própria varredura roda, a linha dela em `cron.job_run_details` está
  -- `running`, e o filtro negativo a lia como falha — a varredura acusava a si mesma, e mandou
  -- e-mail sobre isso em 2026-08-06 02:07 UTC. "Não teve sucesso" e "falhou" são conjuntos
  -- diferentes quando o em-progresso divide a mesma coluna.
  v_sql := format(
    'SELECT j.jobname, d.start_time::date AS dia, count(*) AS n, '
    || 'max(d.start_time) AS ultima, '
    || 'left(coalesce(max(d.return_message), %L), 200) AS msg '
    || 'FROM cron.job_run_details d '
    || 'JOIN cron.job j ON j.jobid = d.jobid '
    || 'WHERE %s d.status = %L AND d.start_time > %L::timestamptz - interval ''48 hours'' '
    || 'GROUP BY 1, 2',
    '',
    CASE WHEN v_faixa_cobre THEN format('d.runid > %s AND ', v_runid_corte) ELSE '' END,
    'failed',
    v_now
  );

  FOR v_rec IN EXECUTE v_sql
  LOOP
    INSERT INTO _alert_seen VALUES ('cron_run_failed', v_rec.jobname || '|' || v_rec.dia);
    IF public._alert_upsert(
         'cron_run_failed',
         v_rec.jobname || '|' || v_rec.dia,
         'warning',
         format('Cron %s falhou %s vez(es) em %s', v_rec.jobname, v_rec.n, v_rec.dia),
         jsonb_build_object('job', v_rec.jobname, 'dia', v_rec.dia, 'falhas', v_rec.n,
                            'ultima', v_rec.ultima, 'mensagem', v_rec.msg)
       ) THEN
      v_novo := v_novo + 1;
    END IF;
  END LOOP;

  -- Fonte B — anomalia REAL. Gate por severity, e não por `fixed_at IS NULL`. Ver o cabeçalho:
  -- a tabela tem 151 linhas abertas e todas são `info` administrativo.
  FOR v_rec IN
    SELECT id, anomaly_type, severity, description, detected_at
    FROM public.data_anomaly_log
    WHERE fixed_at IS NULL
      AND severity IN ('warning', 'critical')
  LOOP
    INSERT INTO _alert_seen VALUES ('data_anomaly_open', v_rec.id::text);
    IF public._alert_upsert(
         'data_anomaly_open',
         v_rec.id::text,
         v_rec.severity,
         format('Anomalia %s: %s', v_rec.anomaly_type, left(coalesce(v_rec.description, ''), 160)),
         jsonb_build_object('anomaly_id', v_rec.id, 'tipo', v_rec.anomaly_type,
                            'severity', v_rec.severity, 'detectada_em', v_rec.detected_at)
       ) THEN
      v_novo := v_novo + 1;
    END IF;
  END LOOP;

  -- Fonte C — vitalidade
  FOR v_w IN SELECT * FROM public.cron_vitality_watch WHERE enabled LOOP
    SELECT max(created_at) INTO v_ultima_run
    FROM public.admin_audit_log WHERE action = v_w.effect_action;

    -- (C1) não rodou. Cobre cron desabilitado, renomeado ou que nunca chegou a existir.
    --
    -- ⚠️ A carência é obrigatória, não cosmética: uma vigília recém-registrada NÃO PODE ter
    -- histórico, e sem a carência a primeira varredura acusaria a si mesma de estar parada — um
    -- `critical` falso que fura o teto de e-mail e estreia o canal com um alerta errado. É a
    -- forma "valor ausente tratado como valor medido".
    IF v_ultima_run IS NULL AND v_w.created_at >= v_now - v_w.expected_max_gap THEN
      CONTINUE;
    END IF;

    IF v_ultima_run IS NULL OR (v_now - v_ultima_run) > v_w.expected_max_gap THEN
      INSERT INTO _alert_seen VALUES ('cron_not_running', v_w.job_name);
      IF public._alert_upsert(
           'cron_not_running', v_w.job_name, 'critical',
           format('Cron %s não registra execução desde %s',
                  v_w.job_name, coalesce(v_ultima_run::text, 'NUNCA')),
           jsonb_build_object('job', v_w.job_name, 'ultima_execucao', v_ultima_run,
                              'gap_tolerado', v_w.expected_max_gap::text,
                              'acao_auditada', v_w.effect_action)
         ) THEN
        v_novo := v_novo + 1;
      END IF;
      CONTINUE;
    END IF;

    -- (C2) sonda ausente. Uma chave que não existe no payload NÃO pode dividir balde com
    -- "efeito zero": falha de sonda e violação são fatos diferentes (#1532).
    SELECT count(*) FILTER (WHERE (changes ->> v_w.effect_key) IS NULL)
      INTO v_silenciosas
    FROM ( SELECT changes FROM public.admin_audit_log
            WHERE action = v_w.effect_action
            ORDER BY created_at DESC LIMIT v_w.max_silent_runs ) r;

    IF v_silenciosas > 0 THEN
      INSERT INTO _alert_seen VALUES ('vitality_probe_missing', v_w.job_name);
      IF public._alert_upsert(
           'vitality_probe_missing', v_w.job_name, 'warning',
           format('Sonda de vitalidade quebrada: %s não traz a chave "%s"',
                  v_w.effect_action, v_w.effect_key),
           jsonb_build_object('job', v_w.job_name, 'acao', v_w.effect_action,
                              'chave_ausente', v_w.effect_key, 'execucoes_sem_a_chave', v_silenciosas)
         ) THEN
        v_novo := v_novo + 1;
      END IF;
      CONTINUE;
    END IF;

    SELECT coalesce(sum((changes ->> v_w.effect_key)::numeric), 0),
           CASE WHEN v_w.error_key IS NULL THEN 0
                ELSE coalesce(sum(coalesce((changes ->> v_w.error_key)::numeric, 0)), 0) END
      INTO v_efeito, v_erros
    FROM ( SELECT changes FROM public.admin_audit_log
            WHERE action = v_w.effect_action
            ORDER BY created_at DESC LIMIT v_w.max_silent_runs ) r;

    -- (C3) efeito ZERO com ERRO. É a assinatura exata dos 6 dias do #1598: o cron roda, marca
    -- verde, não resgata ninguém, e engole a causa.
    IF v_efeito = 0 AND v_erros > 0 THEN
      INSERT INTO _alert_seen VALUES ('cron_effect_zero_with_errors', v_w.job_name);
      IF public._alert_upsert(
           'cron_effect_zero_with_errors', v_w.job_name, 'critical',
           format('Cron %s roda VERDE e não produz efeito: %s em %s execuções, com %s erro(s)',
                  v_w.job_name, v_w.effect_key, v_w.max_silent_runs, v_erros),
           jsonb_build_object('job', v_w.job_name, 'efeito', v_efeito, 'erros', v_erros,
                              'janela_execucoes', v_w.max_silent_runs,
                              'acao_auditada', v_w.effect_action)
         ) THEN
        v_novo := v_novo + 1;
      END IF;

    -- (C4) silêncio PURO. Ambíguo por natureza — só alerta se o cron declarar que é anormal.
    ELSIF v_efeito = 0 AND v_w.alert_on_pure_silence THEN
      INSERT INTO _alert_seen VALUES ('cron_silent', v_w.job_name);
      IF public._alert_upsert(
           'cron_silent', v_w.job_name, 'warning',
           format('Cron %s sem efeito em %s execuções seguidas', v_w.job_name, v_w.max_silent_runs),
           jsonb_build_object('job', v_w.job_name, 'efeito', v_efeito,
                              'janela_execucoes', v_w.max_silent_runs)
         ) THEN
        v_novo := v_novo + 1;
      END IF;
    END IF;
  END LOOP;

  -- Fonte D — IA da seleção (#3123): triagem e análise falhando, parada, esgotada ou pausa esquecida.
  -- A regra mora em _ia_selecao_alertas(), que o teste exerce sem disparar notificação.
  FOR v_rec IN SELECT * FROM public._ia_selecao_alertas() LOOP
    INSERT INTO _alert_seen VALUES (v_rec.kind, v_rec.key);
    IF public._alert_upsert(v_rec.kind, v_rec.key, v_rec.severity, v_rec.title, v_rec.detail) THEN
      v_novo := v_novo + 1;
    END IF;
  END LOOP;

  -- Resolução: o que estava aberto e não foi revisto nesta varredura deixou de valer.
  WITH fechados AS (
    UPDATE public.alert_deliveries a
       SET resolved_at = v_now
     WHERE a.resolved_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM _alert_seen s WHERE s.kind = a.alert_kind AND s.key = a.alert_key)
    RETURNING 1
  )
  SELECT count(*) INTO v_resolvidos FROM fechados;

  SELECT count(*) INTO v_abertos FROM public.alert_deliveries WHERE resolved_at IS NULL;

  -- Entrega 1: notificação in-app (sem cota, sempre que há alerta novo).
  IF EXISTS (SELECT 1 FROM public.alert_deliveries WHERE resolved_at IS NULL AND notified_at IS NULL) THEN
    FOR v_gp IN
      SELECT m.id, m.email, m.name FROM public.members m
      WHERE m.is_active AND public.can_by_member(m.id, 'manage_platform')
    LOOP
      FOR v_rec IN
        SELECT title, severity FROM public.alert_deliveries
        WHERE resolved_at IS NULL AND notified_at IS NULL ORDER BY severity, first_seen_at
      LOOP
        -- overload de 7 argumentos (recipient, type, title, body, link, source_type, source_id).
        -- Explícito porque `create_notification` tem TRÊS overloads e a ambiguidade já derrubou
        -- uma RPC antes.
        PERFORM public.create_notification(
          v_gp.id,
          'platform_alert',
          CASE WHEN v_rec.severity = 'critical' THEN '[CRÍTICO] ' ELSE '[ALERTA] ' END || v_rec.title,
          'Detectado pela varredura de alertas da plataforma (#1621).',
          '/admin',
          'system',
          NULL::uuid
        );
      END LOOP;
    END LOOP;

    UPDATE public.alert_deliveries SET notified_at = v_now
     WHERE resolved_at IS NULL AND notified_at IS NULL;
  END IF;

  -- Entrega 2: e-mail na hora SO quando ha alerta `critical` (#2580 C2). O resto sai no resumo
  -- diario da gestao das 08h de Brasilia (_management_daily_digest_cron), que carimba emailed_at.
  SELECT bool_or(severity = 'critical') INTO v_tem_critico
    FROM public.alert_deliveries WHERE resolved_at IS NULL AND emailed_at IS NULL;

  IF p_deliver_email
     AND EXISTS (SELECT 1 FROM public.alert_deliveries WHERE resolved_at IS NULL AND emailed_at IS NULL)
     AND coalesce(v_tem_critico, false)
  THEN
    FOR v_rec IN
      SELECT severity, title, detail FROM public.alert_deliveries
      WHERE resolved_at IS NULL AND emailed_at IS NULL
      ORDER BY (severity = 'critical') DESC, first_seen_at
    LOOP
      v_txt := v_txt || '- [' || upper(v_rec.severity) || '] ' || v_rec.title || E'\n';
      v_html := v_html || '<li><strong>[' || upper(v_rec.severity) || ']</strong> '
             || replace(replace(replace(v_rec.title, '&', '&amp;'), '<', '&lt;'), '>', '&gt;')
             || '</li>';
    END LOOP;
    v_html := '<ul>' || v_html || '</ul>';

    FOR v_gp IN
      SELECT m.id, m.email, m.name FROM public.members m
      WHERE m.is_active AND m.email IS NOT NULL
        AND public.can_by_member(m.id, 'manage_platform')
    LOOP
      BEGIN
        v_send := public.campaign_send_one_off(
          'platform_alert_digest',
          v_gp.email,
          jsonb_build_object(
            'alerts_text',    v_txt,
            'alerts_html',    v_html,
            'open_count',     v_abertos,
            'resolved_count', v_resolvidos,
            'generated_at',   to_char(v_now AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY HH24:MI') || ' BRT'
          ),
          jsonb_build_object('language', 'pt', 'recipient_name', v_gp.name,
                             'source', '_alert_sweep_cron')
        );
        v_emails := v_emails + 1;
      EXCEPTION WHEN OTHERS THEN
        -- Uma falha de envio não pode abortar a varredura nem apagar o alerta: os alertas ficam
        -- SEM `emailed_at` e saem na próxima rodada. Falhar aqui e perder o registro seria
        -- repetir o defeito que esta issue existe para fechar.
        RAISE WARNING '_alert_sweep_cron: envio para % falhou: %', v_gp.email, SQLERRM;
      END;
    END LOOP;

    IF v_emails > 0 THEN
      UPDATE public.alert_deliveries SET emailed_at = v_now
       WHERE resolved_at IS NULL AND emailed_at IS NULL;
    END IF;
  END IF;

  -- #1649 — o custo da própria varredura vira dado. Sem isto, o pré-filtro acima seria uma
  -- otimização sem termômetro: a degradação voltaria calada e só apareceria quando o cron
  -- horário estourasse em produção.
  v_duracao_ms := round(EXTRACT(EPOCH FROM (clock_timestamp() - v_t0)) * 1000)::int;

  -- O registro da própria varredura (é o que a watch `platform-alert-sweep-hourly` lê).
  -- `janela_degradada` = a guarda reprovou e esta corrida varreu a tabela inteira.
  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (
    NULL, 'platform.alert_sweep_run', 'system', NULL,
    jsonb_build_object('new_count', v_novo, 'resolved_count', v_resolvidos,
                       'open_count', v_abertos, 'emails_sent', v_emails,
                       'duration_ms', v_duracao_ms,
                       'janela_degradada', (NOT v_faixa_cobre)),
    jsonb_build_object('issue', 1621, 'run_at', v_now)
  );

  RETURN jsonb_build_object(
    'success',        true,
    'new_count',      v_novo,
    'resolved_count', v_resolvidos,
    'open_count',     v_abertos,
    'emails_sent',    v_emails,
    'duration_ms',    v_duracao_ms,
    'janela_degradada', (NOT v_faixa_cobre),
    'run_at',         v_now
  );
END;
$function$;


NOTIFY pgrst, 'reload schema';
