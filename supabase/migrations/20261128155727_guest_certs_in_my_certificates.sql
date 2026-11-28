-- get_my_certificates passa a devolver também os certificados de convidado (event_guest_certificates)
-- da mesma pessoa (members.person_id = event_guest_certificates.person_id). Antes, quem recebeu um
-- certificado de evento como convidado e também é membro não o via em /certificates.
-- O bloco de `certificates` fica idêntico; as linhas de convidado vêm depois, marcadas com
-- 'audience' = 'event_guest', e só as emitidas (o certificado de convidado não tem 'rejected').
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
      'has_counter_signature', g.counter_signed_by IS NOT NULL, 'counter_signed_at', g.counter_signed_at,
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
