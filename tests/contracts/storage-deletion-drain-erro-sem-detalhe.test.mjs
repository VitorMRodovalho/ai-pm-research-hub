// storage-deletion-drain: o 500 responde codigo fixo; o detalhe do erro vai so para o log (CodeQL js/stack-trace-exposure).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../../supabase/functions/storage-deletion-drain/index.ts', import.meta.url), 'utf8');

test('o catch do handler loga o detalhe e responde internal_error', () => {
  const i = SRC.lastIndexOf('} catch (error) {');
  assert.ok(i >= 0, 'catch do handler ausente');
  const bloco = SRC.slice(i, SRC.indexOf('\n  }', i + 1));
  assert.match(bloco, /console\.error\([^)]*extractError\(error\)\)/);
  assert.match(bloco, /jsonResponse\(\{ success: false, error: "internal_error" \}, 500\)/);
});

test('nenhuma resposta leva extractError', () => {
  assert.doesNotMatch(SRC, /jsonResponse\([^;]*extractError\(/);
});
