-- #3432: "entregue" nos relatorios passa a ser a entrega confirmada pelo provedor (`delivered_at`).
--
-- `delivered` e gravada quando o provedor ACEITA o envio, e nao muda aqui de proposito: a fila, o limite
-- diario, o adiamento e o descadastro a usam como "ja enviado, nao envie de novo". Voltar essa marca para
-- false nas devolvidas faria a fila reenviar.

CREATE OR REPLACE FUNCTION public.get_campaign_analytics(p_send_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_result jsonb;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  -- ADR-0042: V4 catalog (manage_platform writes; view_chapter_dashboards reads)
  IF NOT (public.can_by_member(v_caller_id, 'manage_platform')
          OR public.can_by_member(v_caller_id, 'view_chapter_dashboards')) THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_platform or view_chapter_dashboards permission';
  END IF;

  IF p_send_id IS NOT NULL THEN
    SELECT jsonb_build_object(
      'send', (
        SELECT jsonb_build_object(
          'id', cs.id, 'template_name', ct.name, 'subject', ct.subject,
          'sent_at', cs.sent_at, 'created_at', cs.created_at, 'status', cs.status
        )
        FROM campaign_sends cs JOIN campaign_templates ct ON ct.id = cs.template_id
        WHERE cs.id = p_send_id
      ),
      'funnel', jsonb_build_object(
        'total', (SELECT count(*) FROM campaign_recipients WHERE send_id = p_send_id),
        'delivered', (SELECT count(*) FROM campaign_recipients WHERE send_id = p_send_id AND delivered_at IS NOT NULL),
        'opened', (SELECT count(*) FROM campaign_recipients WHERE send_id = p_send_id AND (opened_at IS NOT NULL OR opened = true)),
        'human_opened', (SELECT count(*) FROM campaign_recipients WHERE send_id = p_send_id AND (opened_at IS NOT NULL OR opened = true) AND bot_suspected = false),
        'bot_opened', (SELECT count(*) FROM campaign_recipients WHERE send_id = p_send_id AND (opened_at IS NOT NULL OR opened = true) AND bot_suspected = true),
        'clicked', (SELECT count(*) FROM campaign_recipients WHERE send_id = p_send_id AND clicked_at IS NOT NULL),
        'bounced', (SELECT count(*) FROM campaign_recipients WHERE send_id = p_send_id AND bounced_at IS NOT NULL),
        'complained', (SELECT count(*) FROM campaign_recipients WHERE send_id = p_send_id AND complained_at IS NOT NULL)
      ),
      'rates', jsonb_build_object(
        'delivery_rate', (
          SELECT ROUND(count(*) FILTER (WHERE delivered_at IS NOT NULL)::numeric / NULLIF(count(*), 0) * 100, 1)
          FROM campaign_recipients WHERE send_id = p_send_id
        ),
        'open_rate', (
          SELECT ROUND(count(*) FILTER (WHERE (opened_at IS NOT NULL OR opened = true) AND bot_suspected = false)::numeric
            / NULLIF(count(*) FILTER (WHERE delivered_at IS NOT NULL), 0) * 100, 1)
          FROM campaign_recipients WHERE send_id = p_send_id
        ),
        'open_rate_total', (
          SELECT ROUND(count(*) FILTER (WHERE opened_at IS NOT NULL OR opened = true)::numeric
            / NULLIF(count(*) FILTER (WHERE delivered_at IS NOT NULL), 0) * 100, 1)
          FROM campaign_recipients WHERE send_id = p_send_id
        ),
        'click_rate', (
          SELECT ROUND(count(*) FILTER (WHERE clicked_at IS NOT NULL)::numeric
            / NULLIF(count(*) FILTER (WHERE (opened_at IS NOT NULL OR opened = true) AND bot_suspected = false), 0) * 100, 1)
          FROM campaign_recipients WHERE send_id = p_send_id
        )
      ),
      -- FU-2 Slice B: the per-recipient list carries contact PII (member_name + email) of every recipient
      -- cross-chapter; redact it for chapter-restricted callers (partner-chapter leaders). GP/sede
      -- (caller_chapter_scope() IS NULL) keep it. The funnel/rates/by_role aggregates stay for everyone.
      'recipients', CASE WHEN public.caller_chapter_scope() IS NULL THEN (
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'member_name', COALESCE(m.name, cr.external_name, ''),
          'email', COALESCE(m.email, cr.external_email, ''),
          'role', m.operational_role, 'tribe_name', t.name,
          'delivered', cr.delivered_at IS NOT NULL,
          'opened', (cr.opened_at IS NOT NULL OR cr.opened = true),
          'open_count', cr.open_count, 'bot_suspected', cr.bot_suspected,
          'clicked', cr.clicked_at IS NOT NULL, 'click_count', cr.click_count,
          'bounced', cr.bounced_at IS NOT NULL, 'bounce_type', cr.bounce_type,
          'complained', cr.complained_at IS NOT NULL,
          'status', CASE
            WHEN cr.complained_at IS NOT NULL THEN 'complained'
            WHEN cr.bounced_at IS NOT NULL THEN 'bounced'
            WHEN cr.clicked_at IS NOT NULL THEN 'clicked'
            WHEN (cr.opened_at IS NOT NULL OR cr.opened = true) AND cr.bot_suspected = false THEN 'opened'
            WHEN (cr.opened_at IS NOT NULL OR cr.opened = true) AND cr.bot_suspected = true THEN 'bot_opened'
            WHEN cr.delivered_at IS NOT NULL THEN 'delivered'
            ELSE 'sent'
          END
        ) ORDER BY cr.delivered_at DESC NULLS LAST), '[]'::jsonb)
        FROM campaign_recipients cr
        LEFT JOIN members m ON m.id = cr.member_id
        LEFT JOIN tribes t ON t.id = public.get_member_tribe(m.id)
        WHERE cr.send_id = p_send_id
      ) ELSE '[]'::jsonb END,
      'by_role', (
        SELECT COALESCE(jsonb_agg(sub), '[]'::jsonb) FROM (
          SELECT jsonb_build_object(
            'role', COALESCE(m.operational_role, 'external'),
            'total', count(*),
            'delivered', count(*) FILTER (WHERE cr.delivered_at IS NOT NULL),
            'opened', count(*) FILTER (WHERE (cr.opened_at IS NOT NULL OR cr.opened = true) AND cr.bot_suspected = false),
            'bot_opened', count(*) FILTER (WHERE (cr.opened_at IS NOT NULL OR cr.opened = true) AND cr.bot_suspected = true),
            'clicked', count(*) FILTER (WHERE cr.clicked_at IS NOT NULL)
          ) AS sub
          FROM campaign_recipients cr LEFT JOIN members m ON m.id = cr.member_id
          WHERE cr.send_id = p_send_id
          GROUP BY COALESCE(m.operational_role, 'external')
        ) agg
      )
    ) INTO v_result;
  ELSE
    SELECT jsonb_build_object(
      'total_sends', (SELECT count(*) FROM campaign_sends WHERE status = 'sent'),
      'total_recipients', (SELECT count(*) FROM campaign_recipients),
      'total_delivered', (SELECT count(*) FROM campaign_recipients WHERE delivered_at IS NOT NULL),
      'total_opened', (SELECT count(*) FROM campaign_recipients WHERE (opened_at IS NOT NULL OR opened = true) AND bot_suspected = false),
      'total_opened_incl_bots', (SELECT count(*) FROM campaign_recipients WHERE opened_at IS NOT NULL OR opened = true),
      'total_bot_opens', (SELECT count(*) FROM campaign_recipients WHERE (opened_at IS NOT NULL OR opened = true) AND bot_suspected = true),
      'total_clicked', (SELECT count(*) FROM campaign_recipients WHERE clicked_at IS NOT NULL),
      'total_bounced', (SELECT count(*) FROM campaign_recipients WHERE bounced_at IS NOT NULL),
      'overall_rates', jsonb_build_object(
        'delivery_rate', (SELECT ROUND(count(*) FILTER (WHERE delivered_at IS NOT NULL)::numeric / NULLIF(count(*), 0) * 100, 1) FROM campaign_recipients),
        'open_rate', (SELECT ROUND(count(*) FILTER (WHERE (opened_at IS NOT NULL OR opened = true) AND bot_suspected = false)::numeric / NULLIF(count(*) FILTER (WHERE delivered_at IS NOT NULL), 0) * 100, 1) FROM campaign_recipients),
        'open_rate_total', (SELECT ROUND(count(*) FILTER (WHERE opened_at IS NOT NULL OR opened = true)::numeric / NULLIF(count(*) FILTER (WHERE delivered_at IS NOT NULL), 0) * 100, 1) FROM campaign_recipients),
        'click_rate', (SELECT ROUND(count(*) FILTER (WHERE clicked_at IS NOT NULL)::numeric / NULLIF(count(*) FILTER (WHERE (opened_at IS NOT NULL OR opened = true) AND bot_suspected = false), 0) * 100, 1) FROM campaign_recipients)
      ),
      'recent_sends', (
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'id', cs.id, 'template_name', ct.name, 'sent_at', cs.sent_at, 'created_at', cs.created_at,
          'total', (SELECT count(*) FROM campaign_recipients WHERE send_id = cs.id),
          'delivered', (SELECT count(*) FROM campaign_recipients WHERE send_id = cs.id AND delivered_at IS NOT NULL),
          'opened', (SELECT count(*) FROM campaign_recipients WHERE send_id = cs.id AND (opened_at IS NOT NULL OR opened = true) AND bot_suspected = false),
          'bot_opened', (SELECT count(*) FROM campaign_recipients WHERE send_id = cs.id AND (opened_at IS NOT NULL OR opened = true) AND bot_suspected = true),
          'clicked', (SELECT count(*) FROM campaign_recipients WHERE send_id = cs.id AND clicked_at IS NOT NULL),
          'bounced', (SELECT count(*) FROM campaign_recipients WHERE send_id = cs.id AND bounced_at IS NOT NULL)
        ) ORDER BY cs.created_at DESC), '[]'::jsonb)
        FROM campaign_sends cs JOIN campaign_templates ct ON ct.id = cs.template_id
        WHERE cs.status = 'sent' LIMIT 20
      )
    ) INTO v_result;
  END IF;

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_get_campaign_stats(p_send_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_member_id uuid;
  v_result jsonb;
BEGIN
  SELECT m.id INTO v_caller_member_id
  FROM public.members m
  WHERE m.auth_id = auth.uid();
  IF v_caller_member_id IS NULL THEN
    RAISE EXCEPTION 'Forbidden: authentication required';
  END IF;

  -- V4 gate (replaces V3 mix of role + designation check)
  IF NOT public.can_by_member(v_caller_member_id, 'manage_comms') THEN
    RAISE EXCEPTION 'Forbidden: insufficient permissions';
  END IF;

  SELECT jsonb_build_object(
    'send_id', cs.id,
    'template_name', ct.name,
    'status', cs.status,
    'sent_at', cs.sent_at,
    'recipient_count', cs.recipient_count,
    'delivered_count', (SELECT COUNT(*) FROM public.campaign_recipients WHERE send_id = cs.id AND delivered_at IS NOT NULL),
    'open_count', (SELECT COUNT(*) FROM public.campaign_recipients WHERE send_id = cs.id AND opened = true),
    'unsubscribe_count', (SELECT COUNT(*) FROM public.campaign_recipients WHERE send_id = cs.id AND unsubscribed = true),
    'error_log', cs.error_log
  ) INTO v_result
  FROM public.campaign_sends cs
  JOIN public.campaign_templates ct ON ct.id = cs.template_id
  WHERE cs.id = p_send_id;
  IF v_result IS NULL THEN
    RAISE EXCEPTION 'Send not found';
  END IF;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.process_email_webhook(
  p_resend_id text,
  p_event_type text,
  p_update_fields jsonb DEFAULT '{}'::jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_send_id uuid;
  v_user_agent text;
  v_only_automatic boolean;
  -- #2130
  v_notif_status text;
BEGIN
  CASE p_event_type
    WHEN 'email.delivered' THEN
      UPDATE campaign_recipients SET
        delivered = true,
        delivered_at = COALESCE(delivered_at, now())
      WHERE resend_id = p_resend_id;

    WHEN 'email.opened' THEN
      v_user_agent := p_update_fields->>'user_agent';

      -- #3432: a decisao olha TODAS as aberturas da mensagem, com o horario do provedor. O EF grava o
      -- evento antes de chamar esta funcao. NULL (evento nao gravado) cai na classificacao so desta.
      v_only_automatic := COALESCE(
        public._email_opens_only_automatic(p_resend_id),
        public._email_open_is_automatic(v_user_agent, now(),
          (SELECT cr.delivered_at FROM campaign_recipients cr WHERE cr.resend_id = p_resend_id)));

      UPDATE campaign_recipients SET
        opened = true,
        opened_at = COALESCE(opened_at, now()),
        first_opened_at = COALESCE(first_opened_at, now()),
        open_count = open_count + 1,
        last_user_agent = COALESCE(v_user_agent, last_user_agent),
        -- Uma abertura de pessoa basta, e o clique tambem. So volta a "robo" quem ainda nao tinha
        -- abertura de pessoa: os eventos antigos saem pela retencao, e o que ja foi visto fica.
        bot_suspected = CASE
          WHEN clicked_at IS NOT NULL THEN false
          WHEN v_only_automatic THEN (open_count = 0 OR bot_suspected)
          ELSE false
        END
      WHERE resend_id = p_resend_id;

    WHEN 'email.clicked' THEN
      -- Click = strong human signal — clear bot flag
      UPDATE campaign_recipients SET
        clicked_at = COALESCE(clicked_at, now()),
        click_count = click_count + 1,
        bot_suspected = false
      WHERE resend_id = p_resend_id;

    WHEN 'email.bounced' THEN
      UPDATE campaign_recipients SET
        bounced_at = COALESCE(bounced_at, now()),
        bounce_type = COALESCE(p_update_fields->>'bounce_type', 'unknown')
      WHERE resend_id = p_resend_id;

    WHEN 'email.complained' THEN
      UPDATE campaign_recipients SET
        complained_at = COALESCE(complained_at, now()),
        unsubscribed = true
      WHERE resend_id = p_resend_id;

    -- #2130 — os dois tipos que o EF do webhook descartava no `else`. Nao ha acao no lado da
    -- campanha (o spec e explicito: `campaign_recipients` ja funciona e nao se mexe), mas o ramo
    -- precisa EXISTIR, senao o CASE sem ELSE levanta CASE_NOT_FOUND. O desfecho deles mora no
    -- bloco de `notifications`, abaixo.
    WHEN 'email.suppressed' THEN
      NULL;

    WHEN 'email.delivery_delayed' THEN
      NULL;
  END CASE;

  UPDATE email_webhook_events SET processed = true
  WHERE resend_id = p_resend_id AND event_type = p_event_type
  AND processed = false;

  SELECT send_id INTO v_send_id FROM campaign_recipients WHERE resend_id = p_resend_id;
  IF v_send_id IS NOT NULL THEN
    UPDATE campaign_sends SET
      delivered_count = (SELECT count(*) FROM campaign_recipients WHERE send_id = v_send_id AND delivered_at IS NOT NULL),
      failed_count = (SELECT count(*) FROM campaign_recipients WHERE send_id = v_send_id AND bounced_at IS NOT NULL)
    WHERE id = v_send_id;
  END IF;

  -- ── #2130: o desfecho alcanca a NOTIFICACAO ────────────────────────────────
  -- Acrescentado DEPOIS de tudo acima e sem tocar em nada: a campanha ja funcionava.
  v_notif_status := CASE p_event_type
    WHEN 'email.delivered'        THEN 'delivered'
    WHEN 'email.suppressed'       THEN 'suppressed'
    WHEN 'email.bounced'          THEN 'bounced'
    WHEN 'email.complained'       THEN 'complained'
    WHEN 'email.delivery_delayed' THEN 'delayed'
    ELSE NULL
  END;

  IF v_notif_status IS NOT NULL THEN
    UPDATE notifications SET
      email_delivery_status = v_notif_status,
      email_delivery_at     = now(),
      email_delivery_reason = COALESCE(p_update_fields->>'bounce_type', email_delivery_reason)
    WHERE resend_id = p_resend_id
      -- 'delayed' e o UNICO desfecho nao-terminal, e o webhook pode chegar FORA DE ORDEM: um atraso
      -- que pousasse depois do `delivered` faria o estado REGREDIR e apagaria o fato mais novo.
      -- Entao ele so promove quem ainda esta no aceite (ou ja estava atrasado).
      AND (v_notif_status <> 'delayed'
           OR email_delivery_status IS NULL
           OR email_delivery_status IN ('accepted', 'delayed'));
  END IF;
END;
$function$;

COMMENT ON COLUMN public.campaign_recipients.delivered IS
  'Aceito pelo provedor no envio. Trava de reenvio e limite diario; NAO e entrega. Entrega = delivered_at. Ver #3432.';
COMMENT ON COLUMN public.campaign_recipients.delivered_at IS
  'Entrega confirmada pelo provedor (evento email.delivered). E o que os relatorios contam como entregue.';

UPDATE public.campaign_sends cs
   SET delivered_count = n.entregues
  FROM (SELECT send_id, count(*) FILTER (WHERE delivered_at IS NOT NULL) AS entregues
          FROM public.campaign_recipients GROUP BY send_id) n
 WHERE n.send_id = cs.id
   AND cs.delivered_count IS DISTINCT FROM n.entregues;
