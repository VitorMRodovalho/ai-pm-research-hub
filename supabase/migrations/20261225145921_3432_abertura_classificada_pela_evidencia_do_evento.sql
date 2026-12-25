-- #3432: abertura de e-mail passa a ser classificada pela evidencia do evento.
--
-- Antes: (1) o EF lia `data.user_agent`, e a Resend manda `data.open.userAgent`; so o tempo valia.
-- (2) A lista de "robos" tinha o proxy de imagem do Gmail, o Outlook e todo Chrome de Windows, que sao
-- pessoas: acertar so o campo marcaria quase todo mundo. (3) Uma abertura automatica marcava a linha
-- para sempre, mesmo com a pessoa abrindo depois.
--
-- Agora: automatica = ate 30 s da entrega, ou agente de verificador. `bot_suspected` = so houve abertura
-- automatica e nenhum clique. A pre-carga do Apple Mail (`Mozilla/5.0` puro) conta como abertura e e
-- incerta: o provedor nao diz se a pessoa leu.

CREATE OR REPLACE FUNCTION public._email_open_is_automatic(
  p_user_agent text, p_opened_at timestamptz, p_delivered_at timestamptz)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT COALESCE(p_opened_at - p_delivered_at < interval '30 seconds', false)
      -- Edge 12.246 e de 2015: hoje so aparece em verificador que se passa por navegador.
      OR COALESCE(p_user_agent ~* '(Edge/12\.246|python-requests|Go-http-client|curl/|Barracuda|ZScaler|Mimecast|Proofpoint|MessageLabs|Symantec|FireEye|Trend Micro)', false)
$function$;

-- NULL quando nao ha evento de abertura guardado: "nao medido", nunca "pessoa" nem "robo".
CREATE OR REPLACE FUNCTION public._email_opens_only_automatic(p_resend_id text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT bool_and(public._email_open_is_automatic(
           o.payload->'data'->'open'->>'userAgent',
           COALESCE((o.payload->'data'->'open'->>'timestamp')::timestamptz, o.created_at),
           (SELECT min(COALESCE((d.payload->>'created_at')::timestamptz, d.created_at))
              FROM public.email_webhook_events d
             WHERE d.resend_id = p_resend_id AND d.event_type = 'email.delivered')))
    FROM public.email_webhook_events o
   WHERE o.resend_id = p_resend_id AND o.event_type = 'email.opened'
$function$;

REVOKE ALL ON FUNCTION public._email_open_is_automatic(text, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._email_opens_only_automatic(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._email_open_is_automatic(text, timestamptz, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public._email_opens_only_automatic(text) TO service_role;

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
      delivered_count = (SELECT count(*) FROM campaign_recipients WHERE send_id = v_send_id AND delivered = true),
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

-- Historico: recalcula quem tem evento guardado. Sem evento, a marca fica como estava. Com parte dos
-- eventos ja fora pela retencao, so desmarca (abertura de pessoa vista), nunca marca.
UPDATE public.campaign_recipients cr
   SET bot_suspected = n.novo
  FROM (
    SELECT c.id,
           (c.clicked_at IS NULL AND e.only_auto) AS novo,
           e.n AS eventos
      FROM public.campaign_recipients c
      JOIN LATERAL (
        SELECT public._email_opens_only_automatic(c.resend_id) AS only_auto,
               (SELECT count(*) FROM public.email_webhook_events w
                 WHERE w.resend_id = c.resend_id AND w.event_type = 'email.opened') AS n
      ) e ON true
     WHERE c.opened AND c.resend_id IS NOT NULL AND e.only_auto IS NOT NULL
  ) n
 WHERE n.id = cr.id
   AND cr.bot_suspected IS DISTINCT FROM n.novo
   AND (NOT n.novo OR n.eventos >= cr.open_count);
