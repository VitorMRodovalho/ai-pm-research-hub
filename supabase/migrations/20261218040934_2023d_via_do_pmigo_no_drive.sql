-- #2023 (slice 2): the PMI-GO's copy of each signed Volunteer Term, in a restricted Drive folder.
--
-- The volunteer's copy already goes by e-mail (#3349). This is the contracting chapter's copy: a folder owned by
-- nucleoia@pmigo.org.br (the chapter's Workspace), readable only by the Volunteering Directorate. The privacy policy
-- already declares it (S3 row12, S4 signedTerm, S6 row13: until 5 years after leaving, then the file is deleted).
-- GP decisions of 18/12/2026: directorate as READER, no Google notice e-mail; the terms already counter-signed go in
-- too; automatic deletion only inside this folder; daily ACL check with an alert to management.
--
-- The Drive work happens in the Edge Function `term-institutional-copy`; this file holds the configuration, the
-- record of what was deposited, checked and deleted (admin_audit_log), and the two cron dispatchers.
--
-- 1. site_config.term_institutional_copy: born OFF and without a folder. `setup` creates the folder and records it;
--    the GP's switch (`enabled`) is a separate step, after a test with 1.
-- 2. _term_custody_set_folder: records the folder once; refuses to replace one.
-- 3. _term_custody_deposited: a deposit counts while no deletion was recorded after it.
-- 4. _term_custody_pending / _term_custody_due_for_deletion: what the dispatcher sends.
--    Pending = current counter-signed term with a PDF, holder not anonymized, not deposited.
--    Due for deletion = deposited and the holder anonymized. Anonymization is what the policy's 5 years after
--    leaving triggers (anonymize_inactive_members), and also an Art. 18 request (admin_anonymize_member).
-- 5. _term_custody_delete_target: the EF asks it before deleting, so the decision lives here, not in the request.
-- 6. _term_custody_record_deleted / _term_custody_acl_result: the records; an ACL finding alerts management
--    (manage_platform) at most once a day.
-- 7. _term_custody_dispatch: one call per pending term (batch from the config) and per deletion due; acl_check is
--    its own daily dispatcher.
-- None of these is executable by anon or authenticated.

INSERT INTO public.site_config (key, value)
VALUES ('term_institutional_copy', jsonb_build_object(
  'enabled', false,
  'folder_id', NULL,
  'owner_email', 'nucleoia@pmigo.org.br',
  'reader_email', 'diretoriavoluntariado@pmigo.org.br',
  'batch', 10))
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION public._term_custody_set_folder(p_folder_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_current text;
BEGIN
  IF p_folder_id IS NULL OR btrim(p_folder_id) = '' THEN
    RAISE EXCEPTION 'folder_id vazio';
  END IF;
  SELECT sc.value->>'folder_id' INTO v_current FROM public.site_config sc WHERE sc.key = 'term_institutional_copy';
  IF v_current IS NOT NULL AND v_current <> '' THEN
    RAISE EXCEPTION 'a pasta ja esta configurada; trocar de pasta e decisao do GP, por migration';
  END IF;
  UPDATE public.site_config
     SET value = value || jsonb_build_object('folder_id', p_folder_id, 'folder_set_at', now())
   WHERE key = 'term_institutional_copy';
  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes)
  VALUES (NULL, 'certificate.custody_folder_set', 'site_config', NULL, jsonb_build_object('folder_id', p_folder_id));
  RETURN jsonb_build_object('success', true, 'folder_id', p_folder_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public._term_custody_deposited(p_certificate_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.admin_audit_log d
     WHERE d.action = 'certificate.delivered' AND d.target_id = p_certificate_id
       AND d.changes->>'channel' = 'drive' AND d.changes->>'recipient_kind' = 'institutional'
       AND NOT EXISTS (
         SELECT 1 FROM public.admin_audit_log x
          WHERE x.action = 'certificate.custody_deleted' AND x.target_id = p_certificate_id
            AND x.created_at >= d.created_at));
$function$;

CREATE OR REPLACE FUNCTION public._term_custody_pending(p_limit integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT c.id
    FROM public.certificates c
    JOIN public.members m ON m.id = c.member_id
   WHERE c.type = 'volunteer_agreement'
     AND c.status = 'issued'
     AND c.counter_signed_at IS NOT NULL
     AND c.pdf_url IS NOT NULL
     AND m.anonymized_at IS NULL
     AND NOT public._term_custody_deposited(c.id)
   ORDER BY c.counter_signed_at
   LIMIT GREATEST(p_limit, 0);
$function$;

CREATE OR REPLACE FUNCTION public._term_custody_due_for_deletion(p_limit integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT c.id
    FROM public.certificates c
    JOIN public.members m ON m.id = c.member_id
   WHERE c.type = 'volunteer_agreement'
     AND m.anonymized_at IS NOT NULL
     AND public._term_custody_deposited(c.id)
   ORDER BY m.anonymized_at
   LIMIT GREATEST(p_limit, 0);
$function$;

CREATE OR REPLACE FUNCTION public._term_custody_delete_target(p_certificate_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_anonymized timestamptz;
  v_file text;
BEGIN
  SELECT m.anonymized_at INTO v_anonymized
    FROM public.certificates c JOIN public.members m ON m.id = c.member_id
   WHERE c.id = p_certificate_id AND c.type = 'volunteer_agreement';
  IF v_anonymized IS NULL THEN
    RETURN jsonb_build_object('reason', 'titular_nao_anonimizado');
  END IF;
  IF NOT public._term_custody_deposited(p_certificate_id) THEN
    RETURN jsonb_build_object('reason', 'sem_deposito');
  END IF;
  SELECT d.changes->>'drive_file_id' INTO v_file
    FROM public.admin_audit_log d
   WHERE d.action = 'certificate.delivered' AND d.target_id = p_certificate_id
     AND d.changes->>'channel' = 'drive' AND d.changes->>'recipient_kind' = 'institutional'
   ORDER BY d.created_at DESC LIMIT 1;
  IF v_file IS NULL THEN
    RETURN jsonb_build_object('reason', 'sem_id_do_arquivo');
  END IF;
  RETURN jsonb_build_object('drive_file_id', v_file);
END;
$function$;

CREATE OR REPLACE FUNCTION public._term_custody_record_deleted(p_certificate_id uuid, p_drive_file_id text, p_outcome text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path TO ''
AS $function$
  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes)
  VALUES (NULL, 'certificate.custody_deleted', 'certificate', p_certificate_id,
          jsonb_build_object('drive_file_id', p_drive_file_id, 'outcome', p_outcome, 'deleted_at', now()));
$function$;

CREATE OR REPLACE FUNCTION public._term_custody_acl_result(p_folder_id text, p_entries integer, p_findings jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_n integer := COALESCE(jsonb_array_length(p_findings), 0);
  v_alerted boolean := false;
  r record;
BEGIN
  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes)
  VALUES (NULL, 'certificate.custody_acl_checked', 'site_config', NULL,
          jsonb_build_object('folder_id', p_folder_id, 'entries', p_entries, 'findings', COALESCE(p_findings, '[]'::jsonb)));

  -- an ACL finding alerts management at most once a day; the check itself is recorded every time
  IF v_n > 0 AND NOT EXISTS (
       SELECT 1 FROM public.admin_audit_log a
        WHERE a.action = 'certificate.custody_acl_alerted' AND a.created_at > now() - interval '20 hours') THEN
    FOR r IN
      SELECT m.id FROM public.members m
       WHERE m.is_active AND m.auth_id IS NOT NULL AND public.can_by_member(m.id, 'manage_platform')
    LOOP
      PERFORM public.create_notification(
        p_recipient_id := r.id,
        p_type := 'system_alert',
        p_title := 'Pasta dos termos do PMI-GO com acesso fora da lista',
        p_body := 'A conferência diária encontrou ' || v_n || ' acesso(s) fora do esperado na pasta restrita dos '
                  || 'Termos de Voluntariado (só o nucleoia@ como dono e a Diretoria de Voluntariado como leitora). '
                  || 'Confira o compartilhamento da pasta no Drive do nucleoia@.',
        p_link := NULL,
        p_source_type := 'term_custody',
        p_source_id := NULL);
    END LOOP;
    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes)
    VALUES (NULL, 'certificate.custody_acl_alerted', 'site_config', NULL,
            jsonb_build_object('folder_id', p_folder_id, 'findings', p_findings));
    v_alerted := true;
  END IF;
  RETURN jsonb_build_object('findings', v_n, 'alerted', v_alerted);
END;
$function$;

CREATE OR REPLACE FUNCTION public._term_custody_dispatch()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_cfg jsonb;
  v_key text;
  v_url text := 'https://ldrfrvwhxsmgaabwmaik.supabase.co/functions/v1/term-institutional-copy';
  v_dep integer := 0;
  v_del integer := 0;
  r record;
BEGIN
  SELECT sc.value INTO v_cfg FROM public.site_config sc WHERE sc.key = 'term_institutional_copy';
  IF COALESCE((v_cfg->>'enabled')::boolean, false) IS NOT TRUE OR COALESCE(v_cfg->>'folder_id', '') = '' THEN
    RETURN jsonb_build_object('skipped', 'desligado_ou_sem_pasta');
  END IF;
  SELECT ds.decrypted_secret INTO v_key FROM vault.decrypted_secrets ds WHERE ds.name = 'service_role_key' LIMIT 1;
  IF v_key IS NULL THEN
    RETURN jsonb_build_object('skipped', 'sem_chave');
  END IF;

  FOR r IN SELECT id FROM public._term_custody_pending(COALESCE((v_cfg->>'batch')::int, 10)) AS t(id) LOOP
    PERFORM net.http_post(
      url := v_url,
      body := jsonb_build_object('action', 'deposit', 'certificate_id', r.id),
      headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key),
      timeout_millis := 60000);
    v_dep := v_dep + 1;
  END LOOP;

  FOR r IN SELECT id FROM public._term_custody_due_for_deletion(COALESCE((v_cfg->>'batch')::int, 10)) AS t(id) LOOP
    PERFORM net.http_post(
      url := v_url,
      body := jsonb_build_object('action', 'delete', 'certificate_id', r.id),
      headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key),
      timeout_millis := 60000);
    v_del := v_del + 1;
  END LOOP;

  RETURN jsonb_build_object('deposits', v_dep, 'deletions', v_del);
END;
$function$;

CREATE OR REPLACE FUNCTION public._term_custody_acl_dispatch()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_cfg jsonb;
  v_key text;
BEGIN
  SELECT sc.value INTO v_cfg FROM public.site_config sc WHERE sc.key = 'term_institutional_copy';
  -- the ACL is checked as soon as the folder exists, even with deposits switched off
  IF COALESCE(v_cfg->>'folder_id', '') = '' THEN
    RETURN jsonb_build_object('skipped', 'sem_pasta');
  END IF;
  SELECT ds.decrypted_secret INTO v_key FROM vault.decrypted_secrets ds WHERE ds.name = 'service_role_key' LIMIT 1;
  IF v_key IS NULL THEN
    RETURN jsonb_build_object('skipped', 'sem_chave');
  END IF;
  PERFORM net.http_post(
    url := 'https://ldrfrvwhxsmgaabwmaik.supabase.co/functions/v1/term-institutional-copy',
    body := jsonb_build_object('action', 'acl_check'),
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key),
    timeout_millis := 60000);
  RETURN jsonb_build_object('dispatched', true);
END;
$function$;

REVOKE ALL ON FUNCTION public._term_custody_set_folder(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._term_custody_deposited(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._term_custody_pending(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._term_custody_due_for_deletion(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._term_custody_delete_target(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._term_custody_record_deleted(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._term_custody_acl_result(text, integer, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._term_custody_dispatch() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._term_custody_acl_dispatch() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._term_custody_set_folder(text) TO service_role;
GRANT EXECUTE ON FUNCTION public._term_custody_deposited(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public._term_custody_pending(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public._term_custody_due_for_deletion(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public._term_custody_delete_target(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public._term_custody_record_deleted(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public._term_custody_acl_result(text, integer, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public._term_custody_dispatch() TO service_role;
GRANT EXECUTE ON FUNCTION public._term_custody_acl_dispatch() TO service_role;

SELECT cron.schedule('term-custody-drain', '*/30 * * * *', $cron$SELECT public._term_custody_dispatch();$cron$);
SELECT cron.schedule('term-custody-acl-daily', '20 6 * * *', $cron$SELECT public._term_custody_acl_dispatch();$cron$);
