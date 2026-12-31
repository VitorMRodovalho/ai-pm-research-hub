-- #3464: aceitar convite e aprovar pedido de iniciativa falhavam sempre no INSERT do vinculo.
-- engagements.granted_by referencia persons(id), e as duas funcoes gravavam o id do MEMBRO.
-- O papel tambem deixa de ser fixo: voluntario em tribo de pesquisa entra como researcher (#1777).

CREATE OR REPLACE FUNCTION public.respond_to_initiative_invitation(p_invitation_id uuid, p_response text, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_member_id uuid;
  v_caller_person_id uuid;
  v_invitation record;
  v_engagement_id uuid;
  v_org_id uuid := '2b4f58ab-7c45-4170-8718-b77ee69ff906';
BEGIN
  -- Validate caller
  SELECT m.id, m.person_id INTO v_caller_member_id, v_caller_person_id
  FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active = true;
  IF v_caller_member_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Validate response value
  IF p_response NOT IN ('accept', 'decline') THEN
    RAISE EXCEPTION 'Response must be "accept" or "decline" (got: %)', p_response
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Validate invitation
  SELECT * INTO v_invitation FROM public.initiative_invitations WHERE id = p_invitation_id;
  IF v_invitation.id IS NULL THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_invitation.invitee_member_id <> v_caller_member_id THEN
    RAISE EXCEPTION 'Unauthorized: caller is not the invitee' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_invitation.status <> 'pending' THEN
    RAISE EXCEPTION 'Invitation is not pending (current status: %)', v_invitation.status
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_invitation.expires_at < now() THEN
    -- Auto-expire on read
    UPDATE public.initiative_invitations SET status = 'expired' WHERE id = p_invitation_id;
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Wave 0 (#1254): a self-service request (invitee == inviter) must be approved by a reviewer, never
  -- self-accepted -- self-accept would create the engagement bypassing leader review (the hybrid
  -- model's core). decline stays allowed as the requester's own cancel path.
  IF p_response = 'accept' AND v_invitation.invitee_member_id = v_invitation.inviter_member_id THEN
    RAISE EXCEPTION 'Pedido self-service nao pode ser auto-aceito; a aprovacao e do revisor (lider/GP). Para cancelar, use decline.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Update invitation
  UPDATE public.initiative_invitations
  SET status = CASE WHEN p_response = 'accept' THEN 'accepted' ELSE 'declined' END,
      responded_at = now(),
      responded_note = p_note
  WHERE id = p_invitation_id;

  -- If accepted: create engagement
  IF p_response = 'accept' THEN
    INSERT INTO public.engagements
      (person_id, initiative_id, kind, role, status, legal_basis, granted_by, metadata, organization_id)
    VALUES (
      v_caller_person_id,
      v_invitation.initiative_id,
      v_invitation.kind_scope,
      CASE WHEN v_invitation.kind_scope = 'volunteer'
              AND EXISTS (SELECT 1 FROM public.initiatives i
                          WHERE i.id = v_invitation.initiative_id AND i.kind = 'research_tribe')
           THEN 'researcher' ELSE 'participant' END,  -- #1777
      'active',
      'consent',
      (SELECT m.person_id FROM public.members m WHERE m.id = v_invitation.inviter_member_id),  -- FK persons(id) (#3464)
      jsonb_build_object(
        'source', 'invitation_accept',
        'invitation_id', p_invitation_id,
        'invited_by', v_invitation.inviter_member_id,
        'invited_at', v_invitation.created_at
      ),
      v_org_id
    )
    RETURNING id INTO v_engagement_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'invitation_id', p_invitation_id,
    'response', p_response,
    'engagement_id', v_engagement_id,
    'responded_at', now()
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.review_initiative_request(p_invitation_id uuid, p_decision text, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_member_id uuid;
  v_caller_person_id uuid;
  v_is_admin boolean;
  v_invitation record;
  v_is_owner boolean;
  v_engagement_id uuid;
  v_invitee_person_id uuid;
  v_org_id uuid := '2b4f58ab-7c45-4170-8718-b77ee69ff906';
BEGIN
  SELECT m.id, m.person_id INTO v_caller_member_id, v_caller_person_id
  FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active = true;
  IF v_caller_member_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_decision NOT IN ('approve', 'decline') THEN
    RAISE EXCEPTION 'Decision must be "approve" or "decline" (got: %)', p_decision
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT * INTO v_invitation FROM public.initiative_invitations WHERE id = p_invitation_id;
  IF v_invitation.id IS NULL THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_invitation.status <> 'pending' THEN
    RAISE EXCEPTION 'Invitation not pending (status=%)', v_invitation.status
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_invitation.expires_at < now() THEN
    UPDATE public.initiative_invitations SET status = 'expired' WHERE id = p_invitation_id;
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Validate this is a self-service request (invitee == inviter)
  -- Owner-initiated invites use respond_to_initiative_invitation by invitee directly
  IF v_invitation.invitee_member_id <> v_invitation.inviter_member_id THEN
    RAISE EXCEPTION 'Not a self-service request — invitee should respond directly via respond_to_initiative_invitation'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Authority: caller must be admin OR owner/coordinator of initiative
  v_is_admin := public.can_by_member(v_caller_member_id, 'manage_member');

  IF NOT v_is_admin THEN
    v_is_owner := EXISTS (
      SELECT 1 FROM public.engagements e
      WHERE e.person_id = v_caller_person_id
        AND e.initiative_id = v_invitation.initiative_id
        AND e.status = 'active'
        AND (e.kind LIKE '%_owner' OR e.kind LIKE '%_coordinator' OR e.role IN ('owner','coordinator','lead'))
    );
    IF NOT v_is_owner THEN
      RAISE EXCEPTION 'Unauthorized: caller is not admin nor owner/coordinator of this initiative'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  -- Update invitation with reviewed_by/reviewed_at + final status
  UPDATE public.initiative_invitations
  SET status = CASE WHEN p_decision = 'approve' THEN 'accepted' ELSE 'declined' END,
      reviewed_by = v_caller_member_id,
      reviewed_at = now(),
      reviewed_note = p_note,
      responded_at = now()  -- per accountability advisor: mark responded for audit
  WHERE id = p_invitation_id;

  -- On approve: create engagement
  IF p_decision = 'approve' THEN
    SELECT m.person_id INTO v_invitee_person_id
    FROM public.members m WHERE m.id = v_invitation.invitee_member_id;

    INSERT INTO public.engagements
      (person_id, initiative_id, kind, role, status, legal_basis, granted_by, metadata, organization_id)
    VALUES (
      v_invitee_person_id,
      v_invitation.initiative_id,
      v_invitation.kind_scope,
      CASE WHEN v_invitation.kind_scope = 'volunteer'
              AND EXISTS (SELECT 1 FROM public.initiatives i
                          WHERE i.id = v_invitation.initiative_id AND i.kind = 'research_tribe')
           THEN 'researcher' ELSE 'participant' END,  -- #1777
      'active',
      'consent',
      v_caller_person_id,  -- granted_by = approver (not requester); FK persons(id) (#3464)
      jsonb_build_object(
        'source', 'self_service_request_approved',
        'invitation_id', p_invitation_id,
        'reviewed_by', v_caller_member_id,
        'review_authority', CASE WHEN v_is_admin THEN 'admin' ELSE 'initiative_owner' END,
        'requested_at', v_invitation.created_at
      ),
      v_org_id
    )
    RETURNING id INTO v_engagement_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'invitation_id', p_invitation_id,
    'decision', p_decision,
    'engagement_id', v_engagement_id,
    'reviewed_by', v_caller_member_id,
    'review_authority', CASE WHEN v_is_admin THEN 'admin' ELSE 'initiative_owner' END,
    'reviewed_at', now()
  );
END;
$function$;

NOTIFY pgrst, 'reload schema';
