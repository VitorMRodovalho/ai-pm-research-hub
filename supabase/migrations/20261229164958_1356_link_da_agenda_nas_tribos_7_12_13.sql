-- #1356: o link de reunião das tribos 7, 12 e 13 passa a ser, na tribo e na iniciativa, o da regra recorrente ativa.
--
-- Na 7 a agenda trocou de link e os dois cadastros ficaram com o anterior; na 12 e na 13 os cadastros estavam vazios.
-- ROLLBACK: devolver os links a partir de changes->'antes' em admin_audit_log (action 'tribe.meeting_link_aligned').

WITH alvo AS (
  SELECT t.id AS tribe_id, i.id AS initiative_id, r.meeting_link AS link,
         t.meeting_link AS antes_tribo, i.metadata->>'meeting_link' AS antes_iniciativa
  FROM public.tribes t
  JOIN public.initiatives i ON i.legacy_tribe_id = t.id AND i.status = 'active'
  JOIN public.recurring_meeting_rules r ON r.initiative_id = i.id AND r.status = 'active'
  WHERE t.id IN (7, 12, 13) AND r.meeting_link ~* '^https?://'
), tribo AS (
  UPDATE public.tribes t SET meeting_link = a.link, updated_at = now()
  FROM alvo a WHERE t.id = a.tribe_id
), iniciativa AS (
  UPDATE public.initiatives i
  SET metadata = COALESCE(i.metadata, '{}'::jsonb) || jsonb_build_object('meeting_link', a.link), updated_at = now()
  FROM alvo a WHERE i.id = a.initiative_id
)
INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
SELECT NULL, 'tribe.meeting_link_aligned', 'initiative', a.initiative_id,
       jsonb_build_object('tribe_id', a.tribe_id, 'depois', a.link,
         'antes', jsonb_build_object('tribes', a.antes_tribo, 'initiatives', a.antes_iniciativa)),
       jsonb_build_object('source', 'migration #1356')
FROM alvo a;
