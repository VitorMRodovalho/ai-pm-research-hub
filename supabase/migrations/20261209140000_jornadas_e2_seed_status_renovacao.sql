-- Jornadas fatia E2: o fim do segundo seed, a aposentadoria de get_onboarding_status e a barra da renovação.
--   1. approve_selection_application perde só o INSERT que semeava pelo JSONB do ciclo (0 de 4 ciclos preenchidos em
--      09/12). O resto do corpo, inclusive o portão de filiação (#3100, #3168), fica byte a byte igual à captura 3168;
--   2. get_application_onboarding_pct acha o membro da candidatura aprovada sem linha própria (35 em 09/12, todas -1);
--   3. get_onboarding_status sai (decisão do GP em 09/12): portão V3, 1 chamada no MCP desde 02/09, 0 chamadores no
--      pg_proc; a ferramenta do MCP sai na mesma PR.
-- A coluna selection_cycles.onboarding_steps fica (o portal ainda a lê como rótulo de reserva, e o 2245 C a guarda).
-- Nenhuma linha é escrita.

CREATE OR REPLACE FUNCTION public.approve_selection_application(p_application_id uuid, p_decision jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id        uuid;
  v_caller_name      text;
  v_caller_person_id uuid;
  v_caller_org_id    uuid;
  v_app              record;
  v_member_id        uuid;
  v_person_id        uuid;
  v_member_role      text;
  v_member_status    text;
  v_target_role      text;
  v_engagement_role  text;
  v_engagement_kind  text := 'volunteer';
  v_legal_basis      text := 'contract';
  v_cycle_end_date   date;
  v_member_chapter   text;
  v_default_days     int;
  v_requires_agreement boolean;
  v_engagement_id    uuid;
  v_existing_engagement_id uuid;
  v_seeded_count     int := 0;
  v_promoted         boolean := false;
  v_member_created   boolean := false;
  v_person_created   boolean := false;
  v_engagement_created boolean := false;
  v_classify         jsonb;
  v_br_codes         text[];
  v_code             text;
  v_entry_derived    text;
  v_affiliation_gate jsonb;
  v_affiliation_nudge jsonb;
BEGIN
  SELECT id, name, person_id, organization_id
    INTO v_caller_id, v_caller_name, v_caller_person_id, v_caller_org_id
  FROM public.members WHERE auth_id = auth.uid();

  IF v_caller_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized');
  END IF;

  IF NOT public.can_by_member(v_caller_id, 'manage_platform') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized');
  END IF;

  SELECT * INTO v_app FROM public.selection_applications WHERE id = p_application_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Application not found');
  END IF;
  IF v_app.status NOT IN ('approved', 'converted') THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Application status must be approved or converted',
      'current_status', v_app.status
    );
  END IF;
  IF v_app.email IS NULL OR length(trim(v_app.email)) = 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Application has no email');
  END IF;

  SELECT sc.close_date
    INTO v_cycle_end_date
  FROM public.selection_cycles sc
  WHERE sc.id = v_app.cycle_id;

  IF v_cycle_end_date IS NOT NULL AND v_cycle_end_date < CURRENT_DATE THEN
    v_cycle_end_date := NULL;
  END IF;

  v_member_chapter := COALESCE(
    NULLIF(trim(v_app.chapter), ''),
    'Outro'
  );

  v_target_role := CASE
    WHEN v_app.role_applied = 'leader'     THEN 'tribe_leader'
    WHEN v_app.role_applied = 'researcher' THEN 'researcher'
    ELSE NULL
  END;

  -- #1163: match the member by pmi_id first (stable identity key), email as fallback. Matching by
  -- email alone missed members whose PMI-registered email diverges from the application email, then
  -- the INSERT path collided on members_pmi_id_key (UNIQUE pmi_id) -> 23505 -> PostgREST 409.
  SELECT id, person_id, operational_role, member_status
    INTO v_member_id, v_person_id, v_member_role, v_member_status
  FROM public.members
  WHERE (NULLIF(trim(v_app.pmi_id), '') IS NOT NULL AND pmi_id = NULLIF(trim(v_app.pmi_id), ''))
     OR lower(email) = lower(v_app.email)
  ORDER BY CASE
    WHEN NULLIF(trim(v_app.pmi_id), '') IS NOT NULL AND pmi_id = NULLIF(trim(v_app.pmi_id), '') THEN 0
    ELSE 1
  END
  LIMIT 1;

  IF v_member_id IS NULL THEN
    INSERT INTO public.members (
      organization_id,
      name, email, pmi_id, chapter,
      operational_role, is_active, current_cycle_active
    )
    VALUES (
      v_app.organization_id,
      v_app.applicant_name, v_app.email, v_app.pmi_id, v_member_chapter,
      COALESCE(v_target_role, 'researcher'),
      true, true
    )
    RETURNING id, person_id, operational_role, member_status
      INTO v_member_id, v_person_id, v_member_role, v_member_status;
    v_member_created := true;
  ELSE
    UPDATE public.members SET
      is_active = true,
      current_cycle_active = true,
      updated_at = now()
    WHERE id = v_member_id
      AND (is_active = false OR current_cycle_active = false);

    -- #1163: a researcher approved on the leader track is a genuine elevation to tribe_leader.
    -- The prior set omitted 'researcher', so leader promotions of an already-active researcher
    -- silently did not take effect. Only researcher -> tribe_leader is added here; this is never a
    -- demotion (target 'researcher' does not promote a researcher, higher roles are left untouched).
    IF v_target_role IS NOT NULL
       AND v_member_status = 'active'
       AND (
         v_member_role IN ('observer', 'guest', 'none', 'alumni', 'inactive')
         OR (v_member_role = 'researcher' AND v_target_role = 'tribe_leader')
       )
    THEN
      UPDATE public.members
      SET operational_role = v_target_role, updated_at = now()
      WHERE id = v_member_id;
      v_promoted := true;
    END IF;
  END IF;

  IF v_person_id IS NULL THEN
    -- #1163: same identity-drift class — prefer pmi_id so we do not fork identity into a duplicate
    -- person (persons has no unique on pmi_id/email, so an email-only match silently created one).
    SELECT id INTO v_person_id
    FROM public.persons
    WHERE (NULLIF(trim(v_app.pmi_id), '') IS NOT NULL AND pmi_id = NULLIF(trim(v_app.pmi_id), ''))
       OR lower(email) = lower(v_app.email)
    ORDER BY CASE
      WHEN NULLIF(trim(v_app.pmi_id), '') IS NOT NULL AND pmi_id = NULLIF(trim(v_app.pmi_id), '') THEN 0
      ELSE 1
    END
    LIMIT 1;

    IF v_person_id IS NULL THEN
      INSERT INTO public.persons (
        organization_id, name, email, pmi_id, phone,
        consent_status, legacy_member_id
      )
      VALUES (
        v_app.organization_id,
        v_app.applicant_name, v_app.email, v_app.pmi_id, v_app.phone,
        'pending', v_member_id
      )
      RETURNING id INTO v_person_id;
      v_person_created := true;
    END IF;

    UPDATE public.members SET person_id = v_person_id, updated_at = now()
    WHERE id = v_member_id AND person_id IS NULL;
  END IF;

  IF v_person_id IS NOT NULL THEN
    v_classify := public.classify_entry_chapter(
      v_app.pmi_memberships, v_app.community_profile_private, v_app.pmi_data_fetched_at
    );
    v_br_codes := ARRAY(SELECT jsonb_array_elements_text(v_classify->'active_br_codes'));

    IF v_br_codes IS NOT NULL AND array_length(v_br_codes, 1) >= 1 THEN
      FOREACH v_code IN ARRAY v_br_codes LOOP
        PERFORM public.upsert_chapter_affiliation(v_person_id, v_code, 'pmi_vep', false);
      END LOOP;

      IF array_length(v_br_codes, 1) = 1 THEN
        v_entry_derived := v_br_codes[1];
        UPDATE public.members
        SET entry_chapter_code = v_entry_derived, updated_at = now()
        WHERE id = v_member_id AND entry_chapter_code IS DISTINCT FROM v_entry_derived;
      END IF;
    END IF;
  END IF;

  v_engagement_role := CASE
    -- #1805: 'coordinator' saiu da lista -- nao existe no dominio do CHECK de
    -- role_applied ('researcher','leader','both','manager'), entao era ramo
    -- morto. 'both' NAO entra aqui de proposito: cai no ELSE e vira researcher,
    -- comportamento preexistente e inalterado por esta correcao.
    WHEN v_app.role_applied IN ('leader', 'researcher', 'manager') THEN v_app.role_applied
    ELSE 'researcher'
  END;

  SELECT ek.default_duration_days, ek.requires_agreement
    INTO v_default_days, v_requires_agreement
  FROM public.engagement_kinds ek WHERE ek.slug = v_engagement_kind;

  SELECT id INTO v_existing_engagement_id
  FROM public.engagements
  WHERE person_id = v_person_id
    AND kind = v_engagement_kind
    AND status = 'active'
  ORDER BY start_date DESC
  LIMIT 1;

  IF v_existing_engagement_id IS NULL THEN
    INSERT INTO public.engagements (
      person_id, organization_id,
      kind, role, status,
      start_date, end_date,
      legal_basis,
      selection_application_id,
      granted_by, granted_at,
      metadata
    )
    VALUES (
      v_person_id,
      v_app.organization_id,
      v_engagement_kind, v_engagement_role, 'active',
      CURRENT_DATE,
      -- #1362: prefer the Núcleo contract end (#1316 SSOT) so the engagement authority window covers
      -- the full contract, not just the cycle close (a 1-year contract crosses two semesters).
      COALESCE(
        v_app.nucleo_contract_end,
        v_cycle_end_date,
        CURRENT_DATE + (COALESCE(v_default_days, 180) || ' days')::interval
      ),
      v_legal_basis,
      p_application_id,
      v_caller_person_id,
      now(),
      jsonb_build_object(
        'source', 'approve_selection_application',
        'role_applied', v_app.role_applied,
        'application_status', v_app.status,
        'chapter_source', CASE
          WHEN NULLIF(trim(v_app.chapter), '') IS NOT NULL THEN 'application'
          ELSE 'no_chapter_declared'
        END,
        'member_chapter', v_member_chapter
      )
    )
    RETURNING id INTO v_engagement_id;
    v_engagement_created := true;
  ELSE
    -- #1362: a promotion/renewal re-points the existing active engagement at the newly-approved
    -- application. The authority window (auth_engagements.is_authoritative requires
    -- end_date >= CURRENT_DATE) must track the new contract, otherwise a leader promoted off a
    -- researcher contract keeps the OLD end_date and silently drops to guest once it passes (the
    -- 2026-07-13 Paulo regression). Extend end_date to the new contract end when it lasts longer;
    -- never shrink a perpetual (NULL) or already-longer window. The application pointer keeps its
    -- prior set-if-null semantics.
    UPDATE public.engagements
    SET selection_application_id = COALESCE(selection_application_id, p_application_id),
        end_date = CASE
          WHEN end_date IS NOT NULL
           AND v_app.nucleo_contract_end IS NOT NULL
           AND end_date < v_app.nucleo_contract_end
          THEN v_app.nucleo_contract_end
          ELSE end_date
        END,
        updated_at = now()
    WHERE id = v_existing_engagement_id;
    v_engagement_id := v_existing_engagement_id;
  END IF;

  INSERT INTO public.onboarding_progress (application_id, member_id, step_key, status, metadata)
  SELECT p_application_id, v_member_id, s.id, 'pending', '{}'::jsonb
  FROM public.onboarding_steps s
  WHERE s.is_required = true
    AND NOT (s.id = 'volunteer_term' AND NOT COALESCE(v_requires_agreement, FALSE))
    AND public.onboarding_step_applies(s.applies_to_role, COALESCE(v_target_role, 'researcher'))
    AND NOT EXISTS (
      SELECT 1 FROM public.onboarding_progress op
      WHERE op.member_id = v_member_id AND op.step_key = s.id
    );
  GET DIAGNOSTICS v_seeded_count = ROW_COUNT;

  -- Jornadas fatia E2: saiu daqui o segundo seed, que lia selection_cycles.onboarding_steps (JSONB por ciclo). Medido
  -- em 09/12: 0 de 4 ciclos com o JSONB preenchido; a jornada vem só do catálogo, pelo INSERT acima.

  PERFORM public.check_pre_onboarding_auto_steps(v_member_id);

  -- #3100: o portao de filiacao, lido no instante da aprovacao. Avisa, nao bloqueia: o dado da VEP da candidatura
  -- e uma foto da data da busca, e o caminho B (verificacao manual da Diretoria de Filiacao) so existe depois que o
  -- membro existe. Lido aqui, depois do vinculo e das afiliacoes acima, porque o papel operacional (guest = primeiro
  -- termo) so se acomoda depois do vinculo, e as afiliacoes pmi_vep acabaram de ser gravadas a partir da candidatura.
  v_affiliation_gate := public.affiliation_gate_first_term(v_member_id);

  IF NOT EXISTS (
    SELECT 1 FROM public.notifications
    WHERE recipient_id = v_member_id
      AND type = 'selection_approved'
      AND source_id = p_application_id
  ) THEN
    PERFORM public.create_notification(
      v_member_id,
      'selection_approved',
      'Parabens! Voce foi aprovado no Nucleo IA',
      'Sua candidatura foi aprovada. Acesse a plataforma para iniciar o onboarding.',
      '/onboarding',
      'selection_application',
      p_application_id
    );
  END IF;

  -- #3168: o aviso de filiacao pendente tambem na aprovacao, sob o mesmo interruptor e com o mesmo dedupe do cron.
  -- Depois do aviso de aprovado, para a pessoa receber primeiro a boa noticia.
  v_affiliation_nudge := public.affiliation_nudge_on_approval(v_member_id);

  INSERT INTO public.data_anomaly_log (anomaly_type, severity, description, context)
  VALUES (
    'selection_approval_canonical',
    'info',
    'Canonical approval for ' || v_app.applicant_name || ' (' || v_app.status || ')',
    jsonb_build_object(
      'application_id',     p_application_id,
      'application_status', v_app.status,
      'actor_id',           v_caller_id,
      'actor_name',         v_caller_name,
      'member_id',          v_member_id,
      'person_id',          v_person_id,
      'engagement_id',      v_engagement_id,
      'member_created',     v_member_created,
      'person_created',     v_person_created,
      'engagement_created', v_engagement_created,
      'onboarding_seeded',  v_seeded_count,
      'role_promoted',      v_promoted,
      'promoted_to',        CASE WHEN v_promoted THEN v_target_role ELSE NULL END,
      'requires_agreement', v_requires_agreement,
      'agreement_pending',  v_requires_agreement,
      'member_chapter',     v_member_chapter,
      'chapter_source',     CASE
        WHEN NULLIF(trim(v_app.chapter), '') IS NOT NULL THEN 'application'
        ELSE 'no_chapter_declared'
      END,
      'chapter_diagnosis',      v_classify->>'bucket',
      'chapter_active_br_codes', COALESCE(v_classify->'active_br_codes', '[]'::jsonb),
      'entry_chapter_derived',   v_entry_derived,
      'affiliation_gate',        v_affiliation_gate,
      'affiliation_nudge',       v_affiliation_nudge
    )
  );

  RETURN jsonb_build_object(
    'success',            true,
    'application_id',     p_application_id,
    'member_id',          v_member_id,
    'person_id',          v_person_id,
    'engagement_id',      v_engagement_id,
    'member_created',     v_member_created,
    'person_created',     v_person_created,
    'engagement_created', v_engagement_created,
    'onboarding_seeded',  v_seeded_count,
    'role_promoted',      v_promoted,
    'promoted_to',        CASE WHEN v_promoted THEN v_target_role ELSE NULL END,
    'agreement_pending',  v_requires_agreement,
    'member_chapter',     v_member_chapter,
    'chapter_diagnosis',      v_classify->>'bucket',
    'chapter_active_br_codes', COALESCE(v_classify->'active_br_codes', '[]'::jsonb),
    'entry_chapter_derived',   v_entry_derived,
    'affiliation_gate',        v_affiliation_gate,
    'affiliation_nudge',       v_affiliation_nudge
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.approve_selection_application(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_selection_application(uuid, jsonb) TO authenticated, service_role;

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
  -- Jornadas fatia E2: a candidatura aprovada de quem já tinha jornada não ganha linha própria (o seed pula a etapa
  -- que o membro já tem), e a barra ficava -1. O membro vem das linhas da candidatura e, sem elas, do resolvedor do
  -- portal (_portal_member_for_application), só para candidatura aprovada.
  FROM (SELECT COALESCE(
                 (SELECT op.member_id FROM public.onboarding_progress op
                   WHERE op.application_id = p_application_id LIMIT 1),
                 (SELECT public._portal_member_for_application(sa.id) FROM public.selection_applications sa
                   WHERE sa.id = p_application_id AND sa.status = 'approved')
               ) AS member_id) v
  LEFT JOIN LATERAL public._onboarding_member_steps(v.member_id) h ON true
  GROUP BY v.member_id;

  RETURN v_result;
END;
$$;

DROP FUNCTION public.get_onboarding_status(uuid);

NOTIFY pgrst, 'reload schema';
