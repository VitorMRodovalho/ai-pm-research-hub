-- #1852: a etiqueta de capítulo parceiro lê a filiação atual do VEP, não a tabela parada em 21/04/2026.
--
-- Antes: apply_partner_chapter_tags lia selection_membership_snapshots, que só a importação por CSV grava. Medido em
-- 27/12/2026: das 69 candidaturas com 'no_partner_chapter', 64 não têm linha nessa tabela e 60 têm capítulo parceiro
-- ativo na leitura do VEP. "Sem linha na tabela" virava "sem capítulo parceiro".
--
-- Agora: a leitura é selection_applications.pmi_memberships, classificada por classify_entry_chapter (a mesma função do
-- portão do termo, #3107). Só leitura conclusiva etiqueta: sem leitura ou com perfil privado, as etiquetas ficam como
-- estão. A função passa a trocar a etiqueta, não só acrescentar: reaplicar corrige. Os dois significados da #1175 D2 não
-- mudam (nenhum parceiro / parceiro sem acordo assinado).
--
-- Dados: reaplica nas candidaturas que já têm uma das duas etiquetas, com antes e depois em admin_audit_log
-- (selection.partner_chapter_tags_recomputed). Ensaio de 27/12/2026: 71 etiquetadas, 61 mudam (47 perdem a etiqueta, 13
-- passam a 'partner_chapter_at_risk', 1 passa a 'no_partner_chapter'). Nota e status não mudam.
--
-- Rollback: recriar a função pela captura 20260805000365 e devolver changes->'antes' de cada linha do audit log.

CREATE OR REPLACE FUNCTION public.apply_partner_chapter_tags(p_application_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_leitura jsonb;
  v_etiqueta text;
BEGIN
  SELECT public.classify_entry_chapter(sa.pmi_memberships, sa.community_profile_private, sa.pmi_data_fetched_at)
    INTO v_leitura
    FROM public.selection_applications sa
   WHERE sa.id = p_application_id;

  -- Sem leitura conclusiva do VEP não se afirma nada sobre capítulo.
  IF v_leitura IS NULL OR v_leitura->>'bucket' IN ('no_fetch', 'profile_private') THEN
    RETURN;
  END IF;

  -- no_partner_chapter: nenhum capítulo parceiro. partner_chapter_at_risk: há parceiro, nenhum com acordo assinado.
  SELECT CASE WHEN count(*) = 0 THEN 'no_partner_chapter'
              WHEN count(*) FILTER (WHERE pc.partnership_status = 'signed') = 0 THEN 'partner_chapter_at_risk'
         END
    INTO v_etiqueta
    FROM public.partner_chapters pc
   WHERE pc.is_active
     -- partner_chapters guarda 'PMI-GO'; a classificação devolve 'GO'.
     AND pc.chapter_code IN (SELECT 'PMI-' || c FROM jsonb_array_elements_text(v_leitura->'active_br_codes') AS c);

  UPDATE public.selection_applications sa
     SET tags = n.novas
    FROM (SELECT array_remove(array_remove(COALESCE(x.tags, '{}'::text[]), 'no_partner_chapter'), 'partner_chapter_at_risk')
                 || CASE WHEN v_etiqueta IS NULL THEN '{}'::text[] ELSE ARRAY[v_etiqueta] END AS novas
            FROM public.selection_applications x WHERE x.id = p_application_id) n
   WHERE sa.id = p_application_id
     AND sa.tags IS DISTINCT FROM n.novas;
END;
$function$;

DO $dados$
DECLARE
  v_app record;
  v_depois text[];
BEGIN
  FOR v_app IN
    SELECT id, tags FROM public.selection_applications
     WHERE tags && ARRAY['no_partner_chapter', 'partner_chapter_at_risk']
  LOOP
    PERFORM public.apply_partner_chapter_tags(v_app.id);
    SELECT tags INTO v_depois FROM public.selection_applications WHERE id = v_app.id;
    IF v_depois IS DISTINCT FROM v_app.tags THEN
      INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata)
      VALUES (NULL, 'selection.partner_chapter_tags_recomputed', 'selection_application', v_app.id,
              jsonb_build_object('antes', to_jsonb(v_app.tags), 'depois', to_jsonb(v_depois)),
              jsonb_build_object('issue', 1852));
    END IF;
  END LOOP;
END;
$dados$;
