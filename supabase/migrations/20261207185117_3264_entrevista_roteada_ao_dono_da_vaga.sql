-- ============================================================================
-- #3264 — vaga com dono declarado roteia a entrevista SÓ para o dono
-- ============================================================================
--
-- O defeito: `resolve_interview_booking_url` escolhe o entrevistador pelo rodízio do comitê do
-- CICLO INTEIRO. Uma vaga de iniciativa com dono próprio (um grupo de estudos, conduzido pelo seu
-- gestor) entrava no mesmo rodízio, e o candidato recebia a agenda de quem não conduz a vaga.
-- Medido em 07/12/2026: numa vaga de grupo de estudos, 2 de 3 despachos foram para outra agenda,
-- e 1 entrevista chegou a ser agendada.
--
-- A correção é DADO, não inferência: a vaga declara quem entrevista. Não se deriva o dono do
-- engajamento `leader` da iniciativa, porque isso mudaria em silêncio o roteamento de outras vagas
-- ligadas a iniciativa (linha em piloto, comitê com três líderes), e essas são decisões à parte.
--
--   vaga com dono e dono com agenda   -> 'opportunity_owner', o dono
--   vaga com dono e dono SEM agenda   -> NULL: o despacho falha com NO_BOOKING_URL, em voz alta.
--                                        NUNCA cai no rodízio, que é exatamente o defeito.
--   vaga sem dono                     -> o caminho de antes, intacto
--
-- O dono não passa pelo bloqueio de janela (`selection_interviewer_blackouts`): ele é a única
-- pessoa que pode entrevistar para a vaga, então bloqueá-lo significaria mandar o candidato a
-- outra agenda. Quem quer pausar a vaga fecha a agenda ou tira o dono.

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. O dado: quem entrevista para esta vaga
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE public.vep_opportunities
  ADD COLUMN IF NOT EXISTS interview_owner_member_id uuid
    REFERENCES public.members(id) ON DELETE RESTRICT;

COMMENT ON COLUMN public.vep_opportunities.interview_owner_member_id IS
  'Quem entrevista os candidatos desta vaga (#3264). Preenchido: o roteamento vai só para esta '
  'pessoa, fora do rodízio do comitê do ciclo, e sem agenda dela o despacho falha em vez de cair '
  'no rodízio. Nulo: rodízio do comitê do ciclo, como antes.';

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. O vocabulário do log de despacho ganha o caminho novo
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE public.selection_dispatch_url_log
  DROP CONSTRAINT IF EXISTS selection_dispatch_url_log_resolution_path_check;

ALTER TABLE public.selection_dispatch_url_log
  ADD CONSTRAINT selection_dispatch_url_log_resolution_path_check
  CHECK (resolution_path IN ('committee_override', 'member_global', 'cycle_fallback', 'opportunity_owner'));

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. O resolvedor: o dono vem ANTES do rodízio
-- ─────────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.resolve_interview_booking_url(p_application_id uuid)
 RETURNS TABLE(url text, resolution_path text, evaluator_id uuid)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_app record;
  v_cycle record;
  v_url text;
  v_path text;
  v_evaluator uuid;
  v_owner uuid;
  v_hoje date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
BEGIN
  SELECT * INTO v_app FROM public.selection_applications WHERE id = p_application_id;
  IF v_app IS NULL THEN
    RAISE EXCEPTION 'Application not found';
  END IF;

  SELECT * INTO v_cycle FROM public.selection_cycles WHERE id = v_app.cycle_id;

  -- #3264: a vaga que declara o dono roteia só para ele, em qualquer trilha.
  SELECT vo.interview_owner_member_id INTO v_owner
  FROM public.vep_opportunities vo
  WHERE vo.opportunity_id = v_app.vep_opportunity_id
    AND vo.organization_id = v_app.organization_id
  LIMIT 1;

  IF v_owner IS NOT NULL THEN
    SELECT COALESCE(sc.interview_booking_url, m.interview_booking_url)
    INTO v_url
    FROM public.members m
    LEFT JOIN public.selection_committee sc
      ON sc.member_id = m.id AND sc.cycle_id = v_cycle.id
    WHERE m.id = v_owner
    LIMIT 1;

    IF v_url IS NULL OR length(trim(v_url)) = 0 THEN
      RETURN QUERY SELECT NULL::text, NULL::text, NULL::uuid;
      RETURN;
    END IF;

    RETURN QUERY SELECT v_url, 'opportunity_owner'::text, v_owner;
    RETURN;
  END IF;

  IF v_app.role_applied = 'researcher' THEN
    -- LRD: avaliador com o despacho mais antigo primeiro (NULLS FIRST = nunca usado fura a fila).
    -- Desempate por member_id para ordem estável.
    SELECT
      sc.member_id,
      COALESCE(sc.interview_booking_url, m.interview_booking_url),
      CASE
        WHEN sc.interview_booking_url IS NOT NULL THEN 'committee_override'
        ELSE 'member_global'
      END
    INTO v_evaluator, v_url, v_path
    FROM public.selection_committee sc
    JOIN public.members m ON m.id = sc.member_id
    LEFT JOIN LATERAL (
      SELECT MAX(l.dispatched_at) AS last_dispatched
      FROM public.selection_dispatch_url_log l
      WHERE l.cycle_id = v_cycle.id
        AND l.track = 'researcher'
        AND l.resolved_evaluator_id = sc.member_id
    ) lrd ON true
    WHERE sc.cycle_id = v_cycle.id
      AND sc.role IN ('evaluator', 'lead')
      AND sc.can_interview = true
      AND COALESCE(sc.interview_booking_url, m.interview_booking_url) IS NOT NULL
      -- #1590 onda B: elegibilidade de roteamento, dimensão separada da capacidade acima.
      AND NOT EXISTS (
        SELECT 1
        FROM public.selection_interviewer_blackouts b
        WHERE b.cycle_id = v_cycle.id
          AND b.member_id = sc.member_id
          AND v_hoje >= b.starts_on
          AND (b.ends_on IS NULL OR v_hoje <= b.ends_on)
      )
    ORDER BY lrd.last_dispatched NULLS FIRST, sc.member_id
    LIMIT 1;
  END IF;

  -- Fallback único: leader, role desconhecido, ou researcher sem avaliador resolvível.
  IF v_url IS NULL OR length(trim(v_url)) = 0 THEN
    v_url := v_cycle.interview_booking_url;
    v_path := 'cycle_fallback';
    v_evaluator := NULL;
  END IF;

  -- Sem URL em lugar nenhum devolve NULL, não exceção: quem despacha decide se isso é erro
  -- (notify levanta P0020) ou estado de erro de tela (a página do token).
  IF v_url IS NULL OR length(trim(v_url)) = 0 THEN
    v_url := NULL;
    v_path := NULL;
    v_evaluator := NULL;
  END IF;

  RETURN QUERY SELECT v_url, v_path, v_evaluator;
END;
$function$;

COMMENT ON FUNCTION public.resolve_interview_booking_url(uuid) IS
  'Roteamento de entrevista. Primeiro o dono declarado da vaga (#3264, '
  '`vep_opportunities.interview_owner_member_id`): só ele, e sem agenda dele devolve NULL em vez '
  'de cair no rodízio. Sem dono, o rodízio LRD do comitê do ciclo, que lê TRÊS eixos separados '
  '(#1590 onda B): papel no comitê mais `can_interview`, URL de agendamento e '
  '`selection_interviewer_blackouts`, com a data LOCAL de São Paulo (#1727).';
