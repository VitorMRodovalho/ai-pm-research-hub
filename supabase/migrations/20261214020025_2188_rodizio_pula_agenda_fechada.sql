-- #2188 (itens 1, 2 e 4) e #2408. O rodízio de entrevista pula o avaliador cuja agenda a sonda leu fechada nas
-- últimas 12 h; quando o convite sai mesmo assim para agenda fechada (dono da vaga, ou todos fechados), o despacho
-- deixa linha de auditoria e avisa o dono da agenda. O comentário que dizia "no momento deste despacho" passa a dizer
-- o que o valor é: a leitura mais recente de um cron de 6 em 6 h.
-- Bases (= corpos vivos, md5 conferido em 14/12/2026): 20261207185117_3264 (resolve_interview_booking_url) e
-- 20260908182528_2188 (_dispatch_interview_booking_link).

CREATE OR REPLACE FUNCTION public.resolve_interview_booking_url(p_application_id uuid)
 RETURNS TABLE(url text, resolution_path text, evaluator_id uuid)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_app record;
  v_cycle record;
  v_url text;
  v_path text;
  v_evaluator uuid;
  v_owner uuid;
  v_hoje date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
BEGIN
  SELECT * INTO v_app FROM public.selection_applications WHERE id = p_application_id;
  IF v_app IS NULL THEN
    RAISE EXCEPTION 'Application not found';
  END IF;

  SELECT * INTO v_cycle FROM public.selection_cycles WHERE id = v_app.cycle_id;

  -- #3264: a vaga que declara o dono roteia só para ele, em qualquer trilha.
  SELECT vo.interview_owner_member_id INTO v_owner
  FROM public.vep_opportunities vo
  WHERE vo.opportunity_id = v_app.vep_opportunity_id
    AND vo.organization_id = v_app.organization_id
  LIMIT 1;

  IF v_owner IS NOT NULL THEN
    SELECT COALESCE(sc.interview_booking_url, m.interview_booking_url)
    INTO v_url
    FROM public.members m
    LEFT JOIN public.selection_committee sc
      ON sc.member_id = m.id AND sc.cycle_id = v_cycle.id
    WHERE m.id = v_owner
    LIMIT 1;

    IF v_url IS NULL OR length(trim(v_url)) = 0 THEN
      RETURN QUERY SELECT NULL::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;

    RETURN QUERY SELECT v_url, 'opportunity_owner'::text, v_owner;
    RETURN;
  END IF;

  IF v_app.role_applied = 'researcher' THEN
    -- LRD: avaliador com o despacho mais antigo primeiro (NULLS FIRST = nunca usado fura a fila).
    -- Desempate por member_id para ordem estável.
    SELECT
      sc.member_id,
      COALESCE(sc.interview_booking_url, m.interview_booking_url),
      CASE
        WHEN sc.interview_booking_url IS NOT NULL THEN 'committee_override'
        ELSE 'member_global'
      END
    INTO v_evaluator, v_url, v_path
    FROM public.selection_committee sc
    JOIN public.members m ON m.id = sc.member_id
    LEFT JOIN LATERAL (
      SELECT MAX(l.dispatched_at) AS last_dispatched
      FROM public.selection_dispatch_url_log l
      WHERE l.cycle_id = v_cycle.id
        AND l.track = 'researcher'
        AND l.resolved_evaluator_id = sc.member_id
    ) lrd ON true
    WHERE sc.cycle_id = v_cycle.id
      AND sc.role IN ('evaluator', 'lead')
      AND sc.can_interview = true
      AND COALESCE(sc.interview_booking_url, m.interview_booking_url) IS NOT NULL
      -- #1590 onda B: elegibilidade de roteamento, dimensão separada da capacidade acima.
      AND NOT EXISTS (
        SELECT 1
        FROM public.selection_interviewer_blackouts b
        WHERE b.cycle_id = v_cycle.id
          AND b.member_id = sc.member_id
          AND v_hoje >= b.starts_on
          AND (b.ends_on IS NULL OR v_hoje <= b.ends_on)
      )
      -- #2188 item 1: pula o avaliador cuja agenda a sonda leu FECHADA (0 dias com horário) nas últimas 12 h
      -- (a sonda roda de 6 em 6 h; 12 h tolera uma execução perdida). Leitura velha, cega (ok=false) ou
      -- ausente não exclui ninguém: "não sabemos" não é "fechada". Todos fechados => cycle_fallback, auditado.
      AND NOT EXISTS (
        SELECT 1
        FROM (
          SELECT pr.days_open
          FROM public.interview_agenda_probes pr
          WHERE pr.booking_url = COALESCE(sc.interview_booking_url, m.interview_booking_url)
            AND pr.ok
            AND pr.probed_at >= now() - interval '12 hours'
          ORDER BY pr.probed_at DESC
          LIMIT 1
        ) ultima
        WHERE ultima.days_open = 0
      )
    ORDER BY lrd.last_dispatched NULLS FIRST, sc.member_id
    LIMIT 1;
  END IF;

  -- Fallback único: leader, role desconhecido, ou researcher sem avaliador resolvível.
  IF v_url IS NULL OR length(trim(v_url)) = 0 THEN
    v_url := v_cycle.interview_booking_url;
    v_path := 'cycle_fallback';
    v_evaluator := NULL;
  END IF;

  -- Sem URL em lugar nenhum devolve NULL, não exceção: quem despacha decide se isso é erro
  -- (notify levanta P0020) ou estado de erro de tela (a página do token).
  IF v_url IS NULL OR length(trim(v_url)) = 0 THEN
    v_url := NULL;
    v_path := NULL;
    v_evaluator := NULL;
  END IF;

  RETURN QUERY SELECT v_url, v_path, v_evaluator;
END;
$function$;

CREATE OR REPLACE FUNCTION public._dispatch_interview_booking_link(
  p_application_id uuid,
  p_caller_id uuid DEFAULT NULL::uuid,
  p_source text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_app record;
  v_url text;
  v_path text;
  v_evaluator uuid;
  v_token_result jsonb;
  v_hoje date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_capazes int;
  v_bloqueados int;
  v_token text;
  -- #2188/#2408: a leitura MAIS RECENTE da sonda sobre a agenda escolhida. NÃO é o instante do despacho: a sonda
  -- é um cron de 6 em 6 h, e agenda_probed_at diz a idade da leitura.
  v_agenda_days_open int;
  v_agenda_probed_at timestamptz;
BEGIN
  SELECT * INTO v_app FROM public.selection_applications WHERE id = p_application_id;
  IF v_app IS NULL THEN
    RAISE EXCEPTION 'Application not found';
  END IF;

  SELECT r.url, r.resolution_path, r.evaluator_id
  INTO v_url, v_path, v_evaluator
  FROM public.resolve_interview_booking_url(p_application_id) r;

  IF v_url IS NULL OR length(trim(v_url)) = 0 THEN
    RETURN jsonb_build_object(
      'success', false,
      'failure_code', 'NO_BOOKING_URL',
      'application_id', p_application_id,
      'dispatch_source', p_source,
      'message', 'no resolvable booking URL for this application'
    );
  END IF;

  -- #2188: so a sondagem que CONSEGUIU ler entra aqui. Uma sonda cega (ok=false) deixa as duas
  -- colunas nulas, que e a leitura honesta: nao sabemos o que o candidato viu.
  SELECT pr.days_open, pr.probed_at
  INTO v_agenda_days_open, v_agenda_probed_at
  FROM public.interview_agenda_probes pr
  WHERE pr.booking_url = v_url AND pr.ok
  ORDER BY pr.probed_at DESC
  LIMIT 1;

  v_token_result := public._issue_interview_booking_token_core(
    p_application_id, false, p_caller_id, false
  );

  IF COALESCE((v_token_result->>'success')::boolean, false) IS NOT TRUE THEN
    -- Recusa de gate: devolver como está, SEM levantar. A linha de auditoria já foi gravada pelo
    -- core e só sobrevive se ninguém abortar a transação daqui para cima.
    RETURN v_token_result || jsonb_build_object(
      'failure_code', 'GATE_REFUSED',
      'dispatch_source', p_source
    );
  END IF;

  v_token := v_token_result->>'token';

  -- #1590 onda D — aposentar a oferta anterior ANTES de inserir a nova.
  -- Um reenvio (remarcação, cutucão, resgate) não é o mesmo candidato falhando duas vezes: é a
  -- mesma pergunta feita de novo. Sem este bloco, cada reenvio deixaria para trás uma linha
  -- eternamente "ofertada e nunca reservada", e o funil contaria a mesma pessoa N vezes no
  -- numerador do fracasso. A ordem importa — superseder DEPOIS do INSERT apagaria a linha nova.
  UPDATE public.selection_dispatch_url_log
  SET superseded_at = now()
  WHERE application_id = p_application_id
    AND instrumented
    AND booked_at IS NULL
    AND superseded_at IS NULL;

  -- Linha de despacho: é ela que `validate_interview_booking_token` lê para montar a página, e é
  -- ela que alimenta o lookback do LRD. Sem esta linha o reagendamento continuaria fora do rodízio
  -- e fora do log, que é metade do achado da #1595.
  INSERT INTO public.selection_dispatch_url_log (
    application_id, cycle_id, track,
    resolved_url, resolution_path, resolved_evaluator_id, organization_id,
    booking_token_md5,
    agenda_days_open, agenda_probed_at
  ) VALUES (
    p_application_id, v_app.cycle_id, v_app.role_applied,
    v_url, v_path, v_evaluator, v_app.organization_id,
    -- #1590 onda D: hash, nunca o token. Ver cabeçalho.
    CASE WHEN v_token IS NOT NULL THEN md5(v_token) ELSE NULL END,
    v_agenda_days_open, v_agenda_probed_at
  );

  -- #2188 itens 2 e 4: o convite saiu para uma agenda que a sonda leu fechada há no máximo 12 h (dono da vaga, que
  -- não tem rodízio, ou todos os avaliadores fechados). Fica visível: linha de auditoria e aviso no sino e por e-mail
  -- (system_alert, imediato) ao dono da agenda, no máximo um por dia por pessoa. Sem nome de candidato no aviso.
  IF v_agenda_days_open = 0 AND v_agenda_probed_at >= now() - interval '12 hours' THEN
    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
    VALUES (
      p_caller_id,
      'selection.dispatched_to_closed_agenda',
      'selection_application',
      p_application_id,
      jsonb_build_object(
        'cycle_id', v_app.cycle_id,
        'dispatch_source', p_source,
        'resolution_path', v_path,
        'resolved_evaluator_id', v_evaluator,
        'agenda_probed_at', v_agenda_probed_at
      )
    );
    IF v_evaluator IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.notifications n
      WHERE n.recipient_id = v_evaluator
        AND n.type = 'system_alert'
        AND n.source_type = 'interview_agenda_closed'
        AND n.created_at >= now() - interval '24 hours'
    ) THEN
      PERFORM public.create_notification(
        v_evaluator,
        'system_alert',
        'Convite de entrevista enviado para a sua agenda sem horário livre',
        'Um candidato acabou de receber o link da sua agenda de entrevistas, e a última leitura dela mostrava 0 dias com horário livre. Abra horários na agenda para que ele consiga marcar.',
        CASE WHEN v_path = 'opportunity_owner' THEN '/minhas-vagas' ELSE '/minhas-avaliacoes' END,
        'interview_agenda_closed',
        p_application_id
      );
    END IF;
  END IF;

  -- #1590 onda B: o desvio para a agenda institucional é EVENTO, não estado normal, na trilha
  -- researcher. Roda depois do log de despacho para registrar só o que de fato foi enviado.
  IF v_app.role_applied = 'researcher' AND v_path = 'cycle_fallback' THEN
    WITH capaz AS (
      SELECT sc.member_id
      FROM public.selection_committee sc
      JOIN public.members m ON m.id = sc.member_id
      WHERE sc.cycle_id = v_app.cycle_id
        AND sc.role IN ('evaluator', 'lead')
        AND sc.can_interview = true
        AND COALESCE(sc.interview_booking_url, m.interview_booking_url) IS NOT NULL
    )
    SELECT
      count(*),
      count(*) FILTER (WHERE EXISTS (
        SELECT 1
        FROM public.selection_interviewer_blackouts b
        WHERE b.cycle_id = v_app.cycle_id
          AND b.member_id = capaz.member_id
          AND v_hoje >= b.starts_on
          AND (b.ends_on IS NULL OR v_hoje <= b.ends_on)
      ))
    INTO v_capazes, v_bloqueados
    FROM capaz;

    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
    VALUES (
      p_caller_id,
      'selection.routing_fell_back_to_cycle',
      'selection_application',
      p_application_id,
      jsonb_build_object(
        'cycle_id', v_app.cycle_id,
        'dispatch_source', p_source,
        'committee_routable', v_capazes,
        'blocked_by_window', v_bloqueados,
        'local_date', v_hoje
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'application_id', p_application_id,
    'booking_url', v_token_result->>'booking_url',
    'token', v_token_result->>'token',
    'expires_at', v_token_result->>'expires_at',
    'resolved_url', v_url,
    'resolution_path', v_path,
    'resolved_evaluator_id', v_evaluator,
    'gate_mode', v_token_result->>'gate_mode',
    'prior_evidence', v_token_result->>'prior_evidence',
    'dispatch_source', p_source,
    -- #2188: o retorno tambem carrega o estado, para quem chama poder decidir sem reconsultar.
    'agenda_days_open', v_agenda_days_open,
    'agenda_probed_at', v_agenda_probed_at
  );
END;
$$;
