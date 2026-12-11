-- #3293: recusa antecipada com motivo em candidatura de vaga piloto da linha.
-- admin_update_application passa a aceitar 'rejected' na trava do piloto (o trigger
-- _trg_piloto_trava_status ja deixava passar), exigindo motivo em feedback. Aprovacao e
-- os demais status seguem travados. Corpo base: 20261104121823 (md5 a81d3ec5, conferido com o vivo).

CREATE OR REPLACE FUNCTION public.admin_update_application(p_application_id uuid, p_data jsonb)
 RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_caller_id        uuid;
  v_caller_name      text;
  v_app              record;
  v_old_status       text;
  v_new_status       text;
  v_requested_status text;
  v_gate_suppressed  boolean := false;
  v_canonical_result jsonb := NULL;
  v_member_id        uuid := NULL;
  v_seeded_count     int := 0;
  v_promoted         boolean := false;
  v_target_role      text;
  v_objective_evaluators int := NULL;
  v_min_evaluators       int := NULL;
  v_early_reason     text := NULL;
BEGIN
  SELECT id, name INTO v_caller_id, v_caller_name FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN RETURN json_build_object('error', 'Unauthorized'); END IF;
  IF NOT public.can_by_member(v_caller_id, 'manage_platform') THEN
    RETURN json_build_object('error', 'Unauthorized');
  END IF;

  SELECT * INTO v_app FROM public.selection_applications WHERE id = p_application_id;
  IF NOT FOUND THEN RETURN json_build_object('error', 'Application not found'); END IF;

  v_old_status       := v_app.status;
  v_requested_status := coalesce(p_data->>'status', v_old_status);
  v_new_status       := v_requested_status;

  -- #2393 A1: na candidatura de vaga piloto da linha, o status só muda pela avaliação do piloto. Daqui só saem
  -- desistência, cancelamento e (#3293) recusa com motivo, que não dependem de nota. O resto do p_data
  -- (feedback, tags) segue valendo.
  IF NOT public._na_avaliacao_geral(p_application_id)
     AND v_requested_status IS DISTINCT FROM v_old_status
     AND v_requested_status NOT IN ('withdrawn', 'cancelled', 'rejected') THEN
    RETURN json_build_object(
      'error', 'Candidatura do piloto da linha: a decisão sai da avaliação do piloto (objetiva, vídeo da linha e conversa de fit), não do fluxo geral. Aqui só valem desistência, cancelamento e recusa com motivo.',
      'code',  'line_pilot_status_locked'
    );
  END IF;

  -- #3293: a recusa antecipada no piloto (por exemplo, idioma de trabalho) exige o motivo em feedback,
  -- que fica gravado na candidatura e no data_anomaly_log abaixo. Sem motivo, nada muda.
  IF NOT public._na_avaliacao_geral(p_application_id)
     AND v_requested_status = 'rejected'
     AND v_old_status IS DISTINCT FROM 'rejected'
     AND length(btrim(coalesce(p_data->>'feedback', ''))) < 10 THEN
    RETURN json_build_object(
      'error', 'Recusa antecipada em vaga piloto da linha exige o motivo em feedback (pelo menos 10 caracteres).',
      'code',  'line_pilot_reject_needs_reason'
    );
  END IF;

  -- #2392 — aprovar abaixo do mínimo de avaliadores objetivos do ciclo (somando a candidatura ligada)
  -- continua permitido, como Aceite Antecipado, mas exige justificativa. Antes a régua era "zero
  -- avaliações de qualquer tipo", e uma candidatura com UMA objetiva passava calada. Mínimo vazio
  -- conta como não atingido: a trava não abre por falta de dado.
  -- #1572 — a recusa acontece ANTES do UPDATE: uma aprovação sem lastro que gravasse status e só
  -- depois falhasse deixaria a candidatura aprovada sem o carimbo que a explica.
  IF v_requested_status = 'approved' AND v_old_status <> 'approved' THEN
    v_objective_evaluators := public._selection_objective_evaluators(p_application_id);

    SELECT c.min_evaluators INTO v_min_evaluators
    FROM public.selection_cycles c
    WHERE c.id = v_app.cycle_id;

    IF v_min_evaluators IS NULL OR v_objective_evaluators < v_min_evaluators THEN
      v_early_reason := btrim(coalesce(p_data->>'early_acceptance_reason', ''));
      IF length(v_early_reason) < 20 THEN
        RETURN json_build_object(
          'error',   format('Aprovação com %s avaliador(es) objetivo(s), abaixo do mínimo do ciclo (%s), exige justificativa de pelo menos 20 caracteres em early_acceptance_reason (Aceite Antecipado). A contagem soma a candidatura ligada.',
                            v_objective_evaluators, coalesce(v_min_evaluators::text, 'não definido')),
          'code',    'early_acceptance_reason_required',
          'objective_evaluators', v_objective_evaluators,
          'min_evaluators',       v_min_evaluators
        );
      END IF;
    END IF;
  END IF;

  UPDATE public.selection_applications SET
    status            = v_requested_status,
    feedback          = coalesce(p_data->>'feedback', feedback),
    tags              = CASE WHEN p_data ? 'tags'              THEN ARRAY(SELECT jsonb_array_elements_text(p_data->'tags')) ELSE tags END,
    role_applied      = coalesce(p_data->>'role_applied', role_applied),
    converted_from    = CASE WHEN p_data ? 'converted_from'    THEN p_data->>'converted_from'    ELSE converted_from END,
    converted_to      = CASE WHEN p_data ? 'converted_to'      THEN p_data->>'converted_to'      ELSE converted_to END,
    conversion_reason = CASE WHEN p_data ? 'conversion_reason' THEN p_data->>'conversion_reason' ELSE conversion_reason END,
    updated_at        = now()
  WHERE id = p_application_id
  RETURNING status INTO v_new_status;

  IF NOT FOUND THEN
    RETURN json_build_object('error', 'Application not found');
  END IF;

  -- #1613 — o gate de entrada pode suprimir `* → interview_scheduled` quando não há nota
  -- objetiva e não há override do R1.4. Devolver o status PEDIDO como se tivesse sido
  -- gravado era a forma exata de recusa-lida-como-sucesso. Este RPC é o caminho de exceção
  -- de FATO do GP, mas a exceção passa a exigir `grant_interview_stage_override` — com
  -- motivo — em vez de acontecer por acidente aqui.
  v_gate_suppressed := (v_new_status IS DISTINCT FROM v_requested_status);

  IF v_new_status = 'approved' AND v_old_status <> 'approved' THEN
    -- #1572 — o carimbo entra DEPOIS do UPDATE, e só quando o `approved` realmente pegou: se o gate
    -- do #1613 suprimir o status, não houve aceite antecipado para registrar.
    IF v_early_reason IS NOT NULL THEN
      UPDATE public.selection_applications SET
        early_acceptance_at     = now(),
        early_acceptance_by     = v_caller_id,
        early_acceptance_reason = v_early_reason
      WHERE id = p_application_id;
    END IF;

    -- #1175 D2: partner-chapter tag semantics centralized (no_partner_chapter /
    -- partner_chapter_at_risk) — see apply_partner_chapter_tags.
    PERFORM public.apply_partner_chapter_tags(p_application_id);

    v_canonical_result := public.approve_selection_application(p_application_id, p_data);

    -- Council fix: RAISE so the entire transaction rolls back if canonical fails
    -- (otherwise the UPDATE status='approved' above commits without member/person/
    -- engagement, creating an invariant-R violation).
    IF (v_canonical_result->>'success') IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'Canonical approval failed: %', coalesce(v_canonical_result->>'error', 'unknown')
        USING ERRCODE = 'P0001',
              DETAIL = v_canonical_result::text;
    END IF;

    v_member_id      := (v_canonical_result->>'member_id')::uuid;
    v_seeded_count   := coalesce((v_canonical_result->>'onboarding_seeded')::int, 0);
    v_promoted       := coalesce((v_canonical_result->>'role_promoted')::boolean, false);
    v_target_role    := v_canonical_result->>'promoted_to';
  END IF;

  INSERT INTO public.data_anomaly_log (anomaly_type, severity, description, context)
  VALUES (
    'selection_status_change',
    'info',
    'Application ' || v_app.applicant_name || ': ' || v_old_status || ' → ' || v_new_status
      || CASE WHEN v_gate_suppressed THEN ' (pedido: ' || v_requested_status || ' — suprimido pelo gate #1613)' ELSE '' END,
    jsonb_build_object(
      'application_id',    p_application_id,
      'old_status',        v_old_status,
      'new_status',        v_new_status,
      'requested_status',  v_requested_status,
      'gate_suppressed',   v_gate_suppressed,
      'actor',             v_caller_name,
      'actor_id',          v_caller_id,
      'member_id',         v_member_id,
      'onboarding_seeded', v_seeded_count,
      'role_promoted',     v_promoted,
      'promoted_to',       CASE WHEN v_promoted THEN v_target_role ELSE NULL END,
      'canonical_invoked', v_canonical_result IS NOT NULL,
      'objective_evaluators',  v_objective_evaluators,
      'min_evaluators',        v_min_evaluators,
      'early_acceptance',      v_early_reason IS NOT NULL
    )
  );

  RETURN json_build_object(
    'success',           true,
    'old_status',        v_old_status,
    'new_status',        v_new_status,
    'requested_status',  v_requested_status,
    'gate_suppressed',   v_gate_suppressed,
    'onboarding_seeded', v_seeded_count,
    'role_promoted',     v_promoted,
    'promoted_to',       CASE WHEN v_promoted THEN v_target_role ELSE NULL END,
    'objective_evaluators',  v_objective_evaluators,
    'min_evaluators',        v_min_evaluators,
    'early_acceptance',      v_early_reason IS NOT NULL,
    'canonical',         v_canonical_result
  );
END;
$function$;
