-- #2028: cancelar um evento deixa de PERDER a presenca.
--
-- O gatilho trg_cleanup_attendance_on_event_cancel apaga as linhas de attendance do evento
-- cancelado. Desde 15/09 o credito de XP sobrevive (repontado para o evento), mas QUEM estava
-- marcado se perdia: em 27/08 foram 14 registros, e a pergunta "quem marcou na duplicata e nao
-- na certa" ficou sem resposta pelo banco.
--
-- Forma escolhida: tabela de ARQUIVO, nao soft-delete em attendance. Todo leitor de presenca
-- (selo, grade, KPI, certificado) conta LINHA de attendance; uma coluna deleted_at obrigaria cada
-- um deles a filtrar, e o que esquecesse passaria a contar presenca de reuniao cancelada.
-- O arquivo guarda a linha inteira, o evento (com titulo e data, para sobreviver a um drop
-- posterior do evento) e quem cancelou.

CREATE TABLE IF NOT EXISTS public.attendance_cancelled_archive (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attendance_id      uuid NOT NULL,
  event_id           uuid NOT NULL,
  event_title        text,
  event_date         date,
  member_id          uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  present            boolean,
  excused            boolean,
  excuse_reason      text,
  notes              text,
  checked_in_at      timestamptz,
  registered_by      uuid,
  marked_by          uuid,
  attendance_created_at timestamptz,
  organization_id    uuid,
  archived_at        timestamptz NOT NULL DEFAULT now(),
  archived_reason    text NOT NULL DEFAULT 'event_cancelled',
  cancelled_by       uuid,
  cancellation_reason text
);

CREATE INDEX IF NOT EXISTS attendance_cancelled_archive_event_idx
  ON public.attendance_cancelled_archive (event_id);
CREATE INDEX IF NOT EXISTS attendance_cancelled_archive_member_idx
  ON public.attendance_cancelled_archive (member_id);

COMMENT ON TABLE public.attendance_cancelled_archive IS
  '#2028: presencas de eventos cancelados, guardadas antes do DELETE do gatilho de cancelamento. Leitura so para quem gerencia a plataforma; escrita so pelo gatilho.';

ALTER TABLE public.attendance_cancelled_archive ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS attendance_cancelled_archive_read_admin ON public.attendance_cancelled_archive;
CREATE POLICY attendance_cancelled_archive_read_admin ON public.attendance_cancelled_archive
  FOR SELECT TO authenticated
  USING (public.rls_can('manage_platform'));

DROP POLICY IF EXISTS attendance_cancelled_archive_v4_org_scope ON public.attendance_cancelled_archive;
CREATE POLICY attendance_cancelled_archive_v4_org_scope ON public.attendance_cancelled_archive
  AS RESTRICTIVE FOR ALL TO public
  USING ((organization_id = public.auth_org()) OR (organization_id IS NULL))
  WITH CHECK ((organization_id = public.auth_org()) OR (organization_id IS NULL));

-- #2854: os tres papeis declarados. Escrita so pelo gatilho (SECURITY DEFINER).
REVOKE ALL ON public.attendance_cancelled_archive FROM anon;
REVOKE ALL ON public.attendance_cancelled_archive FROM authenticated;
GRANT SELECT ON public.attendance_cancelled_archive TO authenticated;
GRANT ALL ON public.attendance_cancelled_archive TO service_role;

CREATE OR REPLACE FUNCTION public._cleanup_cancelled_event_attendance()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_deleted int;
  v_repointed int;
  v_archived int;
BEGIN
  IF NEW.status = 'cancelled' AND (OLD.status IS DISTINCT FROM 'cancelled') THEN
    -- ORDEM IMPORTA: repontar ANTES de apagar, porque o vinculo credito->evento so
    -- existe atraves da linha de presenca que estamos prestes a apagar.
    --
    -- O comentario que estava aqui afirmava que as linhas "had no irreplaceable signal".
    -- Em 14/09 esse caso apareceu: uma reuniao cancelada por engano levou presenca
    -- legitima junto, e o XP correspondente ficou apontando para um id morto — 22
    -- linhas assim, de 14 pessoas, sem UM rastro em admin_audit_log. Vinte e uma delas
    -- so foram recuperadas em 15/09 lendo dumps de backup: 12 no artefato de 22/08 e 9
    -- no objeto de R2 de 27/07. A 22a caiu numa janela sem backup e nao foi recuperada.
    -- O credito agora sobrevive ao cancelamento, apontando para o EVENTO.
    UPDATE public.gamification_points gp
       SET ref_id = NEW.id
      FROM public.attendance a
     WHERE a.event_id = NEW.id
       AND gp.category = 'attendance'
       AND gp.ref_id = a.id;
    GET DIAGNOSTICS v_repointed = ROW_COUNT;

    -- #2028: QUEM estava marcado vai para o arquivo ANTES do DELETE. Sem isto, a pergunta
    -- "quem perdeu presenca neste cancelamento" so tinha resposta em backup.
    INSERT INTO public.attendance_cancelled_archive (
      attendance_id, event_id, event_title, event_date, member_id, present, excused,
      excuse_reason, notes, checked_in_at, registered_by, marked_by, attendance_created_at,
      organization_id, archived_reason, cancelled_by, cancellation_reason
    )
    SELECT a.id, a.event_id, NEW.title, NEW.date, a.member_id, a.present, a.excused,
           a.excuse_reason, a.notes, a.checked_in_at, a.registered_by, a.marked_by, a.created_at,
           a.organization_id, 'event_cancelled', NEW.cancelled_by, NEW.cancellation_reason
      FROM public.attendance a
     WHERE a.event_id = NEW.id;
    GET DIAGNOSTICS v_archived = ROW_COUNT;

    DELETE FROM public.attendance WHERE event_id = NEW.id;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;

    IF v_deleted IS DISTINCT FROM v_archived THEN
      RAISE EXCEPTION '_cleanup_cancelled_event_attendance: evento % — % presencas arquivadas, % apagadas; nada foi cancelado',
        NEW.id, v_archived, v_deleted;
    END IF;

    IF v_deleted > 0 THEN
      RAISE NOTICE '_cleanup_cancelled_event_attendance: evento % — % presencas arquivadas e apagadas, % creditos repontados para o evento',
        NEW.id, v_deleted, v_repointed;
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

-- Antes de cancelar, quem cancela ve QUANTAS presencas e DE QUEM. Mesmo portao de
-- cancel_event_occurrence (manage_event + escopo do lider de tribo), mais o portao de
-- iniciativa confidencial (#785).
CREATE OR REPLACE FUNCTION public.preview_event_cancel_attendance(p_event_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_caller_role text;
  v_caller_tribe int;
  v_event record;
  v_people jsonb;
  v_count int;
BEGIN
  SELECT id, operational_role, tribe_id
    INTO v_caller_id, v_caller_role, v_caller_tribe
  FROM public.members WHERE auth_id = auth.uid();
  IF v_caller_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized');
  END IF;

  SELECT e.id, e.status, e.initiative_id, i.legacy_tribe_id
    INTO v_event
  FROM public.events e
  LEFT JOIN public.initiatives i ON i.id = e.initiative_id
  WHERE e.id = p_event_id;
  IF v_event.id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Event not found');
  END IF;

  IF NOT public.can_by_member(v_caller_id, 'manage_event') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Insufficient permissions');
  END IF;
  IF v_caller_role = 'tribe_leader'
     AND v_event.legacy_tribe_id IS NOT NULL
     AND v_event.legacy_tribe_id IS DISTINCT FROM v_caller_tribe THEN
    RETURN jsonb_build_object('success', false, 'error', 'tribe_leader can only cancel own-tribe events');
  END IF;
  IF NOT public.rls_can_see_initiative(v_event.initiative_id) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Event not found');
  END IF;

  SELECT count(*)::int,
         COALESCE(jsonb_agg(jsonb_build_object(
           'name', m.name, 'present', a.present, 'excused', a.excused
         ) ORDER BY m.name), '[]'::jsonb)
    INTO v_count, v_people
  FROM public.attendance a
  JOIN public.members m ON m.id = a.member_id
  WHERE a.event_id = p_event_id;

  RETURN jsonb_build_object(
    'success', true,
    'event_id', p_event_id,
    'status', v_event.status,
    'attendance_count', v_count,
    'people', v_people
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.preview_event_cancel_attendance(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.preview_event_cancel_attendance(uuid) TO authenticated;
