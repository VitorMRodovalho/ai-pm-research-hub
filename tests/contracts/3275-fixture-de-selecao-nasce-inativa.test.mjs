// tests/contracts/3275-fixture-de-selecao-nasce-inativa.test.mjs
//
// #3275: o avaliador sintético da fixture de seleção tem de NASCER inativo, e a limpeza tem de
// tentar apagar todos os sintéticos antes de levantar.
//
// A causa, medida em 21/12/2026 num INSERT revertido em produção: `members.member_status` tem
// default 'active', e o trigger BEFORE INSERT `sync_member_status_consistency` faz
// `is_active := true` quando o status é 'active'. O helper mandava só `is_active: false`, e a
// linha nascia ativa. Com `member_status: 'inactive'` ela nasce inativa.
//
// Camada A (estática): o INSERT do helper carrega `member_status: 'inactive'` junto com
// `is_active: false`, e o laço de limpeza não para no primeiro erro.
// Camada B (viva, código): cria uma fixture com 2 avaliadores, lê as linhas no banco, limpa e
// confere que sumiram.
// Camada C (viva, dado): nenhum membro `@example.com` ativo. Invariante de dado, fora do portão
// required (A2).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { maskJsComments } from '../helpers/guard-pin-staleness.mjs';
import { createSyntheticApplication } from '../helpers/selection-fixtures.mjs';
import { skipDataInvariant } from '../helpers/data-invariant-gate.mjs';

const HELPER = 'tests/helpers/selection-fixtures.mjs';
const src = maskJsComments(readFileSync(HELPER, 'utf8'));

function slice(from, to) {
  const i = src.indexOf(from);
  assert.ok(i >= 0, `#3275: trecho '${from}' não encontrado em ${HELPER}`);
  const j = src.indexOf(to, i + from.length);
  assert.ok(j > i, `#3275: fim '${to}' não encontrado depois de '${from}'`);
  return src.slice(i, j);
}

describe('#3275 camada A: o helper nasce inativo e limpa tudo', () => {
  it('o INSERT do avaliador sintético manda member_status inactive junto com is_active false', () => {
    const fn = slice('async function insertSyntheticMember', '\n}\n');
    const insert = fn.slice(fn.indexOf(".from('members')"));
    const payload = insert.slice(insert.indexOf('.insert({'), insert.indexOf('})'));
    assert.match(payload, /member_status:\s*'inactive'\s*,/);
    assert.match(payload, /is_active:\s*false\s*,/);
    assert.match(payload, /current_cycle_active:\s*false\s*,/);
  });

  it('o laço de apagar membros não levanta dentro do laço e confere a sobra pelo banco', () => {
    const cleanup = slice('async function cleanup()', 'let cycleId');
    const loop = cleanup.slice(
      cleanup.indexOf('for (const id of memberIds)'),
      cleanup.indexOf('}', cleanup.indexOf('for (const id of memberIds)')),
    );
    assert.match(loop, /\.from\('members'\)\.delete\(\)\.eq\('id', id\)/);
    assert.doesNotMatch(loop, /assert\./, 'um assert dentro do laço para no primeiro erro');
    assert.match(
      cleanup,
      /\.from\('members'\)\s*\.select\('id', \{ count: 'exact', head: true \}\)\s*\.in\('id', memberIds\)[\s\S]{0,200}?assert\.equal\(\s*left,\s*0,/,
    );
  });
});

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const SRK = process.env.SUPABASE_SERVICE_ROLE_KEY;
const sb = SUPABASE_URL && SRK ? createClient(SUPABASE_URL, SRK, { auth: { persistSession: false } }) : null;

describe('#3275 camada B: a fixture viva nasce inativa e some na limpeza', { skip: sb ? false : 'sem SUPABASE_URL + SERVICE_ROLE_KEY' }, () => {
  it('2 avaliadores sintéticos nascem inativos e não sobram', async () => {
    const fx = await createSyntheticApplication(sb, { cycleStatus: 'closed', evaluations: 2, label: '3275' });
    let rows;
    try {
      const { data, error } = await sb
        .from('members')
        .select('id, is_active, member_status, current_cycle_active')
        .in('id', fx.memberIds);
      assert.ifError(error);
      rows = data;
    } finally {
      await fx.cleanup();
    }
    assert.equal(rows.length, 2, 'a fixture tinha de criar 2 avaliadores');
    for (const r of rows) {
      assert.equal(r.member_status, 'inactive', `${r.id} nasceu com status ${r.member_status}`);
      assert.equal(r.is_active, false, `${r.id} nasceu ativo`);
      assert.equal(r.current_cycle_active, false, `${r.id} nasceu no ciclo corrente`);
    }
    const { count, error } = await sb
      .from('members')
      .select('id', { count: 'exact', head: true })
      .in('id', fx.memberIds);
    assert.ifError(error);
    assert.equal(count, 0, 'avaliador sintético sobrou depois da limpeza');
  });
});

describe('#3275 camada C: nenhum membro de domínio reservado ativo', { skip: skipDataInvariant(!!sb, 'sem SUPABASE_URL + SERVICE_ROLE_KEY') }, () => {
  it('0 membros @example.com com is_active', async () => {
    const { data, error } = await sb
      .from('members')
      .select('id')
      .ilike('email', '%@example.com')
      .eq('is_active', true)
      .limit(20);
    assert.ifError(error);
    assert.equal(data.length, 0, `membros sintéticos ativos: ${data.map((r) => r.id).join(', ')}`);
  });
});
