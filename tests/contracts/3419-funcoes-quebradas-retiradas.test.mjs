/**
 * Doze funcoes de escrita quebradas foram retiradas (#3419). Uma dizia ter feito backup sem fazer; tres sempre
 * falhavam; seis gravavam em tabelas que nao existem mais (mesmo caso da ADR-0029); duas eram da antiga tribo de comunicacao. Recriar qualquer uma pede decisao nova: a ultima palavra das migrations tem de ser o DROP.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const DIR = new URL('../../supabase/migrations/', import.meta.url);
const MIGRATIONS = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(new URL(f, DIR), 'utf8'));
const TIPOS = readFileSync(new URL('../../src/lib/database.gen.ts', import.meta.url), 'utf8');

const RETIRADAS = [
  'trigger_backup', 'admin_deactivate_member', 'admin_move_member_tribe', 'admin_deactivate_tribe',
  'admin_start_ingestion_batch', 'admin_finalize_ingestion_batch', 'admin_map_notion_item_to_board',
  'admin_link_board_to_legacy_tribe', 'admin_link_member_to_legacy_tribe', 'admin_upsert_legacy_tribe',
  'admin_link_communication_boards', 'admin_ensure_communication_tribe',
];
for (const f of RETIRADAS) {
  test(`${f}: a ultima migration que a define e a que a retira`, () => {
    const acoes = MIGRATIONS.flatMap((s) => [...s.matchAll(new RegExp(
      `^\\s*(CREATE|DROP)\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+(?:IF\\s+EXISTS\\s+)?(?:public\\.)?${f}\\s*\\(`, 'gim'))].map((m) => m[1].toUpperCase()));
    assert.ok(acoes.includes('CREATE'), 'controle: a criacao antiga tem de ser encontrada');
    assert.equal(acoes.at(-1), 'DROP');
  });
  test(`${f}: fora dos tipos gerados do banco`, () => {
    assert.doesNotMatch(TIPOS, new RegExp(`^\\s+${f}:`, 'm'));
  });
}

test('controle: uma funcao viva aparece nos tipos gerados', () => {
  assert.match(TIPOS, /^\s+admin_offboard_member:/m);
});
