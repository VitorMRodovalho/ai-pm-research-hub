-- Seis funções falhavam sempre que chamadas (ou, em 4 e 5, sempre em um dos caminhos). Achadas com plpgsql_check.
-- Assinatura, dono e permissões não mudam: CREATE OR REPLACE preserva o ACL.

-- 1. curate_item: get_my_member_record() não devolve o nome; a leitura no RETURN desfazia a gravação inteira.
CREATE OR REPLACE FUNCTION public.curate_item(p_table text, p_id uuid, p_action text, p_tags text[] DEFAULT NULL::text[], p_tribe_id integer DEFAULT NULL::integer, p_audience_level text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $$
declare
  v_caller record;
  v_rows integer := 0;
  v_initiative_id uuid := NULL;
begin
  select * into v_caller from public.get_my_member_record();
  if v_caller is null or not public.can_by_member(v_caller.id, 'manage_member') then
    raise exception 'Admin access required';
  end if;
  if p_action not in ('approve', 'reject', 'update_tags') then
    raise exception 'Invalid action: %', p_action;
  end if;
  if p_tribe_id is not null then
    SELECT id INTO v_initiative_id FROM public.initiatives WHERE legacy_tribe_id = p_tribe_id LIMIT 1;
  end if;
  if p_table = 'knowledge_assets' then
    if p_action = 'approve' then
      update public.knowledge_assets set is_active = true, published_at = coalesce(published_at, now()), tags = coalesce(p_tags, tags),
        metadata = case when p_tribe_id is null then metadata else jsonb_set(coalesce(metadata, '{}'::jsonb), '{target_tribe_id}', to_jsonb(p_tribe_id), true) end
      where id = p_id;
    elsif p_action = 'reject' then
      update public.knowledge_assets set is_active = false, published_at = null where id = p_id;
    else
      update public.knowledge_assets set tags = coalesce(p_tags, tags) where id = p_id;
    end if;
    get diagnostics v_rows = row_count;
  elsif p_table = 'hub_resources' then
    if p_action = 'approve' then
      update public.hub_resources set curation_status = 'approved', tags = coalesce(p_tags, tags), initiative_id = coalesce(v_initiative_id, initiative_id) where id = p_id;
    elsif p_action = 'reject' then
      update public.hub_resources set curation_status = 'rejected' where id = p_id;
    else
      update public.hub_resources set tags = coalesce(p_tags, tags), initiative_id = coalesce(v_initiative_id, initiative_id) where id = p_id;
    end if;
    get diagnostics v_rows = row_count;
  elsif p_table = 'events' then
    if p_action = 'approve' then
      update public.events set curation_status = 'approved', initiative_id = coalesce(v_initiative_id, initiative_id), audience_level = coalesce(nullif(trim(coalesce(p_audience_level, '')), ''), audience_level) where id = p_id;
    elsif p_action = 'reject' then
      update public.events set curation_status = 'rejected' where id = p_id;
    else
      update public.events set initiative_id = coalesce(v_initiative_id, initiative_id), audience_level = coalesce(nullif(trim(coalesce(p_audience_level, '')), ''), audience_level) where id = p_id;
    end if;
    get diagnostics v_rows = row_count;
  else
    raise exception 'Invalid table: %', p_table;
  end if;
  if v_rows = 0 then
    raise exception 'Item not found: % in %', p_id, p_table;
  end if;
  return jsonb_build_object('success', true, 'table', p_table, 'id', p_id, 'action', p_action, 'tribe_id', p_tribe_id, 'audience_level', p_audience_level, 'by', (select m.name from public.members m where m.id = v_caller.id));
end;
$$;

-- 2. get_dual_track_merged_payload: ai_pm_focus_tags é text[], não jsonb.
CREATE OR REPLACE FUNCTION public.get_dual_track_merged_payload(p_application_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id  uuid;
  v_app        record;
  v_sibling    record;
  v_researcher record;
  v_leader     record;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;
  IF NOT public.can_by_member(v_caller_id, 'view_internal_analytics') THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  SELECT * INTO v_app FROM public.selection_applications WHERE id = p_application_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Application not found');
  END IF;

  -- Non-pair case
  IF v_app.linked_application_id IS NULL OR v_app.promotion_path IS DISTINCT FROM 'dual_track' THEN
    RETURN jsonb_build_object(
      'is_dual_track', false,
      'pair_role_in_view', v_app.role_applied,
      'primary_app', to_jsonb(v_app)
    );
  END IF;

  SELECT * INTO v_sibling FROM public.selection_applications WHERE id = v_app.linked_application_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'is_dual_track', false,
      'error', 'Sibling application missing despite linked_application_id',
      'primary_app', to_jsonb(v_app)
    );
  END IF;

  -- Identify researcher/leader
  IF v_app.role_applied = 'researcher' THEN
    v_researcher := v_app;
    v_leader     := v_sibling;
  ELSE
    v_researcher := v_sibling;
    v_leader     := v_app;
  END IF;

  RETURN jsonb_build_object(
    'is_dual_track',     true,
    'pair_role_in_view', v_app.role_applied,
    'researcher_app',    to_jsonb(v_researcher),
    'leader_app',        to_jsonb(v_leader),
    'merged_essays', jsonb_build_object(
      'motivation_letter',     COALESCE(v_leader.motivation_letter,     v_researcher.motivation_letter),
      'non_pmi_experience',    COALESCE(v_leader.non_pmi_experience,    v_researcher.non_pmi_experience),
      'areas_of_interest',     COALESCE(v_researcher.areas_of_interest, v_leader.areas_of_interest),
      'proposed_theme',        COALESCE(v_leader.proposed_theme,        v_researcher.proposed_theme),
      'leadership_experience', COALESCE(v_leader.leadership_experience, v_researcher.leadership_experience),
      'academic_background',   COALESCE(v_leader.academic_background,   v_researcher.academic_background)
    ),
    'merged_ai_analysis', jsonb_build_object(
      'ai_triage_score',       COALESCE(v_leader.ai_triage_score,       v_researcher.ai_triage_score),
      'ai_triage_reasoning',   COALESCE(v_leader.ai_triage_reasoning,   v_researcher.ai_triage_reasoning),
      'ai_triage_confidence',  COALESCE(v_leader.ai_triage_confidence,  v_researcher.ai_triage_confidence),
      'ai_triage_at',          GREATEST(v_leader.ai_triage_at,          v_researcher.ai_triage_at),
      'ai_triage_model',       COALESCE(v_leader.ai_triage_model,       v_researcher.ai_triage_model),
      'ai_pm_focus_tags', (
        SELECT to_jsonb(array_agg(DISTINCT u.t))
        FROM unnest(COALESCE(v_leader.ai_pm_focus_tags, '{}'::text[]) || COALESCE(v_researcher.ai_pm_focus_tags, '{}'::text[])) AS u(t)
      ),
      'has_researcher_analysis', v_researcher.ai_triage_at IS NOT NULL,
      'has_leader_analysis',     v_leader.ai_triage_at IS NOT NULL
    ),
    'scores_summary', jsonb_build_object(
      'researcher_objective', v_researcher.objective_score_avg,
      'researcher_interview', v_researcher.interview_score,
      'researcher_final',     v_researcher.final_score,
      'leader_objective',     v_leader.objective_score_avg,
      'leader_interview',     v_leader.interview_score,
      'leader_final',         v_leader.final_score
    )
  );
END;
$function$;

-- 3. send_notification_to_tribe: members.tribe_id é integer.
CREATE OR REPLACE FUNCTION public.send_notification_to_tribe(
  p_title text,
  p_body  text,
  p_link  text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_caller_id uuid;
  v_caller_tribe integer;
  v_is_superadmin boolean;
  v_title text;
  v_body text;
  v_recipients int := 0;
  v_m record;
BEGIN
  SELECT m.id, m.tribe_id, COALESCE(m.is_superadmin, false)
    INTO v_caller_id, v_caller_tribe, v_is_superadmin
  FROM public.members m WHERE m.auth_id = auth.uid();

  IF v_caller_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  IF NOT public.can_by_member(v_caller_id, 'write') THEN
    RETURN jsonb_build_object('error', 'Unauthorized', 'required', 'write');
  END IF;

  IF v_caller_tribe IS NULL AND NOT v_is_superadmin THEN
    RETURN jsonb_build_object('error', 'no_tribe');
  END IF;

  v_title := left(btrim(COALESCE(p_title, '')), 200);
  v_body  := left(btrim(COALESCE(p_body,  '')), 4000);
  IF v_title = '' OR v_body = '' THEN
    RETURN jsonb_build_object('error', 'title_and_body_required');
  END IF;

  -- O link vira DESTINO de navegacao no cliente (`window.location.href = link`), onde um
  -- esquema `javascript:` EXECUTA. O gate de esquema fica na FONTE para alcancar tambem
  -- quem le a notificacao por outra superficie. `//host` parece caminho e troca a origem.
  IF p_link IS NOT NULL AND NOT (
       (p_link LIKE '/%' AND p_link NOT LIKE '//%')
       OR p_link ~* '^https?://'
     ) THEN
    RETURN jsonb_build_object('error', 'invalid_link');
  END IF;

  FOR v_m IN
    SELECT m.id
    FROM public.members m
    WHERE m.is_active
      AND m.current_cycle_active
      AND m.id <> v_caller_id
      AND (v_is_superadmin OR m.tribe_id = v_caller_tribe)
  LOOP
    PERFORM public.create_notification(
      p_recipient_id => v_m.id,
      p_type         => 'tribe_broadcast',
      p_title        => v_title,
      p_body         => v_body,
      p_link         => p_link
    );
    v_recipients := v_recipients + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'recipients', v_recipients,
    'scope', CASE WHEN v_is_superadmin THEN 'all_active' ELSE 'tribe' END
  );
END;
$function$;

-- 4. member_list_emails: "id" também é coluna de saída; sem o alias, quem tem escopo de capítulo recebia erro.
CREATE OR REPLACE FUNCTION public.member_list_emails(p_member_id uuid)
 RETURNS TABLE(id uuid, member_id uuid, email citext, is_primary boolean, kind text, added_at timestamp with time zone, organization_id uuid)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller members%ROWTYPE;
  v_is_service_role boolean := false;
  v_allowed boolean := false;
  v_scope text;
  v_target_chapter text;
BEGIN
  -- #684: role-GUC discriminator (current_user is always the SECDEF owner under SECDEF).
  v_is_service_role := NOT public._request_is_rest_caller();

  IF NOT v_is_service_role THEN
    SELECT * INTO v_caller FROM public.members WHERE auth_id = auth.uid();
    IF v_caller.id IS NULL THEN
      RAISE EXCEPTION 'Not authenticated';
    END IF;

    IF v_caller.id = p_member_id OR public.can_by_member(v_caller.id, 'manage_member') OR public.can_by_member(v_caller.id, 'view_pii') THEN
      v_allowed := true;
    END IF;

    IF NOT v_allowed THEN
      RAISE EXCEPTION 'Unauthorized to view member emails';
    END IF;

    -- FU-2 Slice A: chapter-scope — a non-GP/non-sede caller may list emails only for own-chapter members.
    IF v_caller.id <> p_member_id THEN
      v_scope := public.caller_chapter_scope();
      IF v_scope IS NOT NULL THEN
        SELECT m.chapter INTO v_target_chapter FROM public.members m WHERE m.id = p_member_id;
        IF v_target_chapter IS DISTINCT FROM v_scope THEN
          RAISE EXCEPTION 'Unauthorized: cross-chapter member emails';
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN QUERY
  SELECT me.id, me.member_id, me.email, me.is_primary, me.kind, me.added_at, me.organization_id
  FROM public.member_emails me
  WHERE me.member_id = p_member_id;
END;
$function$;

-- 5. import_vep_applications: colunas e severidade reais de data_anomaly_log. Uma pessoa desligada no ciclo corrente
--    derrubava a importação inteira. O e-mail sai do contexto: member_id já identifica.
CREATE OR REPLACE FUNCTION public.import_vep_applications(p_cycle_id uuid, p_rows jsonb, p_opportunity_id text DEFAULT NULL::text, p_role text DEFAULT 'researcher'::text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_caller_id uuid;
  v_row jsonb; v_imported int := 0; v_skipped_dedup int := 0;
  v_skipped_declined int := 0; v_skipped_active int := 0;
  v_flagged_review int := 0; v_updated_snapshots int := 0; v_returning int := 0;
  v_app_id uuid; v_vep_app_id text; v_vep_status text; v_email text;
  v_membership text; v_chapters text[]; v_has_partner boolean;
  v_existing_app_id uuid; v_existing_member record;
  v_prev_cycles text[]; v_app_count int; v_partner_codes text[];
  v_primary_chapter text; v_cycle record; v_essay_mapping jsonb;
  v_opp record; v_app_date date;
  v_motivation text; v_areas text; v_availability text;
  v_academic text; v_proposed text; v_leadership text; v_chapter_aff text;
  v_field text; v_essay_val text;
  v_is_returning_offboarded boolean;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL OR NOT public.can_by_member(v_caller_id, 'manage_platform') THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_platform permission for VEP import';
  END IF;

  SELECT array_agg(chapter_code) INTO v_partner_codes FROM partner_chapters WHERE is_active = true;
  SELECT * INTO v_cycle FROM selection_cycles WHERE id = p_cycle_id;
  SELECT * INTO v_opp FROM vep_opportunities WHERE opportunity_id = p_opportunity_id;
  v_essay_mapping := coalesce(v_opp.essay_mapping, '{"1":"essay_q1","2":"essay_q2","3":"essay_q3","4":"essay_q4","5":"essay_q5"}'::jsonb);
  IF v_opp.role_default IS NOT NULL THEN p_role := v_opp.role_default; END IF;

  FOR v_row IN SELECT * FROM jsonb_array_elements(p_rows)
  LOOP
    v_vep_app_id := v_row->>'application_id';
    v_vep_status := v_row->>'app_status';
    v_email := lower(trim(v_row->>'email'));
    v_membership := v_row->>'membership_status';

    IF v_vep_status IN ('OfferNotExtended', 'Declined', 'Withdrawn') THEN
      v_skipped_declined := v_skipped_declined + 1; CONTINUE;
    END IF;

    v_chapters := parse_vep_chapters(v_membership);
    v_has_partner := v_chapters && v_partner_codes;

    IF v_vep_status IN ('Active', 'Complete') THEN
      SELECT id INTO v_existing_app_id FROM selection_applications WHERE lower(email) = v_email LIMIT 1;
      IF v_existing_app_id IS NOT NULL THEN
        INSERT INTO selection_membership_snapshots (application_id, membership_status, chapter_affiliations, certifications, is_partner_chapter, source)
        VALUES (v_existing_app_id, v_membership, v_chapters, v_row->>'certifications', v_has_partner, 'csv_active_snapshot');
        v_updated_snapshots := v_updated_snapshots + 1;
      END IF;
      v_skipped_active := v_skipped_active + 1; CONTINUE;
    END IF;

    SELECT id INTO v_existing_app_id FROM selection_applications WHERE vep_application_id = v_vep_app_id;
    IF v_existing_app_id IS NOT NULL THEN
      INSERT INTO selection_membership_snapshots (application_id, membership_status, chapter_affiliations, certifications, is_partner_chapter, source)
      VALUES (v_existing_app_id, v_membership, v_chapters, v_row->>'certifications', v_has_partner, 'csv_reimport');
      v_updated_snapshots := v_updated_snapshots + 1;
      v_skipped_dedup := v_skipped_dedup + 1; CONTINUE;
    END IF;

    SELECT id, is_active, operational_role, offboarded_at, chapter INTO v_existing_member
    FROM members WHERE lower(email) = v_email LIMIT 1;

    v_is_returning_offboarded := v_existing_member.id IS NOT NULL AND EXISTS (
      SELECT 1 FROM member_offboarding_records mor WHERE mor.member_id = v_existing_member.id
    );

    IF v_existing_member.id IS NOT NULL AND v_existing_member.is_active = false THEN
      IF v_existing_member.offboarded_at IS NOT NULL
         AND v_existing_member.offboarded_at >= coalesce(v_cycle.open_date, '2026-01-01')::timestamptz THEN
        INSERT INTO data_anomaly_log (anomaly_type, severity, member_id, description, context)
        VALUES ('selection_import_flagged_current_cycle', 'warning', v_existing_member.id,
          'Candidato inativado no ciclo corrente: ' || (v_row->>'first_name') || ' ' || (v_row->>'last_name'),
          jsonb_build_object('offboarded_at', v_existing_member.offboarded_at, 'vep_app_id', v_vep_app_id));
        v_flagged_review := v_flagged_review + 1; CONTINUE;
      END IF;
    END IF;

    v_primary_chapter := NULL;
    IF v_existing_member.id IS NOT NULL AND v_existing_member.chapter IS NOT NULL THEN
      v_primary_chapter := v_existing_member.chapter;
    ELSIF array_length(v_chapters, 1) > 0 THEN
      SELECT unnest INTO v_primary_chapter FROM unnest(v_chapters)
      WHERE unnest = ANY(v_partner_codes) LIMIT 1;
      IF v_primary_chapter IS NULL THEN v_primary_chapter := v_chapters[1]; END IF;
    END IF;

    SELECT count(*), array_agg(DISTINCT sc.cycle_code)
    INTO v_app_count, v_prev_cycles
    FROM selection_applications sa JOIN selection_cycles sc ON sc.id = sa.cycle_id
    WHERE lower(sa.email) = v_email;
    v_app_count := coalesce(v_app_count, 0) + 1;

    BEGIN
      v_app_date := NULLIF(trim(v_row->>'application_date'), '')::date;
    EXCEPTION WHEN OTHERS THEN v_app_date := NULL; END;

    v_motivation := NULL; v_areas := NULL; v_availability := NULL;
    v_academic := NULL; v_proposed := NULL; v_leadership := NULL; v_chapter_aff := NULL;

    FOR i IN 1..5 LOOP
      v_field := get_essay_field(v_essay_mapping, i::text);
      v_essay_val := v_row->>('essay_q' || i::text);
      IF v_field IS NOT NULL AND v_essay_val IS NOT NULL AND v_essay_val != '' THEN
        CASE v_field
          WHEN 'motivation_letter' THEN v_motivation := v_essay_val;
          WHEN 'chapter_affiliation' THEN v_chapter_aff := v_essay_val;
          WHEN 'areas_of_interest' THEN v_areas := v_essay_val;
          WHEN 'availability_declared' THEN v_availability := v_essay_val;
          WHEN 'academic_background' THEN v_academic := v_essay_val;
          WHEN 'proposed_theme' THEN v_proposed := v_essay_val;
          WHEN 'leadership_experience' THEN v_leadership := v_essay_val;
          ELSE NULL;
        END CASE;
      END IF;
    END LOOP;

    IF v_motivation IS NULL THEN v_motivation := v_row->>'reason_for_applying'; END IF;
    IF v_areas IS NULL THEN v_areas := v_row->>'areas_of_interest'; END IF;

    INSERT INTO selection_applications (
      cycle_id, vep_application_id, vep_opportunity_id,
      applicant_name, first_name, last_name, email, pmi_id,
      chapter, state, country, membership_status, certifications,
      resume_url, role_applied,
      motivation_letter, reason_for_applying, chapter_affiliation,
      areas_of_interest, availability_declared,
      academic_background, proposed_theme, leadership_experience,
      industry, application_date,
      is_returning_member, previous_cycles, application_count,
      imported_at, status
    ) VALUES (
      p_cycle_id, v_vep_app_id, p_opportunity_id,
      trim(coalesce(v_row->>'first_name', '')) || ' ' || trim(coalesce(v_row->>'last_name', '')),
      v_row->>'first_name', v_row->>'last_name', v_email, v_row->>'pmi_id',
      v_primary_chapter, v_row->>'state', v_row->>'country',
      v_membership, v_row->>'certifications',
      v_row->>'resume_url', p_role,
      v_motivation, v_row->>'reason_for_applying', v_chapter_aff,
      v_areas, v_availability,
      v_academic, v_proposed, v_leadership,
      v_row->>'industry', v_app_date,
      v_is_returning_offboarded,
      v_prev_cycles, v_app_count,
      now(), 'submitted'
    ) RETURNING id INTO v_app_id;

    INSERT INTO selection_membership_snapshots (application_id, membership_status, chapter_affiliations, certifications, is_partner_chapter, source)
    VALUES (v_app_id, v_membership, v_chapters, v_row->>'certifications', v_has_partner, 'csv_import');

    v_imported := v_imported + 1;
    IF v_is_returning_offboarded THEN v_returning := v_returning + 1; END IF;
  END LOOP;

  RETURN json_build_object(
    'imported', v_imported, 'skipped_dedup', v_skipped_dedup,
    'skipped_declined', v_skipped_declined, 'skipped_active', v_skipped_active,
    'flagged_review', v_flagged_review,
    'updated_snapshots', v_updated_snapshots, 'returning_members', v_returning,
    'cycle_id', p_cycle_id, 'opportunity_id', p_opportunity_id
  );
END;
$$;

-- 6. notify_privacy_policy_change: grava nas colunas que existem, nas três línguas, e deixa tudo em RASCUNHO. Não envia nada.
CREATE OR REPLACE FUNCTION public.notify_privacy_policy_change(p_version_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller_auth uuid := auth.uid();
  v_caller_id uuid;
  v_version record;
  v_template_id uuid;
  v_send_id uuid;
  v_ver text;
BEGIN
  SELECT id INTO v_caller_id FROM public.members WHERE auth_id = v_caller_auth;
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  IF NOT public.can_by_member(v_caller_id, 'manage_platform') THEN
    RAISE EXCEPTION 'Unauthorized: requires manage_platform permission';
  END IF;

  SELECT * INTO v_version FROM public.privacy_policy_versions WHERE id = p_version_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Version not found';
  END IF;

  IF v_version.notification_campaign_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'status', 'already_notified',
      'campaign_id', v_version.notification_campaign_id
    );
  END IF;

  v_ver := replace(replace(replace(v_version.version, '&', '&amp;'), '<', '&lt;'), '>', '&gt;');

  INSERT INTO public.campaign_templates (name, slug, subject, body_html, body_text, target_audience, category, variables, created_by)
  SELECT
    'Atualização da Política de Privacidade ' || v_version.version,
    'privacidade-' || trim(both '-' from lower(regexp_replace(v_version.version, '[^a-zA-Z0-9]+', '-', 'g'))) || '-' || left(p_version_id::text, 8),
    jsonb_object_agg(l.lang, l.titulo || ' ' || v_version.version),
    jsonb_object_agg(l.lang,
      '<p>' || l.saudacao || '</p><p>' || replace(replace(l.aviso, '&', '&amp;'), '%V%', '<strong>' || v_ver || '</strong>') || ' ' || l.vigencia || ' '
      || to_char(v_version.effective_at AT TIME ZONE 'UTC', l.formato) || '.</p>'
      || '<p><strong>' || l.resumo || '</strong></p><p>' || replace(replace(replace(COALESCE(l.texto, l.sem_resumo), '&', '&amp;'), '<', '&lt;'), '>', '&gt;') || '</p>'
      || '<p>' || l.integra || ' <a href="' || l.url || '">' || l.url || '</a></p>'
      || '<p>' || l.duvida || ' <a href="mailto:dpo@pmigo.org.br">dpo@pmigo.org.br</a></p><p>Núcleo IA &amp; GP</p>'),
    jsonb_object_agg(l.lang,
      l.saudacao || E'\n\n' || replace(l.aviso, '%V%', v_version.version) || ' ' || l.vigencia || ' '
      || to_char(v_version.effective_at AT TIME ZONE 'UTC', l.formato) || E'.\n\n'
      || l.resumo || E'\n' || COALESCE(l.texto, l.sem_resumo) || E'\n\n'
      || l.integra || ' ' || l.url || E'\n\n' || l.duvida || E' dpo@pmigo.org.br\n\nNúcleo IA & GP'),
    '{"all": true, "roles": [], "chapters": [], "designations": []}'::jsonb,
    'operational',
    '[]'::jsonb,
    v_caller_id
  FROM (VALUES
    ('pt', 'Atualização da Política de Privacidade', 'Olá,',
     'A Política de Privacidade do Núcleo IA & GP foi atualizada para a versão %V%,', 'com vigência a partir de', 'DD/MM/YYYY',
     'O que mudou:', v_version.summary_pt, 'Consulte a política atualizada no site.',
     'Texto completo:', 'https://nucleoia.org/privacy', 'Dúvidas? Escreva ao encarregado de dados (DPO):'),
    ('en', 'Privacy Policy update', 'Hello,',
     'The Núcleo IA & GP Privacy Policy has been updated to version %V%,', 'effective from', 'YYYY-MM-DD',
     'What changed:', v_version.summary_en, 'See the updated policy on our site.',
     'Full text:', 'https://nucleoia.org/en/privacy', 'Questions? Write to the data protection officer (DPO):'),
    ('es', 'Actualización de la Política de Privacidad', 'Hola:',
     'La Política de Privacidad del Núcleo IA & GP se actualizó a la versión %V%,', 'vigente a partir del', 'DD/MM/YYYY',
     'Qué cambió:', v_version.summary_es, 'Consulte la política actualizada en el sitio.',
     'Texto completo:', 'https://nucleoia.org/es/privacy', '¿Dudas? Escriba al delegado de protección de datos (DPO):')
  ) AS l(lang, titulo, saudacao, aviso, vigencia, formato, resumo, texto, sem_resumo, integra, url, duvida)
  RETURNING id INTO v_template_id;

  INSERT INTO public.campaign_sends (template_id, sent_by, audience_filter, status)
  VALUES (v_template_id, v_caller_id, '{"all": true, "roles": [], "chapters": [], "designations": []}'::jsonb, 'draft')
  RETURNING id INTO v_send_id;

  UPDATE public.privacy_policy_versions SET
    notification_campaign_id = v_send_id,
    notification_created_at = now()
  WHERE id = p_version_id;

  RETURN jsonb_build_object(
    'status', 'draft_created',
    'campaign_send_id', v_send_id,
    'template_id', v_template_id,
    'note', 'Campaign created in DRAFT status. Review and send via admin_send_campaign.'
  );
END;
$function$;
