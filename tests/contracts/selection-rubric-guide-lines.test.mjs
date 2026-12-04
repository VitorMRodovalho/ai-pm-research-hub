/**
 * A criterion guide in the selection rubric is stored as levels separated by "|"
 * ("0-2: ... | 3-4: ... | 5-6: ..."). Rendered with esc() alone it shows as one run-on
 * paragraph, which is what evaluators saw on 2026-12-04 (#3250). Every place that renders
 * a criterion guide must split on "|" and give each level its own line.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const FILES = ['src/pages/minhas-avaliacoes.astro', 'src/pages/admin/selection.astro'];

for (const f of FILES) {
  test(`${f}: every criterion guide renders one level per line`, () => {
    const src = readFileSync(resolve(process.cwd(), f), 'utf8');
    // Rubric-item guides (#3120, video/fit) are free text with whitespace-pre-wrap; they are
    // not level lists, so they are not in scope.
    const raw = [...src.matchAll(/esc\(\s*c\.guide\b[^)]*\)/g)].filter((m) => {
      const line = src.slice(src.lastIndexOf('\n', m.index) + 1, src.indexOf('\n', m.index));
      return !line.includes('whitespace-pre-wrap');
    });
    assert.equal(raw.length, 0, `guide rendered as one paragraph: ${raw.map((m) => m[0]).join(', ')}`);
    const split = src.match(/guide\)?\.split\('\|'\)\.map\(\(s: string\) => '<span class="block">'/g) || [];
    assert.ok(split.length >= 1, 'no guide is split into lines');
  });
}
