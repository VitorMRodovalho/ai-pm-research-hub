-- #3468: a gestão libera um endereço bloqueado por devolução.
--
-- O bloqueio (#2130) só sai com uma entrega posterior, e todo envio consulta o bloqueio antes de sair: a entrega nunca
-- acontece e o endereço que voltou a funcionar fica preso.
--  (1) A liberação é um evento próprio em email_webhook_events ('email.suppression_released'), nunca uma entrega fingida.
--      Vale como a entrega: uma parada posterior bloqueia de novo. Segue a retenção de 180 dias da tabela.
--  (2) admin_release_member_email: só manage_platform, com motivo, e recusa quando há reclamação de spam em vigor.
--  (3) get_member_email_block: a situação do endereço, para quem já lê o histórico de comunicações.
-- ROLLBACK: DROP das duas funções novas e recriar email_suppressed_among com o corpo de 20261008212349 (md5 do corpo
-- 43f811e45bbe0908a4c9fa41282ee9ac).

CREATE OR REPLACE FUNCTION public.email_suppressed_among(p_emails text[], p_include_unsubscribed boolean DEFAULT false)
 RETURNS text[]
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  WITH addr AS (
    SELECT DISTINCT lower(btrim(e)) AS email
    FROM unnest(p_emails) AS e
    WHERE e IS NOT NULL AND btrim(e) <> ''
  ),
  sig AS (
    SELECT a.email,
      max(w.created_at) FILTER (
        WHERE w.event_type IN ('email.complained', 'email.suppressed')
           OR (w.event_type = 'email.bounced' AND w.payload #>> '{data,bounce,type}' = 'Permanent')
      ) AS last_stop,
      max(w.created_at) FILTER (WHERE w.event_type IN ('email.delivered', 'email.suppression_released')) AS last_ok
    FROM addr a
    JOIN public.email_webhook_events w ON lower(btrim(w.recipient_email)) = a.email
    GROUP BY a.email
  )
  SELECT COALESCE(array_agg(a.email ORDER BY a.email), '{}'::text[])
  FROM addr a
  LEFT JOIN sig s ON s.email = a.email
  WHERE (s.last_stop IS NOT NULL AND (s.last_ok IS NULL OR s.last_stop > s.last_ok))
     OR (p_include_unsubscribed AND public._campaign_email_unsubscribed(a.email));
$function$;

CREATE OR REPLACE FUNCTION public.get_member_email_block(p_member_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller   uuid;
  v_platform boolean;
  v_email    text;
  v_ok       timestamptz;
  v_since    timestamptz;
  v_type     text;
  v_spam     boolean;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid();
  v_platform := v_caller IS NOT NULL AND public.can_by_member(v_caller, 'manage_platform');
  IF v_caller IS NULL OR NOT (public.can_by_member(v_caller, 'manage_member') OR v_platform) THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_member or manage_platform' USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT lower(btrim(m.email)) INTO v_email FROM public.members m WHERE m.id = p_member_id;
  IF v_email IS NULL OR cardinality(public.email_suppressed_among(ARRAY[v_email], false)) = 0 THEN
    RETURN jsonb_build_object('blocked', false);
  END IF;

  SELECT max(w.created_at) INTO v_ok FROM public.email_webhook_events w
  WHERE lower(btrim(w.recipient_email)) = v_email
    AND w.event_type IN ('email.delivered', 'email.suppression_released');

  -- as paradas em vigor: as que vieram depois da última entrega ou liberação
  SELECT max(w.created_at), (array_agg(w.event_type ORDER BY w.created_at DESC))[1], bool_or(w.event_type = 'email.complained')
    INTO v_since, v_type, v_spam
  FROM public.email_webhook_events w
  WHERE lower(btrim(w.recipient_email)) = v_email
    AND (v_ok IS NULL OR w.created_at > v_ok)
    AND (w.event_type IN ('email.complained', 'email.suppressed')
         OR (w.event_type = 'email.bounced' AND w.payload #>> '{data,bounce,type}' = 'Permanent'));

  RETURN jsonb_build_object(
    'blocked', true,
    'since', v_since,
    'reason', CASE WHEN v_spam THEN 'complained' WHEN v_type = 'email.suppressed' THEN 'provider' ELSE 'bounced' END,
    'can_release', v_platform AND NOT v_spam);
END;
$function$;

REVOKE ALL ON FUNCTION public.get_member_email_block(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_member_email_block(uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_release_member_email(p_member_id uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller uuid;
  v_block  jsonb;
  v_reason text := btrim(regexp_replace(coalesce(p_reason, ''), '[[:cntrl:]]', ' ', 'g'));
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller IS NULL OR NOT public.can_by_member(v_caller, 'manage_platform') THEN
    RAISE EXCEPTION 'Forbidden: only management can release an address' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF length(v_reason) NOT BETWEEN 5 AND 300 THEN
    RAISE EXCEPTION 'Reason must have 5 to 300 characters' USING ERRCODE = 'check_violation';
  END IF;

  v_block := public.get_member_email_block(p_member_id);
  IF NOT (v_block->>'blocked')::boolean THEN
    RAISE EXCEPTION 'Address is not blocked' USING ERRCODE = 'check_violation';
  END IF;
  IF v_block->>'reason' = 'complained' THEN
    RAISE EXCEPTION 'A spam complaint cannot be released' USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO public.email_webhook_events (resend_id, event_type, recipient_email, payload, processed)
  SELECT 'manual:' || gen_random_uuid(), 'email.suppression_released', lower(btrim(m.email)),
         jsonb_build_object('source', 'admin_release_member_email', 'released_by', v_caller), true
  FROM public.members m WHERE m.id = p_member_id;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (v_caller, 'member.email_released', 'member', p_member_id,
          jsonb_build_object('block', v_block - 'can_release', 'reason', v_reason),
          jsonb_build_object('source', 'admin_release_member_email'));

  RETURN jsonb_build_object('released', true);
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_release_member_email(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_release_member_email(uuid, text) TO authenticated, service_role;
