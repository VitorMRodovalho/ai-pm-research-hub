-- #3432: contador de visitas por campanha, sem identificacao.
--
-- Guarda so um total por dia, campanha, canal e pagina. Nao ha IP, navegador, cookie, horario nem membro: a
-- politica de privacidade (v2.5) promete isso, e por isso a protecao contra abuso tambem nao usa a origem.
-- Quem limita e o banco: rotulo so de campanha que existe, teto de paginas e teto de visitas por dia.

CREATE TABLE public.campaign_visit_daily (
  day date NOT NULL,
  campaign text NOT NULL,
  source text NOT NULL,
  path text NOT NULL,
  visits integer NOT NULL DEFAULT 0 CHECK (visits >= 0),
  PRIMARY KEY (day, campaign, source, path)
);

COMMENT ON TABLE public.campaign_visit_daily IS
  '#3432: total de visitas por dia (Brasilia), campanha, canal e pagina, vindas de link marcado. Visitas, nao pessoas. Nunca acrescentar coluna que identifique quem visitou (politica de privacidade, secao 10).';

ALTER TABLE public.campaign_visit_daily ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.campaign_visit_daily FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.campaign_visit_daily TO service_role;

-- Espelho de campaignLabel() em supabase/functions/_shared/campaign-links.ts: o rotulo que o e-mail leva.
CREATE OR REPLACE FUNCTION public._campaign_label(p_category text, p_source text, p_slug text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  SELECT CASE WHEN p_category IN ('announcement', 'newsletter') THEN
    NULLIF(left(btrim(regexp_replace(
      lower(COALESCE(NULLIF(NULLIF(p_source, 'manual'), ''), p_slug, '')) COLLATE "C",
      '[^a-z0-9_-]+', '-', 'g'), '-'), 80), '')
  END
$function$;

REVOKE ALL ON FUNCTION public._campaign_label(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._campaign_label(text, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.record_campaign_visit(p_campaign text, p_source text, p_path text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_day date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_campaign text;
  v_source text;
  v_path text;
BEGIN
  IF p_path IS NULL OR p_path !~ '^/[a-z0-9_:/-]{0,160}$' THEN
    RETURN;
  END IF;

  -- so campanha que existe vira rotulo; o resto soma junto, para ninguem criar linhas a vontade
  SELECT l.label INTO v_campaign FROM (
    SELECT public._campaign_label(ct.category, cs.audience_filter->>'source', ct.slug) AS label
    FROM campaign_sends cs JOIN campaign_templates ct ON ct.id = cs.template_id
    WHERE ct.category IN ('announcement', 'newsletter')
  ) l WHERE l.label = p_campaign LIMIT 1;
  v_campaign := COALESCE(v_campaign, 'desconhecida');

  v_source := CASE WHEN p_source IN ('email', 'linkedin', 'instagram', 'whatsapp', 'youtube') THEN p_source ELSE 'outro' END;

  -- teto diario por campanha: passou disto e automacao, e o numero deixaria de dizer algo
  IF (SELECT COALESCE(sum(visits), 0) FROM campaign_visit_daily WHERE day = v_day AND campaign = v_campaign) >= 20000 THEN
    RETURN;
  END IF;

  -- teto de paginas distintas por campanha no dia; as demais somam em uma linha so
  v_path := p_path;
  IF NOT EXISTS (SELECT 1 FROM campaign_visit_daily WHERE day = v_day AND campaign = v_campaign AND path = v_path)
     AND (SELECT count(DISTINCT path) FROM campaign_visit_daily WHERE day = v_day AND campaign = v_campaign) >= 50 THEN
    v_path := '/:outras';
  END IF;

  INSERT INTO campaign_visit_daily AS d (day, campaign, source, path, visits)
  VALUES (v_day, v_campaign, v_source, v_path, 1)
  ON CONFLICT (day, campaign, source, path) DO UPDATE SET visits = d.visits + 1;
END;
$function$;

COMMENT ON FUNCTION public.record_campaign_visit(text, text, text) IS
  '#3432: soma uma visita. Chamada so pela rota /api/campaign-visit do portal, com service_role.';
REVOKE ALL ON FUNCTION public.record_campaign_visit(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_campaign_visit(text, text, text) TO service_role;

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
      -- #3432: visitas ao portal vindas dos links marcados. Sao da CAMPANHA (o rotulo), somando todos os envios
      -- e canais dela, e nao deste envio. `measured_from` e o dia em que a contagem comecou.
      'visits', (
        SELECT jsonb_build_object(
          'campaign', c.label,
          'measured_from', DATE '2026-12-25',
          'total', COALESCE((SELECT sum(v.visits) FROM campaign_visit_daily v WHERE v.campaign = c.label), 0),
          'by_channel', COALESCE((
            SELECT jsonb_object_agg(x.source, x.n) FROM (
              SELECT v.source, sum(v.visits) AS n FROM campaign_visit_daily v
              WHERE v.campaign = c.label GROUP BY v.source
            ) x
          ), '{}'::jsonb)
        )
        FROM (
          SELECT public._campaign_label(ct.category, cs.audience_filter->>'source', ct.slug) AS label
          FROM campaign_sends cs JOIN campaign_templates ct ON ct.id = cs.template_id
          WHERE cs.id = p_send_id
        ) c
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
