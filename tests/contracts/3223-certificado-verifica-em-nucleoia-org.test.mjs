/**
 * #3223: the verification link printed on certificate PDFs uses nucleoia.org (GP, 2026-11-13 and 2026-11-29),
 * and pdf.ts takes it from CERT_VERIFY_HOST, not a literal.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const canonical = readFileSync(resolve(ROOT, 'src/lib/canonical.ts'), 'utf8');
const pdf = readFileSync(resolve(ROOT, 'src/lib/certificates/pdf.ts'), 'utf8');

test('CERT_VERIFY_HOST is nucleoia.org', () => {
  const m = canonical.match(/^export const CERT_VERIFY_HOST = "([^"]+)";$/m);
  assert.ok(m, 'CERT_VERIFY_HOST declaration not found');
  assert.equal(m[1], 'nucleoia.org');
});

test('the printed verify line takes the host from CERT_VERIFY_HOST', () => {
  assert.match(pdf, /const verifyLine = `[^`]*\$\{tpl\.verifyAt\} \$\{CERT_VERIFY_HOST\}\/verify\/\$\{code\}`;/);
  assert.doesNotMatch(pdf, /pmigo\.org\.br\/verify/);
});
