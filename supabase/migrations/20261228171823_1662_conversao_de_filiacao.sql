-- #1662 (GP, 28/12/2026): medir quem entra no processo sem filiação e se filia ao longo dele.
--
-- O VEP só informa o vencimento, e cada importação substitui a leitura anterior em selection_applications. Sem guardar a
-- mudança, a conversão não é recuperável. Esta tabela guarda, por candidatura, só as MUDANÇAS de situação: a primeira
-- leitura e cada virada. Sem nome, e-mail nem capítulo.
--
-- A linha de base é a situação das candidaturas já lidas, com a data daquela leitura. O passado anterior a ela não é
-- inferido. A classificação é a do diagnóstico de entrada (classify_entry_chapter), a mesma do portão do termo.
--
-- LGPD: a exclusão da candidatura leva as linhas (CASCADE). Na anonimização elas ficam, como o histórico de status: só
-- resta uma candidatura já sem identidade. O próprio apagamento zera pmi_memberships e não pode virar "deixou de ser
-- filiado": por isso o gatilho ignora candidatura anonimizada.
--
-- ROLLBACK: DROP TRIGGER trg_observa_filiacao_da_candidatura; DROP das 2 funções; DROP TABLE.

CREATE TABLE public.selection_affiliation_observations (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  application_id uuid NOT NULL REFERENCES public.selection_applications(id) ON DELETE CASCADE,
  affiliated     boolean NOT NULL,
  observed_at    timestamptz NOT NULL,
  recorded_at    timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.selection_affiliation_observations IS
  '#1662: situação de filiação a capítulo participante por candidatura, uma linha na primeira leitura do VEP e uma a cada mudança. observed_at é a hora da leitura do VEP. Lida só por get_affiliation_conversion.';

CREATE INDEX selection_affiliation_observations_app_idx
  ON public.selection_affiliation_observations (application_id, id DESC);

ALTER TABLE public.selection_affiliation_observations ENABLE ROW LEVEL SECURITY;
CREATE POLICY selection_affiliation_observations_deny_all ON public.selection_affiliation_observations
  FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
REVOKE ALL ON TABLE public.selection_affiliation_observations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.selection_affiliation_observations TO service_role;

CREATE OR REPLACE FUNCTION public._trg_observa_filiacao_da_candidatura()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_bucket text;
  v_agora boolean;
  v_antes boolean;
BEGIN
  IF NEW.anonymized_at IS NOT NULL OR NEW.pmi_data_fetched_at IS NULL THEN
    RETURN NULL;
  END IF;

  v_bucket := public.classify_entry_chapter(NEW.pmi_memberships, NEW.community_profile_private, NEW.pmi_data_fetched_at) ->> 'bucket';
  -- perfil privado não diz nada sobre a filiação: não é leitura
  IF v_bucket NOT IN ('resolved', 'ambiguous', 'not_affiliated') THEN
    RETURN NULL;
  END IF;
  v_agora := v_bucket <> 'not_affiliated';

  SELECT o.affiliated INTO v_antes
    FROM public.selection_affiliation_observations o
   WHERE o.application_id = NEW.id
   ORDER BY o.id DESC
   LIMIT 1;

  IF v_antes IS DISTINCT FROM v_agora THEN
    INSERT INTO public.selection_affiliation_observations (application_id, affiliated, observed_at)
    VALUES (NEW.id, v_agora, NEW.pmi_data_fetched_at);
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- a medição nunca pode derrubar a importação do VEP
  RAISE WARNING '#1662: situação de filiação não registrada para a candidatura %: %', NEW.id, SQLERRM;
  RETURN NULL;
END;
$function$;

CREATE TRIGGER trg_observa_filiacao_da_candidatura
  AFTER INSERT OR UPDATE OF pmi_memberships, pmi_data_fetched_at, community_profile_private
  ON public.selection_applications
  FOR EACH ROW EXECUTE FUNCTION public._trg_observa_filiacao_da_candidatura();

-- linha de base: a leitura vigente de cada candidatura
INSERT INTO public.selection_affiliation_observations (application_id, affiliated, observed_at)
SELECT s.id, s.bucket <> 'not_affiliated', s.pmi_data_fetched_at
  FROM (SELECT a.id, a.pmi_data_fetched_at,
               public.classify_entry_chapter(a.pmi_memberships, a.community_profile_private, a.pmi_data_fetched_at) ->> 'bucket' AS bucket
          FROM public.selection_applications a
         WHERE a.pmi_data_fetched_at IS NOT NULL AND a.anonymized_at IS NULL) s
 WHERE s.bucket IN ('resolved', 'ambiguous', 'not_affiliated');

-- Conta PESSOAS, não candidaturas: quem se candidata a duas vagas é uma pessoa só. Entrou sem filiação quem tem a
-- PRIMEIRA leitura sem filiação; filiou-se quem, depois dela, aparece filiado. Renovação de quem entrou filiado fica fora.
CREATE OR REPLACE FUNCTION public.get_affiliation_conversion()
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  IF NOT (public.can_read_internal_analytics()
          OR public.can_by_member((SELECT m.id FROM public.members m WHERE m.auth_id = auth.uid()), 'view_aggregate_analytics')) THEN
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

REVOKE ALL ON FUNCTION public._trg_observa_filiacao_da_candidatura() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_affiliation_conversion() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_affiliation_conversion() TO authenticated, service_role;
