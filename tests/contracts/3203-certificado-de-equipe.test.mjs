/**
 * #3203: second event certificate type, event_staff, for who WORKED at the event (production,
 * moderation, technical support, invited speaker). Same path as the participation cert (#1098).
 *
 * Each assertion binds the condition to the result inside the block that decides
 * (.claude/rules/guards.md), over comment-masked text:
 *   A. schema: the type domain admits both types, and uniqueness is per person, event AND type
 *   B. issuance: type is validated and staff_role required for event_staff BEFORE any person is
 *      created; the duplicate check, the INSERT and the snapshot all carry the type and the role
 *   C. PDF: event_staff renders on the recognition template, the role on its own line, escaped (#3216)
 *   D. render route: function_role comes from the frozen staff_role, only for event_staff
 *   F. backfill script: the same, so a regenerated PDF keeps the role (#3214)
 *   G. recognition header: fixed height, logos larger than 20 and 13 mm (#3214)
 *   E. /verify names the type in the three languages
 * The live layer (the function as the consumer) is proven by a rolled-back probe in the PR, not here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const DIR = resolve(ROOT, 'supabase/migrations');
const files = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
const read = (f) => readFileSync(join(DIR, f), 'utf8');

// the newest migration that recreates the issuer is the one in force
const issuerFile = files.filter((f) => /CREATE OR REPLACE FUNCTION public\.issue_event_guest_certificate\(p_data jsonb\)/.test(read(f))).at(-1);
const issuerSql = maskLineComments(read(issuerFile));
const body = issuerSql.match(/AS \$function\$([\s\S]*?)\$function\$/)[1];
// the newest migration that declares the type domain is the one in force
const domainFile = files.filter((f) => /event_guest_certificates_type_check/.test(read(f))).at(-1);
const domainSql = maskLineComments(read(domainFile || files[0]));

const pdfTs = maskJsComments(readFileSync(resolve(ROOT, 'src/lib/certificates/pdf.ts'), 'utf8'));
const routeTs = maskJsComments(readFileSync(resolve(ROOT, 'src/pages/api/internal/cert-pdf-render/[id].ts'), 'utf8'));
const backfillTs = maskJsComments(readFileSync(resolve(ROOT, 'scripts/backfill-cert-pdfs.ts'), 'utf8'));

test('A: the type domain admits both types; one issued cert per person, event and type', () => {
  assert.ok(domainFile, 'no migration declares event_guest_certificates_type_check');
  assert.match(domainSql, /ADD CONSTRAINT event_guest_certificates_type_check\s+CHECK \(type = ANY \(ARRAY\['event_participation'::text, 'event_staff'::text\]\)\);/);
  assert.match(domainSql, /DROP INDEX public\.event_guest_certs_one_issued_per_person_event;/);
  assert.match(domainSql, /CREATE UNIQUE INDEX event_guest_certs_one_issued_per_person_event_type\s+ON public\.event_guest_certificates \(person_id, event_id, type\) WHERE status = 'issued';/);
});

test('B: issuance validates type and role before creating a person, and records both', () => {
  assert.match(body, /IF v_type NOT IN \('event_participation', 'event_staff'\) THEN\s+RETURN jsonb_build_object\('error'/);
  assert.match(body, /IF v_type = 'event_staff' AND v_staff_role IS NULL THEN\s+RETURN jsonb_build_object\('error', 'staff_role is required/);
  assert.match(body, /v_staff_role := NULLIF\(left\(btrim\(regexp_replace\(coalesce\(p_data->>'staff_role', ''\), '\[\[:cntrl:\]\]', '', 'g'\)\), 80\), ''\);/);
  assert.match(body, /IF v_type = 'event_participation' THEN\s+v_staff_role := NULL;\s+END IF;/);
  const validated = body.search(/IF v_type = 'event_staff' AND v_staff_role IS NULL THEN/);
  const created = body.search(/INSERT INTO public\.persons/);
  assert.ok(validated > 0 && created > validated, 'type and role must be validated before any person is created');
  assert.match(body, /WHERE g\.person_id = v_person AND g\.event_id = v_event\.id AND g\.type = v_type AND g\.status = 'issued';/);
  assert.match(body, /INSERT INTO public\.event_guest_certificates \(\s+organization_id, person_id, event_id, type, title,[\s\S]*?VALUES \(\s+v_org, v_person, v_event\.id, v_type, v_title,/);
  assert.match(body, /'counter_signed_by_role', v_counter_role,\s+'staff_role', v_staff_role\s+\)/);
});

test('C: the PDF renders event_staff on the recognition template, naming the escaped role', () => {
  assert.match(pdfTs, /RECOGNITION_TYPES = new Set\(\[[^\]]*"event_staff"/);
  assert.match(pdfTs, /export function isEventGuestCertType\(type: string \| undefined\): boolean \{\s+return type === 'event_participation' \|\| type === 'event_staff';\s+\}/);
  // #3216: the role is printed on its own line, escaped; the line layout is pinned in 3216-certificado-evento-layout
  const leads = pdfTs.match(/leadEventStaff: '[^'\n]*'/g) || [];
  assert.equal(leads.length, 3, 'leadEventStaff in pt-BR, en-US and es-LATAM');
  assert.ok(!/PDU/i.test(leads.join('\n')), 'no PDU claim (gate #1008 Option A)');
  assert.match(pdfTs, /const eventRole = type === 'event_staff' \? \(certData\.function_role \|\| ''\) : '';/);
  assert.match(pdfTs, /\(eventRole \? `<div class="rc-evrole">\$\{escHtml\(eventRole\)\}<\/div>` : ''\)/);
});

test('D: the render route prints the frozen staff_role, only for event_staff', () => {
  assert.match(routeTs, /function_role: guest\.type === 'event_staff' \? \(snap\.staff_role \|\| undefined\) : undefined,/);
});

test('E: /verify names event_staff in the three languages', () => {
  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const dict = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8');
    assert.match(dict, /'verify\.typeName\.event_staff': '[^']+'/, lang);
  }
});

// #3214: the stored PDF is regenerated by the backfill script, which builds the guest data on its own
test('F: the regeneration script prints the frozen staff_role too, only for event_staff', () => {
  const fn = backfillTs.match(/async function buildGuestCertData\([\s\S]*?\n}\n/);
  assert.ok(fn, 'buildGuestCertData found in the backfill script');
  assert.match(fn[0], /function_role: guest\.type === 'event_staff' \? \(snap\.staff_role \|\| undefined\) : undefined,/);
});

// #3214: bigger header logos must not push the body against the absolutely placed signatures
test('G: the recognition header keeps a fixed height, so the logos grow into the corners', () => {
  assert.match(pdfTs, /\.rc-head\{position:relative;height:20mm;display:flex;/);
  const h = (cls) => Number((pdfTs.match(new RegExp('\\.' + cls + '\\{height:(\\d+(?:\\.\\d+)?)mm')) || [])[1]);
  assert.ok(h('rc-nlogo') > 20 && h('rc-host') > 13, `logos larger than before (Núcleo ${h('rc-nlogo')}mm, PMI Goiás ${h('rc-host')}mm)`);
});
