-- #1662: get_affiliation_conversion nasceu com a permissão view_aggregate_analytics, que é a do auditor institucional
-- externo e só alcança a lista revisada da ADR-0111. Ampliar essa lista não foi decidido: a leitura fica com quem tem
-- view_internal_analytics. O cálculo não muda.

CREATE OR REPLACE FUNCTION public.get_affiliation_conversion()
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  IF public.can_read_internal_analytics() IS NOT TRUE THEN
    RAISE EXCEPTION 'Internal analytics access required' USING ERRCODE = '42501';
  END IF;

  WITH leituras AS (
    SELECT COALESCE(NULLIF(btrim(a.pmi_id), ''), lower(a.email)) AS pessoa, o.affiliated, o.observed_at
      FROM public.selection_affiliation_observations o
      JOIN public.selection_applications a ON a.id = o.application_id
  ), pessoas AS (
    SELECT l.pessoa,
           min(l.observed_at) FILTER (WHERE NOT l.affiliated) AS sem_em,
           min(l.observed_at) FILTER (WHERE l.affiliated) AS com_em
      FROM leituras l
     GROUP BY l.pessoa
  )
  SELECT jsonb_build_object(
    'measuring_since', (SELECT (min(o.recorded_at) AT TIME ZONE 'America/Sao_Paulo')::date FROM public.selection_affiliation_observations o),
    'last_reading', (SELECT (max(a.pmi_data_fetched_at) AT TIME ZONE 'America/Sao_Paulo')::date FROM public.selection_applications a),
    'entered_unaffiliated', count(*) FILTER (WHERE p.sem_em IS NOT NULL AND (p.com_em IS NULL OR p.com_em > p.sem_em)),
    'became_affiliated', count(*) FILTER (WHERE p.com_em > p.sem_em)
  ) INTO v_result
  FROM pessoas p;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_affiliation_conversion() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_affiliation_conversion() TO authenticated, service_role;
