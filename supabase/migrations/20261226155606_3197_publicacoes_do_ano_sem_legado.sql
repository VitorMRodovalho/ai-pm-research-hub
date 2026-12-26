-- #3197: a home contava como resultado do ano a carga de artefatos legados e registros sem data nenhuma.
-- Publicadas = o que a biblioteca pública lista no ano. Apresentadas = pela data da apresentação. Em avaliação = pela
-- data de submissão. Artefato legado fica fora, e a data de cadastro (created_at) nunca decide o ano.
-- Rollback: reaplicar supabase/migrations/20261120001056_get_public_publication_outcomes_fuso_created_at.sql.
CREATE OR REPLACE FUNCTION public.get_public_publication_outcomes()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH y AS (SELECT extract(year FROM (now() AT TIME ZONE 'America/Sao_Paulo'))::int AS yr),
  base AS (
    SELECT ps.status::text AS status, ps.target_type::text AS target_type
    FROM public.publication_submissions ps, y
    WHERE extract(year FROM CASE WHEN ps.status = 'presented' THEN ps.presentation_date ELSE ps.submission_date END)::int = y.yr
      AND coalesce(ps.target_name, '') NOT ILIKE 'Legacy artifact%'
      AND NOT EXISTS (SELECT 1 FROM public.initiatives i WHERE i.id = ps.initiative_id AND i.visibility = 'confidential')
  ),
  biblioteca AS (
    SELECT count(*) AS n
    FROM public.public_publications pp, y
    WHERE pp.is_published = true AND extract(year FROM pp.publication_date)::int = y.yr
      AND NOT EXISTS (SELECT 1 FROM public.initiatives i WHERE i.id = pp.initiative_id AND i.visibility = 'confidential')
      AND public.rls_can_see_item(pp.board_item_id)
  )
  SELECT jsonb_build_object(
    'year', (SELECT yr FROM y),
    'published', (SELECT n FROM biblioteca),
    'presented', count(*) FILTER (WHERE status = 'presented'),
    'presented_chapter_event', count(*) FILTER (WHERE status = 'presented' AND target_type = 'pmi_chapter_event'),
    'presented_congress', count(*) FILTER (WHERE status = 'presented' AND target_type IS DISTINCT FROM 'pmi_chapter_event'),
    'under_evaluation', count(*) FILTER (WHERE status IN ('submitted', 'under_review'))
  )
  FROM base;
$function$;

REVOKE ALL ON FUNCTION public.get_public_publication_outcomes() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_publication_outcomes() TO anon, authenticated, service_role;

-- As duas apresentações do XIV SINGEP (21 a 23/10/2026) estavam sem data. Entra o primeiro dia do evento, a mesma data
-- que a biblioteca pública já mostra para os dois artigos.
UPDATE public.publication_submissions
   SET presentation_date = '2026-10-21', updated_at = now()
 WHERE id IN ('b0a0525a-05c5-4754-ae7c-53b2fa60d264', 'fac5953d-a809-41e6-9f0f-2968fbf7dd5f')
   AND status = 'presented' AND presentation_date IS NULL;
