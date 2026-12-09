-- Jornadas fatia E1: um leitor de "concluída".
-- Seis leitores calculavam "concluída" cada um do seu jeito: por linha da candidatura, sem olhar o papel; 'skipped'
-- contando ou não; linha ausente bloqueando ou não. O helper _onboarding_member_steps passa a ser a régua única, e
-- get_my_onboarding, get_onboarding_dashboard, get_application_onboarding_pct, update_pmi_onboarding_step (all_done)
-- e get_onboarding_blocked_cohort derivam dele. Nenhuma linha é escrita. get_onboarding_status fica de fora: o portão
-- dela ainda é o V3, e recapturá-la pede antes a decisão de levar o portão ao can() ou de aposentá-la.
-- O seed por JSON do ciclo em approve_selection_application sai na E2, em migration própria.
-- Cada corpo parte da captura cujo md5 bate com o vivo em 09/12.

CREATE OR REPLACE FUNCTION public._onboarding_member_steps(p_member_id uuid)
 RETURNS TABLE(step_key text, status text)
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- Jornadas fatia E: a única régua de "concluída". Devolve as etapas que contam para o membro, cada uma com o
  -- status dela ('pending' quando não há linha). Uma etapa conta quando é obrigatória e se aplica ao papel da
  -- jornada (#3152). A exceção é o volunteer_term de quem não tem vínculo ativo que exija termo e nunca teve a
  -- linha: ele não tem termo a assinar, e é a mesma regra que impede o seed (approve_selection_application e
  -- get_my_onboarding). Quem já tem a linha do termo continua contando com ela, feita ou não.
  -- Feita = 'completed' ou 'skipped'. Os leitores derivam daqui total, feitas e concluída.
  WITH r AS (
    SELECT public._onboarding_journey_role(m.id) AS journey_role,
           EXISTS (SELECT 1 FROM public.engagements e
                   JOIN public.engagement_kinds ek ON ek.slug = e.kind
                   WHERE e.person_id = m.person_id
                     AND e.status = 'active'
                     AND ek.requires_agreement = true) AS has_agreement
    FROM public.members m
    WHERE m.id = p_member_id
  )
  SELECT s.id, COALESCE(op.status, 'pending')
  FROM r
  JOIN public.onboarding_steps s
    ON s.is_required AND public.onboarding_step_applies(s.applies_to_role, r.journey_role)
  LEFT JOIN public.onboarding_progress op ON op.member_id = p_member_id AND op.step_key = s.id
  WHERE NOT (s.id = 'volunteer_term' AND NOT r.has_agreement AND op.step_key IS NULL);
$function$;

REVOKE ALL ON FUNCTION public._onboarding_member_steps(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._onboarding_member_steps(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.get_my_onboarding()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_member_id uuid;
  v_member_role text;
  v_has_req_agreement_engagement boolean;
  v_result jsonb;
BEGIN
  SELECT id INTO v_member_id
  FROM members WHERE auth_id = auth.uid();
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'Not authenticated'); END IF;
  -- #3152: o papel da jornada, não o cache de autoridade
  v_member_role := public._onboarding_journey_role(v_member_id);

  -- #322 close-review: mirror the approve_selection_application forward guard here.
  SELECT EXISTS (
    SELECT 1 FROM public.engagements e
    JOIN public.members m ON m.id = v_member_id
    JOIN public.engagement_kinds ek ON ek.slug = e.kind
    WHERE e.person_id = m.person_id
      AND e.status = 'active'
      AND ek.requires_agreement = true
  ) INTO v_has_req_agreement_engagement;

  -- Auto-generate progress rows (guarded: volunteer_term only with an active
  -- requires_agreement engagement; #1103: only steps that apply to this member's role)
  INSERT INTO onboarding_progress (member_id, step_key, status)
  SELECT v_member_id, s.id, 'pending'
  FROM onboarding_steps s
  WHERE NOT EXISTS (SELECT 1 FROM onboarding_progress op WHERE op.member_id = v_member_id AND op.step_key = s.id)
    AND NOT (s.id = 'volunteer_term' AND NOT v_has_req_agreement_engagement)
    AND public.onboarding_step_applies(s.applies_to_role, v_member_role);

  -- Jornadas fatia E: total, feitas, concluída e a lista vêm de _onboarding_member_steps, a régua única.
  SELECT jsonb_build_object(
    'member_id', v_member_id,
    'total_steps', (SELECT count(*) FROM public._onboarding_member_steps(v_member_id)),
    'completed_steps', (SELECT count(*) FROM public._onboarding_member_steps(v_member_id) h
      WHERE h.status IN ('completed', 'skipped')),
    'all_complete', (NOT EXISTS (SELECT 1 FROM public._onboarding_member_steps(v_member_id) h
      WHERE h.status NOT IN ('completed', 'skipped'))),
    'steps', (SELECT jsonb_agg(row_to_json(t) ORDER BY t.step_order) FROM (
      SELECT s.id AS step_id, s.step_order, s.label_pt, s.label_en, s.label_es,
        s.description_pt, s.description_en, s.description_es, s.icon, s.is_required, s.closed_by,
        COALESCE(op.status, 'pending') AS status, op.completed_at, op.metadata
      FROM onboarding_steps s
      LEFT JOIN onboarding_progress op ON op.step_key = s.id AND op.member_id = v_member_id
      WHERE s.id IN (SELECT h.step_key FROM public._onboarding_member_steps(v_member_id) h)
      ORDER BY s.step_order
    ) t)
  ) INTO v_result;
  RETURN v_result;
END; $function$;

CREATE OR REPLACE FUNCTION public.get_onboarding_dashboard()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE v_caller_id uuid; v_result jsonb;
BEGIN
  SELECT id INTO v_caller_id FROM members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL OR NOT public.can_by_member(v_caller_id, 'manage_platform'::text) THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  -- Jornadas fatia E: cada membro é medido uma vez pela régua única (_onboarding_member_steps), a mesma que o
  -- membro vê no /workspace. 'skipped' conta como feita, e quem não tem etapa no papel não tem pendência.
  WITH pm AS (
    SELECT m.id, m.name, m.photo_url, m.chapter, m.tribe_id,
      (SELECT count(*) FROM public._onboarding_member_steps(m.id) h) AS total_steps,
      (SELECT count(*) FROM public._onboarding_member_steps(m.id) h WHERE h.status IN ('completed', 'skipped')) AS completed_count,
      (SELECT max(op.updated_at) FROM onboarding_progress op WHERE op.member_id = m.id) AS last_activity
    FROM members m
    WHERE m.is_active AND m.current_cycle_active
  )
  SELECT jsonb_build_object(
    'summary', jsonb_build_object(
      'total_members', (SELECT count(*) FROM pm),
      'fully_onboarded', (SELECT count(*) FROM pm WHERE pm.completed_count = pm.total_steps),
      'not_started', (SELECT count(*) FROM pm WHERE pm.total_steps > 0 AND pm.completed_count = 0)
    ),
    'members', (SELECT jsonb_agg(row_to_json(t) ORDER BY t.completed_count ASC, t.name) FROM (
      SELECT pm.id, pm.name, pm.photo_url, pm.chapter, pm.tribe_id, pm.completed_count, pm.total_steps, pm.last_activity
      FROM pm
    ) t)
  ) INTO v_result;
  RETURN v_result;
END; $function$;

CREATE OR REPLACE FUNCTION public.get_application_onboarding_pct(p_application_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_id uuid;
  v_result integer;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  -- #1838: manage_platform e administracao da plataforma, e esta RPC devolve UM INTEIRO de
  -- progresso de onboarding de uma candidatura. A exigencia era desproporcional ao que ela
  -- entrega. E LEITURA, entao qualquer papel do comite do ciclo DESTA candidatura passa, com
  -- view_pii. O EXISTS falha fechado se a candidatura nao existir.
  IF v_caller_id IS NULL OR NOT (
       public.can_by_member(v_caller_id, 'manage_platform')
    OR (EXISTS (SELECT 1 FROM public.selection_applications sa
                 WHERE sa.id = p_application_id
                   AND public.is_selection_committee_member(v_caller_id, sa.cycle_id))
        AND public.can_by_member(v_caller_id, 'view_pii'))
  ) THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_platform, or selection committee membership with view_pii';
  END IF;

  -- #1997: antes havia aqui `AND metadata->>'phase' = 'pre_onboarding'`. Nenhuma das 899 linhas
  -- de onboarding_progress carrega a chave `phase` (quem a escreveria, seed_pre_onboarding_steps,
  -- nao tem chamador), entao o filtro devolvia -1 para as 71 candidaturas com jornada e a coluna
  -- "Onboarding" do /admin/selection ficava "--" para todas. A porcentagem passa a medir a
  -- jornada que a candidatura REALMENTE tem. 'skipped' conta como resolvido, igual ao
  -- update_pmi_onboarding_step, senao um passo dispensado derruba a barra para sempre.
  -- Jornadas fatia E: a candidatura sem jornada continua -1; com jornada, a barra é a régua única do membro dela
  -- (_onboarding_member_steps), a mesma do /workspace. Sem etapa no papel, nada pendente: 100.
  SELECT CASE
    WHEN v.member_id IS NULL THEN -1
    WHEN count(h.step_key) = 0 THEN 100
    ELSE round(100.0 * count(*) FILTER (WHERE h.status IN ('completed', 'skipped')) / count(h.step_key))::int
  END INTO v_result
  FROM (SELECT (SELECT op.member_id FROM public.onboarding_progress op
                 WHERE op.application_id = p_application_id LIMIT 1) AS member_id) v
  LEFT JOIN LATERAL public._onboarding_member_steps(v.member_id) h ON true
  GROUP BY v.member_id;

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.update_pmi_onboarding_step(p_token text, p_step_key text, p_status text DEFAULT 'completed'::text, p_evidence_url text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_token_row onboarding_tokens%ROWTYPE;
  v_application_id uuid;
  v_step record;
  v_total int;
  v_completed int;
  v_all_done boolean;
BEGIN
  -- 1. Validate token + scope
  SELECT * INTO v_token_row
  FROM onboarding_tokens
  WHERE token = p_token
    AND expires_at > now()
    AND 'profile_completion' = ANY(scopes);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid token or missing profile_completion scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF v_token_row.source_type <> 'pmi_application' THEN
    RAISE EXCEPTION 'Token source_type % does not support PMI onboarding step update', v_token_row.source_type;
  END IF;

  v_application_id := v_token_row.source_id;

  -- 2. Validate status
  IF p_status NOT IN ('completed', 'skipped', 'in_progress') THEN
    RAISE EXCEPTION 'Invalid status: must be completed, skipped, or in_progress';
  END IF;

  -- 2b. Jornadas fatia B: etapa que fecha por fato (onboarding_steps.closed_by) não fecha pelo portal.
  IF EXISTS (SELECT 1 FROM public.onboarding_steps s WHERE s.id = p_step_key AND s.closed_by = 'fact') THEN
    RAISE EXCEPTION 'Step % closes by fact, not by self-declaration', p_step_key
      USING ERRCODE = 'check_violation';
  END IF;

  -- 3. Verify step exists for this application
  SELECT * INTO v_step
  FROM public.onboarding_progress
  WHERE application_id = v_application_id AND step_key = p_step_key;
  IF v_step IS NULL THEN
    RAISE EXCEPTION 'Onboarding step not found for application';
  END IF;

  -- 4. Update step
  UPDATE public.onboarding_progress
  SET status = p_status,
      completed_at = CASE WHEN p_status IN ('completed', 'skipped') THEN now() ELSE NULL END,
      evidence_url = COALESCE(p_evidence_url, evidence_url)
  WHERE application_id = v_application_id AND step_key = p_step_key;

  -- 5. Check if all steps are done. Jornadas fatia E: pela régua única do membro (_onboarding_member_steps).
  SELECT COUNT(*),
         COUNT(*) FILTER (WHERE h.status IN ('completed', 'skipped'))
    INTO v_total, v_completed
    FROM public._onboarding_member_steps(v_step.member_id) h;

  v_all_done := (v_completed = v_total);

  -- Note: R8 wrapper does NOT auto-activate member or update application.status.
  -- The candidate via token only marks their own click steps; the exception for a
  -- fact step is admin_complete_onboarding_step (GP, with a written reason).

  RETURN jsonb_build_object(
    'success', true,
    'step_key', p_step_key,
    'new_status', p_status,
    'all_done', v_all_done,
    'completed_steps', v_completed,
    'total_steps', v_total
  );
END;
$function$
;

CREATE OR REPLACE FUNCTION public.get_onboarding_blocked_cohort()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_id uuid;
  v_people jsonb;
BEGIN
  -- Devolve PII (nome + e-mail) de varios ciclos ao mesmo tempo, entao o portao e
  -- manage_platform inteiro -- diferente da #1838, onde o que saia era um inteiro.
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL OR NOT public.can_by_member(v_caller_id, 'manage_platform') THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_platform';
  END IF;

  SELECT COALESCE(jsonb_agg(t ORDER BY t.next_sla NULLS LAST, t.name), '[]'::jsonb)
  INTO v_people
  FROM (
    SELECT
      m.id                AS member_id,
      m.name              AS name,
      m.email             AS email,
      m.is_active         AS is_active,
      m.operational_role  AS operational_role,
      op.application_id   AS application_id,
      sa.status           AS application_status,
      sa.role_applied     AS role_applied,
      sc.cycle_code       AS cycle_code,
      count(*)                                                        AS steps_total,
      count(*) FILTER (WHERE op.status IN ('completed', 'skipped'))    AS steps_done,
      count(*) FILTER (WHERE op.status = 'overdue')                    AS steps_overdue,
      count(*) FILTER (WHERE op.status IN ('pending', 'in_progress'))  AS steps_pending,
      min(op.sla_deadline) FILTER (WHERE op.status IN ('pending', 'in_progress'))
                                                                       AS next_sla,
      -- O outro caminho sem sessao: o portal /pmi-onboarding/<token>. update_pmi_onboarding_step
      -- exige escopo profile_completion e token nao vencido, entao um token vivo significa que a
      -- pessoa AINDA consegue mexer nos passos sem conta.
      EXISTS (
        SELECT 1 FROM public.onboarding_tokens tk
         WHERE tk.source_id = op.application_id
           AND tk.expires_at > now()
           AND 'profile_completion' = ANY(tk.scopes)
      ) AS has_live_profile_token
    FROM public.onboarding_progress op
    JOIN public.members m ON m.id = op.member_id
    LEFT JOIN public.selection_applications sa ON sa.id = op.application_id
    LEFT JOIN public.selection_cycles sc ON sc.id = sa.cycle_id
    WHERE m.auth_id IS NULL
      -- Jornadas fatia E: só contam as etapas da régua única (_onboarding_member_steps); linha de etapa que não
      -- se aplica mais ao papel da jornada não bloqueia ninguém.
      AND op.step_key IN (SELECT h.step_key FROM public._onboarding_member_steps(m.id) h)
    GROUP BY m.id, m.name, m.email, m.is_active, m.operational_role,
             op.application_id, sa.status, sa.role_applied, sc.cycle_code
    -- Quem ja concluiu tudo o que tinha nao esta bloqueado por nada.
    HAVING count(*) FILTER (WHERE op.status NOT IN ('completed', 'skipped')) > 0
  ) t;

  RETURN jsonb_build_object(
    'measured_at', now(),
    'people', v_people,
    'summary', jsonb_build_object(
      'people', jsonb_array_length(v_people),
      'steps_blocked', COALESCE((SELECT sum((x->>'steps_pending')::int + (x->>'steps_overdue')::int)
                                   FROM jsonb_array_elements(v_people) x), 0),
      'steps_overdue', COALESCE((SELECT sum((x->>'steps_overdue')::int)
                                   FROM jsonb_array_elements(v_people) x), 0)
    )
  );
END;
$$;

NOTIFY pgrst, 'reload schema';
