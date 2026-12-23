-- #2111: motivo e data do desligamento.
-- 1. "Falta de participação" entra na lista (GP, 23/12/2026): não é falta do voluntário e permite voltar.
-- 2. admin_offboard_member recusa motivo fora da lista em vez de gravar 'other'. O corpo parte da versão de 03/08/2026
--    (data efetiva), que é a que está no ar: o arquivo dela ordena antes do da #1200, que não tem a data.
-- 3. amend_offboarding_date corrige uma data já gravada, com justificativa e auditoria.
-- 4. O certificado de alumni deixa de imprimir o motivo da saída.

INSERT INTO public.offboard_reason_categories
  (code, label_pt, label_en, label_es, description_pt, is_volunteer_fault, preserves_return_eligibility, sort_order)
VALUES ('low_participation', 'Falta de participação', 'Lack of participation', 'Falta de participación',
        'Ausência prolongada ou afastamento das atividades, sem outro motivo informado. Não conta como falta do voluntário e não impede o retorno.',
        false, true, 75);

CREATE OR REPLACE FUNCTION public.admin_offboard_member(
  p_member_id uuid,
  p_new_status text,
  p_reason_category text,
  p_reason_detail text DEFAULT NULL::text,
  p_reassign_to uuid DEFAULT NULL::uuid,
  p_effective_date date DEFAULT NULL::date
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller             record;
  v_member             record;
  v_audit_id           uuid;
  v_new_role           text;
  v_items_reassigned   integer := 0;
  v_engagements_closed integer := 0;
  v_vol_terms_skipped  integer := 0;
  v_prev_status        text;
  v_reason_record      record;
  v_reason_code        text;
  v_certificate_id     uuid;
  v_certificate_code   text;
  v_emit_error         text;
  v_current_cycle_int  integer;
  v_effective_date     date;
  v_effective_ts       timestamptz;
  v_is_backdated       boolean;
BEGIN
  SELECT * INTO v_caller FROM public.members WHERE auth_id = auth.uid();
  IF NOT FOUND THEN RETURN jsonb_build_object('error','Not authenticated'); END IF;
  IF NOT public.can_by_member(v_caller.id, 'manage_member') THEN
    RETURN jsonb_build_object('error','Unauthorized: requires manage_member permission');
  END IF;

  -- data efetiva: nunca futura; NULL = comportamento legado (agora)
  IF p_effective_date IS NOT NULL AND p_effective_date > CURRENT_DATE THEN
    RETURN jsonb_build_object('error','Invalid p_effective_date: cannot be in the future');
  END IF;
  v_effective_date := COALESCE(p_effective_date, CURRENT_DATE);
  v_effective_ts   := COALESCE(p_effective_date::timestamptz, now());
  v_is_backdated   := (p_effective_date IS NOT NULL AND p_effective_date < CURRENT_DATE);

  IF p_new_status NOT IN ('alumni','inactive') THEN
    RETURN jsonb_build_object('error','Invalid status: ' || p_new_status);
  END IF;

  -- #2111: motivo fora da lista é recusado antes de qualquer escrita. Trocar por 'other' em silêncio fazia do erro de
  -- quem registra um dado plausível.
  SELECT code INTO v_reason_code FROM public.offboard_reason_categories WHERE code = p_reason_category AND is_active;
  IF v_reason_code IS NULL THEN
    RETURN jsonb_build_object('error', 'Invalid reason_category: ' || COALESCE(p_reason_category, '(vazio)')
                                       || '. Use um código ativo de offboard_reason_categories.');
  END IF;

  SELECT * INTO v_member FROM public.members WHERE id = p_member_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','Member not found'); END IF;

  v_prev_status := COALESCE(v_member.member_status,'active');

  IF v_prev_status = p_new_status THEN
    RETURN jsonb_build_object('error','Member is already ' || p_new_status);
  END IF;

  BEGIN
    PERFORM public.validate_status_transition(v_prev_status, p_new_status);
  EXCEPTION WHEN sqlstate '22023' THEN
    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
    VALUES (
      v_caller.id, 'member.status_transition_blocked', 'member', p_member_id,
      jsonb_build_object('attempted_from', v_prev_status, 'attempted_to', p_new_status),
      jsonb_build_object('error', SQLERRM, 'arm9_gate', 'validate_status_transition')
    );
    RETURN jsonb_build_object('error', SQLERRM, 'arm9_gate', 'validate_status_transition');
  END;

  v_new_role := CASE p_new_status
    WHEN 'alumni'   THEN 'alumni'
    WHEN 'inactive' THEN 'none'
  END;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (
    v_caller.id, 'member.status_transition', 'member', p_member_id,
    jsonb_strip_nulls(jsonb_build_object(
      'previous_status', v_prev_status, 'new_status', p_new_status,
      'previous_tribe_id', v_member.tribe_id
    )),
    jsonb_strip_nulls(jsonb_build_object(
      'reason_category', p_reason_category, 'reason_detail', p_reason_detail,
      'items_reassigned_to', p_reassign_to,
      'effective_date', v_effective_date,
      'recorded_at', now(),
      'backdated', v_is_backdated
    ))
  )
  RETURNING id INTO v_audit_id;

  IF v_member.operational_role IS DISTINCT FROM v_new_role THEN
    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
    VALUES (
      v_caller.id, 'member.role_change', 'member', p_member_id,
      jsonb_build_object(
        'field', 'operational_role',
        'old_value', to_jsonb(v_member.operational_role),
        'new_value', to_jsonb(v_new_role),
        'effective_date', v_effective_date
      ),
      jsonb_strip_nulls(jsonb_build_object(
        'change_type', 'role_changed',
        'reason', p_reason_detail,
        'authorized_by', v_caller.id
      ))
    );
  END IF;

  INSERT INTO public.member_offboarding_records (
    member_id, offboarded_at, offboarded_by,
    reason_category_code, reason_detail,
    tribe_id_at_offboard, chapter_at_offboard, cycle_code_at_offboard
  ) VALUES (
    p_member_id, v_effective_ts, v_caller.id,
    v_reason_code, NULLIF(TRIM(COALESCE(p_reason_detail, '')), ''),
    v_member.tribe_id, v_member.chapter,
    (SELECT cycle_code FROM public.cycles WHERE is_current = true ORDER BY cycle_start DESC LIMIT 1)
  )
  ON CONFLICT (member_id) DO NOTHING;

  UPDATE public.members SET
    member_status        = p_new_status,
    operational_role     = v_new_role,
    is_active            = false,
    designations         = '{}'::text[],
    offboarded_at        = v_effective_ts,
    offboarded_by        = v_caller.id,
    status_changed_at    = now(),
    status_change_reason = COALESCE(p_reason_detail, p_reason_category),
    updated_at           = now()
  WHERE id = p_member_id;

  IF v_member.person_id IS NOT NULL THEN
    UPDATE public.engagements SET
      status = 'offboarded', end_date = v_effective_date,
      revoked_at = now(), revoked_by = v_caller.person_id,
      revoke_reason = COALESCE(p_reason_detail, p_reason_category),
      updated_at = now()
    WHERE person_id = v_member.person_id AND status = 'active';
    GET DIAGNOSTICS v_engagements_closed = ROW_COUNT;
  END IF;

  IF p_reassign_to IS NOT NULL THEN
    UPDATE public.board_items SET assignee_id = p_reassign_to
    WHERE assignee_id = p_member_id AND status != 'archived';
    GET DIAGNOSTICS v_items_reassigned = ROW_COUNT;
  END IF;

  UPDATE public.onboarding_progress
  SET
    status = 'skipped',
    completed_at = now(),
    updated_at = now(),
    metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
      'completed_via', 'p234_322_offboarding_extension',
      'reason', 'offboarded_pre_signing',
      'offboarded_to_status', p_new_status,
      'offboarded_at', v_effective_ts,
      'migration', '20260805000019'
    )
  WHERE member_id = p_member_id
    AND step_key = 'volunteer_term'
    AND status = 'pending';
  GET DIAGNOSTICS v_vol_terms_skipped = ROW_COUNT;

  IF v_vol_terms_skipped > 0 THEN
    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes)
    VALUES (
      v_caller.id,
      'onboarding.volunteer_term_skipped_on_offboard',
      'member',
      p_member_id,
      jsonb_build_object(
        'rows_affected', v_vol_terms_skipped,
        'offboarded_to_status', p_new_status,
        'reason', 'offboarded_pre_signing',
        'migration', '20260805000019'
      )
    );
  END IF;

  -- ARM-9 G3: auto-emit alumni_recognition certificate
  -- #2111: o motivo da saída fica no registro interno. O certificado é documento que a pessoa divulga.
  IF p_new_status = 'alumni' AND p_reason_category IS NOT NULL THEN
    SELECT * INTO v_reason_record FROM public.offboard_reason_categories
    WHERE code = p_reason_category;

    IF FOUND AND v_reason_record.preserves_return_eligibility = true THEN
      BEGIN
        SELECT COALESCE(NULLIF(regexp_replace(cycle_code, '[^0-9]', '', 'g'), '')::int, 3)
        INTO v_current_cycle_int
        FROM public.cycles WHERE is_current = true LIMIT 1;
        v_current_cycle_int := COALESCE(v_current_cycle_int, 3);

        v_certificate_code := 'CERT-' || extract(year FROM v_effective_ts)::text || '-' || upper(substr(md5(random()::text), 1, 6));

        INSERT INTO public.certificates (
          member_id, type, title, description, cycle, function_role,
          language, issued_by, verification_code, issued_at, source
        ) VALUES (
          p_member_id,
          'alumni_recognition',
          'Reconhecimento Alumni — Núcleo IA & GP',
          'Em reconhecimento à contribuição como voluntário(a) ao programa Núcleo IA & GP. Saída amigável em ' || to_char(v_effective_ts, 'DD/MM/YYYY') || '. Elegível para retorno via re-engagement pipeline.',
          v_current_cycle_int,
          v_member.operational_role,
          'pt-BR',
          v_caller.id,
          v_certificate_code,
          now(),
          'arm9_g3_auto_emit'
        )
        RETURNING id INTO v_certificate_id;

        PERFORM public.create_notification(
          p_member_id,
          'certificate_issued',
          'Certificado Alumni emitido',
          'Você recebeu o certificado Reconhecimento Alumni — válido para perfil profissional e LinkedIn.',
          '/gamification',
          'certificate',
          v_certificate_id
        );
      EXCEPTION WHEN OTHERS THEN
        v_emit_error := SQLERRM;
        v_certificate_id := NULL;
        INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
        VALUES (
          v_caller.id, 'arm9.alumni_badge_emit_failed', 'member', p_member_id,
          jsonb_build_object('reason_category', p_reason_category),
          jsonb_build_object('error', v_emit_error)
        );
      END;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'audit_id', v_audit_id,
    'transition_id', v_audit_id,
    'member_name', v_member.name,
    'previous_status', v_prev_status,
    'new_status', p_new_status,
    'new_role', v_new_role,
    'effective_date', v_effective_date,
    'recorded_at', now(),
    'backdated', v_is_backdated,
    'items_reassigned', v_items_reassigned,
    'engagements_closed', v_engagements_closed,
    'vol_terms_skipped', v_vol_terms_skipped,
    'designations_cleared', COALESCE(array_length(v_member.designations,1),0),
    'alumni_certificate_id', v_certificate_id,
    'alumni_certificate_emit_error', v_emit_error
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_offboard_member(uuid, text, text, text, uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_offboard_member(uuid, text, text, text, uuid, date) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.amend_offboarding_date(p_member_id uuid, p_new_date date, p_justification text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_caller uuid;
  v_rec record;
  v_member record;
  v_old date;
  v_just text := btrim(COALESCE(p_justification, ''));
  v_cadastro boolean := false;
  v_vinculos int := 0;
  v_cert boolean;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active;
  IF v_caller IS NULL OR NOT public.can_by_member(v_caller, 'manage_member') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;
  IF p_new_date IS NULL OR p_new_date > CURRENT_DATE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_date');
  END IF;
  IF length(v_just) < 10 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'justification_required');
  END IF;

  SELECT r.id, r.offboarded_at INTO v_rec
    FROM public.member_offboarding_records r WHERE r.member_id = p_member_id FOR UPDATE;
  IF v_rec.id IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'record_not_found'); END IF;
  v_old := v_rec.offboarded_at::date;
  IF v_old = p_new_date THEN RETURN jsonb_build_object('ok', false, 'reason', 'same_date'); END IF;

  SELECT m.person_id, m.member_status, m.offboarded_at INTO v_member FROM public.members m WHERE m.id = p_member_id;
  -- O vínculo encerrado por este desligamento é o que terminou na mesma data. Data anterior ao início dele não existe.
  IF EXISTS (SELECT 1 FROM public.engagements e
              WHERE e.person_id = v_member.person_id AND e.status = 'offboarded' AND e.end_date = v_old
                AND e.start_date > p_new_date) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'before_engagement_start');
  END IF;

  UPDATE public.member_offboarding_records SET offboarded_at = p_new_date::timestamptz WHERE id = v_rec.id;
  -- O cadastro só acompanha quando guarda a mesma data: quem voltou, ou mudou de status depois, tem outra história ali.
  UPDATE public.members SET offboarded_at = p_new_date::timestamptz, updated_at = now()
   WHERE id = p_member_id AND member_status IN ('alumni', 'inactive') AND offboarded_at::date = v_old;
  v_cadastro := FOUND;
  UPDATE public.engagements SET end_date = p_new_date, updated_at = now()
   WHERE person_id = v_member.person_id AND status = 'offboarded' AND end_date = v_old;
  GET DIAGNOSTICS v_vinculos = ROW_COUNT;
  -- O certificado de alumni é documento entregue: o texto dele não muda aqui, e quem corrige fica sabendo.
  v_cert := EXISTS (SELECT 1 FROM public.certificates c
                     WHERE c.member_id = p_member_id AND c.type = 'alumni_recognition'
                       AND c.description LIKE '%' || to_char(v_old, 'DD/MM/YYYY') || '%');

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (v_caller, 'offboarding.date_amended', 'member', p_member_id,
          jsonb_build_object('before', v_old, 'after', p_new_date),
          jsonb_build_object('issue', 2111, 'record_id', v_rec.id, 'justification', v_just, 'member_updated', v_cadastro,
                             'engagements_updated', v_vinculos, 'certificate_keeps_old_date', v_cert));
  RETURN jsonb_build_object('ok', true, 'before', v_old, 'after', p_new_date, 'member_updated', v_cadastro,
                            'engagements_updated', v_vinculos, 'certificate_keeps_old_date', v_cert);
END;
$function$;

REVOKE ALL ON FUNCTION public.amend_offboarding_date(uuid, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.amend_offboarding_date(uuid, date, text) TO authenticated;
