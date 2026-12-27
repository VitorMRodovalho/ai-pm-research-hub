-- #1947: taxa de conclusão das ações de reunião, só para a gestão e sem nome de pessoa.
-- Feita e encerrada sem fazer são séries separadas: limpar a lista não pode parecer entrega.

CREATE OR REPLACE FUNCTION public.get_meeting_actions_completion()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller uuid;
  v_hoje date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_out jsonb;
BEGIN
  SELECT m.id INTO v_caller FROM public.members m WHERE m.auth_id = auth.uid();
  IF v_caller IS NULL OR NOT public.can_by_member(v_caller, 'manage_platform') THEN
    RETURN jsonb_build_object('error', 'forbidden');
  END IF;

  -- 'carried_over' fica fora: a ação copiada adiante já conta na reunião de destino.
  WITH base AS (
    SELECT a.status, e.initiative_id, e.type, i.title,
           to_char(e.date, 'YYYY-MM') AS mes_reuniao,
           to_char(a.resolved_at AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') AS mes_fim,
           (a.status = 'open' AND a.due_date < v_hoje) AS vencida
    FROM public.meeting_action_items a
    JOIN public.events e ON e.id = a.event_id
    LEFT JOIN public.initiatives i ON i.id = e.initiative_id
    WHERE a.kind = 'action'
      AND a.status IN ('open', 'done', 'cancelled')
      AND public.rls_can_see_initiative(e.initiative_id)
  ), grupos AS (
    SELECT title AS name, CASE WHEN initiative_id IS NULL THEN type END AS meeting_type,
           count(*) AS total,
           count(*) FILTER (WHERE status = 'done') AS done,
           count(*) FILTER (WHERE status = 'cancelled') AS cancelled,
           count(*) FILTER (WHERE status = 'open') AS open,
           count(*) FILTER (WHERE vencida) AS overdue
    FROM base GROUP BY initiative_id, title, CASE WHEN initiative_id IS NULL THEN type END
  ), movimento AS (
    SELECT mes_reuniao AS month, 1 AS registered, 0 AS done, 0 AS cancelled FROM base
    UNION ALL
    SELECT mes_fim, 0, (status = 'done')::int, (status = 'cancelled')::int FROM base
    WHERE status IN ('done', 'cancelled') AND mes_fim IS NOT NULL
  ), meses AS (
    SELECT month, sum(registered) AS registered, sum(done) AS done, sum(cancelled) AS cancelled
    FROM movimento GROUP BY month
  )
  SELECT jsonb_build_object(
    'totals', (SELECT jsonb_build_object(
        'total', count(*),
        'done', count(*) FILTER (WHERE status = 'done'),
        'cancelled', count(*) FILTER (WHERE status = 'cancelled'),
        'open', count(*) FILTER (WHERE status = 'open'),
        'overdue', count(*) FILTER (WHERE vencida)) FROM base),
    'by_group', COALESCE((SELECT jsonb_agg(to_jsonb(g) ORDER BY g.total DESC, g.name) FROM grupos g), '[]'::jsonb),
    'by_month', COALESCE((SELECT jsonb_agg(to_jsonb(m) ORDER BY m.month DESC) FROM meses m), '[]'::jsonb)
  ) INTO v_out;
  RETURN v_out;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_meeting_actions_completion() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_meeting_actions_completion() TO authenticated, service_role;
