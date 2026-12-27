/**
 * Contract: Wave 3a-0 #740 — chapter SSOT display (retire chapter_canonical guess).
 *
 * The chapter display in /admin/selection used `chapter_canonical` — the FIRST
 * non-"PMI Global" token of the free-text service_history_chapters string — an
 * arbitrary, order-dependent guess that was wrong for multi-chapter members.
 * This step derives the display from the reliable `pmi_memberships` snapshot and
 * never endorses the form-declared value as "canonical".
 *
 *  - Migration surfaces pmi_canonical.pmi_memberships in get_selection_dashboard.
 *  - selection.astro derives BR affiliations from pmi_memberships (robust BR
 *    suffix detection) and no longer reads chapter_canonical as the headline.
 *  - #2423: the parse lives in src/lib/affiliation-chapters.ts and reads both membership shapes.
 *  - 3-dict i18n parity for the new chrome keys.
 *  - ADR-0104 documents the SSOT direction.
 *
 * Static-only (reads source) → runs without DB env.
 *
 * Cross-ref: #740 Wave 3, ADR-0104, ADR-0009.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const MIG_PATH = 'supabase/migrations/20260805000189_w3a0_get_selection_dashboard_pmi_memberships.sql';
const SEL_PATH = 'src/pages/admin/selection.astro';
const ADR_PATH = 'docs/adr/ADR-0104-chapter-affiliations-ssot.md';
const MIG = readFileSync(MIG_PATH, 'utf8');
const SEL = readFileSync(SEL_PATH, 'utf8');

const DICTS = {
  'pt-BR': readFileSync('src/i18n/pt-BR.ts', 'utf8'),
  'en-US': readFileSync('src/i18n/en-US.ts', 'utf8'),
  'es-LATAM': readFileSync('src/i18n/es-LATAM.ts', 'utf8'),
};

const NEW_KEYS = [
  'admin.selection.modal.chapterAffiliationsTitle',
  'admin.selection.modal.chapterNonBrLabel',
  'admin.selection.modal.chapterFormDeclaredLabel',
];

describe('w3a0 — migration surfaces pmi_memberships', () => {
  it('migration file exists and adds the additive key in pmi_canonical', () => {
    assert.ok(existsSync(MIG_PATH));
    assert.match(MIG, /CREATE OR REPLACE FUNCTION public\.get_selection_dashboard/);
    assert.match(MIG, /'pmi_memberships', COALESCE\(a\.pmi_memberships, '\[\]'::jsonb\)/);
  });

  it('keeps chapter_canonical in the payload (backward compat, additive change)', () => {
    assert.match(MIG, /'chapter_canonical',/);
  });
});

describe('w3a0 — selection.astro derives from pmi_memberships', () => {
  it('reads pmi_memberships from the row, not chapter_canonical as headline', () => {
    assert.match(SEL, /pmiCanonical\.pmi_memberships/);
    // chapterDisplay must derive from the headline (affiliations), not chapterCanonicalCode
    assert.match(SEL, /const chapterDisplay = headline/);
    assert.doesNotMatch(SEL, /const chapterDisplay = chapterCanonicalCode/);
  });

  it('a lista e a ficha usam a mesma leitura, da biblioteca (comportamento em tests/affiliation-chapters.test.mjs)', () => {
    assert.match(SEL, /import \{ parsePmiMembershipsBr \} from '\.\.\/\.\.\/lib\/affiliation-chapters';/);
    assert.doesNotMatch(SEL, /function (parsePmiMembershipsBr|mapPmiChapterToCode)/, 'a leitura voltou a ser copiada na tela');
    assert.match(SEL, /= parsePmiMembershipsBr\(pmiCanonical\.pmi_memberships\);/);
    assert.match(SEL, /= parsePmiMembershipsBr\(pmiC\.pmi_memberships\);/);
  });

  it('capítulo declarado fora das filiações acende o alerta na lista e na ficha', () => {
    assert.match(SEL, /const chapterDivergent = !!\(formChapter && brAffiliations\.length && !brAffiliations\.includes\(formChapter\)\);/);
    assert.match(SEL, /const chapterMismatch = row\.chapter\s+&& modalBrAffiliations\.length\s+&& !modalBrAffiliations\.includes\(row\.chapter\);/);
  });

  it('surfaces non-BR affiliations instead of dropping them', () => {
    assert.match(SEL, /nonBrAffiliations/);
    assert.match(SEL, /modalNonBrAffiliations/);
  });
});

describe('w3a0 — i18n 3-dict parity for new chrome keys', () => {
  for (const key of NEW_KEYS) {
    for (const [loc, body] of Object.entries(DICTS)) {
      it(`${loc} has ${key}`, () => {
        assert.ok(body.includes(`'${key}'`), `${loc} missing ${key}`);
      });
    }
  }
});

describe('w3a0 — ADR-0104 documents the SSOT direction', () => {
  it('ADR exists and names the canonical sources', () => {
    assert.ok(existsSync(ADR_PATH));
    const adr = readFileSync(ADR_PATH, 'utf8');
    assert.match(adr, /member_chapter_affiliations/);
    assert.match(adr, /entry_chapter_code/);
    assert.match(adr, /is retired as the authoritative display/i);
  });
});
