-- #3261 lacuna 1 (e a agenda do dono da vaga, #3264): o líder configura a própria vaga em /minhas-vagas.
--
-- Até aqui o link de agenda do líder só era gravado pela gestão (admin_update_member_audited na ficha do
-- membro) e a rubrica de fit só tinha editor dentro de /admin/selection. A RPC de gravar a rubrica
-- (save_selection_rubric) já aceitava o líder ativo da iniciativa da vaga; faltava a leitura e o link.
--
-- get_my_opening_setup: as vagas line_pilot em que quem chama é o dono da entrevista OU o líder ativo da
--   iniciativa, com a rubrica de fit vigente (e se está travada), mais o link de agenda de quem chama e a
--   última sondagem desse link. Iniciativa confidencial passa pelo rls_can_see_initiative (ADR-0105).
-- set_my_interview_booking_url: grava members.interview_booking_url de quem chama, só para quem é dono ou
--   líder de vaga line_pilot, só no formato da página pública do Google (calendar.app.google/<id>), com
--   registro em admin_audit_log. Vazio limpa o link.

CREATE OR REPLACE FUNCTION public.get_my_opening_setup()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_caller uuid;
  v_person uuid;
  v_url text;
  v_probe jsonb;
  v_openings jsonb;
BEGIN
  SELECT m.id, m.person_id, m.interview_booking_url INTO v_caller, v_person, v_url
    FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active;
  IF v_caller IS NULL THEN RETURN jsonb_build_object('error', 'Unauthorized'); END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'opportunity_id', vo.opportunity_id,
           'title', vo.title,
           'is_owner', vo.interview_owner_member_id = v_caller,
           'fit', (SELECT jsonb_build_object('version', r.version, 'items', r.items, 'created_at', r.created_at,
                                             'locked', public._rubrica_travada(vo.opportunity_id, 'fit'))
                     FROM public.selection_opening_rubrics r
                    WHERE r.opportunity_id = vo.opportunity_id AND r.part = 'fit'
                    ORDER BY r.version DESC LIMIT 1)
         ) ORDER BY vo.opportunity_id), '[]'::jsonb)
    INTO v_openings
    FROM public.vep_opportunities vo
   WHERE vo.evaluation_track = 'line_pilot'
     AND (vo.interview_owner_member_id = v_caller
          OR EXISTS (SELECT 1 FROM public.engagements e
                      WHERE e.person_id = v_person AND e.initiative_id = vo.initiative_id
                        AND e.role = 'leader' AND e.status = 'active'))
     AND public.rls_can_see_initiative(vo.initiative_id);

  IF v_url IS NOT NULL THEN
    SELECT jsonb_build_object('probed_at', p.probed_at, 'ok', p.ok, 'days_open', p.days_open,
                              'slots_visible', p.slots_visible)
      INTO v_probe
      FROM public.interview_agenda_probes p
     WHERE p.booking_url = v_url
     ORDER BY p.probed_at DESC LIMIT 1;
  END IF;

  RETURN jsonb_build_object('booking_url', v_url, 'probe', v_probe, 'openings', v_openings);
END;
$function$;

CREATE OR REPLACE FUNCTION public.set_my_interview_booking_url(p_url text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_caller uuid;
  v_person uuid;
  v_antigo text;
  v_url text := nullif(btrim(coalesce(p_url, '')), '');
BEGIN
  SELECT m.id, m.person_id, m.interview_booking_url INTO v_caller, v_person, v_antigo
    FROM public.members m WHERE m.auth_id = auth.uid() AND m.is_active;
  IF v_caller IS NULL THEN RETURN jsonb_build_object('error', 'Unauthorized'); END IF;

  -- Só quem conduz a conversa de fit de alguma vaga do piloto: dono da entrevista ou líder ativo da linha.
  IF NOT EXISTS (SELECT 1 FROM public.vep_opportunities vo
                  WHERE vo.evaluation_track = 'line_pilot'
                    AND (vo.interview_owner_member_id = v_caller
                         OR EXISTS (SELECT 1 FROM public.engagements e
                                     WHERE e.person_id = v_person AND e.initiative_id = vo.initiative_id
                                       AND e.role = 'leader' AND e.status = 'active'))) THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  -- O link público da página de agendamento. O endereço da barra do navegador é o da conta do líder e
  -- não abre para o candidato; é o erro que o guia previne no passo 10.
  IF v_url IS NOT NULL AND v_url !~ '^https://calendar\.app\.google/[A-Za-z0-9]+/?$' THEN
    RETURN jsonb_build_object('error', 'invalid_booking_url');
  END IF;

  IF v_url IS NOT DISTINCT FROM v_antigo THEN
    RETURN jsonb_build_object('success', true, 'booking_url', v_url, 'changed', false);
  END IF;

  UPDATE public.members SET interview_booking_url = v_url WHERE id = v_caller;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
  VALUES (v_caller, 'member.interview_booking_url_self_set', 'member', v_caller,
          jsonb_build_object('interview_booking_url', jsonb_build_array(v_antigo, v_url)),
          jsonb_build_object('surface', '/minhas-vagas', 'issue', '3261'));

  RETURN jsonb_build_object('success', true, 'booking_url', v_url, 'changed', true);
END;
$function$;

REVOKE ALL ON FUNCTION public.get_my_opening_setup() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_opening_setup() TO authenticated;
REVOKE ALL ON FUNCTION public.set_my_interview_booking_url(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_my_interview_booking_url(text) TO authenticated;

NOTIFY pgrst, 'reload schema';
