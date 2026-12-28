-- #1867 (GP, 28/12/2026): a gestão recebe a situação da filiação toda segunda, sem precisar abrir /admin/filiacao.
--
-- O aviso nasce como system_alert + suppress, o mesmo caminho do pedido de verificação de filiação (#2580 C3): fica no
-- sino e sai no resumo diário da gestão das 08h, que já imprime o link. Só contagens, sem nome. Quando não há exceção,
-- não sai nada.
--
-- A situação tem uma fonte só, a mesma da tela e do radar: affiliation_gate diz quem está confirmado e
-- affiliation_effective_expiry diz o vencimento. O total vem de quem está sob o termo, não de quem tem verificação
-- gravada: quem nunca foi verificado conta como sem confirmação, em vez de sumir da conta.

CREATE OR REPLACE FUNCTION public._filiacao_situacao()
RETURNS TABLE(total int, confirmadas int, sem_confirmacao int, vencidas int, vencem_30d int, leitura_mais_antiga date)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
  WITH pessoas AS MATERIALIZED (
    SELECT COALESCE((public.affiliation_gate(m.id) ->> 'open')::boolean, false) AS confirmada,
           (public.affiliation_effective_expiry(m.id) ->> 'expires_on')::date AS vence,
           (public.affiliation_vep_snapshot(m.id) ->> 'fetched_at')::timestamptz AS lido_em
      FROM public.members m
     WHERE m.is_active IS TRUE
       AND EXISTS (SELECT 1 FROM public.engagements e
                     JOIN public.engagement_kinds ek ON ek.slug = e.kind AND ek.requires_agreement IS TRUE
                    WHERE e.person_id = m.person_id AND e.status = 'active')
  )
  SELECT count(*)::int,
         count(*) FILTER (WHERE p.confirmada)::int,
         count(*) FILTER (WHERE NOT p.confirmada)::int,
         count(*) FILTER (WHERE NOT p.confirmada AND p.vence < CURRENT_DATE)::int,
         count(*) FILTER (WHERE p.confirmada AND p.vence BETWEEN CURRENT_DATE AND CURRENT_DATE + 30)::int,
         (min(p.lido_em) AT TIME ZONE 'America/Sao_Paulo')::date
    FROM pessoas p;
$function$;

CREATE OR REPLACE FUNCTION public._filiacao_aviso_semanal_cron()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  s record;
  v_avisados int := 0;
BEGIN
  SELECT * INTO s FROM public._filiacao_situacao();

  IF s.sem_confirmacao > 0 OR s.vencem_30d > 0 THEN
    INSERT INTO public.notifications (recipient_id, type, title, body, link, source_type, is_read, delivery_mode)
    SELECT m.id,
           'system_alert',
           format('Filiação ao PMI: %s de %s confirmadas', s.confirmadas, s.total),
           format('Sem confirmação: %s, das quais %s com filiação vencida. Vencem nos próximos 30 dias: %s. Leitura do VEP mais antiga: %s.',
                  s.sem_confirmacao, s.vencidas, s.vencem_30d, COALESCE(to_char(s.leitura_mais_antiga, 'DD/MM'), 'nenhuma')),
           '/admin/filiacao',
           'affiliation_weekly',
           false,
           'suppress'
      FROM public.members m
     WHERE m.is_active IS TRUE
       AND public.can_by_member(m.id, 'manage_platform')
       AND NOT EXISTS (SELECT 1 FROM public.notifications n
                        WHERE n.recipient_id = m.id AND n.source_type = 'affiliation_weekly'
                          AND n.created_at > now() - interval '6 days');
    GET DIAGNOSTICS v_avisados = ROW_COUNT;
  END IF;

  RETURN to_jsonb(s) || jsonb_build_object('avisados', v_avisados);
END;
$function$;

REVOKE ALL ON FUNCTION public._filiacao_situacao() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._filiacao_situacao() TO service_role;
REVOKE ALL ON FUNCTION public._filiacao_aviso_semanal_cron() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._filiacao_aviso_semanal_cron() TO service_role;

-- Segunda, 07h45 de Brasília: antes do resumo da gestão das 08h.
SELECT cron.schedule('affiliation-weekly-notice', '45 10 * * 1', 'SELECT public._filiacao_aviso_semanal_cron()');
