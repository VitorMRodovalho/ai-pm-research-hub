/**
 * #3222: the certificate management page gets an "Eventos" tab listing event certificates
 * (event_guest_certificates), which had no management screen.
 *   A. the tab and its panel exist, and the panel is loaded only when the tab is opened
 *   B. the list reads the table (RLS egc_read is the gate) and is read-only: no insert/update/delete/rpc
 *   C. the counter-signature chip reads the ACT (counter_signed_at, #3218), not the designation
 *   D. the PDF link is offered only for a live certificate whose frozen PDF exists
 *   E. the keys exist in the three languages
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const page = readFileSync(resolve(ROOT, 'src/pages/admin/certificates.astro'), 'utf8');
const start = page.indexOf('// #3222:');
const block = start >= 0 ? page.slice(start) : '';

test('A: the Eventos tab and panel exist, and loading waits for the tab', () => {
  assert.match(page, /<button data-cert-tab="eventos"[^>]*>\s*\{t\('admin\.certificates\.tabEvents', lang\)\}/);
  assert.match(page, /<section data-cert-panel="eventos" class="[^"]*hidden"/);
  assert.match(block, /document\.querySelector\('\[data-cert-tab="eventos"\]'\)\?\.addEventListener\('click', \(\) => \{ load\(\); \}\);/);
});

test('B: the list reads event_guest_certificates and writes nothing', () => {
  assert.ok(block.length > 0, 'the #3222 block is missing');
  assert.match(block, /await sb\.from\('event_guest_certificates'\)\s+\.select\('[^']*counter_signed_at[^']*pdf_url[^']*content_snapshot'\)/);
  assert.match(block, /if \(error\) \{[\s\S]*?errorLoading[\s\S]*?return;\s+\}/);
  assert.doesNotMatch(block, /\.(insert|update|upsert|delete)\(|sb\.rpc\(/);
});

test('C: the counter-signature chip follows the act, not the designation', () => {
  assert.match(block, /\} else if \(r\.counter_signed_at\) \{\s+csChip = [^\n]*eventsCounterSigned[^\n]*\n\s+\} else if \(r\.counter_signed_by\) \{\s+csChip = [^\n]*eventsAwaiting/);
  assert.match(block, /const signed = live\.filter\(\(r\) => r\.counter_signed_at\)\.length;/);
  assert.match(block, /const waiting = live\.filter\(\(r\) => r\.counter_signed_by && !r\.counter_signed_at\)\.length;/);
});

test('D: the PDF link only for a live certificate with a frozen PDF', () => {
  assert.match(block, /\$\{r\.pdf_url && !r\.revoked_at && r\.status === 'issued'\s+\? `<a href="\/api\/certificates\/guest-pdf\/\$\{code\}"/);
});

test('E: the keys exist in the three languages', () => {
  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const dict = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8');
    for (const k of ['tabEvents', 'eventsTabHint', 'eventsNone', 'eventsSummary', 'eventsCounterSigned', 'eventsAwaiting',
      'eventsNoCounterSigner', 'eventsRevoked', 'eventsPdfPending', 'eventsVerify']) {
      assert.match(dict, new RegExp(`'admin\\.certificates\\.${k}': '[^']+'`), `${lang} ${k}`);
    }
  }
});
