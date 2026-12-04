/**
 * A criterion guide in the selection rubric is stored as levels separated by "|"
 * ("0-2: ... | 3-4: ... | 5-6: ..."). Rendered with esc() alone it shows as one run-on
 * paragraph, which is what evaluators saw on 2026-12-04 (#3250).
 *
 * Every line that renders a criterion guide (`${c.guide ? ...`) must split on "|" and
 * escape each level. Checked PER SITE, so one site losing the split fails even if another
 * keeps it. The single named exemption is rubricItem() in minhas-avaliacoes (#3120): a
 * video/fit rubric item, whose guide is free text, not a level list.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const EXPECTED = {
  'src/pages/minhas-avaliacoes.astro': { split: 1, exempt: 1 },
  'src/pages/admin/selection.astro': { split: 3, exempt: 0 },
};

function exemptRange(src) {
  const start = src.indexOf('function rubricItem(');
  if (start < 0) return [-1, -1];
  const next = src.indexOf('\n  function ', start + 1);
  return [start, next < 0 ? src.length : next];
}

for (const [f, want] of Object.entries(EXPECTED)) {
  test(`${f}: every criterion guide renders one level per line`, () => {
    const src = readFileSync(resolve(process.cwd(), f), 'utf8');
    const [ex0, ex1] = exemptRange(src);
    let split = 0;
    let exempt = 0;
    for (const m of src.matchAll(/\$\{c\.guide \?/g)) {
      const line = src.slice(src.lastIndexOf('\n', m.index) + 1, src.indexOf('\n', m.index));
      if (m.index > ex0 && m.index < ex1) { exempt += 1; continue; }
      assert.match(line, /guide\)?\.split\('\|'\)\.map\(\(s: string\) => '<span class="block">' \+ esc\(s\.trim\(\)\)/,
        `guide rendered without one line per level: ${line.trim().slice(0, 140)}`);
      split += 1;
    }
    assert.equal(split, want.split, `split sites: expected ${want.split}, found ${split}`);
    assert.equal(exempt, want.exempt, `exempt sites: expected ${want.exempt}, found ${exempt}`);
  });
}
