-- #1356: editar os links da iniciativa atualiza também a tribo.
--
-- WhatsApp, Drive e link de reunião moram em dois lugares: initiatives.metadata (o que o formulário grava) e
-- public.tribes (o que a página da tribo, o painel e os eventos leem). A edição gravava só o primeiro.
--  (1) dados: o link de reunião das tribos 4, 6 e 14 passa a ser, nos dois lugares, o da regra recorrente ativa. O valor
--      anterior fica em admin_audit_log (action 'tribe.meeting_link_aligned').
--  (2) função: manage_initiative_metadata espelha whatsapp_url, drive_url e meeting_link para public.tribes, só as chaves
--      enviadas. O link de reunião passa a exigir http(s), porque agora chega às telas da tribo.
-- ROLLBACK: recriar a função com o corpo de 20260805000260 (md5 do corpo d2970ada8f0faa906f170ec95a4e3a6f) e devolver os
-- links a partir de changes->'antes' da auditoria.

WITH alvo AS (
  SELECT t.id AS tribe_id, i.id AS initiative_id, r.meeting_link AS link,
         t.meeting_link AS antes_tribo, i.metadata->>'meeting_link' AS antes_iniciativa
  FROM public.tribes t
  JOIN public.initiatives i ON i.legacy_tribe_id = t.id AND i.status = 'active'
  JOIN public.recurring_meeting_rules r ON r.initiative_id = i.id AND r.status = 'active'
  WHERE t.id IN (4, 6, 14) AND r.meeting_link ~* '^https?://'
), tribo AS (
  UPDATE public.tribes t SET meeting_link = a.link, updated_at = now()
  FROM alvo a WHERE t.id = a.tribe_id AND t.meeting_link IS DISTINCT FROM a.link
), iniciativa AS (
  UPDATE public.initiatives i
  SET metadata = COALESCE(i.metadata, '{}'::jsonb) || jsonb_build_object('meeting_link', a.link), updated_at = now()
  FROM alvo a WHERE i.id = a.initiative_id AND i.metadata->>'meeting_link' IS DISTINCT FROM a.link
)
INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
SELECT NULL, 'tribe.meeting_link_aligned', 'initiative', a.initiative_id,
       jsonb_build_object('tribe_id', a.tribe_id, 'depois', a.link,
         'antes', jsonb_build_object('tribes', a.antes_tribo, 'initiatives', a.antes_iniciativa)),
       jsonb_build_object('source', 'migration #1356')
FROM alvo a;

CREATE OR REPLACE FUNCTION public.manage_initiative_metadata(p_initiative_id uuid, p_metadata jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_member_id uuid;
  v_caller_person_id uuid;
  -- whitelist of editable config keys (issue #211 scope). Structural fields (status, name, kind,
  -- start_date/end_date, leader_member_id, ...) are intentionally NOT editable here.
  v_allowed text[] := ARRAY[
    'whatsapp_url','whatsapp_note','drive_url',
    'youtube_channel_nucleo','youtube_channel_event',
    'meeting_day','meeting_time_start','meeting_time_end','timezone',
    'cadence_hint','meeting_schedule','meeting_link','venue'
  ];
  v_filtered jsonb;
  v_bad text;
  v_tribe_id integer;
BEGIN
  SELECT id INTO v_caller_member_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_member_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Not authenticated');
  END IF;
  SELECT id INTO v_caller_person_id FROM public.persons WHERE legacy_member_id = v_caller_member_id;

  IF NOT public.can(v_caller_person_id, 'manage_initiative', 'initiative', p_initiative_id) THEN
    RETURN jsonb_build_object('error', 'Unauthorized: manage_initiative required for this initiative');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.initiatives WHERE id = p_initiative_id) THEN
    RETURN jsonb_build_object('error', 'Initiative not found');
  END IF;

  -- keep only whitelisted keys
  SELECT jsonb_object_agg(key, value) INTO v_filtered
  FROM jsonb_each(COALESCE(p_metadata, '{}'::jsonb))
  WHERE key = ANY(v_allowed);

  IF v_filtered IS NULL THEN
    RETURN jsonb_build_object('error', 'No editable metadata keys provided', 'allowed_keys', to_jsonb(v_allowed));
  END IF;

  -- basic URL shape validation for *_url keys (empty clears the field; otherwise must be http/https)
  SELECT key INTO v_bad
  FROM jsonb_each_text(v_filtered)
  WHERE (key LIKE '%\_url' ESCAPE '\' OR key = 'meeting_link')
    AND value IS NOT NULL AND value <> ''
    AND value !~* '^https?://'
  LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RETURN jsonb_build_object('error', format('Invalid URL for %s (must start with http:// or https://)', v_bad));
  END IF;

  UPDATE public.initiatives
  SET metadata = COALESCE(metadata, '{}'::jsonb) || v_filtered,
      updated_at = now()
  WHERE id = p_initiative_id
  RETURNING legacy_tribe_id INTO v_tribe_id;

  -- #1356: a página da tribo, o painel e a herança do link nos eventos leem public.tribes. Só a chave enviada
  -- é espelhada; vazio limpa os dois lados.
  IF v_tribe_id IS NOT NULL AND v_filtered ?| ARRAY['whatsapp_url','drive_url','meeting_link'] THEN
    UPDATE public.tribes
    SET whatsapp_url = CASE WHEN v_filtered ? 'whatsapp_url' THEN NULLIF(btrim(v_filtered->>'whatsapp_url'), '') ELSE whatsapp_url END,
        drive_url    = CASE WHEN v_filtered ? 'drive_url'    THEN NULLIF(btrim(v_filtered->>'drive_url'), '')    ELSE drive_url END,
        meeting_link = CASE WHEN v_filtered ? 'meeting_link' THEN NULLIF(btrim(v_filtered->>'meeting_link'), '') ELSE meeting_link END,
        updated_at = now(),
        updated_by = v_caller_member_id
    WHERE id = v_tribe_id;
  END IF;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (v_caller_member_id, 'initiative.metadata_updated', 'initiative', p_initiative_id,
          jsonb_build_object('updated', v_filtered),
          jsonb_build_object('keys', ARRAY(SELECT jsonb_object_keys(v_filtered))));

  RETURN jsonb_build_object(
    'ok', true,
    'initiative_id', p_initiative_id,
    'updated_keys', ARRAY(SELECT jsonb_object_keys(v_filtered))
  );
END;
$function$;
