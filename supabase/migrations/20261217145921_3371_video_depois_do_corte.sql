-- #3371 fase 1: o vídeo da seleção chega só depois do corte objetivo, por convite, nas duas trilhas.
--
-- Antes: na trilha geral, o token de candidatura saía com 'video_screening', e o portal oferecia os 5 vídeos na
-- candidatura, antes da avaliação objetiva. Quem ficava abaixo do corte gravava à toa (caso real em 15/12/2026). O
-- piloto da linha já tirava o escopo desde 04/12 (#2393 D4) e o devolvia no convite (#3301).
--
-- Agora:
--   1. _convidado_ao_video(app): formato 'video' E video_due_at preenchido, em qualquer trilha.
--   2. O trigger de onboarding_tokens tira 'video_screening' de todo token de candidatura sem esse convite.
--   3. _convidar_para_video (trilha geral) grava o carimbo antes do token, senão o trigger tiraria o escopo do
--      próprio link do convite.
--   4. Os links vivos das candidaturas ainda sem convite perdem o escopo agora (o trigger também cobre UPDATE OF
--      scopes).

CREATE OR REPLACE FUNCTION public._convidado_ao_video(p_application_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT public._formato_da_entrevista(p_application_id) = 'video'
     AND EXISTS (SELECT 1 FROM public.selection_applications sa
                  WHERE sa.id = p_application_id AND sa.video_due_at IS NOT NULL)
$function$;

REVOKE ALL ON FUNCTION public._convidado_ao_video(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._convidado_ao_video(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public._token_de_candidatura_sem_video_no_piloto()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  -- #3371 fase 1: em qualquer trilha, o escopo de vídeo só fica quando a candidatura foi convidada ao vídeo
  -- (formato 'video' e video_due_at preenchido). No piloto, é a mesma regra da #3301.
  IF NEW.source_type = 'pmi_application'
     AND 'video_screening' = ANY (NEW.scopes)
     AND NOT public._convidado_ao_video(NEW.source_id) THEN
    NEW.scopes := array_remove(NEW.scopes, 'video_screening');
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public._token_de_candidatura_sem_video_no_piloto() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public._convidar_para_video(p_application_id uuid, p_actor_id uuid, p_source text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_app record;
  v_prazo interval;
  v_due timestamptz;
  v_token text;
  v_token_hash text;
  v_url text;
  v_vencidos int;
  v_portao jsonb;
BEGIN
  SELECT a.id, a.email, a.first_name, a.applicant_name, a.role_applied, a.organization_id, a.cycle_id,
         vo.title AS opportunity_title
    INTO v_app
  FROM public.selection_applications a
  LEFT JOIN public.vep_opportunities vo ON vo.opportunity_id = a.vep_opportunity_id
  WHERE a.id = p_application_id;
  IF v_app.id IS NULL THEN
    RAISE EXCEPTION 'Application not found';
  END IF;

  -- Fatia 3b: os mesmos portões do convite ao vivo (#1450, #1594, #1595: revisão por pares, nota objetiva, piloto),
  -- pela mesma função, só avaliando. Recusa por RETORNO, como no #1594: o registro em gate_attempts sobrevive e
  -- nenhum link, e-mail ou carimbo sai.
  v_portao := public._issue_interview_booking_token_core(v_app.id, false, p_actor_id, false, true);
  IF COALESCE((v_portao->>'success')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object(
      'success', false,
      'application_id', v_app.id,
      'email_sent', false,
      'reason', 'gate_refused',
      'format', 'video',
      'gate_failed_code', v_portao->>'gate_failed_code',
      'gate_failed_reason', v_portao->>'gate_failed_reason',
      'message', v_portao->>'message'
    );
  END IF;

  -- O prazo é configuração (sla_policies), não número no código. Sem ele, o convite não sai.
  SELECT value_interval INTO v_prazo FROM public.sla_policies WHERE policy_key = 'selection_video_due';
  IF v_prazo IS NULL THEN
    RAISE EXCEPTION 'sla_policies.selection_video_due ausente: o convite do vídeo não sai sem prazo';
  END IF;
  v_due := now() + v_prazo;

  -- #3371 fase 1: o carimbo vem ANTES do token, como no piloto (#3301). É ele que faz o trigger de
  -- onboarding_tokens manter o escopo de vídeo: sem convite, o escopo sai do token em qualquer trilha.
  UPDATE public.selection_applications
     SET video_due_at = v_due,
         cutoff_approved_email_sent_at = now(),
         updated_at = now()
   WHERE id = v_app.id;

  -- Um link vivo por pessoa: os links de portal ainda válidos desta candidatura vencem agora, e o novo vale até o
  -- prazo do vídeo.
  UPDATE public.onboarding_tokens t
     SET expires_at = now()
   WHERE t.source_type = 'pmi_application'
     AND t.source_id = v_app.id
     AND t.scopes @> ARRAY['profile_completion']::text[]
     AND t.expires_at > now();
  GET DIAGNOSTICS v_vencidos = ROW_COUNT;

  v_token := translate(
    regexp_replace(encode(extensions.gen_random_bytes(32), 'base64'), '=+$', '', 'g'),
    '+/', '-_'
  );
  v_token_hash := encode(extensions.digest(v_token, 'sha256'), 'hex');

  INSERT INTO public.onboarding_tokens (
    token, source_type, source_id, scopes, issued_at, expires_at, issued_by, organization_id
  ) VALUES (
    v_token, 'pmi_application', v_app.id,
    ARRAY['profile_completion', 'video_screening', 'consent_giving'],
    now(), v_due, p_actor_id, v_app.organization_id
  );

  v_url := public._portal_origin() || '/pmi-onboarding/' || v_token;

  PERFORM public.campaign_send_one_off(
    p_template_slug := 'selection_video_invite',
    p_to_email := v_app.email,
    p_variables := jsonb_build_object(
      'first_name', COALESCE(NULLIF(trim(v_app.first_name), ''), NULLIF(split_part(v_app.applicant_name, ' ', 1), ''), 'candidato(a)'),
      'role_label', public._rotulo_da_vaga(v_app.opportunity_title, v_app.role_applied),
      'onboarding_url', v_url,
      'due_date', to_char(v_due AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY')
    ),
    p_metadata := jsonb_build_object(
      'source', '_convidar_para_video',
      'application_id', v_app.id,
      'onboarding_token_hash', v_token_hash,
      'video_due_at', v_due
    )
  );

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (
    p_actor_id, 'selection.video_invite_dispatched', 'selection_application', v_app.id,
    jsonb_build_object('video_due_at', v_due, 'token_hash', v_token_hash, 'links_vencidos', v_vencidos),
    jsonb_build_object('cycle_id', v_app.cycle_id, 'dispatch_source', p_source, 'format', 'video',
                       'rpc_version', 'video_fatia_2')
  );

  RETURN jsonb_build_object(
    'success', true,
    'application_id', v_app.id,
    'email_sent', true,
    'format', 'video',
    'video_due_at', v_due,
    'links_vencidos', v_vencidos
  );
END;
$function$;


-- 4. Os links vivos de candidatura sem convite perdem o escopo de vídeo. O trigger faz o array_remove; o SET
-- só o dispara.
UPDATE public.onboarding_tokens t
   SET scopes = t.scopes
 WHERE t.source_type = 'pmi_application'
   AND 'video_screening' = ANY (t.scopes)
   AND t.expires_at > now()
   AND NOT public._convidado_ao_video(t.source_id)
   -- Quem já foi convidado e escolheu o ao vivo depois mantém o link como está: a limpeza é só de quem nunca
   -- recebeu convite (em 17/12/2026, 2 candidaturas do piloto estavam nesse caso).
   AND NOT EXISTS (SELECT 1 FROM public.selection_applications sa
                    WHERE sa.id = t.source_id AND sa.video_due_at IS NOT NULL);
