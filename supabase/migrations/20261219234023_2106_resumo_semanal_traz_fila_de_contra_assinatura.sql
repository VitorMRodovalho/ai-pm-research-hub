-- #2106: a diretoria so ficava sabendo da contra-assinatura pelo aviso do dia da assinatura. O resumo
-- semanal passa a trazer a FILA de Termos que esperam contra-assinatura, para a mesma audiencia do aviso
-- diario, toda semana enquanto houver pendencia. Redefine as duas funcoes a partir da captura vigente
-- (20261008125239_2580); nada mais muda nelas.

CREATE OR REPLACE FUNCTION public.get_weekly_member_digest(p_member_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id uuid;
  v_is_self boolean;
  v_member_tribe_id integer;
  v_window_start timestamptz := date_trunc('day', now()) - interval '7 days';
  v_extended_window timestamptz := date_trunc('day', now()) - interval '14 days';
  v_notif jsonb;
  v_consumed jsonb;
  v_is_leadership boolean;
  v_can_counter_sign boolean;
  v_contracting_code text;
  v_result jsonb;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  v_is_self := (v_caller_id = p_member_id);

  IF NOT v_is_self AND NOT public.can_by_member(v_caller_id, 'manage_member') THEN
    RAISE EXCEPTION 'Unauthorized: can only read own digest or requires manage_member permission';
  END IF;

  SELECT tribe_id INTO v_member_tribe_id FROM public.members WHERE id = p_member_id;

  -- #2106: quem contra-assina o Termo recebe a FILA, nao o evento. Mesma audiencia do aviso diario
  -- (_volunteer_term_signed_digest_cron): gestao da plataforma, ou a diretoria de voluntariado do
  -- capitulo contratante. O aviso diario so sai no dia da assinatura; isto lembra toda semana enquanto
  -- houver pendencia.
  SELECT cr.chapter_code INTO v_contracting_code
  FROM public.chapter_registry cr
  WHERE cr.is_contracting_chapter = true AND cr.is_active = true
  LIMIT 1;
  v_contracting_code := COALESCE(v_contracting_code, 'GO');

  SELECT public.can_by_member(m.id, 'manage_platform')
         OR ('voluntariado_director' = ANY(COALESCE(m.designations, ARRAY[]::text[]))
             AND m.chapter = 'PMI-' || v_contracting_code)
    INTO v_can_counter_sign
  FROM public.members m WHERE m.id = p_member_id;

  -- #2345: audiencia de `lideranca` e por PAPEL, derivada de engagements — nao lista branca.
  -- Medido em 17/09: 25 pessoas com papel de lideranca ativo contra 99 membros ativos. Jogar
  -- `lideranca` na lista global faria a reuniao de lideranca aparecer no digest de todos os 99.
  -- Derivar de engagements tambem faz a audiencia acompanhar entrada e desligamento sozinha.
  SELECT EXISTS (
    SELECT 1
    FROM public.engagements en
    JOIN public.members m2 ON m2.person_id = en.person_id
    WHERE m2.id = p_member_id
      AND en.status = 'active'
      AND (en.role IN ('leader', 'coordinator') OR en.kind LIKE '%coordinator%')
  ) INTO v_is_leadership;

  -- #2286: a UNICA leitura de notifications desta funcao. `secao` decide onde o item
  -- aparece; `v_consumed` sai do MESMO conjunto, entao o carimbo nao tem como divergir
  -- do que foi montado. Nao acrescente um segundo SELECT sobre public.notifications
  -- aqui: era exatamente isso que fazia o carimbo mentir.
  WITH pend AS (
    SELECT n.id, n.type, n.title, n.body, n.created_at, n.link, n.source_type, n.source_id,
      CASE
        WHEN n.type = 'assignment_new'      AND n.created_at >= v_extended_window THEN 'new_assignments'
        WHEN n.type = 'attendance_reminder' AND n.created_at >= v_extended_window THEN 'attendance_reminders_pending'
        WHEN n.type IN ('engagement_welcome', 'engagement_added', 'volunteer_agreement_signed')
             AND n.created_at >= v_window_start THEN 'engagements_new'
        WHEN n.type = 'tribe_broadcast'     AND n.created_at >= v_window_start THEN 'broadcasts'
        WHEN n.type IN ('governance_vote_reminder', 'ip_ratification_gate_pending', 'change_request_pending')
             AND n.created_at >= v_window_start THEN 'governance_pending'
        -- #2580 regra 2: a parte de lider entra no mesmo resumo, sem janela (o gerador roda minutos antes).
        WHEN n.type = 'weekly_tribe_digest_leader' THEN 'leadership'
        ELSE 'other_notifications'
      END AS secao
    FROM public.notifications n
    WHERE n.recipient_id = p_member_id
      AND n.delivery_mode = 'digest_weekly'
      AND n.digest_delivered_at IS NULL
  ), agg AS (
    SELECT p.secao,
           jsonb_agg(jsonb_build_object(
             'id', p.id, 'type', p.type, 'title', p.title, 'body', p.body,
             'created_at', p.created_at, 'link', p.link,
             'source_type', p.source_type, 'source_id', p.source_id
           ) ORDER BY p.created_at DESC) AS itens
    FROM pend p GROUP BY p.secao
  )
  SELECT COALESCE((SELECT jsonb_object_agg(a.secao, a.itens) FROM agg a), '{}'::jsonb),
         COALESCE((SELECT jsonb_agg(p.id ORDER BY p.created_at DESC) FROM pend p), '[]'::jsonb)
    INTO v_notif, v_consumed;

  SELECT jsonb_build_object(
    'member_id', p_member_id,
    'generated_at', now(),
    'window_start', v_window_start,
    'sections', jsonb_build_object(
      'cards', jsonb_build_object(
        'this_week_pending', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', bi.id, 'title', bi.title, 'status', bi.status,
            'due_date', bi.due_date, 'board_name', pb.board_name,
            'initiative_title', i.title,
            'days_overdue', GREATEST(0, CURRENT_DATE - bi.due_date)
          ) ORDER BY bi.due_date ASC)
          FROM public.board_items bi
          LEFT JOIN public.project_boards pb ON pb.id = bi.board_id
          LEFT JOIN public.initiatives i ON i.id = pb.initiative_id
          WHERE bi.assignee_id = p_member_id
            AND bi.status NOT IN ('done', 'archived')
            AND bi.due_date BETWEEN CURRENT_DATE - INTERVAL '7 days' AND CURRENT_DATE
        ), '[]'::jsonb),
        'next_week_due', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', bi.id, 'title', bi.title, 'status', bi.status,
            'due_date', bi.due_date, 'board_name', pb.board_name,
            'initiative_title', i.title
          ) ORDER BY bi.due_date ASC)
          FROM public.board_items bi
          LEFT JOIN public.project_boards pb ON pb.id = bi.board_id
          LEFT JOIN public.initiatives i ON i.id = pb.initiative_id
          WHERE bi.assignee_id = p_member_id
            AND bi.status NOT IN ('done', 'archived')
            AND bi.due_date > CURRENT_DATE
            AND bi.due_date <= CURRENT_DATE + INTERVAL '7 days'
        ), '[]'::jsonb),
        'overdue_7plus', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', bi.id, 'title', bi.title, 'status', bi.status,
            'due_date', bi.due_date, 'board_name', pb.board_name,
            'initiative_title', i.title,
            'days_overdue', CURRENT_DATE - bi.due_date
          ) ORDER BY bi.due_date ASC)
          FROM public.board_items bi
          LEFT JOIN public.project_boards pb ON pb.id = bi.board_id
          LEFT JOIN public.initiatives i ON i.id = pb.initiative_id
          WHERE bi.assignee_id = p_member_id
            AND bi.status NOT IN ('done', 'archived')
            AND bi.due_date < CURRENT_DATE - INTERVAL '7 days'
        ), '[]'::jsonb),
        -- p95 #99 1B: notificacoes de atribuicao nova. #2286: vem do conjunto unico.
        'new_assignments', COALESCE(v_notif->'new_assignments', '[]'::jsonb)
      ),

      'engagements_new', COALESCE(v_notif->'engagements_new', '[]'::jsonb),

      -- #2345: a audiencia vem da TABELA, nao de lista branca no corpo. Antes, `lideranca` (7
      -- eventos futuros) e `geral` (6) eram INVISIVEIS: nao tem initiative_id, entao o ramo da
      -- tribo nunca casava, e nao estavam na lista. E dois tercos da lista antiga eram FANTASMAS
      -- (`plenaria` e `workshop_geral` tem ZERO eventos na base).
      --
      -- JOIN, nao LEFT JOIN, de proposito: tipo NAO declarado nao aparece. E o inverso do default
      -- da #2286, e a razao e privacidade — `entrevista` tem 151 eventos e `1on1` tem 22, ambos
      -- privados. Mostrar o nao-declarado exporia entrevista de selecao a 99 membros. Quem impede
      -- o silencio de virar defeito e o guard: todo type vivo tem de ter linha declarada.
      'events_upcoming', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', e.id, 'title', e.title, 'date', e.date,
          'type', e.type, 'initiative_id', e.initiative_id,
          'initiative_title', i.title,
          'audience', a.audience
        ) ORDER BY e.date ASC)
        FROM public.events e
        JOIN public.event_type_digest_audience a ON a.event_type = e.type
        LEFT JOIN public.initiatives i ON i.id = e.initiative_id
        WHERE e.date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '7 days'
          AND a.retired_at IS NULL
          AND a.audience <> 'suppressed'
          AND (
            (a.audience = 'initiative_members' AND i.legacy_tribe_id = v_member_tribe_id)
            OR a.audience = 'all_members'
            OR (a.audience = 'leadership' AND v_is_leadership)
          )
      ), '[]'::jsonb),

      -- p95 #99 1A: lembretes de presenca. #2286: vem do conjunto unico.
      'attendance_reminders_pending', COALESCE(v_notif->'attendance_reminders_pending', '[]'::jsonb),

      'publications_new', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', ps.id, 'title', ps.title,
          'submission_date', ps.submission_date,
          'primary_author_id', ps.primary_author_id
        ) ORDER BY ps.submission_date DESC)
        FROM public.publication_submissions ps
        WHERE ps.status = 'published'::public.submission_status
          AND ps.submission_date >= v_window_start::date
      ), '[]'::jsonb),

      'broadcasts', COALESCE(v_notif->'broadcasts', '[]'::jsonb),

      'governance_pending', COALESCE(v_notif->'governance_pending', '[]'::jsonb),

      -- #2106: Termos assinados que esperam contra-assinatura. Mesmo predicado da fila do painel
      -- (status issued, sem contra-assinatura), sem o termo do proprio destinatario, que ele nao pode
      -- contra-assinar (#2104 item 2). Inclui quem ja saiu: o instrumento e o sujeito, nao a pessoa.
      'counter_signature_pending', CASE WHEN COALESCE(v_can_counter_sign, false) THEN COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', c.id, 'member_name', m.name, 'issued_at', c.issued_at,
          'departed', NOT COALESCE(m.is_active, false)
        ) ORDER BY c.issued_at ASC)
        FROM public.certificates c
        JOIN public.members m ON m.id = c.member_id
        WHERE c.type = 'volunteer_agreement'
          AND c.status = 'issued'
          AND c.counter_signed_by IS NULL
          AND c.member_id <> p_member_id
      ), '[]'::jsonb) ELSE '[]'::jsonb END,

      -- #2580 regra 2: o resumo de lider (payload v2 do gerador) como item do resumo unico.
      'leadership', COALESCE(v_notif->'leadership', '[]'::jsonb),

      -- #2286: o balde do ELSE. Enquanto existir, nenhum tipo `digest_weekly` some
      -- por omissao: o default vira MOSTRAR, e suprimir passa a exigir decisao
      -- registrada no catalogo do ADR-0022 (delivery_mode='suppress').
      'other_notifications', COALESCE(v_notif->'other_notifications', '[]'::jsonb),

      'achievements', jsonb_build_object(
        'certificates_issued', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', c.id, 'title', c.title, 'type', c.type,
            'issued_at', c.issued_at
          ) ORDER BY c.issued_at DESC)
          FROM public.certificates c
          WHERE c.member_id = p_member_id
            AND c.issued_at >= v_window_start
        ), '[]'::jsonb),
        -- #1470: XP da janela movel por data do FATO (occurred_at), nao data de lancamento
        -- (created_at) — o backfill historico nao infla mais o "XP desta semana".
        'xp_delta', COALESCE((
          SELECT sum(gp.points)::int
          FROM public.gamification_points gp
          WHERE gp.member_id = p_member_id
            AND COALESCE(gp.occurred_at, gp.created_at) >= v_window_start
        ), 0)
      )
    ),
    -- #2286: exatamente os ids que entraram nas secoes acima. Nao ha SELECT proprio.
    'consumed_notification_ids', v_consumed
  ) INTO v_result;

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.generate_weekly_member_digest_cron()
RETURNS TABLE(member_id uuid, notified boolean, reason text, batch_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_m record;
  v_digest jsonb;
  v_has_content boolean;
  v_consumed_ids jsonb;
  v_batch_id uuid := gen_random_uuid();
  v_consumed_id_array uuid[];
BEGIN
  FOR v_m IN
    SELECT id FROM public.members
    WHERE is_active = true
      AND notify_weekly_digest = true
      AND notify_delivery_mode_pref IN ('weekly_digest', 'custom_per_type')
  LOOP
    v_digest := public.get_weekly_member_digest(v_m.id);
    v_has_content :=
      jsonb_array_length(v_digest->'sections'->'cards'->'this_week_pending') > 0
      OR jsonb_array_length(v_digest->'sections'->'cards'->'next_week_due') > 0
      OR jsonb_array_length(v_digest->'sections'->'cards'->'overdue_7plus') > 0
      OR jsonb_array_length(v_digest->'sections'->'cards'->'new_assignments') > 0
      OR jsonb_array_length(v_digest->'sections'->'engagements_new') > 0
      OR jsonb_array_length(v_digest->'sections'->'attendance_reminders_pending') > 0
      OR jsonb_array_length(v_digest->'sections'->'other_notifications') > 0
      OR jsonb_array_length(v_digest->'sections'->'events_upcoming') > 0
      OR jsonb_array_length(v_digest->'sections'->'publications_new') > 0
      OR jsonb_array_length(v_digest->'sections'->'broadcasts') > 0
      OR jsonb_array_length(v_digest->'sections'->'governance_pending') > 0
      OR jsonb_array_length(v_digest->'sections'->'counter_signature_pending') > 0
      OR jsonb_array_length(v_digest->'sections'->'leadership') > 0
      OR jsonb_array_length(v_digest->'sections'->'achievements'->'certificates_issued') > 0
      OR (v_digest->'sections'->'achievements'->>'xp_delta')::int > 0;

    IF v_has_content THEN
      v_consumed_ids := v_digest->'consumed_notification_ids';

      INSERT INTO public.notifications (
        recipient_id, type, title, body, link, source_type, source_id,
        is_read, delivery_mode, digest_batch_id
      ) VALUES (
        v_m.id,
        'weekly_member_digest',
        'Seu resumo semanal — Núcleo IA',
        v_digest::text,
        '/digest/' || v_batch_id::text,
        'digest',
        v_batch_id,
        false,
        'transactional_immediate',
        v_batch_id
      );

      IF jsonb_array_length(v_consumed_ids) > 0 THEN
        SELECT array_agg((value::text)::uuid) INTO v_consumed_id_array
        FROM jsonb_array_elements_text(v_consumed_ids);

        UPDATE public.notifications
        SET digest_delivered_at = now(),
            digest_batch_id = v_batch_id
        WHERE id = ANY(v_consumed_id_array)
          AND digest_delivered_at IS NULL;
      END IF;

      member_id := v_m.id; notified := true; reason := 'sent'; batch_id := v_batch_id;
    ELSE
      member_id := v_m.id; notified := false; reason := 'no_content_skip'; batch_id := NULL;
    END IF;
    RETURN NEXT;
  END LOOP;
END;
$$;
