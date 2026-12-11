-- #3250 (GP 04/12/2026): a atribuição é da VAGA, não da candidatura.
-- Antes, a gestão marcava candidatura por candidatura, por pessoa e por parte, e cada candidatura que chegasse
-- depois exigia nova passada manual. A calibragem já é registrada por pessoa x vaga x parte: ela É a equipe da
-- vaga. A partir daqui, quem está calibrado numa vaga e parte (e tem vínculo de avaliador válido) entra
-- sozinho na fila de toda candidatura aberta daquela vaga e parte, inclusive das que chegarem depois.
--
-- As regras são as mesmas da atribuição manual (assign_selection_evaluators), que continua existindo para
-- exceção: conflito de interesse, impedimento na linha (_impedimento_na_linha), teto de 2 avaliadores (1 no
-- fit), candidatura encerrada fica fora. Quem não cabe numa candidatura é pulado, não recusado: a regra decide.
-- Entre os elegíveis, entra primeiro quem tem menos itens abertos (equilibra a carga), depois o mais antigo na
-- calibragem.
--
-- Três gatilhos chamam a mesma função: registrar calibragem, chegar candidatura nova da vaga, e uma varredura
-- diária de segurança. Uma falha no gatilho da candidatura não derruba a importação: fica no histórico da aba
-- Avaliadores como 'selection_evaluator.auto_assign_failed' e a varredura diária tenta de novo.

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
        v_prazo := CASE WHEN v_part = 'objective' THEN now() + interval '7 days' END;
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
-- Recebe vaga e autor quaisquer: fica fora do alcance de quem chama pela API.
REVOKE ALL ON FUNCTION public._atribui_equipe_da_vaga(text, uuid, uuid) FROM PUBLIC, anon, authenticated;

-- 1) Registrar calibragem põe a pessoa na fila das candidaturas abertas da vaga.
CREATE OR REPLACE FUNCTION public.record_selection_evaluator_calibration(p_member_id uuid, p_opportunity_id text, p_part text, p_material_version text, p_notes text DEFAULT NULL::text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_caller uuid;
  v_org uuid;
  v_atribuidas int;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active;
  IF v_caller IS NULL OR NOT public.can_by_member(v_caller, 'manage_platform') THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  IF p_part NOT IN ('objective', 'video', 'fit') OR coalesce(btrim(p_material_version), '') = '' THEN
    RETURN jsonb_build_object('error', 'Parte (objective, video ou fit) e versão do material são obrigatórias.');
  END IF;
  SELECT vo.organization_id INTO v_org FROM public.vep_opportunities vo
   WHERE vo.opportunity_id = p_opportunity_id AND vo.evaluation_track = 'line_pilot';
  IF v_org IS NULL THEN
    RETURN jsonb_build_object('error', 'A vaga não existe ou não é piloto da linha.');
  END IF;
  IF NOT public.can_by_member(p_member_id, 'evaluate_assigned_application') THEN
    RETURN jsonb_build_object('error', 'A pessoa ainda não tem o vínculo de avaliador (grant_selection_evaluator).');
  END IF;
  INSERT INTO public.selection_evaluator_calibrations (organization_id, member_id, opportunity_id, part, material_version, calibrated_by, notes)
  VALUES (v_org, p_member_id, p_opportunity_id, p_part, btrim(p_material_version), v_caller, p_notes)
  ON CONFLICT (member_id, opportunity_id, part) DO UPDATE
    SET material_version = EXCLUDED.material_version, calibrated_at = now(), calibrated_by = EXCLUDED.calibrated_by, notes = EXCLUDED.notes;
  -- #3119: o histórico da tela de avaliadores.
  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
  VALUES (v_caller, 'selection_evaluator.calibrated', 'member', p_member_id,
          jsonb_build_object('opportunity_id', p_opportunity_id, 'part', p_part, 'material_version', btrim(p_material_version), 'notes', p_notes));
  -- #3250: a calibragem é a equipe da vaga; as candidaturas abertas entram na fila agora.
  v_atribuidas := public._atribui_equipe_da_vaga(p_opportunity_id, NULL, v_caller);
  RETURN jsonb_build_object('success', true, 'assigned', v_atribuidas);
END;
$$;

-- 2) Candidatura nova (ou que muda para uma vaga piloto) entra na fila da equipe da vaga.
CREATE OR REPLACE FUNCTION public._trg_atribui_equipe_da_vaga()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF NEW.vep_opportunity_id IS NULL THEN
    RETURN NULL;
  END IF;
  BEGIN
    PERFORM public._atribui_equipe_da_vaga(NEW.vep_opportunity_id, NEW.id, NULL);
  EXCEPTION WHEN OTHERS THEN
    -- Não derruba a importação; fica visível no histórico da aba Avaliadores e a varredura diária tenta de novo.
    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
    VALUES (NULL, 'selection_evaluator.auto_assign_failed', 'selection_application', NEW.id,
            jsonb_build_object('opportunity_id', NEW.vep_opportunity_id, 'error', SQLERRM));
    RAISE WARNING 'atribuição automática falhou para %: %', NEW.id, SQLERRM;
  END;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public._trg_atribui_equipe_da_vaga() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_atribui_equipe_da_vaga ON public.selection_applications;
CREATE TRIGGER trg_atribui_equipe_da_vaga
  AFTER INSERT OR UPDATE OF vep_opportunity_id ON public.selection_applications
  FOR EACH ROW EXECUTE FUNCTION public._trg_atribui_equipe_da_vaga();

-- 3) Varredura diária de segurança: pega o que o gatilho perdeu e quem ganhou vínculo depois da calibragem.
CREATE OR REPLACE FUNCTION public._atribui_equipe_das_vagas_cron()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_vaga text;
  v_total int := 0;
BEGIN
  FOR v_vaga IN
    SELECT DISTINCT c.opportunity_id FROM public.selection_evaluator_calibrations c
      JOIN public.vep_opportunities vo ON vo.opportunity_id = c.opportunity_id AND vo.evaluation_track = 'line_pilot'
  LOOP
    v_total := v_total + public._atribui_equipe_da_vaga(v_vaga, NULL, NULL);
  END LOOP;
  RETURN v_total;
END;
$$;
REVOKE ALL ON FUNCTION public._atribui_equipe_das_vagas_cron() FROM PUBLIC, anon, authenticated;

SELECT cron.unschedule('selection-vaga-team-auto-assign-daily')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'selection-vaga-team-auto-assign-daily');
SELECT cron.schedule(
  'selection-vaga-team-auto-assign-daily',
  '17 11 * * *',
  $cron$SELECT public._atribui_equipe_das_vagas_cron();$cron$
);

-- As candidaturas abertas das vagas que já têm equipe entram na fila agora (na 76080, as 18 abertas).
SELECT public._atribui_equipe_das_vagas_cron();
