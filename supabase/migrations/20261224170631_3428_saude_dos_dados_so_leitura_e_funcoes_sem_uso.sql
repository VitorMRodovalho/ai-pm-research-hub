-- #3428 / #3419: o relatorio de saude dos dados fica so de leitura e fiel ao que mede; dezesseis funcoes sem uso saem.
--
-- 1. admin_get_anomaly_report
--    * sai a regra active_without_cycle: comparava com 'cycle3-2026' fixo, e a unica funcao que escrevia members.cycles
--      era a correcao automatica retirada abaixo. O ciclo vigente vem de engajamento e de cycles.is_current.
--    * events_no_attendance: passa a contar do inicio do ciclo vigente e a ignorar evento cancelado.
--    * entram inactive_with_open_cards e never_logged_in, que so existiam na funcao retirada.
--    * pending: so aviso e critico. As linhas 'info' de data_anomaly_log sao trilha de auditoria da selecao, nao pendencia.
-- 2. notify_project_charter_chain_approved: a chamada de seis argumentos a create_notification e ambigua entre duas
--    assinaturas, e aprovar um termo de abertura de projeto falhava. O setimo argumento desfaz a ambiguidade.
-- 3. DROP de dezesseis funcoes sem chamador (tela, EF, MCP, cron, gatilho, politica ou outra funcao).
--    create_external_signer_invite FICA: as ADRs 0016 e 0131 contam com ela.

CREATE OR REPLACE FUNCTION public.admin_get_anomaly_report()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_result jsonb;
  v_live_anomalies jsonb := '[]'::jsonb;
  v_cycle_start date;
  v_count int;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN RETURN jsonb_build_object('error', 'Unauthorized'); END IF;
  IF NOT public.can_by_member(v_caller_id, 'manage_platform') THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  SELECT c.cycle_start INTO v_cycle_start FROM public.cycles c WHERE c.is_current ORDER BY c.cycle_start DESC LIMIT 1;

  SELECT count(*) INTO v_count FROM public.members m
  WHERE m.is_active = true AND m.tribe_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.tribes t WHERE t.id = m.tribe_id);
  IF v_count > 0 THEN
    v_live_anomalies := v_live_anomalies || jsonb_build_object(
      'rule', 'orphan_tribe_id', 'severity', 'critical',
      'description', v_count || ' membros com tribe_id inexistente', 'count', v_count);
  END IF;

  SELECT count(*) INTO v_count FROM (
    SELECT lower(email) FROM public.members WHERE email IS NOT NULL GROUP BY lower(email) HAVING count(*) > 1
  ) sub;
  IF v_count > 0 THEN
    v_live_anomalies := v_live_anomalies || jsonb_build_object(
      'rule', 'duplicate_emails', 'severity', 'critical',
      'description', v_count || ' emails duplicados na tabela members', 'count', v_count);
  END IF;

  SELECT count(*) INTO v_count FROM public.members WHERE is_active = true AND offboarded_at IS NOT NULL;
  IF v_count > 0 THEN
    v_live_anomalies := v_live_anomalies || jsonb_build_object(
      'rule', 'active_but_offboarded', 'severity', 'critical',
      'description', v_count || ' membros ativos com data de offboarding', 'count', v_count);
  END IF;

  SELECT count(*) INTO v_count FROM public.events e
  WHERE e.date < current_date - 3 AND e.date >= v_cycle_start
  AND e.type NOT IN ('entrevista', '1on1') AND e.status IS DISTINCT FROM 'cancelled'
  AND NOT EXISTS (SELECT 1 FROM public.attendance a WHERE a.event_id = e.id);
  IF v_count > 0 THEN
    v_live_anomalies := v_live_anomalies || jsonb_build_object(
      'rule', 'events_no_attendance', 'severity', 'warning',
      'description', v_count || ' eventos do ciclo vigente sem registro de presença', 'count', v_count);
  END IF;

  -- #1476 Onda 2: coorte operacional por engagement (junction {researcher,tribe_leader}), nao pelo cache.
  SELECT count(*) INTO v_count FROM public.members m
  WHERE m.is_active = true AND m.current_cycle_active = true AND m.tribe_id IS NULL
  AND EXISTS (SELECT 1 FROM public.v_member_operational_tiers vt
              WHERE vt.member_id = m.id AND vt.operational_tier IN ('researcher','tribe_leader'));
  IF v_count > 0 THEN
    v_live_anomalies := v_live_anomalies || jsonb_build_object(
      'rule', 'no_tribe_assigned', 'severity', 'warning',
      'description', v_count || ' pesquisadores/líderes ativos sem tribo atribuída', 'count', v_count);
  END IF;

  SELECT count(DISTINCT bia.member_id) INTO v_count
  FROM public.board_item_assignments bia
  JOIN public.members m ON m.id = bia.member_id
  JOIN public.board_items bi ON bi.id = bia.item_id
  WHERE m.is_active = false AND bi.status NOT IN ('done', 'archived');
  IF v_count > 0 THEN
    v_live_anomalies := v_live_anomalies || jsonb_build_object(
      'rule', 'inactive_with_open_cards', 'severity', 'warning',
      'description', v_count || ' pessoas inativas com card aberto no nome delas', 'count', v_count);
  END IF;

  SELECT count(*) INTO v_count FROM public.partner_entities
  WHERE follow_up_date IS NOT NULL AND follow_up_date < current_date - 7
  AND status NOT IN ('active', 'declined', 'inactive');
  IF v_count > 0 THEN
    v_live_anomalies := v_live_anomalies || jsonb_build_object(
      'rule', 'stale_partner_followups', 'severity', 'info',
      'description', v_count || ' parceiros com follow-up vencido >7 dias', 'count', v_count);
  END IF;

  SELECT count(*) INTO v_count FROM public.members
  WHERE is_active = true AND current_cycle_active = true AND auth_id IS NULL AND created_at < now() - interval '60 days';
  IF v_count > 0 THEN
    v_live_anomalies := v_live_anomalies || jsonb_build_object(
      'rule', 'never_logged_in', 'severity', 'info',
      'description', v_count || ' membros ativos há mais de 60 dias que nunca entraram na plataforma', 'count', v_count);
  END IF;

  SELECT jsonb_build_object(
    'checked_at', now(),
    'live_detection', v_live_anomalies,
    'pending', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', d.id, 'anomaly_type', d.anomaly_type, 'severity', d.severity,
        'description', d.description, 'context', d.context, 'detected_at', d.detected_at
      ) ORDER BY CASE d.severity WHEN 'critical' THEN 0 ELSE 1 END, d.detected_at DESC)
      FROM public.data_anomaly_log d WHERE d.auto_fixed = false AND d.severity IS DISTINCT FROM 'info'
    ), '[]'::jsonb),
    'summary', jsonb_build_object(
      'total_live', jsonb_array_length(v_live_anomalies),
      'live_critical', (SELECT count(*) FROM jsonb_array_elements(v_live_anomalies) x WHERE x->>'severity' = 'critical'),
      'live_warning', (SELECT count(*) FROM jsonb_array_elements(v_live_anomalies) x WHERE x->>'severity' = 'warning'),
      'live_info', (SELECT count(*) FROM jsonb_array_elements(v_live_anomalies) x WHERE x->>'severity' = 'info'),
      'total_logged_pending', (SELECT count(*) FROM public.data_anomaly_log WHERE auto_fixed = false AND severity IS DISTINCT FROM 'info'),
      'total_fixed', (SELECT count(*) FROM public.data_anomaly_log WHERE auto_fixed = true)
    )
  ) INTO v_result;

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.notify_project_charter_chain_approved()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_doc record;
  v_pmo record;
BEGIN
  IF NEW.status = 'approved' AND (OLD.status IS NULL OR OLD.status <> 'approved') THEN
    SELECT gd.id, gd.title, gd.doc_type, gd.initiative_id
    INTO v_doc
    FROM public.governance_documents gd
    WHERE gd.id = NEW.document_id AND gd.doc_type = 'project_charter';

    IF v_doc.id IS NULL THEN RETURN NEW; END IF;

    -- Pontos focais de PMO do capítulo sede (PMI-GO, para o TAP)
    FOR v_pmo IN
      SELECT id FROM public.members
      WHERE 'pmo_liaison' = ANY(designations) AND is_active = true AND chapter = 'PMI-GO'
    LOOP
      PERFORM public.create_notification(
        v_pmo.id, 'project_charter_approved',
        'governance_document', v_doc.id,
        'TAP aprovado: ' || v_doc.title, NEW.closed_by, NULL::text
      );
    END LOOP;

    -- Quem abriu a cadeia (GP do Núcleo)
    IF NEW.opened_by IS NOT NULL AND NEW.opened_by <> NEW.closed_by THEN
      PERFORM public.create_notification(
        NEW.opened_by, 'project_charter_approved',
        'governance_document', v_doc.id,
        'Seu TAP foi aprovado: ' || v_doc.title, NEW.closed_by, NULL::text
      );
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

-- Correcao automatica que reverteria mudancas de tribo feitas depois da ultima selecao.
DROP FUNCTION public.admin_detect_data_anomalies(boolean);
-- Curso CPMAI antigo: gravavam em tabelas que nao existem.
DROP FUNCTION public.enroll_in_cpmai_course(uuid, text, text, integer[]);
DROP FUNCTION public.submit_cpmai_mock_score(uuid, integer, integer, integer, text, text);
DROP FUNCTION public.update_cpmai_progress(uuid, text);
DROP FUNCTION public.get_cpmai_admin_dashboard(uuid);
-- Paineis e carga de metricas sem tela.
DROP FUNCTION public.exec_skills_radar();
DROP FUNCTION public.platform_activity_summary();
DROP FUNCTION public.publish_comms_metrics_batch(text, date);
-- Cifragem que nunca teve chave nem dado: phone_encrypted e pmi_id_encrypted estao vazias.
DROP FUNCTION public.encrypt_sensitive(text);
DROP FUNCTION public.decrypt_sensitive(bytea);
-- Escritas antigas de tribo, lembrete e acao de reuniao, substituidas.
DROP FUNCTION public.admin_upsert_tribe(integer, text, integer, text, text, boolean, uuid, text, text, text, text);
DROP FUNCTION public.admin_set_tribe_active(integer, boolean, text);
DROP FUNCTION public.admin_force_tribe_selection(uuid, integer);
DROP FUNCTION public.admin_remove_tribe_selection(uuid);
DROP FUNCTION public.send_attendance_reminders();
DROP FUNCTION public.manage_action_items(uuid, jsonb);

NOTIFY pgrst, 'reload schema';
