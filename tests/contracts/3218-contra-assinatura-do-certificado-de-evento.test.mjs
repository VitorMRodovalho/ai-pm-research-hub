/**
 * #3218: the counter-signature of an event certificate is an ACT of the designated member, as on member
 * certificates (GP decision, 2026-11-29). Issuing records who is DESIGNATED (counter_signed_by) and leaves the
 * act (counter_signed_at) pending; only the designated member signs; the signature image follows the act.
 *
 * Each assertion binds the condition to the result inside the block that decides (.claude/rules/guards.md),
 * over the CURRENT capture of each function (latestFunctionCapture) and comment-masked text:
 *   A. issuing no longer stamps counter_signed_at
 *   B. the act: designation, status and "already signed" are checked before the UPDATE, which writes the act,
 *      the hash and invalidates the frozen PDF; one audit row per certificate; no anon grant
 *   C. the queue lists only the caller's own pending certificates
 *   D. the signature image needs the act, not the designation, on both sides (SQL and render paths)
 *   E. /verify and /certificates read the counter-signature from the act
 *   F. the PDF is regenerated after the act: trigger on invalidation and the sweep covering event certificates
 *   G. the designated member is notified once per event (catalogued, ADR-0022)
 *   H. the page shows the queue and signs through the RPC, in the three languages
 *   I. the reset of the declarative stamps is scoped to one event and to rows with no act
 * The live layer (the RPCs as the consumer) is proven by rolled-back probes in the PR, not here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { maskLineComments, maskJsComments, latestFunctionCapture } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const DIR = resolve(ROOT, 'supabase/migrations');
const body = (name) => maskLineComments(latestFunctionCapture(ROOT, name).body);
const files = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
const migFile = files.filter((f) => /counter_sign_event_guest_certificates/.test(readFileSync(join(DIR, f), 'utf8'))).at(-1);
const mig = maskLineComments(readFileSync(join(DIR, migFile), 'utf8'));
const routeTs = maskJsComments(readFileSync(resolve(ROOT, 'src/pages/api/internal/cert-pdf-render/[id].ts'), 'utf8'));
const backfillTs = maskJsComments(readFileSync(resolve(ROOT, 'scripts/backfill-cert-pdfs.ts'), 'utf8'));
const page = maskJsComments(readFileSync(resolve(ROOT, 'src/pages/certificates.astro'), 'utf8'));

test('A: issuing records the designation and leaves the act pending', () => {
  const b = body('issue_event_guest_certificate');
  assert.match(b, /issued_by, counter_signed_by, counter_signed_at, content_snapshot, retention_until\s+\)\s+VALUES \([\s\S]*?v_caller_member, v_counter, NULL,/);
  assert.doesNotMatch(b, /CASE WHEN v_counter IS NOT NULL THEN now\(\) END/);
});

test('B: only the designated member signs a pending issued certificate, with hash, audit and PDF invalidation', () => {
  const b = body('counter_sign_event_guest_certificates');
  assert.match(b, /SELECT m\.id INTO v_member FROM public\.members m WHERE m\.auth_id = auth\.uid\(\);\s+IF v_member IS NULL THEN\s+RETURN jsonb_build_object\('error', 'not_authenticated'\);/);
  const designation = b.search(/IF v_cert\.counter_signed_by IS DISTINCT FROM v_member THEN\s+v_results := v_results \|\| jsonb_build_object\('id', v_id, 'error', 'not_designated_counter_signer'\);\s+CONTINUE;/);
  const status = b.search(/IF v_cert\.status IS DISTINCT FROM 'issued' THEN\s+v_results[^;]*'not_signable'[^;]*;\s+CONTINUE;/);
  const already = b.search(/IF v_cert\.counter_signed_at IS NOT NULL THEN\s+v_results[^;]*'already_counter_signed'\);\s+CONTINUE;/);
  const update = b.search(/UPDATE public\.event_guest_certificates\s+SET counter_signed_at = v_at,\s+counter_signature_hash = v_hash,\s+pdf_url = NULL\s+WHERE id = v_id;/);
  assert.ok(designation > 0 && status > 0 && already > 0, 'the three refusals exist');
  assert.ok(update > designation && update > status && update > already, 'every refusal comes before the UPDATE');
  assert.match(b, /INSERT INTO public\.admin_audit_log \(actor_id, action, target_type, target_id, changes\)\s+VALUES \(v_member, 'event_guest_certificate_counter_signed', 'event_guest_certificate', v_id,/);
  assert.match(mig, /REVOKE ALL ON FUNCTION public\.counter_sign_event_guest_certificates\(uuid\[\], text\) FROM PUBLIC, anon;\s+GRANT EXECUTE ON FUNCTION public\.counter_sign_event_guest_certificates\(uuid\[\], text\) TO authenticated, service_role;/);
});

test('C: the queue lists only the caller\'s own pending certificates', () => {
  const b = body('get_my_pending_event_countersign');
  assert.match(b, /SELECT m\.id INTO v_member FROM public\.members m WHERE m\.auth_id = auth\.uid\(\);/);
  assert.match(b, /WHERE g\.counter_signed_by = v_member\s+AND g\.counter_signed_at IS NULL\s+AND g\.status = 'issued';/);
  assert.match(mig, /REVOKE ALL ON FUNCTION public\.get_my_pending_event_countersign\(\) FROM PUBLIC, anon;/);
});

test('D: the signature image follows the act, not the designation', () => {
  const b = body('get_signer_signature_url');
  assert.match(b, /OR EXISTS \(\s+SELECT 1 FROM public\.event_guest_certificates g\s+WHERE g\.issued_by = m\.id\s+OR \(g\.counter_signed_by = m\.id AND g\.counter_signed_at IS NOT NULL\)\s+\)/);
  // the SQL gate is per signer, so the render paths must also gate per certificate
  for (const [name, src] of [['route', routeTs], ['backfill', backfillTs]]) {
    assert.match(src, /counter_signed_by: guest\.counter_signed_at \? \(guest\.counter_signed_by \|\| undefined\) : undefined,/, name);
    assert.match(src, /issued_by, counter_signed_by, counter_signed_at, language,/, `${name} selects the act`);
  }
});

test('E: /verify and /certificates read the counter-signature from the act', () => {
  assert.match(body('verify_certificate'), /'has_counter_signature', guest\.counter_signed_at IS NOT NULL,/);
  assert.match(body('get_my_certificates'), /'has_counter_signature', g\.counter_signed_at IS NOT NULL,/);
});

test('F: the PDF is regenerated after the act', () => {
  assert.match(mig, /CREATE TRIGGER trg_event_guest_cert_pdf_regen_on_invalidate\s+AFTER UPDATE OF pdf_url, counter_signed_at ON public\.event_guest_certificates\s+FOR EACH ROW\s+WHEN \(\(new\.pdf_url IS NULL\) AND \(new\.status = 'issued'\)\s+AND \(\(old\.pdf_url IS NOT NULL\) OR \(old\.counter_signed_at IS DISTINCT FROM new\.counter_signed_at\)\)\)\s+EXECUTE FUNCTION public\._trg_event_guest_cert_pdf_autogen\(\);/);
  const s = body('_certificate_pdf_regen_sweep_cron');
  assert.match(s, /FROM public\.event_guest_certificates g\s+WHERE g\.pdf_url IS NULL\s+AND g\.status = 'issued'[\s\S]*?LIMIT GREATEST\(LEAST\(COALESCE\(p_limit, 5\), 10\) - v_enviados, 0\)\s+LOOP\s+PERFORM net\.http_post\([\s\S]*?'kind', 'event_guest'\)/);
  assert.match(s, /v_esgotados := v_esgotados \+ \(\s+SELECT count\(\*\)\s+FROM public\.event_guest_certificates g/);
});

test('G: the designated member is notified once per event, catalogued', () => {
  const n = body('_trg_event_guest_cert_countersign_notify');
  assert.match(n, /IF EXISTS \(\s+SELECT 1 FROM public\.notifications n\s+WHERE n\.recipient_id = NEW\.counter_signed_by\s+AND n\.type = 'event_certificate_countersign_pending'\s+AND n\.source_id = NEW\.event_id\s+AND NOT n\.is_read\s+\) THEN\s+RETURN NEW;/);
  assert.match(n, /INSERT INTO public\.notifications [^;]*NEW\.counter_signed_by,\s+'event_certificate_countersign_pending',[\s\S]*?public\._delivery_mode_for\('event_certificate_countersign_pending'\)/);
  assert.match(mig, /CREATE TRIGGER trg_event_guest_cert_countersign_notify\s+AFTER INSERT ON public\.event_guest_certificates\s+FOR EACH ROW\s+WHEN \(\(new\.counter_signed_by IS NOT NULL\) AND \(new\.counter_signed_at IS NULL\)\)/);
  assert.match(body('_delivery_mode_for'), /WHEN 'event_certificate_countersign_pending' THEN 'transactional_immediate'/);
  const catalog = JSON.parse(readFileSync(resolve(ROOT, 'docs/adr/ADR-0022-notification-types-catalog.json'), 'utf8'));
  assert.equal(catalog.types.event_certificate_countersign_pending?.delivery_mode, 'transactional_immediate');
});

test('H: the page shows the queue and signs through the RPC, in three languages', () => {
  assert.match(page, /<section id="certs-countersign" class="hidden/);
  assert.match(page, /const \{ data, error \} = await sb\.rpc\('get_my_pending_event_countersign'\);/);
  assert.match(page, /await sb\.rpc\('counter_sign_event_guest_certificates', \{\s+p_certificate_ids: rows\.map\(\(r\) => r\.id\),/);
  // one tap signs: the click handler goes straight to disabling the button and calling the RPC, with no arm step
  assert.match(page, /btn\?\.addEventListener\('click', async \(\) => \{\s+(\/\/[^\n]*\n\s+)?btn\.disabled = true;\s+const \{ data: res, error: err \} = await sb\.rpc\('counter_sign_event_guest_certificates'/);
  assert.doesNotMatch(page, /dataset\.armed/);
  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const dict = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8');
    for (const k of ['title', 'hint', 'signAll', 'done', 'failed', 'typeStaff', 'typeParticipation']) {
      assert.match(dict, new RegExp(`'certificates\\.countersign\\.${k}': '[^']+'`), `${lang} ${k}`);
    }
  }
});

test('I: the reset of declarative stamps is scoped to one event and to rows with no act', () => {
  assert.match(mig, /UPDATE public\.event_guest_certificates\s+SET counter_signed_at = NULL\s+WHERE event_id = 'c76bb676-b15a-48e9-aa18-d7c71a44faaa'\s+AND status = 'issued'\s+AND counter_signed_by IS NOT NULL\s+AND counter_signature_hash IS NULL\s+AND counter_signed_at = issued_at;/);
});
