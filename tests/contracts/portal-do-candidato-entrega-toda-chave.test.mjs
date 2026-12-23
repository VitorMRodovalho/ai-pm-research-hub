/**
 * Contract: the candidate portal (/pmi-onboarding/[token], and its /en and /es pages) ships every translation key its components use.
 *
 * The page sends the browser only the keys under the prefixes it passes to buildPageI18n. The components resolve
 * text with `i18n[k] ?? k`, so a key outside those prefixes does not fail: it renders as its own name. Measured on
 * 17/12/2026: the enrichment cards (`pmi.enrichment.*`, 20 keys used) showed raw key names to candidates since the
 * portal was created, because the page shipped only `pmi.onboarding` and `meStatus.statusBadge`.
 *
 * The guard reads the prefixes from the page, collects every string literal in the portal components that is a
 * key of the pt-BR dictionary, and requires each to fall under a shipped prefix.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
// #2265: en and es render the root page (guard 2265b), so there is one i18n delivery to check.
const PAGES = ['src/pages/pmi-onboarding/[token].astro'];
const DIR = resolve(ROOT, 'src/components/pmi-onboarding');
const DICT = readFileSync(resolve(ROOT, 'src/i18n/pt-BR.ts'), 'utf8');

const keys = new Set([...DICT.matchAll(/^\s*'([^']+)':\s/gm)].map((m) => m[1]));

function shippedPrefixes(page) {
  const m = readFileSync(resolve(ROOT, page), 'utf8').match(/buildPageI18n\(\[([^\]]*)\],\s*lang\)/);
  assert.ok(m, `${page} no longer builds its i18n with buildPageI18n([...], lang)`);
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

function usedKeys() {
  const used = new Map();
  for (const f of readdirSync(DIR).filter((x) => x.endsWith('.tsx'))) {
    const src = maskJsComments(readFileSync(join(DIR, f), 'utf8'));
    for (const m of src.matchAll(/'([A-Za-z][\w]*(?:\.[\w]+)+)'/g)) {
      if (keys.has(m[1])) used.set(m[1], f);
    }
  }
  return used;
}

test('the scan sees the portal keys (positive control)', () => {
  const used = usedKeys();
  assert.ok(used.size >= 50, `only ${used.size} keys found: the scan is not reading the components`);
  assert.ok([...used.keys()].some((k) => k.startsWith('pmi.enrichment.')), 'the enrichment keys are no longer seen');
});

test('every key the portal components use is under a prefix each language page ships', () => {
  const used = [...usedKeys()];
  for (const page of PAGES) {
    const prefixes = shippedPrefixes(page);
    const missing = used.filter(([k]) => !prefixes.some((p) => k.startsWith(p + '.'))).map(([k, f]) => `${k} (${f})`);
    assert.deepEqual(missing, [], `${page}: keys the browser never receives, shown as raw names:\n${missing.join('\n')}`);
  }
});
