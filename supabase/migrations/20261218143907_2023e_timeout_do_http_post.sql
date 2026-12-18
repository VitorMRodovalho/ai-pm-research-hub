-- #2023: net.http_post names its timeout argument timeout_milliseconds.
-- The 2023d dispatchers passed timeout_millis, so every cron run that reached
-- the call failed before sending anything (deposit drain and the daily ACL check).
-- Bodies are otherwise unchanged.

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
      timeout_milliseconds := 60000);
    v_dep := v_dep + 1;
  END LOOP;

  FOR r IN SELECT id FROM public._term_custody_due_for_deletion(COALESCE((v_cfg->>'batch')::int, 10)) AS t(id) LOOP
    PERFORM net.http_post(
      url := v_url,
      body := jsonb_build_object('action', 'delete', 'certificate_id', r.id),
      headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key),
      timeout_milliseconds := 60000);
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
    timeout_milliseconds := 60000);
  RETURN jsonb_build_object('dispatched', true);
END;
$function$;

REVOKE ALL ON FUNCTION public._term_custody_dispatch() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._term_custody_acl_dispatch() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._term_custody_dispatch() TO service_role;
GRANT EXECUTE ON FUNCTION public._term_custody_acl_dispatch() TO service_role;
