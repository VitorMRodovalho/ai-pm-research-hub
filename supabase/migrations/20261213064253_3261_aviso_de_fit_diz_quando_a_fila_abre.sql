-- #3261 lacuna 4: o aviso de atribuição de fit diz quando a candidatura aparece na fila.
--
-- A fila do fit (/minhas-avaliacoes) só mostra a candidatura quando a parte anterior fecha (_fit_aberto): na vaga de
-- linha sem vídeo, as notas objetivas todas enviadas; com vídeo, a primeira nota do vídeo. O aviso falava em
-- candidaturas atribuídas e a lista vinha vazia, o que para o avaliador parecia defeito. Só o texto do aviso muda,
-- nas duas funções que atribuem (automática e manual); o resto dos corpos é o vivo (md5 conferido contra
-- 20261210000725).

CREATE OR REPLACE FUNCTION public._atribui_equipe_da_vaga(
  p_opportunity_id text,
  p_application_id uuid DEFAULT NULL,
  p_actor uuid DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_vo record;
  v_app record;
  v_part text;
  v_cand record;
  v_cap int;
  v_total int := 0;
  v_por_membro jsonb := '{}'::jsonb;
  v_chave text;
  v_n int;
  v_prazo timestamptz;
  v_partes jsonb;
BEGIN
  SELECT vo.opportunity_id, vo.organization_id INTO v_vo
    FROM public.vep_opportunities vo
   WHERE vo.opportunity_id = p_opportunity_id AND vo.evaluation_track = 'line_pilot';
  IF v_vo.opportunity_id IS NULL THEN
    RETURN 0;
  END IF;

  FOR v_app IN
    SELECT sa.id, sa.cycle_id
      FROM public.selection_applications sa
     WHERE sa.vep_opportunity_id = p_opportunity_id
       AND (p_application_id IS NULL OR sa.id = p_application_id)
       AND sa.status NOT IN ('rejected', 'withdrawn', 'cancelled', 'approved', 'converted')
  LOOP
    FOR v_part IN
      SELECT DISTINCT c.part FROM public.selection_evaluator_calibrations c WHERE c.opportunity_id = p_opportunity_id
    LOOP
      v_cap := CASE WHEN v_part = 'fit' THEN 1 ELSE 2 END;
      FOR v_cand IN
        SELECT c.member_id
          FROM public.selection_evaluator_calibrations c
          JOIN public.members m ON m.id = c.member_id AND m.is_active
         WHERE c.opportunity_id = p_opportunity_id AND c.part = v_part
           AND NOT EXISTS (SELECT 1 FROM public.selection_evaluation_assignments a
                            WHERE a.application_id = v_app.id AND a.part = v_part
                              AND a.evaluator_member_id = c.member_id AND a.withdrawn_at IS NULL)
         ORDER BY (SELECT count(*) FROM public.selection_evaluation_assignments a2
                    WHERE a2.evaluator_member_id = c.member_id AND a2.withdrawn_at IS NULL
                      AND NOT EXISTS (SELECT 1 FROM public.selection_evaluations e
                                       WHERE e.application_id = a2.application_id AND e.evaluator_id = c.member_id
                                         AND e.evaluation_type = a2.part AND e.submitted_at IS NOT NULL)),
                  c.calibrated_at
      LOOP
        EXIT WHEN (SELECT count(*) FROM public.selection_evaluation_assignments a
                    WHERE a.application_id = v_app.id AND a.part = v_part AND a.withdrawn_at IS NULL) >= v_cap;
        CONTINUE WHEN NOT public.can_by_member(v_cand.member_id, 'evaluate_assigned_application');
        CONTINUE WHEN public.selection_coi_recused(v_cand.member_id, v_app.cycle_id);
        CONTINUE WHEN public._impedimento_na_linha(v_cand.member_id, v_app.id, v_part) IS NOT NULL;

        -- D22: 7 dias para a objetiva, contados da atribuição. O prazo do vídeo conta do envio do vídeo (M3).
        -- #3261: o fit herda o prazo do resultado da candidatura no calendário da vaga (_prazo_do_fit).
        v_prazo := CASE WHEN v_part = 'objective' THEN now() + interval '7 days'
                        WHEN v_part = 'fit' THEN public._prazo_do_fit(v_app.id) END;
        INSERT INTO public.selection_evaluation_assignments
          (organization_id, application_id, part, evaluator_member_id, assigned_by, due_at)
        VALUES (v_vo.organization_id, v_app.id, v_part, v_cand.member_id, p_actor, v_prazo)
        ON CONFLICT (application_id, part, evaluator_member_id) DO UPDATE
          SET withdrawn_at = NULL, withdrawn_reason = NULL, assigned_by = EXCLUDED.assigned_by,
              assigned_at = now(), due_at = EXCLUDED.due_at;

        v_total := v_total + 1;
        v_chave := v_cand.member_id::text;
        v_partes := coalesce(v_por_membro -> v_chave, '{}'::jsonb);
        v_partes := jsonb_set(v_partes, ARRAY[v_part], to_jsonb(coalesce((v_partes ->> v_part)::int, 0) + 1));
        v_por_membro := jsonb_set(v_por_membro, ARRAY[v_chave], v_partes);
      END LOOP;
    END LOOP;
  END LOOP;

  -- Um aviso por pessoa e parte, sem nome de candidato (ADR-0022, emendas B e C).
  FOR v_chave, v_partes IN SELECT key, value FROM jsonb_each(v_por_membro) LOOP
    FOR v_part, v_n IN SELECT key, value::int FROM jsonb_each_text(v_partes) LOOP
      PERFORM public.create_notification(
        v_chave::uuid, 'selection_evaluator_assigned',
        v_n || CASE WHEN v_n = 1 THEN ' candidatura atribuída a você' ELSE ' candidaturas atribuídas a você' END,
        'Vaga ' || p_opportunity_id || ', parte '
          || CASE v_part WHEN 'objective' THEN 'objetiva, prazo de 7 dias' WHEN 'video' THEN 'do vídeo' ELSE 'de fit' END
          -- #3261 lacuna 4: a fila do fit só mostra a candidatura quando a parte anterior fecha; o aviso diz qual.
          || CASE WHEN v_part = 'fit' THEN '. Cada candidatura aparece na lista quando '
                  || CASE WHEN (SELECT vo.video_invite_by IS NULL FROM public.vep_opportunities vo
                                 WHERE vo.opportunity_id = p_opportunity_id)
                          THEN 'as notas objetivas dela estiverem todas enviadas'
                          ELSE 'a primeira nota do vídeo dela for enviada' END
                  ELSE '' END
          || '. A lista está em Minhas avaliações.',
        '/minhas-avaliacoes', 'vep_opportunity', NULL
      );
    END LOOP;
  END LOOP;

  IF v_total > 0 THEN
    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
    VALUES (p_actor, 'selection_evaluator.auto_assigned', 'vep_opportunity', NULL,
            jsonb_build_object('opportunity_id', p_opportunity_id, 'application_id', p_application_id,
                               'assigned', v_total, 'by_member', v_por_membro));
  END IF;
  RETURN v_total;
END;
$$;

CREATE OR REPLACE FUNCTION public.assign_selection_evaluators(
  p_opportunity_id text, p_part text, p_member_id uuid, p_application_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_caller uuid;
  v_vo record;
  v_member record;
  v_app record;
  v_motivos text[] := ARRAY[]::text[];
  v_prazo timestamptz;
  v_n int := 0;
  v_impedimento text;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active;
  IF v_caller IS NULL OR NOT public.can_by_member(v_caller, 'manage_platform') THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  IF p_part NOT IN ('objective', 'video', 'fit') OR p_application_ids IS NULL OR cardinality(p_application_ids) = 0 THEN
    RETURN jsonb_build_object('error', 'Parte (objective, video ou fit) e ao menos uma candidatura são obrigatórias.');
  END IF;
  SELECT vo.opportunity_id, vo.title, vo.initiative_id, vo.organization_id, vo.video_invite_by INTO v_vo FROM public.vep_opportunities vo
   WHERE vo.opportunity_id = p_opportunity_id AND vo.evaluation_track = 'line_pilot';
  IF v_vo.opportunity_id IS NULL THEN
    RETURN jsonb_build_object('error', 'A vaga não existe ou não é piloto da linha.');
  END IF;
  SELECT m.id, m.person_id, m.is_active INTO v_member FROM public.members m WHERE m.id = p_member_id;

  -- Tudo ou nada: a gestão vê todos os motivos de uma vez e nenhuma atribuição pela metade fica.
  IF v_member.id IS NULL OR NOT v_member.is_active THEN v_motivos := v_motivos || 'membro inexistente ou inativo'::text; END IF;
  IF NOT public.can_by_member(p_member_id, 'evaluate_assigned_application') THEN
    v_motivos := v_motivos || 'sem o vínculo de avaliador'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.selection_evaluator_calibrations c
                  WHERE c.member_id = p_member_id AND c.opportunity_id = p_opportunity_id AND c.part = p_part) THEN
    v_motivos := v_motivos || 'sem calibragem desta vaga e parte'::text;
  END IF;
  FOR v_app IN
    SELECT u.id AS pedido, sa.id, sa.cycle_id, sa.status, sa.vep_opportunity_id
      FROM unnest(p_application_ids) AS u(id) LEFT JOIN public.selection_applications sa ON sa.id = u.id
  LOOP
    -- ADR-0134 §4, emenda de 06/11/2026: o vínculo na linha é julgado por candidatura, pela mesma regra da fila e do envio.
    v_impedimento := public._impedimento_na_linha(p_member_id, v_app.id, p_part);
    IF v_app.id IS NULL OR v_app.vep_opportunity_id IS DISTINCT FROM p_opportunity_id THEN
      v_motivos := v_motivos || (left(v_app.pedido::text, 8) || ': não é candidatura desta vaga');
    ELSIF v_app.status IN ('rejected', 'withdrawn', 'cancelled', 'approved', 'converted') THEN
      v_motivos := v_motivos || (left(v_app.id::text, 8) || ': candidatura encerrada');
    ELSIF public.selection_coi_recused(p_member_id, v_app.cycle_id) THEN
      v_motivos := v_motivos || (left(v_app.id::text, 8) || ': conflito de interesse');
    -- #3119 (ADR-0134 §3): o fit tem 1 avaliador, o líder da vaga.
    ELSIF p_part = 'fit' AND (SELECT count(*) FROM public.selection_evaluation_assignments a
            WHERE a.application_id = v_app.id AND a.part = 'fit' AND a.withdrawn_at IS NULL
              AND a.evaluator_member_id <> p_member_id) >= 1 THEN
      v_motivos := v_motivos || (left(v_app.id::text, 8) || ': o fit já tem avaliador');
    ELSIF (SELECT count(*) FROM public.selection_evaluation_assignments a
            WHERE a.application_id = v_app.id AND a.part = p_part AND a.withdrawn_at IS NULL
              AND a.evaluator_member_id <> p_member_id) >= 2 THEN
      v_motivos := v_motivos || (left(v_app.id::text, 8) || ': já tem 2 avaliadores nesta parte');
    ELSIF v_impedimento IS NOT NULL THEN
      v_motivos := v_motivos || (left(v_app.id::text, 8) || ': ' || v_impedimento);
    END IF;
  END LOOP;
  IF cardinality(v_motivos) > 0 THEN
    RETURN jsonb_build_object('error', 'Atribuição recusada: ' || array_to_string(v_motivos, '; ') || '.', 'reasons', to_jsonb(v_motivos));
  END IF;

  -- D22: 7 dias para a objetiva, contados da atribuição. O prazo do vídeo conta do envio do vídeo (M3).
  -- #3261: o fit herda, por candidatura, o prazo do resultado no calendário da vaga (_prazo_do_fit); v_prazo
  -- guarda o mais próximo do lote, para o aviso e o histórico.
  v_prazo := CASE WHEN p_part = 'objective' THEN now() + interval '7 days'
                  WHEN p_part = 'fit' THEN (SELECT min(public._prazo_do_fit(u.id)) FROM unnest(p_application_ids) AS u(id)) END;
  INSERT INTO public.selection_evaluation_assignments (organization_id, application_id, part, evaluator_member_id, assigned_by, due_at)
  SELECT v_vo.organization_id, u.id, p_part, p_member_id, v_caller,
         CASE WHEN p_part = 'fit' THEN public._prazo_do_fit(u.id) ELSE v_prazo END
    FROM unnest(p_application_ids) AS u(id)
  ON CONFLICT (application_id, part, evaluator_member_id) DO UPDATE
    SET withdrawn_at = NULL, withdrawn_reason = NULL, assigned_by = EXCLUDED.assigned_by, assigned_at = now(), due_at = EXCLUDED.due_at;
  GET DIAGNOSTICS v_n = ROW_COUNT;

  -- Um aviso por lote, sem nome de candidato (ADR-0022, emendas B e C).
  PERFORM public.create_notification(
    p_member_id, 'selection_evaluator_assigned',
    v_n || CASE WHEN v_n = 1 THEN ' candidatura atribuída a você' ELSE ' candidaturas atribuídas a você' END,
    'Vaga ' || v_vo.opportunity_id || ', parte ' || CASE p_part WHEN 'objective' THEN 'objetiva' WHEN 'video' THEN 'do vídeo' ELSE 'de fit' END
      || CASE WHEN v_prazo IS NOT NULL
              THEN CASE WHEN p_part = 'fit' AND v_n > 1 THEN ', primeiro prazo ' ELSE ', prazo ' END
                   || to_char(v_prazo AT TIME ZONE 'America/Sao_Paulo', 'DD/MM') ELSE '' END
      -- #3261 lacuna 4: a fila do fit só mostra a candidatura quando a parte anterior fecha; o aviso diz qual.
      || CASE WHEN p_part = 'fit' THEN '. Cada candidatura aparece na lista quando '
              || CASE WHEN v_vo.video_invite_by IS NULL
                      THEN 'as notas objetivas dela estiverem todas enviadas'
                      ELSE 'a primeira nota do vídeo dela for enviada' END
              ELSE '' END
      || '. A lista está em Minhas avaliações.',
    '/minhas-avaliacoes', 'vep_opportunity', NULL
  );
  -- #3119: o histórico da tela de avaliadores.
  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
  VALUES (v_caller, 'selection_evaluator.assigned', 'member', p_member_id,
          jsonb_build_object('opportunity_id', p_opportunity_id, 'part', p_part, 'application_ids', to_jsonb(p_application_ids),
                             'assigned', v_n, 'due_at', v_prazo));
  RETURN jsonb_build_object('success', true, 'assigned', v_n, 'due_at', v_prazo);
END;
$function$;

NOTIFY pgrst, 'reload schema';
