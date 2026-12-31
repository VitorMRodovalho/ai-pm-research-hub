-- #1358, second part: the legal support gets its own label, and a campaign audience tells the chapter board from the
-- focal points. `role_label_key` stays a DISPLAY key: never use it in RLS or in a permission predicate. Choosing who
-- receives a campaign is not access; admin_send_campaign keeps its own manage_platform gate.
CREATE OR REPLACE FUNCTION public.role_label_key(p_role text, p_designations text[])
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  SELECT CASE
    WHEN p_role = 'chapter_liaison'
     AND coalesce('chapter_board' = ANY (p_designations), false)
     AND NOT coalesce('chapter_liaison' = ANY (p_designations), false)
    THEN 'chapter_board'
    WHEN p_role = 'guest'
     AND coalesce('legal_support' = ANY (p_designations), false)
    THEN 'legal_support'
    ELSE p_role
  END;
$function$;

REVOKE ALL ON FUNCTION public.role_label_key(text, text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.role_label_key(text, text[]) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_send_campaign(p_template_id uuid, p_audience_filter jsonb DEFAULT '{}'::jsonb, p_scheduled_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_external_contacts jsonb DEFAULT '[]'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_send_id uuid;
  v_count int := 0;
  v_ext_count int := 0;
  v_skipped_reserved int := 0;
  v_skipped_unsubscribed int := 0;
  v_sends_last_hour int;
  v_sends_last_day int;
  v_member record;
  v_tmpl record;
  v_roles text[];
  v_desigs text[];
  v_chapters text[];
  v_all boolean;
  v_include_inactive boolean;
  v_ext record;
  v_ext_email text;
  -- RFC 2606 / RFC 6761 reserved domains: mail here can never reach a person.
  c_reserved_domain constant text := '@([^@]*\.)?(example\.(com|org|net)|test|invalid|localhost)$';
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL OR NOT public.can_by_member(v_caller_id, 'manage_platform') THEN
    RAISE EXCEPTION 'Forbidden: only GP/DM can send campaigns';
  END IF;

  SELECT COUNT(*) INTO v_sends_last_hour FROM public.campaign_sends
  WHERE sent_by = v_caller_id AND created_at > now() - interval '1 hour' AND status NOT IN ('draft','failed')
    AND COALESCE(audience_filter->>'type', '') <> 'transactional';
  IF v_sends_last_hour >= 1 THEN RAISE EXCEPTION 'Rate limit: max 1 campaign per hour'; END IF;

  SELECT COUNT(*) INTO v_sends_last_day FROM public.campaign_sends
  WHERE sent_by = v_caller_id AND created_at > now() - interval '1 day' AND status NOT IN ('draft','failed')
    AND COALESCE(audience_filter->>'type', '') <> 'transactional';
  IF v_sends_last_day >= 3 THEN RAISE EXCEPTION 'Rate limit: max 3 campaigns per day'; END IF;

  SELECT * INTO v_tmpl FROM public.campaign_templates WHERE id = p_template_id;
  IF v_tmpl IS NULL THEN RAISE EXCEPTION 'Template not found'; END IF;

  v_roles := ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_audience_filter->'roles', '[]'::jsonb)));
  v_desigs := ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_audience_filter->'designations', '[]'::jsonb)));
  v_chapters := ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_audience_filter->'chapters', '[]'::jsonb)));
  v_all := COALESCE((p_audience_filter->>'all')::boolean, false);
  v_include_inactive := COALESCE((p_audience_filter->>'include_inactive')::boolean, false);

  INSERT INTO public.campaign_sends (id, template_id, sent_by, audience_filter, status, scheduled_at)
  VALUES (gen_random_uuid(), p_template_id, v_caller_id, p_audience_filter,
          CASE WHEN p_scheduled_at IS NOT NULL THEN 'scheduled' ELSE 'pending_delivery' END, p_scheduled_at)
  RETURNING id INTO v_send_id;

  FOR v_member IN
    SELECT m.id, 'pt-BR' AS lang
    FROM public.members m
    WHERE m.email IS NOT NULL
      AND m.email !~* c_reserved_domain
      -- dimensão 1: atividade. include_inactive AMPLIA, nunca substitui a dimensão 2.
      AND (
        (m.is_active = true AND m.current_cycle_active = true)
        OR (v_include_inactive AND (m.is_active = false OR m.current_cycle_active = false))
      )
      -- dimensão 2: segmento. Sem `all` e sem lista alguma, ninguém é selecionado (decisão (a)).
      AND (
        v_all
        -- #1358: pela chave de exibição, para que a diretoria do capítulo e o ponto focal sejam públicos distintos.
        OR (array_length(v_roles, 1) > 0 AND public.role_label_key(m.operational_role, m.designations) = ANY(v_roles))
        OR (array_length(v_desigs, 1) > 0 AND m.designations && v_desigs)
        OR (array_length(v_chapters, 1) > 0 AND m.chapter = ANY(v_chapters))
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.campaign_recipients cr2
        JOIN public.campaign_sends cs2 ON cs2.id = cr2.send_id
        WHERE cr2.member_id = m.id AND cr2.unsubscribed = true
      )
      -- #2130: descadastro vale por endereço, inclusive o feito por um link enviado a outro cadastro.
      AND NOT public._campaign_email_unsubscribed(m.email)
  LOOP
    INSERT INTO public.campaign_recipients (send_id, member_id, language)
    VALUES (v_send_id, v_member.id, v_member.lang);
    v_count := v_count + 1;
  END LOOP;

  FOR v_ext IN SELECT * FROM jsonb_array_elements(p_external_contacts)
  LOOP
    v_ext_email := v_ext.value->>'email';
    IF v_ext_email IS NULL OR v_ext_email ~* c_reserved_domain THEN
      v_skipped_reserved := v_skipped_reserved + 1;
      CONTINUE;
    END IF;
    IF public._campaign_email_unsubscribed(v_ext_email) THEN
      v_skipped_unsubscribed := v_skipped_unsubscribed + 1;
      CONTINUE;
    END IF;
    INSERT INTO public.campaign_recipients (send_id, external_email, external_name, language)
    VALUES (v_send_id, v_ext_email, v_ext.value->>'name', public.normalize_platform_language(COALESCE(v_ext.value->>'language', 'en-US')));
    v_ext_count := v_ext_count + 1;
  END LOOP;

  UPDATE public.campaign_sends SET recipient_count = v_count + v_ext_count WHERE id = v_send_id;

  RETURN jsonb_build_object(
    'send_id', v_send_id, 'member_recipients', v_count, 'external_recipients', v_ext_count,
    'total_recipients', v_count + v_ext_count,
    'skipped_reserved_domain', v_skipped_reserved,
    'skipped_unsubscribed', v_skipped_unsubscribed,
    'status', CASE WHEN p_scheduled_at IS NOT NULL THEN 'scheduled' ELSE 'pending_delivery' END
  );
END;
$function$;

-- Saved templates: the leadership one keeps reaching both groups; `beta-liaisons` now reaches focal points only.
UPDATE public.campaign_templates
   SET target_audience = jsonb_set(target_audience, '{roles}', (target_audience->'roles') || '["chapter_board"]'::jsonb),
       updated_at = now()
 WHERE slug = 'leadership-platform-access-cbgpl'
   AND target_audience->'roles' ? 'chapter_liaison'
   AND NOT target_audience->'roles' ? 'chapter_board';
