-- #3300 slice 1: the volunteer term no longer expires with the calendar year.
-- Six functions compared the term with EXTRACT(YEAR FROM now()); on 01/01/2027 every volunteer
-- who signed in 2026 would read as unsigned in the panel and profile, and could sign the same
-- text again. Validity is now "issued and not revoked", whatever the year. Text, PDF and the
-- version gate are untouched (slice 2, after the legal review). Bodies taken from the live
-- definitions on 2026-12-11 and changed only where marked #3300.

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
      FROM public.members m WHERE m.is_active
      AND (
        EXISTS (
          SELECT 1 FROM public.auth_engagements ae
          WHERE ae.person_id = m.person_id AND ae.kind = 'volunteer' AND ae.status = 'active'
        )
        -- #2726: a signed term still waiting for counter-signature is listed even when
        -- the holder has no active 'volunteer' engagement (the contracting chapter's own director
        -- holds chapter_board); otherwise nobody sees it and the escalation route has no screen.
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

CREATE OR REPLACE FUNCTION public.sign_volunteer_agreement(p_language text DEFAULT 'pt-BR'::text, p_signed_ip text DEFAULT NULL::text, p_signed_user_agent text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_member record; v_template record; v_cert_id uuid; v_code text; v_hash text;
  v_content jsonb; v_cycle int; v_existing uuid; v_issuer_id uuid; v_vep record;
  v_period_start date; v_period_end date;
  v_member_role_for_vep text; v_history record; v_source text;
  v_missing_fields text[] := '{}';
  v_engagement_updated boolean := false;
  v_chapter_cnpj text; v_chapter_legal_name text;
  v_contracting_code text;
  v_chapter_cnpj_source text := 'chapter_registry';
  v_issuer_basis text := 'contracting_chapter_board';
  v_ip inet := NULL;
  v_html_body text; v_body_version_label text; v_chapter_display text;
  v_eng record;
  v_function_role text;
  v_function_role_source text := 'operational_role_cache';
  v_gate jsonb;
BEGIN
  p_signed_user_agent := left(p_signed_user_agent, 500);

  SELECT m.id, m.name, m.email, m.operational_role, m.pmi_id, m.chapter,
    m.phone, m.address, m.city, m.state, m.country, m.birth_date,
    m.pmi_id_verified,
    t.name as tribe_name
  INTO v_member
  FROM members m LEFT JOIN tribes t ON t.id = public.get_member_tribe(m.id)
  WHERE m.auth_id = auth.uid();
  IF v_member.id IS NULL THEN RETURN jsonb_build_object('error', 'not_authenticated'); END IF;

  IF v_member.pmi_id IS NULL OR length(trim(v_member.pmi_id)) = 0 THEN
    v_missing_fields := array_append(v_missing_fields, 'pmi_id');
  END IF;
  IF v_member.phone IS NULL OR length(trim(v_member.phone)) = 0 THEN
    v_missing_fields := array_append(v_missing_fields, 'phone');
  END IF;
  IF v_member.address IS NULL OR length(trim(v_member.address)) = 0 THEN
    v_missing_fields := array_append(v_missing_fields, 'address');
  END IF;
  IF v_member.city IS NULL OR length(trim(v_member.city)) = 0 THEN
    v_missing_fields := array_append(v_missing_fields, 'city');
  END IF;
  IF v_member.state IS NULL OR length(trim(v_member.state)) = 0 THEN
    v_missing_fields := array_append(v_missing_fields, 'state');
  END IF;
  IF v_member.country IS NULL OR length(trim(v_member.country)) = 0 THEN
    v_missing_fields := array_append(v_missing_fields, 'country');
  END IF;
  IF v_member.birth_date IS NULL THEN
    v_missing_fields := array_append(v_missing_fields, 'birth_date');
  END IF;

  -- #2585: portao de filiacao, so no primeiro termo (renovacao ja tem afiliacao primaria).
  IF v_member.operational_role = 'guest' THEN
    v_gate := public.affiliation_gate(v_member.id);
    IF NOT COALESCE((v_gate ->> 'open')::boolean, false) THEN
      RETURN jsonb_build_object(
        'error', 'affiliation_required',
        'gate', v_gate,
        'message', 'O Núcleo é benefício de filiados a um dos capítulos participantes. Precisamos da sua filiação verificada antes do Termo de Voluntariado.'
      );
    END IF;
  END IF;

  IF array_length(v_missing_fields, 1) > 0 THEN
    RETURN jsonb_build_object(
      'error', 'profile_incomplete',
      'message', 'Você precisa completar seu perfil antes de assinar o Termo de Voluntariado.',
      'missing_fields', to_jsonb(v_missing_fields),
      'profile_url', '/profile'
    );
  END IF;

  SELECT cr.cnpj, cr.legal_name, cr.chapter_code
    INTO v_chapter_cnpj, v_chapter_legal_name, v_contracting_code
  FROM chapter_registry cr
  WHERE cr.is_contracting_chapter = true AND cr.is_active = true
  LIMIT 1;

  IF v_chapter_cnpj IS NULL THEN
    v_chapter_cnpj := '06.065.645/0001-99';
    v_chapter_legal_name := 'PMI Goias';
    v_contracting_code := 'GO';
    v_chapter_cnpj_source := 'hardcoded_emergency_fallback';
  END IF;

  v_cycle := EXTRACT(YEAR FROM now())::int;
  -- #3300: the term is valid while issued and not revoked, whatever the calendar year. v_cycle
  -- still labels the new certificate and picks the VEP posting for the period, never validity.
  SELECT id INTO v_existing FROM certificates
  WHERE member_id = v_member.id AND type = 'volunteer_agreement' AND status = 'issued'
    AND revoked_at IS NULL
  ORDER BY issued_at DESC LIMIT 1;
  IF v_existing IS NOT NULL THEN RETURN jsonb_build_object('error', 'already_signed', 'certificate_id', v_existing); END IF;

  SELECT * INTO v_template FROM governance_documents
  WHERE doc_type = 'volunteer_term_template' AND status = 'active'
  ORDER BY created_at DESC LIMIT 1;
  IF v_template.id IS NULL THEN RETURN jsonb_build_object('error', 'template_not_found'); END IF;

  SELECT dv.content_html, dv.version_label INTO v_html_body, v_body_version_label
  FROM document_versions dv WHERE dv.id = v_template.current_version_id;
  IF v_html_body IS NULL OR length(btrim(v_html_body)) = 0 THEN
    RETURN jsonb_build_object('error', 'approved_body_unavailable',
      'message', 'A versão aprovada do Termo não possui corpo HTML. Ative uma versão aprovada da cadeia via activate_volunteer_term_version.',
      'template_id', v_template.id, 'version_id', v_template.current_version_id);
  END IF;

  v_chapter_display := COALESCE(
    NULLIF((regexp_match(v_chapter_legal_name, '\(([^)]+)\)\s*$'))[1], ''),
    v_chapter_legal_name);
  v_html_body := replace(v_html_body, '{chapterName}', v_chapter_display);

  SELECT id INTO v_issuer_id FROM members
  WHERE chapter = 'PMI-' || v_contracting_code AND 'chapter_board' = ANY(designations) AND is_active = true
  ORDER BY operational_role = 'sponsor' DESC LIMIT 1;
  IF v_issuer_id IS NULL THEN
    SELECT id INTO v_issuer_id FROM members WHERE operational_role = 'manager' AND is_active = true LIMIT 1;
    v_issuer_basis := 'manager_fallback';
  END IF;

  -- #1175 F5: the ACTIVE volunteer engagement is the authoritative record for the
  -- volunteer's function and service vigency (ADR-0006/0007). The operational_role
  -- cache is structurally 'guest' for a first-time signer (the term gate flips it
  -- only AFTER this signature), so it must never be the primary source of a legal
  -- snapshot. Fallback to the cache only when no active engagement exists.
  SELECT e.role, e.start_date, e.end_date INTO v_eng
  FROM engagements e
  JOIN persons p ON p.id = e.person_id
  WHERE p.legacy_member_id = v_member.id
    AND e.kind = 'volunteer' AND e.status = 'active'
  ORDER BY e.granted_at DESC LIMIT 1;

  IF v_eng.role IS NOT NULL THEN
    v_function_role := v_eng.role;
    v_function_role_source := 'engagement';
  ELSE
    v_function_role := v_member.operational_role;
  END IF;

  -- Tolerates both vocabularies (engagement roles and operational_role cache values).
  v_member_role_for_vep := CASE
    WHEN v_function_role IN ('manager', 'deputy_manager') THEN 'manager'
    WHEN v_function_role IN ('tribe_leader', 'leader') THEN 'leader'
    ELSE 'researcher'
  END;

  -- VEP opportunity lookup kept regardless of the period source: it feeds the snapshot
  -- metadata (vep_opportunity_id / vep_title) and the period fallback chain.
  SELECT vo.* INTO v_vep FROM selection_applications sa
  JOIN vep_opportunities vo ON vo.opportunity_id = sa.vep_opportunity_id
  WHERE lower(trim(sa.email)) = lower(trim(v_member.email))
    AND vo.role_default = v_member_role_for_vep
    AND EXTRACT(YEAR FROM vo.start_date) = v_cycle
  ORDER BY sa.created_at DESC LIMIT 1;

  IF v_eng.start_date IS NOT NULL AND v_eng.end_date IS NOT NULL THEN
    -- #1175 F5: the engagement vigency is the member's ACTUAL service period (end_date
    -- fed by VEP serviceEndDateUTC, Decision 8) — it wins over the opportunity window.
    v_period_start := v_eng.start_date; v_period_end := v_eng.end_date; v_source := 'engagement_vigency';
  ELSIF v_vep.opportunity_id IS NOT NULL THEN
    v_period_start := v_vep.start_date; v_period_end := v_vep.end_date; v_source := 'application_match';
  ELSE
    SELECT vo.* INTO v_vep FROM selection_applications sa
    JOIN vep_opportunities vo ON vo.opportunity_id = sa.vep_opportunity_id
    WHERE lower(trim(sa.email)) = lower(trim(v_member.email))
      AND EXTRACT(YEAR FROM vo.start_date) = v_cycle
    ORDER BY sa.created_at DESC LIMIT 1;
    IF v_vep.opportunity_id IS NOT NULL THEN
      v_period_start := v_vep.start_date; v_period_end := v_vep.end_date; v_source := 'application_year_match';
    ELSE
      SELECT cycle_code, cycle_start, cycle_end INTO v_history
      FROM member_cycle_history WHERE member_id = v_member.id
      ORDER BY cycle_start DESC LIMIT 1;
      IF v_history.cycle_code IS NOT NULL THEN
        v_period_start := v_history.cycle_start;
        v_period_end := (v_history.cycle_start + interval '12 months' - interval '1 day')::date;
        v_source := 'cycle_history:' || v_history.cycle_code;
      ELSE
        SELECT * INTO v_vep FROM vep_opportunities
        WHERE EXTRACT(YEAR FROM start_date) = v_cycle
          AND role_default = v_member_role_for_vep AND is_active = true
        ORDER BY start_date DESC LIMIT 1;
        IF v_vep.opportunity_id IS NOT NULL THEN
          v_period_start := v_vep.start_date; v_period_end := v_vep.end_date; v_source := 'founder_role_vep';
        ELSE
          RETURN jsonb_build_object('error', 'cannot_derive_period',
            'message', 'No application, cycle history, or matching VEP found. Admin must set period manually.',
            'member_id', v_member.id, 'member_name', v_member.name);
        END IF;
      END IF;
    END IF;
  END IF;

  -- #2585: com o portao aberto, a afiliacao primaria passa a ser a do portao, e o termo nasce com esse capitulo.
  IF v_gate IS NOT NULL THEN
    PERFORM public.upsert_chapter_affiliation(
      (SELECT person_id FROM public.members WHERE id = v_member.id),
      v_gate ->> 'chapter',
      CASE WHEN v_gate ->> 'path' = 'vep' THEN 'pmi_vep' ELSE 'admin_import' END,
      true);
    SELECT chapter INTO v_member.chapter FROM public.members WHERE id = v_member.id;
  END IF;

  v_content := jsonb_build_object(
    'template_id', v_template.id, 'template_version', v_template.version, 'template_title', v_template.title,
    'clauses', v_template.content,
    'html_body', v_html_body,
    'body_version_id', v_template.current_version_id,
    'body_version_label', v_body_version_label,
    'chapter_display_name', v_chapter_display,
    'member_name', v_member.name, 'member_email', v_member.email, 'member_role', v_function_role,
    'member_role_source', v_function_role_source,
    'member_tribe', v_member.tribe_name, 'member_pmi_id', v_member.pmi_id, 'member_chapter', v_member.chapter,
    'member_phone', v_member.phone, 'member_address', v_member.address,
    'member_city', v_member.city, 'member_state', v_member.state,
    'member_country', v_member.country, 'member_birth_date', v_member.birth_date,
    'language', p_language, 'signed_at', now(),
    'chapter_cnpj', v_chapter_cnpj, 'chapter_name', v_chapter_legal_name,
    'contracting_chapter', 'PMI-' || v_contracting_code,
    'issuer_chapter', 'PMI-' || v_contracting_code,
    'issuer_authority_basis', v_issuer_basis,
    'vep_opportunity_id', v_vep.opportunity_id, 'vep_title', v_vep.title,
    'period_start', v_period_start::text, 'period_end', v_period_end::text,
    'period_source', v_source
  );

  v_code := 'TERM-' || EXTRACT(YEAR FROM now())::text || '-' || UPPER(SUBSTRING(gen_random_uuid()::text FROM 1 FOR 6));
  v_hash := encode(sha256(convert_to(v_content::text || v_member.id::text || now()::text || 'nucleo-ia-volunteer-salt', 'UTF8')), 'hex');

  BEGIN
    IF p_signed_ip IS NOT NULL AND length(trim(p_signed_ip)) > 0 THEN
      v_ip := p_signed_ip::inet;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    v_ip := NULL;
  END;

  INSERT INTO certificates (
    member_id, type, title, description, cycle, issued_at, issued_by, verification_code,
    period_start, period_end, function_role, language, status, signature_hash, content_snapshot, template_id,
    signed_ip, signed_user_agent
  ) VALUES (
    v_member.id, 'volunteer_agreement',
    CASE p_language WHEN 'en-US' THEN 'Volunteer Agreement — Cycle ' || v_cycle
      WHEN 'es-LATAM' THEN 'Acuerdo de Voluntariado — Ciclo ' || v_cycle
      ELSE 'Termo de Voluntariado — Ciclo ' || v_cycle END,
    v_template.description, v_cycle, now(), v_issuer_id, v_code,
    v_period_start::text, v_period_end::text,
    v_function_role, p_language, 'issued', v_hash, v_content, v_template.id::text,
    v_ip, p_signed_user_agent
  ) RETURNING id INTO v_cert_id;

  UPDATE public.engagements
  SET agreement_certificate_id = v_cert_id
  WHERE person_id = (SELECT id FROM public.persons WHERE legacy_member_id = v_member.id)
    AND kind = 'volunteer'
    AND status = 'active'
    AND agreement_certificate_id IS NULL;

  IF FOUND THEN v_engagement_updated := true; END IF;

  INSERT INTO admin_audit_log (actor_id, action, target_type, target_id, changes)
  VALUES (v_member.id, 'volunteer_agreement_signed', 'certificate', v_cert_id,
    jsonb_build_object('verification_code', v_code, 'cycle', v_cycle, 'chapter', v_member.chapter,
      'chapter_cnpj', v_chapter_cnpj,
      'chapter_cnpj_source', v_chapter_cnpj_source,
      'contracting_chapter', 'PMI-' || v_contracting_code,
      'body_version_id', v_template.current_version_id,
      'body_version_label', v_body_version_label,
      'function_role', v_function_role,
      'function_role_source', v_function_role_source,
      'period_source', v_source, 'engagement_linked', v_engagement_updated,
      'signed_ip', v_ip::text, 'signed_user_agent', p_signed_user_agent,
      'affiliation_unverified', NOT COALESCE(v_member.pmi_id_verified, false)));

  INSERT INTO notifications (recipient_id, type, title, body, link, source_type, source_id, delivery_mode)
  SELECT m.id, 'volunteer_agreement_signed',
    v_member.name || ' assinou o Termo de Voluntariado',
    'Capitulo: ' || COALESCE(v_member.chapter, '—') || '. Codigo: ' || v_code,
    '/admin/certificates', 'certificate', v_cert_id,
    public._delivery_mode_for('volunteer_agreement_signed')
  FROM members m
  WHERE m.is_active = true AND m.id != v_member.id
    AND (public.can_by_member(m.id, 'manage_platform')
         OR ('voluntariado_director' = ANY(m.designations) AND m.chapter = 'PMI-' || v_contracting_code));

  RETURN jsonb_build_object('success', true, 'certificate_id', v_cert_id, 'verification_code', v_code,
    'signature_hash', v_hash, 'signed_at', now(),
    'period_start', v_period_start, 'period_end', v_period_end, 'period_source', v_source,
    'engagement_linked', v_engagement_updated,
    'chapter_cnpj', v_chapter_cnpj, 'chapter_name', v_chapter_legal_name);
END;
$function$;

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
    RETURN jsonb_build_object('applicable', true, 'signed', true, 'missing_fields', '[]'::jsonb);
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

CREATE OR REPLACE FUNCTION public.notify_pending_volunteer_agreements(p_lang text DEFAULT 'pt-BR'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller_id uuid;
  v_caller_chapter text;
  v_caller_person_id uuid;
  v_is_manage_member boolean;
  v_is_chapter_board boolean;
  v_is_vol_director boolean;
  v_title text;
  v_body text;
  v_targets int := 0;
  v_skipped int := 0;
  v_m record;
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
  v_is_vol_director := EXISTS (
    SELECT 1 FROM public.members m
    WHERE m.id = v_caller_id AND 'voluntariado_director' = ANY(m.designations)
  );

  IF NOT v_is_manage_member AND NOT v_is_chapter_board AND NOT v_is_vol_director THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  v_title := CASE p_lang
    WHEN 'en-US'    THEN 'Volunteer Agreement Pending'
    WHEN 'es-LATAM' THEN 'Acuerdo de Voluntariado Pendiente'
    ELSE                 'Termo de Voluntariado Pendente'
  END;
  v_body := CASE p_lang
    WHEN 'en-US'    THEN 'Please sign your volunteer agreement to stay compliant.'
    WHEN 'es-LATAM' THEN 'Por favor firma tu acuerdo de voluntariado.'
    ELSE                 'Por favor assine seu termo de voluntariado para manter a conformidade.'
  END;

  -- Mesma populacao da aba do painel (voluntario ativo, dentro do escopo do chamador),
  -- filtrada pelos que ainda nao tem termo emitido (#3300: sem recorte por ano).
  FOR v_m IN
    SELECT m.id
    FROM public.members m
    WHERE m.is_active
      AND EXISTS (
        SELECT 1 FROM public.auth_engagements ae
        WHERE ae.person_id = m.person_id AND ae.kind = 'volunteer' AND ae.status = 'active'
      )
      AND (v_is_manage_member OR v_is_vol_director OR m.chapter = v_caller_chapter)
      AND NOT EXISTS (
        SELECT 1 FROM public.certificates c
        WHERE c.member_id = m.id
          AND c.type = 'volunteer_agreement'
          AND c.status = 'issued'
      )
  LOOP
    -- #2325: a janela nasce junto com a entrega real. Enquanto o tipo era `system`/suppress o
    -- clique repetido era inofensivo; agora ele vira e-mail, e o historico mostrava ate 6 avisos
    -- para a mesma pessoa em dois meses.
    IF EXISTS (
      SELECT 1 FROM public.notifications n
      WHERE n.recipient_id = v_m.id
        AND n.type = 'volunteer_term_pending'
        AND n.created_at >= now() - interval '7 days'
    ) THEN
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;

    -- Notacao NOMEADA de proposito: sao 3 sobrecargas e a ambiguidade ja derrubou uma RPC
    -- antes. So esta sobrecarga tem p_title + p_body + p_link juntos.
    PERFORM public.create_notification(
      p_recipient_id => v_m.id,
      p_type         => 'volunteer_term_pending',
      p_title        => v_title,
      p_body         => v_body,
      p_link         => '/volunteer-agreement'
    );
    v_targets := v_targets + 1;
  END LOOP;

  -- `targets` conta chamadas EMITIDAS, nao entregas: create_notification respeita
  -- notification_preferences e pode suprimir em silencio, e a sobrecarga que devolve void
  -- nao reporta isso. Nomear de `sent` seria tratar ausencia de medicao como medicao.
  -- `skipped_recent` existe para que o silencio da janela seja legivel em vez de parecer falha.
  RETURN jsonb_build_object(
    'ok', true,
    'targets', v_targets,
    'skipped_recent', v_skipped,
    'dedup_window_days', 7
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.reissue_agreement(p_member_id uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_cert record;
  v_cycle int := EXTRACT(YEAR FROM now())::int;
BEGIN
  IF p_reason IS NULL OR length(trim(p_reason)) = 0 THEN
    RETURN jsonb_build_object('error', 'reason_required');
  END IF;
  p_reason := left(trim(p_reason), 500);  -- 3c-i (security review): cap free-text reason

  SELECT id INTO v_caller_id FROM members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN RETURN jsonb_build_object('error', 'not_authenticated'); END IF;
  IF NOT public.can_by_member(v_caller_id, 'manage_member') THEN
    RETURN jsonb_build_object('error', 'not_authorized');
  END IF;

  SELECT * INTO v_cert FROM certificates
   WHERE member_id = p_member_id AND type = 'volunteer_agreement'
     AND status = 'issued' AND revoked_at IS NULL  -- #3300: the live term, any year
   ORDER BY issued_at DESC LIMIT 1;
  IF v_cert IS NULL THEN RETURN jsonb_build_object('error', 'no_active_agreement'); END IF;

  UPDATE certificates SET status = 'superseded', updated_at = now() WHERE id = v_cert.id;

  UPDATE engagements SET agreement_certificate_id = NULL
   WHERE agreement_certificate_id = v_cert.id;

  INSERT INTO admin_audit_log (actor_id, action, target_type, target_id, changes)
  VALUES (v_caller_id, 'volunteer_agreement_reissued', 'certificate', v_cert.id,
    jsonb_build_object(
      'verification_code', v_cert.verification_code, 'reason', p_reason,
      'was_counter_signed', v_cert.counter_signed_by IS NOT NULL,
      'cycle', v_cycle, 'member_id', p_member_id));

  INSERT INTO notifications (recipient_id, type, title, body, link, source_type, source_id, delivery_mode)
  VALUES (p_member_id, 'volunteer_agreement_reissued',
    'Reassine seu Termo de Voluntariado',
    'Seu termo precisa ser reemitido. Motivo: ' || p_reason || '. Por favor assine novamente.',
    '/volunteer-agreement', 'certificate', v_cert.id,
    public._delivery_mode_for('volunteer_agreement_reissued'));

  RETURN jsonb_build_object('success', true, 'superseded_certificate_id', v_cert.id, 'status', 'superseded');
END;
$function$;

CREATE OR REPLACE FUNCTION public._trg_auto_link_volunteer_engagement_to_cycle_cert()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_member_id uuid;
  v_cert_id uuid;
BEGIN
  -- only run when cert is not already linked
  IF NEW.agreement_certificate_id IS NOT NULL THEN RETURN NEW; END IF;

  -- only run for kind=volunteer + status=active
  IF NEW.kind <> 'volunteer' THEN RETURN NEW; END IF;
  IF NEW.status <> 'active' THEN RETURN NEW; END IF;

  -- resolve member_id from person_id
  SELECT legacy_member_id INTO v_member_id
  FROM public.persons WHERE id = NEW.person_id;
  IF v_member_id IS NULL THEN RETURN NEW; END IF;

  -- #3300: link the member's live term (issued, not revoked), whatever its year; the term no
  -- longer expires on 01/01. Most recent if more than one, for safety.
  SELECT id INTO v_cert_id
  FROM public.certificates
  WHERE member_id = v_member_id
    AND type = 'volunteer_agreement'
    AND status = 'issued'
    AND revoked_at IS NULL
  ORDER BY issued_at DESC LIMIT 1;

  IF v_cert_id IS NOT NULL THEN
    NEW.agreement_certificate_id := v_cert_id;
  END IF;

  RETURN NEW;
END;
$function$;

NOTIFY pgrst, 'reload schema';
