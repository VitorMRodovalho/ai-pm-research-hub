-- #2107: a esteira do voluntário, da aprovação na seleção à saída, numa leitura só.
--
-- Quem lê: o mesmo portão e o mesmo recorte de get_volunteer_agreement_status (manage_member, diretoria do capítulo
-- por engajamento chapter_board, ou a designação voluntariado_director; fora da gestão e da diretoria de voluntariado,
-- só o próprio capítulo). Quem já vê o painel de termos vê a esteira, e ninguém mais.
--
-- Quem entra (o denominador, conforme a nota de método da #2107: a ausência só aparece a partir do denominador certo):
--   (a) o membro de cada candidatura aprovada, pelo resolvedor do portal (_portal_member_for_application);
--   (b) todo membro ativo com engajamento de voluntário ativo;
--   (c) quem saiu com Termo assinado ainda sem contra-assinatura (a saída que não fechou o instrumento).
-- Quem saiu com tudo fechado entra só na contagem.
--
-- A etapa é derivada, nunca gravada. Ninguém é rotulado "parado": a linha traz a etapa, desde quando, e os passos
-- obrigatórios em aberto com quem os fecha (o membro ou o fato), e a diretoria julga.

CREATE OR REPLACE FUNCTION public.get_volunteer_pipeline()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_caller_chapter text;
  v_caller_person_id uuid;
  v_is_manage_member boolean;
  v_is_chapter_board boolean;
  v_is_vol_director boolean;
  v_rows jsonb;
BEGIN
  SELECT m.id, m.chapter, m.person_id INTO v_caller_id, v_caller_chapter, v_caller_person_id
  FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  v_is_manage_member := public.can_by_member(v_caller_id, 'manage_member');
  v_is_chapter_board := EXISTS (
    SELECT 1 FROM public.auth_engagements ae
    WHERE ae.person_id = v_caller_person_id AND ae.kind = 'chapter_board' AND ae.status = 'active');
  v_is_vol_director := EXISTS (
    SELECT 1 FROM public.members m WHERE m.id = v_caller_id AND 'voluntariado_director' = ANY(m.designations));
  IF NOT v_is_manage_member AND NOT v_is_chapter_board AND NOT v_is_vol_director THEN
    RETURN jsonb_build_object('error', 'Unauthorized');
  END IF;

  WITH aprovadas AS (
    SELECT sa.id AS application_id,
           public._portal_member_for_application(sa.id) AS member_id,
           (SELECT max(h.changed_at) FROM public.selection_application_status_history h
             WHERE h.application_id = sa.id AND h.to_status = 'approved') AS approved_at
    FROM public.selection_applications sa
    WHERE sa.status = 'approved'
  ),
  por_membro AS (
    SELECT a.member_id, max(a.approved_at) AS approved_at, true AS from_selection
    FROM aprovadas a WHERE a.member_id IS NOT NULL
    GROUP BY a.member_id
  ),
  base AS (
    SELECT m.id AS member_id, m.name, m.chapter, m.is_active, m.created_at AS member_created_at,
           pm.approved_at, COALESCE(pm.from_selection, false) AS from_selection,
           EXISTS (SELECT 1 FROM public.auth_engagements ae
                    WHERE ae.person_id = m.person_id AND ae.kind = 'volunteer' AND ae.status = 'active') AS volunteer_active,
           t.issued_at AS signed_at, t.counter_signed_at,
           EXISTS (SELECT 1 FROM public.certificates c
                    WHERE c.member_id = m.id AND c.type = 'volunteer_agreement' AND c.status = 'superseded')
             AND t.issued_at IS NULL AS reissue_pending
    FROM public.members m
    LEFT JOIN por_membro pm ON pm.member_id = m.id
    LEFT JOIN LATERAL (
      SELECT c.issued_at, c.counter_signed_at FROM public.certificates c
      WHERE c.member_id = m.id AND c.type = 'volunteer_agreement' AND c.status = 'issued'
      ORDER BY c.issued_at DESC LIMIT 1
    ) t ON true
    WHERE (pm.member_id IS NOT NULL
           OR (m.is_active AND EXISTS (SELECT 1 FROM public.auth_engagements ae
                                        WHERE ae.person_id = m.person_id AND ae.kind = 'volunteer' AND ae.status = 'active'))
           OR (t.issued_at IS NOT NULL AND t.counter_signed_at IS NULL))
      AND (v_is_manage_member OR v_is_vol_director OR m.chapter = v_caller_chapter)
  ),
  passos AS (
    SELECT b.member_id,
           count(op.id) AS steps_total,
           count(op.id) FILTER (WHERE op.status = 'completed') AS steps_done,
           min(op.created_at) FILTER (WHERE op.status <> 'completed') AS open_since,
           max(op.completed_at) AS last_completed_at,
           COALESCE(jsonb_agg(jsonb_build_object(
             'key', op.step_key, 'label', COALESCE(os.label_pt, op.step_key), 'closed_by', os.closed_by,
             'since', op.created_at) ORDER BY os.step_order NULLS LAST, op.created_at)
             FILTER (WHERE op.status <> 'completed'), '[]'::jsonb) AS open_steps
    FROM base b
    LEFT JOIN public.onboarding_progress op ON op.member_id = b.member_id
    LEFT JOIN public.onboarding_steps os ON os.id = op.step_key
    GROUP BY b.member_id
  ),
  etapa AS (
    SELECT b.*, p.steps_total, p.steps_done, p.open_since, p.last_completed_at, p.open_steps,
           CASE
             WHEN NOT b.is_active AND b.signed_at IS NOT NULL AND b.counter_signed_at IS NULL THEN 'left_open'
             WHEN NOT b.is_active THEN 'left'
             WHEN NOT b.volunteer_active THEN 'awaiting_engagement'
             WHEN b.signed_at IS NULL THEN 'awaiting_term'
             WHEN b.counter_signed_at IS NULL THEN 'awaiting_countersign'
             WHEN p.steps_total > p.steps_done THEN 'onboarding'
             ELSE 'complete'
           END AS stage
    FROM base b JOIN passos p ON p.member_id = b.member_id
  )
  SELECT jsonb_build_object(
    'generated_at', now(),
    'caller_chapter', v_caller_chapter,
    'summary', (SELECT jsonb_object_agg(s.stage, s.n) FROM (SELECT stage, count(*) AS n FROM etapa GROUP BY stage) s),
    'rows', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'member_id', e.member_id, 'name', e.name, 'chapter', e.chapter, 'stage', e.stage,
        'from_selection', e.from_selection,
        'approved_at', e.approved_at, 'member_created_at', e.member_created_at,
        'signed_at', e.signed_at, 'counter_signed_at', e.counter_signed_at, 'reissue_pending', e.reissue_pending,
        'steps_total', e.steps_total, 'steps_done', e.steps_done, 'last_completed_at', e.last_completed_at,
        'open_steps', e.open_steps,
        -- desde quando a pessoa está nesta etapa; a fonte da data vai junto, porque a aprovação antiga não tem data
        'stage_since', CASE e.stage
            WHEN 'awaiting_engagement' THEN COALESCE(e.approved_at, e.member_created_at)
            WHEN 'awaiting_term' THEN COALESCE(e.approved_at, e.member_created_at)
            WHEN 'awaiting_countersign' THEN e.signed_at
            WHEN 'left_open' THEN e.signed_at
            WHEN 'onboarding' THEN COALESCE(e.open_since, e.counter_signed_at)
            ELSE NULL END,
        'stage_since_source', CASE
            WHEN e.stage IN ('awaiting_engagement', 'awaiting_term')
              THEN CASE WHEN e.approved_at IS NOT NULL THEN 'approval' ELSE 'member_created' END
            WHEN e.stage IN ('awaiting_countersign', 'left_open') THEN 'signature'
            WHEN e.stage = 'onboarding' THEN 'open_step'
            ELSE NULL END
      ) ORDER BY e.chapter, e.name) FROM etapa e WHERE e.stage <> 'left'), '[]'::jsonb)
  ) INTO v_rows;

  RETURN v_rows;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_volunteer_pipeline() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_volunteer_pipeline() TO authenticated, service_role;

COMMENT ON FUNCTION public.get_volunteer_pipeline() IS
  '#2107: esteira do voluntário (aprovado, sem engajamento, sem Termo, aguardando contra-assinatura, onboarding, '
  'completo, saiu com Termo aberto). Mesmo portão e recorte de get_volunteer_agreement_status. Etapa derivada, '
  'nunca gravada; quem saiu com tudo fechado só entra na contagem.';

NOTIFY pgrst, 'reload schema';
