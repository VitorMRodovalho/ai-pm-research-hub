-- #3300 fatia 3 (GP 17/12/2026): validade do termo calculada, não lembrada.
--
-- O período impresso no termo veio, em boa parte dos termos, da candidatura de janeiro (period_source
-- application_match), e não do vínculo. Medido em 17/12/2026: das 103 cópias entregues por e-mail em 15 e 16/12,
-- 34 mostram um fim em 2026 para quem tem vínculo de voluntário que segue depois de 2026. Um voluntário leu a data
-- e concluiu que teria de se candidatar de novo.
--
-- _volunteer_term_validity(member) responde, por pessoa, com a mesma regra para todos os leitores:
--   state: 'sem_vinculo'     nenhum vínculo de voluntário ativo
--          'ausente'         vínculo ativo e nenhum termo emitido e não revogado
--          'inconsistente'   termo vale (T2), mas o cabeçalho diz guest ou termina antes do vínculo
--          'versao_anterior' termo vale (T2), assinado sobre versão anterior do modelo
--          'valido'          termo na versão vigente, cabeçalho coerente com o vínculo
--   valid: há termo emitido e não revogado (decisão T2 de 11/12: o erro está no cabeçalho, não no documento)
--   valid_until: o maior fim entre os vínculos de voluntário ativos (vigência vem do VEP, Decisão 8)
-- O documento assinado não muda. O texto genérico, sem período, é a fatia 2, depois do jurídico.

CREATE OR REPLACE FUNCTION public._volunteer_term_validity(p_member_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_ate date;
  v_vinculos int;
  v_termo record;
  v_versao_atual text;
  v_fim_cabecalho date;
  v_cabecalho_desatualizado boolean := false;
  v_versao_anterior boolean := false;
  v_estado text;
BEGIN
  SELECT max(e.end_date), count(*)::int INTO v_ate, v_vinculos
    FROM public.engagements e
    JOIN public.persons p ON p.id = e.person_id
   WHERE p.legacy_member_id = p_member_id AND e.kind = 'volunteer' AND e.status = 'active';

  SELECT c.id, c.period_end, c.function_role, c.content_snapshot ->> 'body_version_id' AS body_version_id
    INTO v_termo
    FROM public.certificates c
   WHERE c.member_id = p_member_id AND c.type = 'volunteer_agreement'
     AND c.status = 'issued' AND c.revoked_at IS NULL
   ORDER BY c.issued_at DESC LIMIT 1;

  SELECT gd.current_version_id::text INTO v_versao_atual
    FROM public.governance_documents gd
   WHERE gd.doc_type = 'volunteer_term_template' AND gd.status = 'active'
   ORDER BY gd.created_at DESC LIMIT 1;

  IF v_termo.id IS NOT NULL THEN
    v_fim_cabecalho := CASE WHEN v_termo.period_end ~ '^\d{4}-\d{2}-\d{2}$' THEN v_termo.period_end::date END;
    v_cabecalho_desatualizado := v_termo.function_role = 'guest'
      OR (v_ate IS NOT NULL AND (v_fim_cabecalho IS NULL OR v_fim_cabecalho < v_ate));
    -- Sem modelo ativo (pausa de assinatura), não há versão vigente para comparar.
    v_versao_anterior := v_versao_atual IS NOT NULL AND v_termo.body_version_id IS DISTINCT FROM v_versao_atual;
  END IF;

  v_estado := CASE
    WHEN v_vinculos = 0 THEN 'sem_vinculo'
    WHEN v_termo.id IS NULL THEN 'ausente'
    WHEN v_cabecalho_desatualizado THEN 'inconsistente'
    WHEN v_versao_anterior THEN 'versao_anterior'
    ELSE 'valido'
  END;

  RETURN jsonb_build_object(
    'state', v_estado,
    'valid', v_termo.id IS NOT NULL,
    'valid_until', v_ate,
    'certificate_id', v_termo.id,
    'header_period_end', v_fim_cabecalho,
    'header_outdated', v_cabecalho_desatualizado,
    'previous_version', v_versao_anterior);
END;
$function$;

REVOKE ALL ON FUNCTION public._volunteer_term_validity(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.check_my_tcv_readiness()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_member record;
  v_missing text[] := '{}';
  v_has_signed boolean;
  v_validade jsonb;
BEGIN
  SELECT id, name, operational_role, pmi_id, phone, address, city, state, country, birth_date
  INTO v_member
  FROM members WHERE auth_id = auth.uid();
  IF v_member.id IS NULL THEN
    RETURN jsonb_build_object('error', 'not_authenticated');
  END IF;

  -- Skip check for roles that don't require TCV (sponsors, observers, liaisons),
  -- but ONLY when the member has no operational engagement. A dual-hat member whose
  -- display cache collapsed to an exempt label (e.g. chapter_liaison) yet holds an
  -- active operational tier via engagement must still sign (#1477, carve-out route A).
  IF v_member.operational_role IN ('sponsor', 'chapter_liaison', 'observer', 'candidate', 'visitor')
     AND NOT EXISTS (
       SELECT 1 FROM public.v_member_operational_tiers t WHERE t.member_id = v_member.id
     ) THEN
    RETURN jsonb_build_object('applicable', false, 'reason', 'role_exempt');
  END IF;

  -- Already signed?
  SELECT EXISTS (
    SELECT 1 FROM certificates
    WHERE member_id = v_member.id AND type = 'volunteer_agreement'
      AND status = 'issued' AND revoked_at IS NULL  -- #3300: not scoped to the calendar year
  ) INTO v_has_signed;

  IF v_has_signed THEN
    -- #3300 fatia 3: a vigência vem do vínculo de voluntário, nunca do período impresso no termo. Quem
    -- assinou vê "válido até o fim do seu vínculo" e, se o cabeçalho do PDF ficou para trás, o aviso.
    v_validade := public._volunteer_term_validity(v_member.id);
    RETURN jsonb_build_object('applicable', true, 'signed', true, 'missing_fields', '[]'::jsonb,
      'term_state', v_validade ->> 'state',
      'valid_until', v_validade -> 'valid_until',
      'header_outdated', COALESCE((v_validade ->> 'header_outdated')::boolean, false),
      'certificate_id', v_validade -> 'certificate_id');
  END IF;

  -- Check required fields
  IF v_member.pmi_id IS NULL OR length(trim(v_member.pmi_id)) = 0 THEN
    v_missing := array_append(v_missing, 'pmi_id');
  END IF;
  IF v_member.phone IS NULL OR length(trim(v_member.phone)) = 0 THEN
    v_missing := array_append(v_missing, 'phone');
  END IF;
  IF v_member.address IS NULL OR length(trim(v_member.address)) = 0 THEN
    v_missing := array_append(v_missing, 'address');
  END IF;
  IF v_member.city IS NULL OR length(trim(v_member.city)) = 0 THEN
    v_missing := array_append(v_missing, 'city');
  END IF;
  IF v_member.state IS NULL OR length(trim(v_member.state)) = 0 THEN
    v_missing := array_append(v_missing, 'state');
  END IF;
  IF v_member.country IS NULL OR length(trim(v_member.country)) = 0 THEN
    v_missing := array_append(v_missing, 'country');
  END IF;
  IF v_member.birth_date IS NULL THEN
    v_missing := array_append(v_missing, 'birth_date');
  END IF;

  RETURN jsonb_build_object(
    'applicable', true,
    'signed', false,
    'ready_to_sign', array_length(v_missing, 1) IS NULL,
    'missing_fields', to_jsonb(coalesce(v_missing, '{}'::text[])),
    'missing_count', coalesce(array_length(v_missing, 1), 0)
  );
END;
$function$;


CREATE OR REPLACE FUNCTION public.get_volunteer_agreement_status()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_result jsonb;
  v_caller_id uuid;
  v_caller_chapter text;
  v_caller_person_id uuid;
  v_is_manage_member boolean;
  v_is_chapter_board boolean;
  v_is_vol_director boolean;
  v_can_counter_sign boolean;
  v_caller_is_contracting boolean;
  v_route_director boolean;
  v_route_president boolean;
  v_director_vacant boolean;
BEGIN
  SELECT m.id, m.chapter, m.person_id
    INTO v_caller_id, v_caller_chapter, v_caller_person_id
  FROM public.members m WHERE m.auth_id = auth.uid();

  IF v_caller_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  v_is_manage_member := public.can_by_member(v_caller_id, 'manage_member');
  v_is_chapter_board := EXISTS (
    SELECT 1 FROM public.auth_engagements ae
    WHERE ae.person_id = v_caller_person_id
      AND ae.kind = 'chapter_board'
      AND ae.status = 'active'
  );
  -- WS-3: sede volunteer-director designation = program-wide read of the roster (function-anchored).
  v_is_vol_director := EXISTS (
    SELECT 1 FROM public.members m
    WHERE m.id = v_caller_id AND 'voluntariado_director' = ANY(m.designations)
  );

  IF NOT v_is_manage_member AND NOT v_is_chapter_board AND NOT v_is_vol_director THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  -- #2726: mirror counter_sign_certificate as it is AFTER #2104, not the gate #2104 replaced. The
  -- term is counter-signed by the contracting chapter's volunteer director (ordinary route) or, by
  -- escalation, by the contracting chapter's presidency (chapter_board + legal_signer) when the term
  -- belongs to the director or the post is vacant; never by the holder of the term; manage_member
  -- is not a route (PM decision 30/08). The global flag says only that SOME route exists for this
  -- caller; the per-row 'can_counter_sign' in 'members' decides each term.
  v_caller_is_contracting := EXISTS (
    SELECT 1 FROM public.partner_chapters pc
    JOIN public.chapter_registry cr ON cr.chapter_code = pc.registry_chapter_code
    WHERE pc.chapter_code = v_caller_chapter
      AND cr.is_contracting_chapter);
  v_route_director := v_caller_is_contracting AND EXISTS (
    SELECT 1 FROM public.members m
    WHERE m.id = v_caller_id
      AND 'voluntariado_director' = ANY(COALESCE(m.designations, ARRAY[]::text[])));
  v_route_president := v_caller_is_contracting AND EXISTS (
    SELECT 1 FROM public.members m
    WHERE m.id = v_caller_id
      AND 'chapter_board' = ANY(COALESCE(m.designations, ARRAY[]::text[]))
      AND 'legal_signer' = ANY(COALESCE(m.designations, ARRAY[]::text[])));
  v_director_vacant := NOT EXISTS (
    SELECT 1 FROM public.members m3
    JOIN public.partner_chapters pc ON pc.chapter_code = m3.chapter
    JOIN public.chapter_registry cr ON cr.chapter_code = pc.registry_chapter_code
    WHERE m3.is_active
      AND cr.is_contracting_chapter
      AND 'voluntariado_director' = ANY(COALESCE(m3.designations, ARRAY[]::text[])));

  v_can_counter_sign := v_route_director OR v_route_president;

  SELECT jsonb_build_object(
    'generated_at', now(),
    'caller_chapter', v_caller_chapter,
    'is_manager', v_is_manage_member,
    'can_counter_sign', v_can_counter_sign,
    'summary', (
      SELECT jsonb_build_object(
        'total_eligible', count(*),
        'signed', count(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
          AND c.status = 'issued'
        )),
        'unsigned', count(*) FILTER (WHERE NOT EXISTS (
          SELECT 1 FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
          AND c.status = 'issued'
        )),
        'not_verified', count(*) FILTER (WHERE m.pmi_id_verified IS NOT TRUE),
        'pct', ROUND(
          count(*) FILTER (WHERE EXISTS (
            SELECT 1 FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
            AND c.status = 'issued'
          ))::numeric / NULLIF(count(*), 0) * 100, 1
        )
      )
      FROM public.members m WHERE m.is_active
      AND EXISTS (
        SELECT 1 FROM public.auth_engagements ae
        WHERE ae.person_id = m.person_id AND ae.kind = 'volunteer' AND ae.status = 'active'
      )
      AND (v_is_manage_member OR v_is_vol_director OR m.chapter = v_caller_chapter)
    ),
    'by_chapter', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'chapter', sub.chapter, 'total', sub.total, 'signed', sub.signed, 'unsigned', sub.total - sub.signed
      ) ORDER BY sub.chapter), '[]'::jsonb)
      FROM (
        SELECT m.chapter, count(*) as total,
          count(*) FILTER (WHERE EXISTS (
            SELECT 1 FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
            AND c.status = 'issued'
          )) as signed
        FROM public.members m WHERE m.is_active
        AND EXISTS (
          SELECT 1 FROM public.auth_engagements ae
          WHERE ae.person_id = m.person_id AND ae.kind = 'volunteer' AND ae.status = 'active'
        )
        AND (v_is_manage_member OR v_is_vol_director OR m.chapter = v_caller_chapter)
        GROUP BY m.chapter
      ) sub
    ),
    'focal_points', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', m.id, 'name', m.name, 'chapter', m.chapter, 'role', m.operational_role
      ) ORDER BY m.chapter, m.name), '[]'::jsonb)
      FROM public.members m WHERE m.is_active AND 'chapter_board' = ANY(m.designations)
      AND (v_is_manage_member OR v_is_vol_director OR m.chapter = v_caller_chapter)
    ),
    'template', (
      -- #1187: read the version label through current_version_id (SSOT of the ratified body);
      -- gd.version is a maintained cache stamped by activate_volunteer_term_version.
      SELECT jsonb_build_object('id', gd.id, 'title', gd.title,
        'version', COALESCE(dv.version_label, gd.version), 'content', gd.content)
      FROM public.governance_documents gd
      LEFT JOIN public.document_versions dv ON dv.id = gd.current_version_id
      WHERE gd.doc_type = 'volunteer_term_template' AND gd.status = 'active'
      ORDER BY gd.created_at DESC LIMIT 1
    ),
    'members', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', m.id, 'name', m.name, 'email', m.email, 'chapter', m.chapter,
        -- #2106: a linha de quem ja saiu aparece so pelo termo pendente; a tela marca isso
        'is_active', m.is_active,
        'has_volunteer_engagement', EXISTS (
          SELECT 1 FROM public.auth_engagements ae
          WHERE ae.person_id = m.person_id AND ae.kind = 'volunteer' AND ae.status = 'active'
        ),
        'tribe_id', m.tribe_id, 'role', m.operational_role,
        'pmi_id_verified', COALESCE(m.pmi_id_verified, false),
        'cycle_code', (
          SELECT mch.cycle_code FROM public.member_cycle_history mch
          WHERE mch.member_id = m.id AND mch.is_active
          ORDER BY mch.cycle_start DESC LIMIT 1
        ),
        'cycle_start', (
          SELECT mch.cycle_start FROM public.member_cycle_history mch
          WHERE mch.member_id = m.id AND mch.is_active
          ORDER BY mch.cycle_start DESC LIMIT 1
        ),
        'cycle_end', (
          SELECT mch.cycle_end FROM public.member_cycle_history mch
          WHERE mch.member_id = m.id AND mch.is_active
          ORDER BY mch.cycle_start DESC LIMIT 1
        ),
        'contract_start', (
          SELECT c.period_start FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
          AND c.status = 'issued'
          ORDER BY c.issued_at DESC LIMIT 1
        ),
        'contract_end', (
          SELECT c.period_end FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
          AND c.status = 'issued'
          ORDER BY c.issued_at DESC LIMIT 1
        ),
        'signed', EXISTS (
          SELECT 1 FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
          AND c.status = 'issued'
        ),
        'signed_at', (
          SELECT c.issued_at FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
          AND c.status = 'issued'
          ORDER BY c.issued_at DESC LIMIT 1
        ),
        -- #2726: read from the SAME term the button acts on (the most recent issued one), not from
        -- any issued term (#3300: no longer scoped to the calendar year): with two issued terms, the old counter-signed one
        -- marked the row complete and hid the button for the new one.
        'counter_signed', COALESCE((
          SELECT c.counter_signed_at IS NOT NULL FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
          AND c.status = 'issued'
          ORDER BY c.issued_at DESC LIMIT 1
        ), false),
        'counter_signed_at', (
          SELECT c.counter_signed_at FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
          AND c.status = 'issued'
          ORDER BY c.issued_at DESC LIMIT 1
        ),
        'verification_code', (
          SELECT c.verification_code FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
          AND c.status = 'issued'
          ORDER BY c.issued_at DESC LIMIT 1
        ),
        'agreement_cert_id', (
          SELECT c.id FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
          AND c.status IN ('issued', 'rejected')
          ORDER BY c.issued_at DESC LIMIT 1
        ),
        'agreement_status', (
          SELECT c.status FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
          AND c.status IN ('issued', 'rejected')
          ORDER BY c.issued_at DESC LIMIT 1
        ),
        'agreement_template_id', (
          SELECT c.template_id FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
          AND c.status = 'issued'
          ORDER BY c.issued_at DESC LIMIT 1
        ),
        -- #3300 fatia 3: validade calculada (válido / versão anterior / ausente / inconsistente / sem vínculo)
        -- e a vigência real, lida do vínculo de voluntário e não do cabeçalho do termo.
        'term_validity', public._volunteer_term_validity(m.id),
        'agreement_version', (
          SELECT gd.version FROM public.certificates c
          LEFT JOIN public.governance_documents gd ON gd.id::text = c.template_id
          WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
          AND c.status = 'issued'
          ORDER BY c.issued_at DESC LIMIT 1
        ),
        -- #1191: reissued term awaiting re-signature ≠ never signed. superseded cert present + no
        -- issued cert (#3300: no calendar-year scope) ⇒ the manager reissued and the volunteer
        -- has not re-signed yet (role cache stays guest by design until then).
        'reissue_pending', (
          EXISTS (
            SELECT 1 FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
            AND c.status = 'superseded'
          )
          AND NOT EXISTS (
            SELECT 1 FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
            AND c.status = 'issued'
          )
        ),
        'reissued_at', (
          SELECT c.updated_at FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
          AND c.status = 'superseded'
          ORDER BY c.updated_at DESC LIMIT 1
        ),
        -- #2726: can THIS caller counter-sign THIS member's term? Same predicate as
        -- counter_sign_certificate: never the holder; the director route; or the presidency by
        -- escalation when the holder is the contracting chapter's director or the post is vacant.
        'can_counter_sign', (
          m.id IS DISTINCT FROM v_caller_id
          AND (
            v_route_director
            OR (v_route_president AND (
              v_director_vacant
              OR EXISTS (
                SELECT 1 FROM public.partner_chapters pc
                JOIN public.chapter_registry cr ON cr.chapter_code = pc.registry_chapter_code
                WHERE pc.chapter_code = m.chapter
                  AND cr.is_contracting_chapter
                  AND 'voluntariado_director' = ANY(COALESCE(m.designations, ARRAY[]::text[])))
            ))
          )
        )
      ) ORDER BY m.chapter, m.name), '[]'::jsonb)
      FROM public.members m WHERE (
        (m.is_active AND EXISTS (
          SELECT 1 FROM public.auth_engagements ae
          WHERE ae.person_id = m.person_id AND ae.kind = 'volunteer' AND ae.status = 'active'
        ))
        -- #2726: a signed term still waiting for counter-signature is listed even when
        -- the holder has no active 'volunteer' engagement (the contracting chapter's own director
        -- holds chapter_board); otherwise nobody sees it and the escalation route has no screen.
        -- #2106: population by INSTRUMENT, also when the holder is no longer active (served and left):
        -- decisao do PM (30/08) era consertar a populacao antes dos atos retroativos, com rastro.
        OR EXISTS (
          SELECT 1 FROM public.certificates c WHERE c.member_id = m.id AND c.type = 'volunteer_agreement'
          AND c.status = 'issued'
          AND c.counter_signed_at IS NULL
        )
      )
      AND (v_is_manage_member OR v_is_vol_director OR m.chapter = v_caller_chapter)
    )
  ) INTO v_result;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_volunteer_agreement_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_volunteer_agreement_status() TO authenticated;
