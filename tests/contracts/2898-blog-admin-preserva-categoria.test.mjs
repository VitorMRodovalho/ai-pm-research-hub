/**
 * #2898 — /admin/blog gravava category = '' ao salvar um post cuja categoria nao estava
 * entre as opcoes do select (deep-dive). Num <select>, atribuir um valor ausente deixa
 * `value === ''`, e o salvar le `select.value`.
 *
 * Duas defesas, afirmadas cada uma dentro do bloco que decide (guards.md):
 *   1. a opcao deep-dive existe DENTRO do select #post-category;
 *   2. o handler de edicao cria a opcao quando o valor e desconhecido ANTES de atribuir.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// Comentário HTML removido até o texto parar de mudar: uma passada só deixa "<!--" remontado
// (CodeQL js/incomplete-multi-character-sanitization; mesmo padrão do guard #3106).
function stripHtmlComments(s) {
  let out = s, prev;
  do { prev = out; out = out.replace(/<!--[\s\S]*?-->/g, ''); } while (out !== prev);
  return out;
}
const SRC = stripHtmlComments(readFileSync(resolve(ROOT, 'src/pages/admin/blog.astro'), 'utf8'))
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

test('2898: o select de categoria oferece deep-dive', () => {
  const sel = SRC.match(/<select id="post-category"[\s\S]*?<\/select>/);
  assert.ok(sel, 'select #post-category deve existir');
  assert.match(sel[0], /<option value="deep-dive">/);
});

test('2898: o handler de edicao cria a opcao desconhecida antes de atribuir o valor', () => {
  const handler = SRC.match(/editingPost = data\.find[\s\S]*?post-status/);
  assert.ok(handler, 'handler de edicao deve existir');
  assert.match(handler[0],
    /if \(editingPost\.category && !Array\.from\(categorySelect\.options\)\.some\(o => o\.value === editingPost!\.category\)\) \{\s*categorySelect\.add\(new Option\(editingPost\.category, editingPost\.category\)\);\s*\}\s*categorySelect\.value = editingPost\.category;/);
});
