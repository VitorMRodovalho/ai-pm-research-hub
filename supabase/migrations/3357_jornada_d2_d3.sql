-- #3357, decisões do GP de 16/12/2026 sobre a jornada de entrada.
--
-- D2: "Conheça sua tribo" para quem NÃO tem tribo fecha pela presença numa reunião da iniciativa em que a pessoa tem
--     vínculo ativo. Sem tribo e sem iniciativa, a etapa fica aberta (sinal de alocação pendente para a gestão).
--     No dia, a regra não fecha ninguém: as iniciativas dos 2 pesquisadores sem tribo e com vínculo não têm reunião
--     registrada. O GP escolheu manter a regra e esperar.
-- D3: "Monte o roadmap" e "Revise as pendências da tribo" fecham quando a tribo do líder já se reuniu depois que a
--     etapa abriu. Não há evento do tipo kickoff registrado desde junho, então a reunião da tribo é o fato.
--     No dia: 11 roadmap e 9 revisão abertas, todas com tribo que já se reuniu.
-- Leitor: get_volunteer_pipeline passa a contar só etapa que vale para a pessoa (8 ativos presos em 'onboarding').
-- Os dois lados: o lote diário (auto_detect_onboarding_completions) e, para D2, o gatilho da presença.

CREATE OR REPLACE FUNCTION public.auto_detect_onboarding_completions()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  -- Jornadas fatia C: o perfil fecha pela regra única (_member_profile_ready, os 7 campos que a assinatura do Termo
  -- exige), no lugar do "4 de 6". Os três primeiros blocos passam a só tocar pendência de quem a etapa vale.
  -- Todos os blocos leem o papel pelo helper da jornada (#3152).
  INSERT INTO onboarding_progress (member_id, step_key, status, completed_at, metadata)
  SELECT m.id, 'complete_profile', 'completed', now(), jsonb_build_object('completed_via', 'perfil_pronto_para_o_termo')
  FROM members m
  JOIN onboarding_steps s ON s.id = 'complete_profile'
  WHERE m.is_active
    AND public.onboarding_step_applies(s.applies_to_role, public._onboarding_journey_role(m.id))
    AND public._member_profile_ready(m.id)
  ON CONFLICT (member_id, step_key) DO UPDATE
    SET status = 'completed', completed_at = now(), updated_at = now(),
        metadata = COALESCE(onboarding_progress.metadata, '{}'::jsonb) || EXCLUDED.metadata
    WHERE onboarding_progress.status IN ('pending', 'overdue');

  INSERT INTO onboarding_progress (member_id, step_key, status, completed_at)
  SELECT DISTINCT gp.member_id, 'start_trail', 'completed', now()
  FROM gamification_points gp WHERE gp.category = 'trail'
    AND EXISTS (SELECT 1 FROM members m JOIN onboarding_steps s ON s.id = 'start_trail'
                WHERE m.id = gp.member_id AND m.is_active
                  AND public.onboarding_step_applies(s.applies_to_role, public._onboarding_journey_role(m.id)))
  ON CONFLICT (member_id, step_key) DO UPDATE SET status = 'completed', completed_at = now(), updated_at = now()
    WHERE onboarding_progress.status IN ('pending', 'overdue');

  -- PR11 sealing-safety: 'first_meeting' completes only on a PRESENT row (the batch twin of the
  -- auto_complete_first_meeting trigger guard) — a sealed absent row must not complete onboarding.
  INSERT INTO onboarding_progress (member_id, step_key, status, completed_at)
  SELECT DISTINCT a.member_id, 'first_meeting', 'completed', now()
  FROM attendance a
  WHERE a.present = true
    AND EXISTS (SELECT 1 FROM members m JOIN onboarding_steps s ON s.id = 'first_meeting'
                WHERE m.id = a.member_id AND m.is_active
                  AND public.onboarding_step_applies(s.applies_to_role, public._onboarding_journey_role(m.id)))
  ON CONFLICT (member_id, step_key) DO UPDATE SET status = 'completed', completed_at = now(), updated_at = now()
    WHERE onboarding_progress.status IN ('pending', 'overdue');

  -- #2718 regra 1: "Conheça sua tribo" fecha pela presença numa reunião da iniciativa da própria tribo.
  -- #3357 D2: quem não tem tribo fecha pela reunião da iniciativa em que tem vínculo ativo; sem tribo e sem
  -- iniciativa, a etapa fica aberta, como sinal de alocação pendente para a gestão.
  -- Os três blocos #2718 só tocam pendência de quem a etapa vale: concluído e dispensado ficam intocados.
  INSERT INTO onboarding_progress (member_id, step_key, status, completed_at, metadata)
  SELECT m.id, 'meet_tribe', 'completed', now(),
         jsonb_build_object('completed_via', CASE WHEN m.tribe_id IS NULL THEN 'd2_presenca_na_iniciativa' ELSE '2718_presenca_na_tribo' END)
  FROM members m
  JOIN onboarding_steps s ON s.id = 'meet_tribe'
  WHERE m.is_active
    AND public.onboarding_step_applies(s.applies_to_role, public._onboarding_journey_role(m.id))
    AND EXISTS (SELECT 1 FROM attendance a
                JOIN events e ON e.id = a.event_id
                JOIN initiatives i ON i.id = e.initiative_id
                WHERE a.member_id = m.id AND a.present = true
                  AND (i.legacy_tribe_id = m.tribe_id
                       -- #3357 D2 (GP 16/12/2026): sem tribo, vale a reunião da iniciativa em que a pessoa tem vínculo ativo.
                       OR (m.tribe_id IS NULL AND EXISTS (SELECT 1 FROM public.persons p
                                     JOIN public.engagements g ON g.person_id = p.id AND g.status = 'active'
                                    WHERE p.legacy_member_id = m.id AND g.initiative_id = e.initiative_id))))
  ON CONFLICT (member_id, step_key) DO UPDATE
    SET status = 'completed', completed_at = now(), updated_at = now(),
        metadata = COALESCE(onboarding_progress.metadata, '{}'::jsonb) || EXCLUDED.metadata
    WHERE onboarding_progress.status IN ('pending', 'overdue');

  -- #2718 regra 5: o vídeo de captação fecha quando a tribo da pessoa tem vídeo cadastrado.
  INSERT INTO onboarding_progress (member_id, step_key, status, completed_at, metadata)
  SELECT m.id, 'leader_capture_video', 'completed', now(), jsonb_build_object('completed_via', '2718_video_da_tribo')
  FROM members m
  JOIN onboarding_steps s ON s.id = 'leader_capture_video'
  JOIN tribes t ON t.id = m.tribe_id
  WHERE m.is_active
    AND public.onboarding_step_applies(s.applies_to_role, public._onboarding_journey_role(m.id))
    AND NULLIF(btrim(COALESCE(t.video_url, '')), '') IS NOT NULL
  ON CONFLICT (member_id, step_key) DO UPDATE
    SET status = 'completed', completed_at = now(), updated_at = now(),
        metadata = COALESCE(onboarding_progress.metadata, '{}'::jsonb) || EXCLUDED.metadata
    WHERE onboarding_progress.status IN ('pending', 'overdue');

  -- #2718 regra 5: o tema fecha com quadrante e descrição (initiatives.description_i18n, fonte única desde a #2609).
  INSERT INTO onboarding_progress (member_id, step_key, status, completed_at, metadata)
  SELECT m.id, 'leader_refine_theme', 'completed', now(), jsonb_build_object('completed_via', '2718_tema_da_tribo')
  FROM members m
  JOIN onboarding_steps s ON s.id = 'leader_refine_theme'
  JOIN tribes t ON t.id = m.tribe_id
  WHERE m.is_active
    AND public.onboarding_step_applies(s.applies_to_role, public._onboarding_journey_role(m.id))
    AND t.quadrant IS NOT NULL
    AND EXISTS (SELECT 1 FROM initiatives i, jsonb_each_text(COALESCE(i.description_i18n, '{}'::jsonb)) d
                WHERE i.legacy_tribe_id = t.id AND NULLIF(btrim(d.value), '') IS NOT NULL)
  ON CONFLICT (member_id, step_key) DO UPDATE
    SET status = 'completed', completed_at = now(), updated_at = now(),
        metadata = COALESCE(onboarding_progress.metadata, '{}'::jsonb) || EXCLUDED.metadata
    WHERE onboarding_progress.status IN ('pending', 'overdue');

  -- #3357 D3 (GP 16/12/2026): "Monte o roadmap" e "Revise as pendências da tribo" são de antes do início do ciclo.
  -- Fecham quando a tribo do líder já se reuniu depois que a etapa abriu: a reunião é o fato de que o ciclo começou.
  -- Só UPDATE em etapa aberta (não cria etapa); como a data da reunião é comparada com a abertura da etapa, a
  -- etapa reaberta num ciclo novo espera a primeira reunião desse ciclo. O clique do líder continua valendo.
  UPDATE onboarding_progress op
     SET status = 'completed', completed_at = now(), updated_at = now(),
         metadata = COALESCE(op.metadata, '{}'::jsonb) || jsonb_build_object('completed_via', 'd3_tribo_ja_se_reuniu')
    FROM members m, onboarding_steps s
   WHERE op.member_id = m.id AND s.id = op.step_key
     AND op.step_key IN ('leader_roadmap', 'leader_review_tribe')
     AND op.status IN ('pending', 'overdue')
     AND m.is_active
     AND public.onboarding_step_applies(s.applies_to_role, public._onboarding_journey_role(m.id))
     AND EXISTS (SELECT 1 FROM events e JOIN initiatives i ON i.id = e.initiative_id
                  WHERE i.legacy_tribe_id = m.tribe_id
                    AND e.date >= op.created_at::date AND e.date <= current_date);
END; $function$;

CREATE OR REPLACE FUNCTION public._trg_complete_meet_tribe_on_presence()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  -- #3156: o recorte usa o papel da jornada (#3152).
  -- #2718 regra 1. O lote diário é o gêmeo que pega correção de presença feita por fora deste gatilho.
  UPDATE public.onboarding_progress op
     SET status = 'completed', completed_at = now(), updated_at = now(),
         metadata = COALESCE(op.metadata, '{}'::jsonb) || jsonb_build_object('completed_via',
                   CASE WHEN (SELECT m2.tribe_id FROM public.members m2 WHERE m2.id = NEW.member_id) IS NULL
                        THEN 'd2_presenca_na_iniciativa' ELSE '2718_presenca_na_tribo' END)
   WHERE op.member_id = NEW.member_id
     AND op.step_key = 'meet_tribe'
     AND op.status IN ('pending', 'overdue')
     AND EXISTS (SELECT 1 FROM public.members m
                 JOIN public.onboarding_steps s ON s.id = 'meet_tribe'
                 JOIN public.events e ON e.id = NEW.event_id
                 JOIN public.initiatives i ON i.id = e.initiative_id
                 WHERE m.id = NEW.member_id
                   AND (i.legacy_tribe_id = m.tribe_id
                        -- #3357 D2: sem tribo, vale a reunião da iniciativa em que a pessoa tem vínculo ativo.
                        OR (m.tribe_id IS NULL AND EXISTS (SELECT 1 FROM public.persons p
                                      JOIN public.engagements g ON g.person_id = p.id AND g.status = 'active'
                                     WHERE p.legacy_member_id = m.id AND g.initiative_id = e.initiative_id)))
                   AND public.onboarding_step_applies(s.applies_to_role, public._onboarding_journey_role(m.id)));
  RETURN NEW;
END; $function$;

CREATE OR REPLACE FUNCTION public.get_volunteer_pipeline()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_caller_chapter text;
  v_caller_person_id uuid;
  v_is_manage_member boolean;
  v_is_chapter_board boolean;
  v_is_vol_director boolean;
  v_rows jsonb;
BEGIN
  SELECT m.id, m.chapter, m.person_id INTO v_caller_id, v_caller_chapter, v_caller_person_id
  FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  v_is_manage_member := public.can_by_member(v_caller_id, 'manage_member');
  v_is_chapter_board := EXISTS (
    SELECT 1 FROM public.auth_engagements ae
    WHERE ae.person_id = v_caller_person_id AND ae.kind = 'chapter_board' AND ae.status = 'active');
  v_is_vol_director := EXISTS (
    SELECT 1 FROM public.members m WHERE m.id = v_caller_id AND 'voluntariado_director' = ANY(m.designations));
  IF NOT v_is_manage_member AND NOT v_is_chapter_board AND NOT v_is_vol_director THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  WITH aprovadas AS (
    SELECT sa.id AS application_id,
           public._portal_member_for_application(sa.id) AS member_id,
           (SELECT max(h.changed_at) FROM public.selection_application_status_history h
             WHERE h.application_id = sa.id AND h.to_status = 'approved') AS approved_at
    FROM public.selection_applications sa
    WHERE sa.status = 'approved'
  ),
  por_membro AS (
    SELECT a.member_id, max(a.approved_at) AS approved_at, true AS from_selection
    FROM aprovadas a WHERE a.member_id IS NOT NULL
    GROUP BY a.member_id
  ),
  base AS (
    SELECT m.id AS member_id, m.name, m.chapter, m.is_active, m.created_at AS member_created_at,
           pm.approved_at, COALESCE(pm.from_selection, false) AS from_selection,
           EXISTS (SELECT 1 FROM public.auth_engagements ae
                    WHERE ae.person_id = m.person_id AND ae.kind = 'volunteer' AND ae.status = 'active') AS volunteer_active,
           t.issued_at AS signed_at, t.counter_signed_at,
           EXISTS (SELECT 1 FROM public.certificates c
                    WHERE c.member_id = m.id AND c.type = 'volunteer_agreement' AND c.status = 'superseded')
             AND t.issued_at IS NULL AS reissue_pending
    FROM public.members m
    LEFT JOIN por_membro pm ON pm.member_id = m.id
    LEFT JOIN LATERAL (
      SELECT c.issued_at, c.counter_signed_at FROM public.certificates c
      WHERE c.member_id = m.id AND c.type = 'volunteer_agreement' AND c.status = 'issued'
      ORDER BY c.issued_at DESC LIMIT 1
    ) t ON true
    WHERE (pm.member_id IS NOT NULL
           OR (m.is_active AND EXISTS (SELECT 1 FROM public.auth_engagements ae
                                        WHERE ae.person_id = m.person_id AND ae.kind = 'volunteer' AND ae.status = 'active'))
           OR (t.issued_at IS NOT NULL AND t.counter_signed_at IS NULL))
      AND (v_is_manage_member OR v_is_vol_director OR m.chapter = v_caller_chapter)
  ),
  passos AS (
    SELECT b.member_id,
           count(op.id) AS steps_total,
           count(op.id) FILTER (WHERE op.status = 'completed') AS steps_done,
           min(op.created_at) FILTER (WHERE op.status <> 'completed') AS open_since,
           max(op.completed_at) AS last_completed_at,
           COALESCE(jsonb_agg(jsonb_build_object(
             'key', op.step_key, 'label', COALESCE(os.label_pt, op.step_key), 'closed_by', os.closed_by,
             'since', op.created_at) ORDER BY os.step_order NULLS LAST, op.created_at)
             FILTER (WHERE op.status <> 'completed'), '[]'::jsonb) AS open_steps
    FROM base b
    -- #3357: só conta etapa que vale para o papel da jornada da pessoa (a mesma régua de _onboarding_member_steps).
    -- Sem isso, etapa que não vale e ficou aberta prendia a pessoa em 'onboarding': medido em 16/12, 8 ativos.
    LEFT JOIN (public.onboarding_progress op
               JOIN public.onboarding_steps os
                 ON os.id = op.step_key
                AND public.onboarding_step_applies(os.applies_to_role, public._onboarding_journey_role(op.member_id)))
      ON op.member_id = b.member_id
    GROUP BY b.member_id
  ),
  etapa AS (
    SELECT b.*, p.steps_total, p.steps_done, p.open_since, p.last_completed_at, p.open_steps,
           CASE
             WHEN NOT b.is_active AND b.signed_at IS NOT NULL AND b.counter_signed_at IS NULL THEN 'left_open'
             WHEN NOT b.is_active THEN 'left'
             WHEN NOT b.volunteer_active THEN 'awaiting_engagement'
             WHEN b.signed_at IS NULL THEN 'awaiting_term'
             WHEN b.counter_signed_at IS NULL THEN 'awaiting_countersign'
             WHEN p.steps_total > p.steps_done THEN 'onboarding'
             ELSE 'complete'
           END AS etapa_da_esteira
    FROM base b JOIN passos p ON p.member_id = b.member_id
  )
  SELECT jsonb_build_object(
    'generated_at', now(),
    'caller_chapter', v_caller_chapter,
    'summary', (SELECT jsonb_object_agg(s.etapa_da_esteira, s.n) FROM (SELECT etapa_da_esteira, count(*) AS n FROM etapa GROUP BY etapa_da_esteira) s),
    'rows', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'member_id', e.member_id, 'name', e.name, 'chapter', e.chapter, 'stage', e.etapa_da_esteira,
        'from_selection', e.from_selection,
        'approved_at', e.approved_at, 'member_created_at', e.member_created_at,
        'signed_at', e.signed_at, 'counter_signed_at', e.counter_signed_at, 'reissue_pending', e.reissue_pending,
        'steps_total', e.steps_total, 'steps_done', e.steps_done, 'last_completed_at', e.last_completed_at,
        'open_steps', e.open_steps,
        -- desde quando a pessoa está nesta etapa; a fonte da data vai junto, porque a aprovação antiga não tem data
        'stage_since', CASE e.etapa_da_esteira
            WHEN 'awaiting_engagement' THEN COALESCE(e.approved_at, e.member_created_at)
            WHEN 'awaiting_term' THEN COALESCE(e.approved_at, e.member_created_at)
            WHEN 'awaiting_countersign' THEN e.signed_at
            WHEN 'left_open' THEN e.signed_at
            WHEN 'onboarding' THEN COALESCE(e.open_since, e.counter_signed_at)
            ELSE NULL END,
        'stage_since_source', CASE
            WHEN e.etapa_da_esteira IN ('awaiting_engagement', 'awaiting_term')
              THEN CASE WHEN e.approved_at IS NOT NULL THEN 'approval' ELSE 'member_created' END
            WHEN e.etapa_da_esteira IN ('awaiting_countersign', 'left_open') THEN 'signature'
            WHEN e.etapa_da_esteira = 'onboarding' THEN 'open_step'
            ELSE NULL END
      ) ORDER BY e.chapter, e.name) FROM etapa e WHERE e.etapa_da_esteira <> 'left'), '[]'::jsonb)
  ) INTO v_rows;

  RETURN v_rows;
END;
$function$;

-- Aplica as regras novas agora, sem esperar o lote da madrugada.
SELECT public.auto_detect_onboarding_completions();
