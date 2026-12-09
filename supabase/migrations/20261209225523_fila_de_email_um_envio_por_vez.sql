-- Fila de e-mail, onda 1a (#3260, #2755, #3259). Migration 1 de 2; a 2 (cron */5) entra depois do deploy do EF.
--
-- #3260/#2755: o despacho era um net.http_post por envio, e o pg_net solta todos depois do commit; envios em
-- paralelo somavam mais que o limite da Resend (10/s na conta, o hub fica em 4/s) e metade voltava 429. Agora:
--   1. campaign_sends.sending_started_at (coluna nova, nula para as linhas existentes);
--   2. campaign_send_claim(send_id): trava única de envio, sob advisory lock. Só marca 'sending' se nenhum OUTRO
--      envio estiver em 'sending' dentro da trava; senão responde 'busy' e não toca no envio. O EF novo chama esta
--      RPC no lugar do update; os disparos imediatos dos 14 chamadores de campaign_send_one_off passam pela mesma
--      trava sem mudar;
--   3. process_pending_email_queue faz UMA chamada por execução, com send_ids em ordem; não despacha se houver
--      envio em curso; retoma 'sending' cuja trava venceu.
-- A TRAVA (campaign_send_lease) é de 10 min: tem de ser maior, com folga, que o orçamento do EF por chamada (120 s)
-- e que o teto de execução da Edge Function (400 s no plano pago). Um 'sending' mais velho que isso é um EF que
-- morreu no meio, e o cron o retoma; os destinatários já entregues não recebem de novo (o EF só manda delivered =
-- false).
--
-- #3259: campaign_send_one_off grava freeform = true quando o template usa {{content_html}}.
--
-- Compatível com o EF antigo no intervalo entre o apply e o deploy: o corpo do POST leva 'send_id' (o primeiro da
-- lista) além de 'send_ids', e o EF antigo processa esse; a RPC nova não é chamada por ele; a coluna nova é nula.

ALTER TABLE public.campaign_sends ADD COLUMN sending_started_at timestamptz;

COMMENT ON COLUMN public.campaign_sends.sending_started_at IS
  'Quando o envio foi tomado pela trava única (campaign_send_claim). Nulo fora de sending ou em envio tomado pelo EF antigo.';

CREATE OR REPLACE FUNCTION public.campaign_send_lease()
 RETURNS interval
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- Maior, com folga, que o orçamento do EF por chamada (120 s) e que o teto de execução da Edge Function (400 s).
  SELECT interval '10 minutes'
$function$;

REVOKE ALL ON FUNCTION public.campaign_send_lease() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campaign_send_lease() TO service_role;

CREATE OR REPLACE FUNCTION public.campaign_send_claim(p_send_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_status text;
  v_started timestamptz;
BEGIN
  -- Uma trava só para o hub inteiro: duas chamadas simultâneas não passam juntas pela checagem abaixo.
  PERFORM pg_advisory_xact_lock(hashtext('campaign_send_claim'));

  SELECT status, sending_started_at INTO v_status, v_started
    FROM public.campaign_sends WHERE id = p_send_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF v_status = 'sent' THEN
    RETURN 'already_sent';
  END IF;
  IF v_status = 'sending' AND v_started > now() - public.campaign_send_lease() THEN
    RETURN 'in_progress';
  END IF;
  IF EXISTS (SELECT 1 FROM public.campaign_sends o
             WHERE o.id <> p_send_id AND o.status = 'sending'
               AND o.sending_started_at > now() - public.campaign_send_lease()) THEN
    RETURN 'busy';
  END IF;

  UPDATE public.campaign_sends SET status = 'sending', sending_started_at = now() WHERE id = p_send_id;
  RETURN 'claimed';
END;
$function$;

REVOKE ALL ON FUNCTION public.campaign_send_claim(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campaign_send_claim(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.process_pending_email_queue()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_today_count int;
  v_daily_limit int := public.email_daily_cap();
  v_slots int;
  v_send_ids uuid[];
  v_dispatched int := 0;
  v_skipped int := 0;
  v_service_role_key text;
  v_today_start timestamptz := date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo';
BEGIN
  -- #2580: conta o que o hub enviou hoje (notificações e campanhas), não só as campanhas.
  v_today_count := public.email_sends_today();

  v_slots := GREATEST(0, v_daily_limit - v_today_count);

  IF v_slots = 0 THEN
    PERFORM public.email_cap_reached('fila de campanhas');
    RETURN jsonb_build_object('today_count', v_today_count, 'slots', 0, 'dispatched', 0, 'message', 'daily_limit_reached');
  END IF;

  SELECT decrypted_secret INTO v_service_role_key
  FROM vault.decrypted_secrets WHERE name = 'service_role_key' LIMIT 1;

  IF v_service_role_key IS NULL THEN
    RAISE NOTICE 'process_pending_email_queue: no service_role_key in vault';
    RETURN jsonb_build_object('error', 'no_service_role_key');
  END IF;

  -- #3260/#2755: um envio por vez. Se outro envio está em 'sending' dentro da trava (campaign_send_claim), esta
  -- execução não despacha nada: o EF responderia 'busy' a todos. A trava conta só 'sending' com sending_started_at
  -- recente; um 'sending' sem carimbo (EF antigo, antes do deploy) não segura a fila nem é retomado.
  IF EXISTS (SELECT 1 FROM campaign_sends cs
             WHERE cs.status = 'sending' AND cs.sending_started_at > now() - public.campaign_send_lease()) THEN
    RETURN jsonb_build_object('today_count_before', v_today_count, 'dispatched', 0, 'message', 'busy_another_send_in_progress');
  END IF;

  -- Pick: pending_delivery OR throttled OR failed-que-ainda-vale-retentar.
  -- #1608: o que decide a terceira parcela é `email_send_retry_eligible`, que
  -- exige DOIS fatos — erro na allow-list de cota (rate_limit_exceeded OU
  -- daily_quota_exceeded) E menos de 24h de idade. Antes, o predicado estava
  -- inline, citava só a primeira forma de cota e não olhava idade nenhuma.
  -- #2580 regra 5: destinatário adiado só conta como pendente a partir de deferred_until.
  -- #2130: destinatário suprimido no envio não é pendente.
  -- #3260: um 'sending' cuja trava venceu (o EF morreu no meio) volta a ser retomável.
  SELECT array_agg(x.send_id ORDER BY x.created_at) INTO v_send_ids FROM (
    SELECT cs.id AS send_id, cs.created_at
    FROM campaign_sends cs
    WHERE (
      cs.status IN ('pending_delivery', 'throttled')
      OR public.email_send_retry_eligible(cs.status, cs.error_log, cs.created_at)
      OR (cs.status = 'sending' AND cs.sending_started_at <= now() - public.campaign_send_lease())
    )
    AND EXISTS (
      SELECT 1 FROM campaign_recipients cr
      WHERE cr.send_id = cs.id AND cr.delivered = false AND cr.unsubscribed = false
        AND (cr.deferred_until IS NULL OR cr.deferred_until <= now())
        AND cr.suppressed_at IS NULL
    )
    ORDER BY cs.created_at ASC
    LIMIT LEAST(v_slots, 200)
  ) x;

  -- #2755 decisão (a): UMA chamada ao send-campaign por execução, com a lista em ordem. O EF processa um envio por
  -- vez, a no máximo 4 chamadas por segundo à Resend, dentro do orçamento dele; o que sobra fica para a próxima
  -- execução. O pg_sleep entre chamadas saiu: o pg_net só envia depois do commit, então ele não espaçava nada.
  -- 'send_id' vai junto (o primeiro da lista) para o EF antigo, que só lê esse campo, seguir funcionando entre o
  -- apply e o deploy (um envio por execução nesse intervalo).
  IF v_send_ids IS NOT NULL AND cardinality(v_send_ids) > 0 THEN
    BEGIN
      PERFORM net.http_post(
        url := 'https://ldrfrvwhxsmgaabwmaik.supabase.co/functions/v1/send-campaign',
        body := jsonb_build_object('send_id', v_send_ids[1], 'send_ids', to_jsonb(v_send_ids)),
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || v_service_role_key
        )
      );
      v_dispatched := cardinality(v_send_ids);
    EXCEPTION WHEN OTHERS THEN
      v_skipped := cardinality(v_send_ids);
      RAISE NOTICE 'process_pending_email_queue dispatch failed (% sends): %', cardinality(v_send_ids), SQLERRM;
    END;
  END IF;

  RETURN jsonb_build_object(
    'today_count_before', v_today_count,
    'daily_limit', v_daily_limit,
    'slots_available', v_slots,
    'dispatched', v_dispatched,
    'skipped', v_skipped,
    'today_start', v_today_start,
    'rate_limit_protection', 'one_call_per_run_serial_4_per_second'
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.campaign_send_one_off(p_template_slug text, p_to_email text, p_variables jsonb DEFAULT '{}'::jsonb, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_template_id uuid;
  v_freeform boolean;
  v_send_id uuid;
  v_system_sender_id uuid;
  v_recipient_lang text;
  v_service_role_key text;
  v_dispatch_request_id bigint;
BEGIN
  -- #3259: o modo de corpo livre vem do TEMPLATE (o que usa {{content_html}} é montado por renderFreeform no EF),
  -- não de quem chama. Sem a flag, o EF trocava só {{subject}}/{{body}} e o e-mail saía com o marcador literal.
  SELECT id, position('{{content_html}}' IN body_html::text) > 0
    INTO v_template_id, v_freeform
    FROM public.campaign_templates WHERE slug = p_template_slug;
  IF v_template_id IS NULL THEN
    RAISE EXCEPTION 'Template not found: %', p_template_slug USING ERRCODE = 'no_data_found';
  END IF;

  SELECT m.id INTO v_system_sender_id
  FROM public.members m
  WHERE public.can_by_member(m.id, 'manage_platform') = true
    AND m.is_active = true
  ORDER BY
    CASE m.operational_role
      WHEN 'manager' THEN 1
      WHEN 'gp_lead' THEN 2
      WHEN 'deputy_manager' THEN 3
      WHEN 'co_gp' THEN 4
      ELSE 99
    END,
    m.created_at
  LIMIT 1;

  IF v_system_sender_id IS NULL THEN
    RAISE EXCEPTION 'No GP-tier active member found to attribute system one-off send';
  END IF;

  v_recipient_lang := public.normalize_platform_language(COALESCE(p_metadata->>'language', p_variables->>'lang', 'pt-BR'));

  -- Direct INSERT — variables stored in audience_filter for EF rendering
  INSERT INTO public.campaign_sends (
    id, template_id, sent_by, audience_filter, status, recipient_count, scheduled_at
  ) VALUES (
    gen_random_uuid(),
    v_template_id,
    v_system_sender_id,
    jsonb_build_object(
      'type', 'transactional',
      'one_off', true,
      'source', COALESCE(p_metadata->>'source', 'system'),
      'variables', p_variables,
      'freeform', v_freeform
    ),
    'pending_delivery',
    1,
    NULL
  )
  RETURNING id INTO v_send_id;

  INSERT INTO public.campaign_recipients (
    send_id, external_email, external_name, language
  ) VALUES (
    v_send_id,
    p_to_email,
    p_metadata->>'recipient_name',
    v_recipient_lang
  );

  -- Async dispatch: invoke send-campaign EF (handles Resend delivery)
  -- If dispatch fails, the row stays pending_delivery and can be retried.
  BEGIN
    SELECT decrypted_secret INTO v_service_role_key
    FROM vault.decrypted_secrets WHERE name = 'service_role_key' LIMIT 1;

    IF v_service_role_key IS NOT NULL THEN
      SELECT net.http_post(
        url := 'https://ldrfrvwhxsmgaabwmaik.supabase.co/functions/v1/send-campaign',
        body := jsonb_build_object('send_id', v_send_id),
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || v_service_role_key
        )
      ) INTO v_dispatch_request_id;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'send-campaign EF dispatch failed: % (send_id=%)', SQLERRM, v_send_id;
  END;

  RETURN jsonb_build_object(
    'send_id', v_send_id,
    'system_sender_id', v_system_sender_id,
    'template_slug', p_template_slug,
    'to_email', p_to_email,
    'status', 'pending_delivery',
    'mode', 'one_off_transactional',
    'dispatch_request_id', v_dispatch_request_id
  );
END;
$$;
