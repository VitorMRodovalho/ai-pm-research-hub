-- #3218: a contra-assinatura do certificado de evento passa a ser um ATO de quem contra-assina, como no certificado
-- de membro (decisao do GP, 29/11/2026). Antes, a emissao gravava counter_signed_at = now() no mesmo instante em que
-- quem emitia indicava o contra-assinante: a pessoa indicada nao fazia nada, nao era avisada e nao deixava registro,
-- e /verify e /certificates diziam "contra-assinado".

-- (1) o hash do ato, como certificates.counter_signature_hash.
ALTER TABLE public.event_guest_certificates ADD COLUMN IF NOT EXISTS counter_signature_hash text;

-- (2) o que cada coluna passa a significar.
COMMENT ON COLUMN public.event_guest_certificates.counter_signed_by IS
  '#3218: member DESIGNATED at issuance to counter-sign. Designation is not the act: see counter_signed_at.';
COMMENT ON COLUMN public.event_guest_certificates.counter_signed_at IS
  '#3218: when the designated member counter-signed (counter_sign_event_guest_certificates). NULL = pending.';
COMMENT ON COLUMN public.event_guest_certificates.counter_signature_hash IS
  '#3218: hash of the counter-sign act (verification code, signer, instant), also written to admin_audit_log.';

-- (3) a emissao grava quem foi INDICADO e deixa a contra-assinatura pendente.
CREATE OR REPLACE FUNCTION public.issue_event_guest_certificate(p_data jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_person uuid;
  v_caller_member uuid;
  v_org uuid := COALESCE(NULLIF(p_data->>'organization_id','')::uuid, '2b4f58ab-7c45-4170-8718-b77ee69ff906'::uuid);
  v_event record;
  v_email text;
  v_name text;
  v_person uuid;
  v_created_person boolean := false;
  v_counter uuid;
  v_counter_name text;
  v_counter_role text;
  v_issuer_name text;
  v_code text;
  v_cert_id uuid;
  v_title text;
  v_lang text;
  v_existing_code text;
  v_retention date;
  v_consent_version text;
  v_type text;
  v_staff_role text;
BEGIN
  SELECT p.id INTO v_caller_person FROM public.persons p WHERE p.auth_id = auth.uid();
  IF v_caller_person IS NULL THEN
    RETURN jsonb_build_object('error', 'Not authenticated');
  END IF;

  IF NOT (
    public.can(v_caller_person, 'manage_event', 'organization', v_org)
    OR public.can(v_caller_person, 'manage_platform', 'organization', v_org)
  ) THEN
    RETURN jsonb_build_object('error', 'Unauthorized: requires manage_event or manage_platform at organization scope');
  END IF;

  SELECT m.id, m.name INTO v_caller_member, v_issuer_name FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller_member IS NULL THEN
    RETURN jsonb_build_object('error', 'Caller has no members row; issued_by must be a member (renders the issuer signature)');
  END IF;

  v_email := lower(trim(p_data->>'guest_email'));
  v_name := trim(p_data->>'guest_name');
  IF v_email IS NULL OR v_email = '' OR position('@' IN v_email) = 0 THEN
    RETURN jsonb_build_object('error', 'guest_email is required (valid email)');
  END IF;
  IF v_name IS NULL OR v_name = '' THEN
    RETURN jsonb_build_object('error', 'guest_name is required');
  END IF;

  SELECT e.id, e.title, e.date INTO v_event FROM public.events e WHERE e.id = NULLIF(p_data->>'event_id','')::uuid;
  IF v_event.id IS NULL THEN
    RETURN jsonb_build_object('error', 'event not found', 'event_id', p_data->>'event_id');
  END IF;

  v_lang := COALESCE(NULLIF(p_data->>'language',''), 'pt-BR');
  v_title := COALESCE(NULLIF(trim(p_data->>'title'),''), v_event.title);
  v_retention := (v_event.date + interval '5 years')::date;

  -- #3203: two kinds of event certificate. event_participation (default) for who attended;
  -- event_staff for who worked at the event, naming the function exercised. Validated before any
  -- person is created, so a bad request leaves nothing behind.
  v_type := COALESCE(NULLIF(trim(p_data->>'type'), ''), 'event_participation');
  IF v_type NOT IN ('event_participation', 'event_staff') THEN
    RETURN jsonb_build_object('error', 'type must be event_participation or event_staff', 'type', v_type);
  END IF;
  -- typed text printed on the certificate, so no control characters
  v_staff_role := NULLIF(left(btrim(regexp_replace(coalesce(p_data->>'staff_role', ''), '[[:cntrl:]]', '', 'g')), 80), '');
  IF v_type = 'event_staff' AND v_staff_role IS NULL THEN
    RETURN jsonb_build_object('error', 'staff_role is required for event_staff (the function exercised at the event)');
  END IF;
  IF v_type = 'event_participation' THEN
    v_staff_role := NULL;
  END IF;

  v_counter := NULLIF(p_data->>'counter_signed_by','')::uuid;
  IF v_counter IS NOT NULL THEN
    SELECT m.name INTO v_counter_name FROM public.members m WHERE m.id = v_counter;
    IF v_counter_name IS NULL THEN
      RETURN jsonb_build_object('error', 'counter_signed_by member not found', 'counter_signed_by', v_counter);
    END IF;
    -- #3201: role printed under the counter-signer's name; typed text, so no control characters
    v_counter_role := NULLIF(left(btrim(regexp_replace(coalesce(p_data->>'counter_signed_by_role', ''), '[[:cntrl:]]', '', 'g')), 80), '');
  END IF;

  SELECT p.id INTO v_person
  FROM public.persons p
  WHERE p.organization_id = v_org
    AND p.anonymized_at IS NULL
    AND (
      lower(p.email) = v_email
      OR EXISTS (SELECT 1 FROM unnest(p.secondary_emails) se WHERE lower(se) = v_email)
    )
  ORDER BY (p.auth_id IS NOT NULL) DESC, p.created_at ASC
  LIMIT 1;

  IF v_person IS NULL THEN
    v_consent_version := NULLIF(trim(p_data->>'consent_version'), '');
    IF v_consent_version IS NULL OR v_consent_version NOT LIKE 'event-guest%' THEN
      RETURN jsonb_build_object(
        'error', 'consent_version is required when creating a guest person and must start with event-guest',
        'hint', 'name the consent instrument captured at registration, e.g. event-guest-aftershow-2026-airmeet-form'
      );
    END IF;
    BEGIN
      INSERT INTO public.persons (organization_id, name, email, consent_status, consent_accepted_at, consent_version)
      VALUES (v_org, v_name, v_email, 'accepted', now(), v_consent_version)
      RETURNING id INTO v_person;
      v_created_person := true;
    EXCEPTION WHEN unique_violation THEN
      SELECT p.id INTO v_person
      FROM public.persons p
      WHERE p.organization_id = v_org AND lower(p.email) = v_email
      ORDER BY p.created_at ASC
      LIMIT 1;
    END;
  END IF;

  SELECT g.verification_code INTO v_existing_code
  FROM public.event_guest_certificates g
  WHERE g.person_id = v_person AND g.event_id = v_event.id AND g.type = v_type AND g.status = 'issued';
  IF v_existing_code IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'already_issued', 'type', v_type, 'verification_code', v_existing_code, 'person_id', v_person);
  END IF;

  LOOP
    v_code := 'CERT-EVT-' || to_char(now(), 'YYYY') || '-' || upper(substr(md5(random()::text), 1, 6));
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.event_guest_certificates WHERE verification_code = v_code)
      AND NOT EXISTS (SELECT 1 FROM public.certificates WHERE verification_code = v_code);
  END LOOP;

  INSERT INTO public.event_guest_certificates (
    organization_id, person_id, event_id, type, title, description, verification_code, language,
    issued_by, counter_signed_by, counter_signed_at, content_snapshot, retention_until
  )
  VALUES (
    v_org, v_person, v_event.id, v_type, v_title, NULLIF(trim(p_data->>'description'),''), v_code, v_lang,
    -- #3218: counter_signed_by is the person DESIGNATED to counter-sign; counter_signed_at stays NULL until
    -- that person counter-signs (counter_sign_event_guest_certificates). Issuing is not the counter-sign act.
    v_caller_member, v_counter, NULL,
    jsonb_build_object(
      'guest_name', v_name,
      'event_title', v_event.title,
      'event_date', v_event.date,
      'body_copy', '1008_option_a_no_pdu',
      'issued_by_name', v_issuer_name,
      'counter_signed_by_name', v_counter_name,
      'counter_signed_by_role', v_counter_role,
      'staff_role', v_staff_role
    ),
    v_retention
  )
  RETURNING id INTO v_cert_id;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
  VALUES (
    v_caller_member, 'issue_event_guest_certificate', 'event_guest_certificate', v_cert_id,
    jsonb_build_object(
      'event_id', v_event.id,
      'type', v_type,
      'person_id', v_person,
      'verification_code', v_code,
      'created_person', v_created_person,
      'retention_until', v_retention
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'certificate_id', v_cert_id,
    'type', v_type,
    'verification_code', v_code,
    'person_id', v_person,
    'created_person', v_created_person,
    'retention_until', v_retention
  );
END;
$function$;

-- (4) /certificates le a contra-assinatura pelo ato.
CREATE OR REPLACE FUNCTION public.get_my_certificates(p_include_volunteer_agreements boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE v_member_id uuid; v_person_id uuid; result jsonb; v_guest jsonb;
BEGIN
  SELECT id, person_id INTO v_member_id, v_person_id FROM members WHERE auth_id = auth.uid();
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', c.id, 'type', c.type, 'title', c.title, 'cycle', c.cycle, 'status', c.status,
    'verification_code', c.verification_code, 'issued_at', c.issued_at,
    'issued_by_name', ib.name, 'counter_signed_by_name', cs.name,
    'counter_signed_at', c.counter_signed_at, 'period_start', c.period_start,
    'period_end', c.period_end, 'language', c.language,
    'has_counter_signature', c.counter_signed_by IS NOT NULL, 'signature_hash', c.signature_hash,
    'function_role', c.function_role,
    'revoked_reason', c.revoked_reason, 'revoked_at', c.revoked_at
  ) ORDER BY c.issued_at DESC), '[]'::jsonb) INTO result
  FROM certificates c
  LEFT JOIN members ib ON ib.id = c.issued_by
  LEFT JOIN members cs ON cs.id = c.counter_signed_by
  WHERE c.member_id = v_member_id
    AND COALESCE(c.status, 'issued') NOT IN ('revoked', 'superseded')
    AND (p_include_volunteer_agreements OR c.type != 'volunteer_agreement');

  IF v_person_id IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', g.id, 'audience', 'event_guest', 'type', g.type, 'title', g.title, 'status', g.status,
      'verification_code', g.verification_code, 'issued_at', g.issued_at,
      'has_counter_signature', g.counter_signed_at IS NOT NULL, 'counter_signed_at', g.counter_signed_at,
      'language', g.language, 'has_pdf', g.pdf_url IS NOT NULL
    ) ORDER BY g.issued_at DESC), '[]'::jsonb) INTO v_guest
    FROM event_guest_certificates g
    WHERE g.person_id = v_person_id
      AND g.status = 'issued';
    result := result || v_guest;
  END IF;

  RETURN result;
END;
$function$;

-- (5) /verify le a contra-assinatura pelo ato.
CREATE OR REPLACE FUNCTION public.verify_certificate(p_code text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  cert record;
  v_member_name text;
  guest record;
BEGIN
  -- #991 oracle-free contract: a throttled caller must be INDISTINGUISHABLE from a
  -- not-found result (no status/discriminant key at all). Collapse to valid=false.
  IF NOT public.rl_check_and_bump('verify_certificate', 30, 60) THEN
    RETURN jsonb_build_object('valid', false);
  END IF;

  SELECT c.* INTO cert
  FROM certificates c
  WHERE c.verification_code = p_code;

  IF cert IS NULL OR cert.status IS DISTINCT FROM 'issued' THEN
    SELECT g.id, g.type, g.title, g.issued_at, g.counter_signed_by, g.counter_signed_at,
           g.language, g.verification_code, g.status,
           p.name AS guest_name, e.title AS event_title, e.date AS event_date
    INTO guest
    FROM event_guest_certificates g
    JOIN persons p ON p.id = g.person_id
    JOIN events e ON e.id = g.event_id
    WHERE g.verification_code = p_code;

    IF guest.id IS NULL OR guest.status IS DISTINCT FROM 'issued' THEN
      RETURN jsonb_build_object('valid', false);
    END IF;

    RETURN jsonb_build_object(
      'valid', true,
      'type', guest.type,
      'title', guest.title,
      'member_name', guest.guest_name,
      'issued_at', guest.issued_at,
      'authorized_by', 'Presidência, Núcleo IA e GP',
      'has_counter_signature', guest.counter_signed_at IS NOT NULL,
      'counter_signed_at', guest.counter_signed_at,
      'cycle', NULL,
      'period_start', guest.event_date::text,
      'period_end', guest.event_date::text,
      'function_role', NULL,
      'language', guest.language,
      'verification_code', guest.verification_code,
      'audience', 'event_guest',
      'event_title', guest.event_title
    );
  END IF;

  SELECT name INTO v_member_name FROM members WHERE id = cert.member_id;

  RETURN jsonb_build_object(
    'valid', true,
    'type', cert.type,
    'title', cert.title,
    'member_name', v_member_name,
    'issued_at', cert.issued_at,
    'authorized_by', 'Presidência, Núcleo IA e GP',
    'has_counter_signature', cert.counter_signed_by IS NOT NULL,
    'counter_signed_at', cert.counter_signed_at,
    'cycle', cert.cycle,
    'period_start', cert.period_start,
    'period_end', cert.period_end,
    'function_role', cert.function_role,
    'language', cert.language,
    'verification_code', cert.verification_code
  );
END;
$function$;

-- (6) a imagem da assinatura so sai depois do ato.
CREATE OR REPLACE FUNCTION public.get_signer_signature_url(p_signer_id uuid)
 RETURNS text
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT m.signature_url
  FROM public.members m
  WHERE m.id = p_signer_id
    AND m.signature_url IS NOT NULL
    AND (
      EXISTS (
        SELECT 1 FROM public.certificates c
        WHERE c.issued_by = m.id OR c.counter_signed_by = m.id
      )
      -- #3218: an event certificate's issuer, or its counter-signer AFTER the counter-sign act. Being
      -- designated is not enough: the image is the record of a real act, never decoration.
      OR EXISTS (
        SELECT 1 FROM public.event_guest_certificates g
        WHERE g.issued_by = m.id
           OR (g.counter_signed_by = m.id AND g.counter_signed_at IS NOT NULL)
      )
    );
$function$;

-- (7) o aviso a quem foi indicado entra no catalogo (ADR-0022).
CREATE OR REPLACE FUNCTION public._delivery_mode_for(p_type text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
  SELECT CASE p_type
    -- PR-2 (email audit): the per-signing leadership alert is now in-app only; the daily
    -- digest (volunteer_term_signed_digest) carries the single aggregated email.
    WHEN 'volunteer_agreement_signed'    THEN 'suppress'
    WHEN 'volunteer_term_signed_digest'  THEN 'transactional_immediate'
    WHEN 'ip_ratification_gate_pending'  THEN 'transactional_immediate'
    WHEN 'system_alert'                  THEN 'transactional_immediate'
    -- #1169: ready is redundant with issued at the email layer (issued carries the single email);
    -- kept in-app only. Every ready-cert already fired an issued email (0 ready-without-issued/60d).
    WHEN 'certificate_ready'             THEN 'suppress'
    WHEN 'certificate_issued'            THEN 'transactional_immediate'
    WHEN 'member_offboarded'             THEN 'transactional_immediate'
    WHEN 'ip_ratification_gate_advanced'    THEN 'transactional_immediate'
    WHEN 'ip_ratification_chain_approved'   THEN 'transactional_immediate'
    WHEN 'ip_ratification_awaiting_members' THEN 'transactional_immediate'
    WHEN 'webinar_status_confirmed'      THEN 'transactional_immediate'
    WHEN 'webinar_status_completed'      THEN 'transactional_immediate'
    WHEN 'webinar_status_cancelled'      THEN 'transactional_immediate'
    WHEN 'weekly_card_digest_member'     THEN 'transactional_immediate'
    WHEN 'governance_cr_new'             THEN 'transactional_immediate'
    WHEN 'governance_cr_vote'            THEN 'transactional_immediate'
    WHEN 'governance_cr_approved'        THEN 'transactional_immediate'
    WHEN 'sponsor_finance_entry_logged'  THEN 'transactional_immediate'
    WHEN 'governance_manual_proposed'    THEN 'transactional_immediate'
    WHEN 'engagement_renewal_d7_urgent'  THEN 'transactional_immediate'
    -- p153 OPP-153.1: project_charter (TAP) notifications
    WHEN 'project_charter_invite'        THEN 'transactional_immediate'
    WHEN 'project_charter_approved'      THEN 'transactional_immediate'
    -- p159 S#1 T1 (2026-05-14): selection_termo_due é o "email principal" pós-VEP-Active
    WHEN 'selection_termo_due'           THEN 'transactional_immediate'
    -- #2325 (2026-09-16): o LEMBRETE de que o termo segue aberto. Tipo proprio, separado de
    -- `selection_termo_due` (que anuncia a ABERTURA, no aceite do VEP, e e alvo de replay).
    -- Nasceu porque a cobranca saia como `system`, que o catalogo manda suprimir: 26 avisos a
    -- 16 pessoas que nunca deixaram a plataforma. Catalogado de proposito em vez de cair no
    -- ELSE: o ELSE e `digest_weekly`, que carimba como entregue o que nao renderiza (#2286).
    WHEN 'volunteer_term_pending'        THEN 'transactional_immediate'
    -- p228 #260 W2 Leaf 1 (2026-05-23): Selection funnel Policy Matrix
    WHEN 'selection_approved'            THEN 'transactional_immediate'
    WHEN 'selection_interview_scheduled' THEN 'transactional_immediate'
    WHEN 'peer_review_requested'         THEN 'transactional_immediate'
    WHEN 'selection_evaluation_complete' THEN 'suppress'
    WHEN 'selection_interview_noshow'    THEN 'digest_weekly'
    -- p228 #260 W2 Leaf 2 (2026-05-23): admin reminder for overdue interviews
    WHEN 'selection_interview_overdue'   THEN 'digest_weekly'
    -- p228 #260 W2 Leaf 4 (2026-05-23): candidate invite to book interview after
    -- objective evaluations cleared + research_score >= cycle cutoff.
    WHEN 'selection_cutoff_approved'     THEN 'transactional_immediate'
    -- (end p228)
    -- #2013 (2026-08-26): o teto de lembretes de reagendamento foi atingido e o caso vira
    -- trabalho de gente. Imediato de proposito: e o unico aviso, e o digest semanal so
    -- entrega a quem tem OUTRO conteudo na semana (#2010).
    WHEN 'selection_reschedule_escalated' THEN 'transactional_immediate'
    -- #186 (2026-06-05): curation committee broadcast when an item enters curation_pending
    WHEN 'curation_item_submitted'       THEN 'transactional_immediate'
    WHEN 'engagement_renewal_d30'        THEN 'digest_weekly'
    WHEN 'engagement_renewal_d60_gp_aggregate' THEN 'digest_weekly'
    -- #625 F3 (2026-06-11): radar de renovação de filiação
    WHEN 'affiliation_renewal_d7_urgent'  THEN 'transactional_immediate'
    WHEN 'affiliation_renewal_d30'        THEN 'digest_weekly'
    WHEN 'affiliation_verification_stale' THEN 'digest_weekly'
    -- #1855 (2026-08-18): faixa de filiacao ja VENCIDA. Catalogado de proposito, e nao deixado
    -- cair no ELSE, pelo mesmo motivo registrado no bloco 5b da #625: o ELSE e um default de
    -- conveniencia e um dia muda. digest_weekly porque o PM decidiu 'so lembrete, mesmo tom'.
    WHEN 'affiliation_renewal_expired'    THEN 'digest_weekly'
    -- #2152 (2026-09-03): a verificacao ficou atras do VEP. Vai para a diretoria, nao para o
    -- membro, e no mesmo modo da faixa irma de verificacao obsoleta: e trabalho de fila, nao
    -- urgencia. Catalogado em vez de cair no ELSE, pelo motivo registrado acima.
    WHEN 'affiliation_vep_divergence'     THEN 'digest_weekly'
    -- #1224 PR2 (2026-07-09): one-time onboarding nudge when the PMI enrichment cannot resolve
    -- an entry chapter (profile_private / no_fetch / not_affiliated / ambiguous-no-choice).
    WHEN 'entry_chapter_action_needed'    THEN 'transactional_immediate'
    -- #740 Wave 3c-i (B8): agreement rejected / reissued: member must re-sign, deliver immediately
    WHEN 'volunteer_agreement_rejected'  THEN 'transactional_immediate'
    WHEN 'volunteer_agreement_reissued'  THEN 'transactional_immediate'
    WHEN 'attendance_detractor'          THEN 'suppress'
    WHEN 'info'                          THEN 'suppress'
    WHEN 'system'                        THEN 'suppress'
    -- #2285 (2026-09-14): o detector de contas nao ligadas passou a ter cron. Catalogado de
    -- proposito, e nao deixado cair no ELSE, pelo mesmo motivo registrado acima para #625,
    -- #1855 e #2152. Aqui o ELSE e pior que um default inconveniente: digest_weekly monta as
    -- secoes por lista branca de tipos e carimba como entregue o que nao renderizou (#2286).
    -- #2580 C1 (2026-10-08): no sino na hora; o e-mail sai no resumo diario da gestao. `suppress` e nao
    -- digest_weekly: o resumo semanal so le digest_weekly, entao nao ha carimbo sem renderizar (#2286).
    WHEN 'unlinked_accounts_detected'     THEN 'suppress'
    -- #2580 C: o resumo diario da gestao e um e-mail proprio.
    WHEN 'management_daily_digest'        THEN 'transactional_immediate'
    -- #2444 (2026-09-24): rodizio de pareceristas da curadoria. Imediato de proposito: a
    -- designacao e o lembrete sao o que da dono ao parecer; o digest semanal chegaria depois do
    -- prazo de 7 dias. O vencido vai para quem gere a plataforma, tambem imediato: e decisao.
    WHEN 'curation_review_assigned'       THEN 'transactional_immediate'
    WHEN 'curation_review_overdue'        THEN 'transactional_immediate'
    -- #2496 (2026-09-27): aviso a tribo (participantes do card e lideranca da iniciativa) de que o
    -- item entrou em curadoria. Imediato de proposito: caia em card_moved (digest_weekly), com o
    -- codigo cru do status e link generico, e nenhuma das 3 pessoas da tribo recebeu e-mail.
    WHEN 'curation_submitted_to_tribe'    THEN 'transactional_immediate'
    -- #2621 (2026-10-09): a DECISAO da curadoria volta para a mesma audiencia do aviso de entrada
    -- (participantes do card e lideranca ativa da iniciativa). Imediatos de proposito: devolucao e
    -- rejeicao nao avisavam ninguem, e o primeiro parecer real da plataforma passou mudo; no ELSE
    -- (digest_weekly) o pedido de ajuste chegaria dias depois, com o prazo do autor correndo.
    WHEN 'curation_decision_returned'     THEN 'transactional_immediate'
    WHEN 'curation_decision_rejected'     THEN 'transactional_immediate'
    WHEN 'curation_decision_approved'     THEN 'transactional_immediate'
    -- #2495 (2026-09-27): piloto do wiki vivo (ADR-0129, emenda 2). Imediatos de proposito: a
    -- lideranca publica na hora e o comite audita em 14 dias; um aviso que chegasse no digest
    -- semanal comeria metade do prazo. O vencido vai para quem gere a plataforma.
    WHEN 'wiki_review_requested'          THEN 'transactional_immediate'
    WHEN 'wiki_page_decision'             THEN 'transactional_immediate'
    WHEN 'wiki_audit_requested'           THEN 'transactional_immediate'
    WHEN 'wiki_audit_overdue'             THEN 'transactional_immediate'
    -- #2495 fase B2 (2026-09-29): "Sugerir melhoria". Imediatos pelo mesmo motivo dos avisos do wiki
    -- acima: a sugestao vai a quem decide sobre a pagina, e a resposta volta a quem sugeriu; um aviso
    -- no digest semanal chegaria depois de a pessoa ter esquecido o que sugeriu.
    WHEN 'wiki_suggestion_received'       THEN 'transactional_immediate'
    WHEN 'wiki_suggestion_decision'       THEN 'transactional_immediate'
    -- #2444 (2026-09-24): a revisao do lider e a devolucao ao autor. Imediatos de proposito: caiam no
    -- ELSE (digest_weekly) e, medido, leader_review_requested nunca gerou uma linha sequer; sem aviso,
    -- 16 cards ficaram parados em leader_review desde maio.
    WHEN 'leader_review_requested'        THEN 'transactional_immediate'
    WHEN 'leader_review_returned'         THEN 'transactional_immediate'
    -- #2454 (2026-09-24): falha de acesso ao Drive. Imediatos: a pessoa esta sem acesso a pasta da
    -- iniciativa agora (e nao sabia: 3 casos medidos), e a falha da conta de servico e acao do
    -- administrador do Workspace.
    WHEN 'drive_access_action_needed'     THEN 'transactional_immediate'
    WHEN 'drive_access_admin_needed'      THEN 'transactional_immediate'
    -- #3147 (22/11/2026): o acesso à pasta da iniciativa vai sair (7 dias, ou o próprio ciclo em iniciativa
    -- confidencial). Imediato: a pessoa tem o prazo para dizer que continua, e no ELSE (digest_weekly) o e-mail
    -- chegaria no fim do prazo.
    WHEN 'drive_access_revocation_scheduled' THEN 'transactional_immediate'
    -- Varredura de dado pessoal no tracker publico (10/10/2026). Imediato de proposito: o dado segue publico
    -- enquanto ninguem age, e no ELSE (digest_weekly) o e-mail chegaria em ate sete dias.
    WHEN 'tracker_pii_found'              THEN 'transactional_immediate'
    -- #2593 (C2, decisão do GP 11/10/2026): o dono do bloco da Agenda Viva sabe pelo sino, não por e-mail, quando
    -- a coordenação confirma ou cancela o bloco dele. Catalogados para não cair no ELSE (digest_weekly), que
    -- mandaria um resumo semanal de algo que só serve na hora.
    WHEN 'agenda_block_confirmed'         THEN 'suppress'
    WHEN 'agenda_block_cancelled'         THEN 'suppress'
    -- #2593 (C3b, 16/10/2026): convidado externo de reunião próxima que ainda não recebeu o convite (sem e-mail,
    -- bloco reservado ou convite não entregue). No sino do dono e da coordenação; o cron repete a cada 2 dias
    -- enquanto durar. Catalogado para não cair no ELSE (digest_weekly), que chegaria depois da reunião.
    WHEN 'agenda_guest_attention'         THEN 'suppress'
    -- #2701 (16/10/2026): certificado revogado; o membro sabe pelo sino, com o motivo. Decisão do GP: sem e-mail.
    WHEN 'certificate_revoked'            THEN 'suppress'
    -- #2782 (24/10/2026): pedido de capítulo ou de organização pelo formulário da home, para quem gere a plataforma
    -- (manage_platform). Imediato de propósito: a home promete resposta em até 5 dias úteis, e no ELSE (digest_weekly)
    -- o aviso chegaria no sábado. O aviso não leva nome, e-mail, telefone nem a mensagem de quem pediu.
    WHEN 'partner_lead_received'          THEN 'transactional_immediate'
    -- #2393 fatia 3 (02/11/2026): candidaturas novas na vaga do líder. No sino na hora e no resumo de sábado,
    -- sem e-mail imediato: o líder age em dias (ADR-0134 §8), e o 1º lote de uma vaga não vira rajada.
    -- Explícito, e não deixado no ELSE, para o modo não mudar se o ELSE mudar. Sem nome de candidato.
    WHEN 'selection_opening_new_applications' THEN 'digest_weekly'
    WHEN 'selection_evaluator_assigned'       THEN 'transactional_immediate'  -- #2393 M2
    WHEN 'selection_pilot_divergence'         THEN 'transactional_immediate'  -- #2393, emenda de 06/11/2026 à ADR-0134 §4
    -- Onboarding, onda 0, PR-2 (#2891, 03/11/2026): os avisos do pedido de tribo e o de boas-vindas ao vinculo
    -- gravavam 'transactional_immediate' literal no proprio INSERT e caiam no ELSE (digest_weekly) para quem perguntasse
    -- ao catalogo. Catalogados com o modo que ja usam. tribe_request_expired e novo (#2888): quem pediu sabe na hora que
    -- o pedido passou do prazo e que isso nao e uma recusa.
    WHEN 'tribe_request'                  THEN 'transactional_immediate'
    WHEN 'tribe_request_reviewed'         THEN 'transactional_immediate'
    WHEN 'tribe_request_nudge'            THEN 'transactional_immediate'
    WHEN 'tribe_request_expired_gp'       THEN 'transactional_immediate'
    WHEN 'tribe_request_expired'          THEN 'transactional_immediate'
    WHEN 'engagement_welcome'             THEN 'transactional_immediate'
    -- Onda 0 PR-5 (#2890, 03/11/2026): a resposta ao convite de retorno, para quem gere a plataforma. O INSERT nao
    -- declarava o modo e caia no default da coluna (digest_weekly), que o resumo semanal renderiza no balde
    -- other_notifications (#2286). Catalogados com o mesmo modo, para nao depender do default nem do ELSE.
    WHEN 're_engagement_accepted'         THEN 'digest_weekly'
    WHEN 're_engagement_declined'         THEN 'digest_weekly'
    -- #3218 (29/11/2026): certificados de evento aguardando a contra-assinatura da pessoa indicada na emissao.
    -- Imediato: sem o ato dela a imagem da assinatura nao sai, e o envio aos participantes espera por isso.
    WHEN 'event_certificate_countersign_pending' THEN 'transactional_immediate'
    ELSE 'digest_weekly'
  END;
$function$;

-- (8) a varredura de regeracao cobre o certificado de evento.
CREATE OR REPLACE FUNCTION public._certificate_pdf_regen_sweep_cron(p_limit integer DEFAULT 5)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_secret    text;
  v_rec       record;
  v_enviados  int := 0;
  v_esgotados int := 0;
BEGIN
  SELECT decrypted_secret INTO v_secret
  FROM vault.decrypted_secrets
  WHERE name = 'cert_pdf_internal_secret'
  LIMIT 1;

  IF v_secret IS NULL OR v_secret = '' THEN
    RAISE EXCEPTION 'cert_pdf_regen_sweep: segredo cert_pdf_internal_secret ausente no Vault';
  END IF;

  FOR v_rec IN
    SELECT c.id, c.verification_code
    FROM public.certificates c
    WHERE c.pdf_url IS NULL
      AND c.status = 'issued'
      -- 10 minutos de folga para o gatilho, que já mandou o pedido dele, terminar primeiro.
      AND COALESCE(c.counter_signed_at, c.issued_at, '-infinity'::timestamptz) < now() - interval '10 minutes'
      AND (SELECT count(*) FROM public.admin_audit_log l
           WHERE l.action = 'certificate.pdf_regen_requested' AND l.target_id = c.id) < 3
    ORDER BY COALESCE(c.counter_signed_at, c.issued_at, '-infinity'::timestamptz)
    LIMIT GREATEST(LEAST(COALESCE(p_limit, 5), 10), 1)
  LOOP
    PERFORM net.http_post(
      url := 'https://nucleoia.vitormr.dev/api/internal/cert-pdf-render/' || v_rec.id::text,
      headers := jsonb_build_object(
        'Authorization', 'Bearer ' || v_secret,
        'Content-Type', 'application/json'
      ),
      body := jsonb_build_object('cert_id', v_rec.id, 'verification_code', v_rec.verification_code),
      timeout_milliseconds := 30000
    );

    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes)
    VALUES (NULL, 'certificate.pdf_regen_requested', 'certificate', v_rec.id,
      jsonb_build_object('verification_code', v_rec.verification_code, 'source', 'regen_sweep_cron'));

    v_enviados := v_enviados + 1;
  END LOOP;

  -- #3218: o certificado de evento tambem perde o PDF congelado na contra-assinatura, e o render em lote
  -- bate no limite de taxa do navegador. Mesma regra, com o orcamento que sobrou desta rodada.
  FOR v_rec IN
    SELECT g.id, g.verification_code
    FROM public.event_guest_certificates g
    WHERE g.pdf_url IS NULL
      AND g.status = 'issued'
      AND COALESCE(g.counter_signed_at, g.issued_at, '-infinity'::timestamptz) < now() - interval '10 minutes'
      AND (SELECT count(*) FROM public.admin_audit_log l
           WHERE l.action = 'certificate.pdf_regen_requested' AND l.target_id = g.id) < 3
    ORDER BY COALESCE(g.counter_signed_at, g.issued_at, '-infinity'::timestamptz)
    LIMIT GREATEST(LEAST(COALESCE(p_limit, 5), 10) - v_enviados, 0)
  LOOP
    PERFORM net.http_post(
      url := 'https://nucleoia.vitormr.dev/api/internal/cert-pdf-render/' || v_rec.id::text,
      headers := jsonb_build_object(
        'Authorization', 'Bearer ' || v_secret,
        'Content-Type', 'application/json'
      ),
      body := jsonb_build_object('cert_id', v_rec.id, 'verification_code', v_rec.verification_code, 'kind', 'event_guest'),
      timeout_milliseconds := 30000
    );

    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes)
    VALUES (NULL, 'certificate.pdf_regen_requested', 'event_guest_certificate', v_rec.id,
      jsonb_build_object('verification_code', v_rec.verification_code, 'source', 'regen_sweep_cron'));

    v_enviados := v_enviados + 1;
  END LOOP;

  SELECT count(*) INTO v_esgotados
  FROM public.certificates c
  WHERE c.pdf_url IS NULL
    AND c.status = 'issued'
    AND (SELECT count(*) FROM public.admin_audit_log l
         WHERE l.action = 'certificate.pdf_regen_requested' AND l.target_id = c.id) >= 3;

  v_esgotados := v_esgotados + (
    SELECT count(*)
    FROM public.event_guest_certificates g
    WHERE g.pdf_url IS NULL
      AND g.status = 'issued'
      AND (SELECT count(*) FROM public.admin_audit_log l
           WHERE l.action = 'certificate.pdf_regen_requested' AND l.target_id = g.id) >= 3);

  -- Falha só quando não há mais nada a tentar: assim a rodada que ainda envia não perde os pedidos
  -- (o RAISE desfaria os INSERTs do log e as tentativas não contariam).
  IF v_enviados = 0 AND v_esgotados > 0 THEN
    RAISE EXCEPTION 'cert_pdf_regen_sweep: % certificado(s) emitido(s) sem PDF depois de 3 tentativas de render', v_esgotados;
  END IF;

  RETURN jsonb_build_object('enviados', v_enviados, 'esgotados', v_esgotados);
END;
$function$;

-- (9) a fila de quem foi indicado: so os pendentes da propria pessoa.
CREATE OR REPLACE FUNCTION public.get_my_pending_event_countersign()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_member uuid;
  v_result jsonb;
BEGIN
  SELECT m.id INTO v_member FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_member IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', g.id,
    'type', g.type,
    'verification_code', g.verification_code,
    'issued_at', g.issued_at,
    'guest_name', g.content_snapshot->>'guest_name',
    'event_title', g.content_snapshot->>'event_title',
    'event_date', g.content_snapshot->>'event_date',
    'staff_role', g.content_snapshot->>'staff_role'
  ) ORDER BY g.content_snapshot->>'event_date', g.type DESC, g.content_snapshot->>'guest_name'), '[]'::jsonb)
  INTO v_result
  FROM public.event_guest_certificates g
  WHERE g.counter_signed_by = v_member
    AND g.counter_signed_at IS NULL
    AND g.status = 'issued';

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_my_pending_event_countersign() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_pending_event_countersign() TO authenticated, service_role;

-- (10) o ato. So a pessoa indicada contra-assina, so certificado emitido e ainda pendente. Grava data e hash,
-- invalida o PDF congelado (o gatilho do passo 11 regera) e deixa uma linha no log de auditoria por certificado.
CREATE OR REPLACE FUNCTION public.counter_sign_event_guest_certificates(p_certificate_ids uuid[], p_signed_user_agent text DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_member  uuid;
  v_id      uuid;
  v_cert    record;
  v_hash    text;
  v_at      timestamptz := now();
  v_ok      int := 0;
  v_results jsonb := '[]'::jsonb;
BEGIN
  SELECT m.id INTO v_member FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_member IS NULL THEN
    RETURN jsonb_build_object('error', 'not_authenticated');
  END IF;
  IF p_certificate_ids IS NULL OR array_length(p_certificate_ids, 1) IS NULL THEN
    RETURN jsonb_build_object('error', 'no_ids');
  END IF;
  IF array_length(p_certificate_ids, 1) > 200 THEN
    RETURN jsonb_build_object('error', 'too_many', 'max', 200);
  END IF;
  p_signed_user_agent := left(p_signed_user_agent, 500);

  FOREACH v_id IN ARRAY p_certificate_ids LOOP
    SELECT g.* INTO v_cert FROM public.event_guest_certificates g WHERE g.id = v_id FOR UPDATE;
    IF v_cert.id IS NULL THEN
      v_results := v_results || jsonb_build_object('id', v_id, 'error', 'not_found');
      CONTINUE;
    END IF;
    IF v_cert.counter_signed_by IS DISTINCT FROM v_member THEN
      v_results := v_results || jsonb_build_object('id', v_id, 'error', 'not_designated_counter_signer');
      CONTINUE;
    END IF;
    IF v_cert.status IS DISTINCT FROM 'issued' THEN
      v_results := v_results || jsonb_build_object('id', v_id, 'error', 'not_signable', 'status', v_cert.status);
      CONTINUE;
    END IF;
    IF v_cert.counter_signed_at IS NOT NULL THEN
      v_results := v_results || jsonb_build_object('id', v_id, 'error', 'already_counter_signed');
      CONTINUE;
    END IF;

    v_hash := encode(sha256(convert_to(
      v_cert.verification_code || '|' || v_member::text || '|' || v_at::text || '|nucleo-ia-event-countersign', 'UTF8'
    )), 'hex');

    UPDATE public.event_guest_certificates
    SET counter_signed_at = v_at,
        counter_signature_hash = v_hash,
        pdf_url = NULL
    WHERE id = v_id;

    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes)
    VALUES (v_member, 'event_guest_certificate_counter_signed', 'event_guest_certificate', v_id,
      jsonb_build_object(
        'verification_code', v_cert.verification_code,
        'event_id', v_cert.event_id,
        'type', v_cert.type,
        'counter_signature_hash', v_hash,
        'counter_signed_at', v_at,
        'counter_signer_user_agent', p_signed_user_agent,
        'frozen_pdf_invalidated', (v_cert.pdf_url IS NOT NULL)
      ));

    v_ok := v_ok + 1;
    v_results := v_results || jsonb_build_object('id', v_id, 'ok', true);
  END LOOP;

  -- o aviso sai do sino quando nao sobra pendente daquele evento para a pessoa
  UPDATE public.notifications n
  SET is_read = true, read_at = now()
  WHERE n.recipient_id = v_member
    AND n.type = 'event_certificate_countersign_pending'
    AND NOT n.is_read
    AND NOT EXISTS (
      SELECT 1 FROM public.event_guest_certificates g
      WHERE g.event_id = n.source_id
        AND g.counter_signed_by = v_member
        AND g.counter_signed_at IS NULL
        AND g.status = 'issued');

  RETURN jsonb_build_object(
    'success', true,
    'ok', v_ok,
    'failed', array_length(p_certificate_ids, 1) - v_ok,
    'results', v_results
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.counter_sign_event_guest_certificates(uuid[], text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.counter_sign_event_guest_certificates(uuid[], text) TO authenticated, service_role;

-- (11) contra-assinar invalida o PDF congelado; o gatilho regera, como no certificado de membro (#2699).
DROP TRIGGER IF EXISTS trg_event_guest_cert_pdf_regen_on_invalidate ON public.event_guest_certificates;
CREATE TRIGGER trg_event_guest_cert_pdf_regen_on_invalidate
  AFTER UPDATE OF pdf_url, counter_signed_at ON public.event_guest_certificates
  FOR EACH ROW
  WHEN ((new.pdf_url IS NULL) AND (new.status = 'issued')
        AND ((old.pdf_url IS NOT NULL) OR (old.counter_signed_at IS DISTINCT FROM new.counter_signed_at)))
  EXECUTE FUNCTION public._trg_event_guest_cert_pdf_autogen();

-- (12) o aviso a quem foi indicado, um por evento enquanto houver aviso nao lido.
CREATE OR REPLACE FUNCTION public._trg_event_guest_cert_countersign_notify()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF NEW.counter_signed_by IS NULL OR NEW.counter_signed_at IS NOT NULL OR NEW.status IS DISTINCT FROM 'issued' THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.notifications n
    WHERE n.recipient_id = NEW.counter_signed_by
      AND n.type = 'event_certificate_countersign_pending'
      AND n.source_id = NEW.event_id
      AND NOT n.is_read
  ) THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.notifications (recipient_id, type, title, body, link, source_type, source_id, actor_id, delivery_mode)
  VALUES (
    NEW.counter_signed_by,
    'event_certificate_countersign_pending',
    'Certificados aguardando sua contra-assinatura',
    'Você foi indicado(a) para contra-assinar os certificados do evento "'
      || COALESCE(NEW.content_snapshot->>'event_title', '')
      || '". A sua assinatura só entra nos certificados depois que você contra-assinar em Meus Certificados.',
    '/certificates',
    'event',
    NEW.event_id,
    NEW.issued_by,
    public._delivery_mode_for('event_certificate_countersign_pending')
  );
  RETURN NEW;
EXCEPTION
  WHEN OTHERS THEN
    RAISE WARNING 'event_guest_cert_countersign_notify for guest cert % (verification_code=%): % (continuing)',
      NEW.id, NEW.verification_code, SQLERRM;
    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public._trg_event_guest_cert_countersign_notify() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_event_guest_cert_countersign_notify ON public.event_guest_certificates;
CREATE TRIGGER trg_event_guest_cert_countersign_notify
  AFTER INSERT ON public.event_guest_certificates
  FOR EACH ROW
  WHEN ((new.counter_signed_by IS NOT NULL) AND (new.counter_signed_at IS NULL))
  EXECUTE FUNCTION public._trg_event_guest_cert_countersign_notify();

-- (13) os certificados do workshop de 26/11 tiveram a data gravada pela emissao, sem ato de quem foi indicado:
-- voltam a pendente. O PDF ja regerado fica (traz nome e funcao, sem imagem), e o passo 10 o regera no ato.
UPDATE public.event_guest_certificates
SET counter_signed_at = NULL
WHERE event_id = 'c76bb676-b15a-48e9-aa18-d7c71a44faaa'
  AND status = 'issued'
  AND counter_signed_by IS NOT NULL
  AND counter_signature_hash IS NULL
  AND counter_signed_at = issued_at;
