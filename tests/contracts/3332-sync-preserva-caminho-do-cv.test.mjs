// #3332: a reimportacao do VEP so escreve resume_storage_path/resume_synced_at quando a
// rodada subiu o CV. Sem upload, os campos saem do PATCH (undefined) e o caminho fica.
// Antes, `?? null` gravava NULL por cima do caminho bom: o PDF ficava no bucket sem
// candidatura que apontasse para ele, fora do alcance do avaliador e da anonimizacao.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const db = readFileSync(join(ROOT, 'cloudflare-workers/pmi-vep-sync/src/db.ts'), 'utf8')
  .replace(/^\s*\/\/.*$/gm, '');

function refreshBlock() {
  const m = db.match(/const commonRefresh = \{([\s\S]*?)\n    \};/);
  assert.ok(m, 'bloco commonRefresh nao encontrado');
  return m[1];
}

test('#3332 sem upload na rodada, o caminho do CV sai do PATCH em vez de virar NULL', () => {
  const b = refreshBlock();
  const path = b.match(/resume_storage_path: ([^\n]+),\n/);
  assert.ok(path, 'commonRefresh precisa declarar resume_storage_path');
  assert.equal(path[1].trim(), 'payload.resume_storage_path ?? undefined',
    'sem caminho novo, o campo precisa sair do PATCH (undefined), nunca NULL');
  const synced = b.match(/resume_synced_at: ([^\n]+),\n/);
  assert.ok(synced, 'commonRefresh precisa declarar resume_synced_at');
  assert.equal(synced[1].trim(),
    'payload.resume_storage_path ? (payload.resume_synced_at ?? undefined) : undefined',
    'o carimbo de sincronizacao so muda junto com um caminho novo');
});

test('#3332 nenhum ponto do commonRefresh grava NULL nos campos do CV', () => {
  const b = refreshBlock();
  assert.doesNotMatch(b, /resume_storage_path:[^\n]*\?\?\s*null/, 'resume_storage_path com ?? null');
  assert.doesNotMatch(b, /resume_synced_at:[^\n]*\?\?\s*null/, 'resume_synced_at com ?? null');
});
