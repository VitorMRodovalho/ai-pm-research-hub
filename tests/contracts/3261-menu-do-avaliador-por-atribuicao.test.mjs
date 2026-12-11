/**
 * Contract: #3261 (lacuna 2) — quem avalia por ATRIBUIÇÃO vê "Minhas avaliações" no menu.
 *
 * Medido em 07/12/2026: o líder de uma linha em piloto (vaga sem vídeo) tinha 34 atribuições
 * ativas em candidaturas ainda em processo e não via o item; chegava à fila só por uma URL guardada. O item exigia
 * `selection_committee_role = 'evaluator'`, e o piloto atribui avaliador sem passar pelo comitê.
 *
 * Três peças, e cada uma pode sumir sozinha sem que as outras acusem:
 *   A. o SINAL: `get_member_by_auth` devolve `has_active_evaluation_assignment`, e o EXISTS que o
 *      calcula filtra atribuição retirada e candidatura em estado final;
 *   B. o CLIENTE: `Nav.astro` passa esse sinal como 8º argumento de `getItemAccessibility`;
 *   C. a REGRA: o eixo só conta na entrada que o declara (coberto em route-acl.test.mjs, que
 *      espelha `getItemAccessibility`, e aqui contra a função real).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { latestFunctionCapture, maskJsComments, maskLineComments } from '../helpers/guard-pin-staleness.mjs';
import { NAV_ITEMS, getItemAccessibility } from '../../src/lib/navigation.config.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// O EXISTS que decide, recortado do SELECT: começa no EXISTS e termina no alias do sinal.
function blocoDoSinal(sql) {
  const fim = sql.search(/\)\s*AS\s+has_active_evaluation_assignment\b/);
  assert.ok(fim >= 0, 'o alias has_active_evaluation_assignment sumiu do SELECT');
  const inicio = sql.lastIndexOf('EXISTS', fim);
  assert.ok(inicio >= 0, 'o sinal não é mais um EXISTS');
  return sql.slice(inicio, fim);
}

function afirmaBloco(bloco, origem) {
  assert.match(bloco, /FROM\s+public\.selection_evaluation_assignments\s+sea\b/, `${origem}: não lê as atribuições`);
  assert.match(bloco, /sea\.evaluator_member_id\s*=\s*m\.id/, `${origem}: não amarra a atribuição ao membro`);
  assert.match(bloco, /sea\.withdrawn_at\s+IS\s+NULL/, `${origem}: atribuição retirada manteria o item no menu`);
  assert.match(
    bloco,
    /sa\.status\s+NOT\s+IN\s*\(\s*'approved'\s*,\s*'rejected'\s*,\s*'withdrawn'\s*,\s*'converted'\s*\)/,
    `${origem}: candidatura em estado final manteria o item no menu`,
  );
}

describe('#3261 A — o sinal na captura vigente de get_member_by_auth', () => {
  it('o EXISTS filtra atribuição retirada e candidatura encerrada', () => {
    const { body, file } = latestFunctionCapture(ROOT, 'get_member_by_auth');
    afirmaBloco(blocoDoSinal(maskLineComments(body)), file);
  });

  it('o papel do comitê continua no payload ao lado do sinal novo', () => {
    const { body } = latestFunctionCapture(ROOT, 'get_member_by_auth');
    assert.match(maskLineComments(body), /selection_committee_role_for\(m\.id\)\s+AS\s+selection_committee_role\s*,/);
  });
});

describe('#3261 B — o menu do cliente passa o sinal', () => {
  it('o 8º argumento de getItemAccessibility em getItemAccessClient é o sinal estrito', () => {
    const nav = maskJsComments(readFileSync(resolve(ROOT, 'src/components/nav/Nav.astro'), 'utf8'));
    const at = nav.indexOf('getItemAccessibility(', nav.indexOf('function getItemAccessClient('));
    assert.ok(at >= 0, 'getItemAccessClient não chama getItemAccessibility');
    let nivel = 0, atual = '';
    const args = [];
    for (let i = at + 'getItemAccessibility('.length; i < nav.length; i++) {
      const c = nav[i];
      if ('([{'.includes(c)) nivel++;
      if (')]}'.includes(c)) { if (nivel === 0) { if (atual.trim()) args.push(atual.trim()); break; } nivel--; }
      if (c === ',' && nivel === 0) { args.push(atual.trim()); atual = ''; continue; }
      atual += c;
    }
    assert.equal(args[7], '_member?.has_active_evaluation_assignment === true',
      'o 8º argumento não é o sinal de atribuição');
  });
});

describe('#3261 C — a função real do menu', () => {
  const fila = NAV_ITEMS.find((i) => i.key === 'my-evaluations');
  const painel = NAV_ITEMS.find((i) => i.key === 'admin-selection');
  const lider = (sinal) => getItemAccessibility(fila, 'leader', [], true, 'tribe_leader', null, null, sinal);

  it('líder com atribuição vê a fila; sem atribuição, não', () => {
    assert.equal(lider(true).visible, true);
    assert.equal(lider(false).visible, false);
    assert.equal(lider(undefined).visible, false);
  });

  it('o sinal não abre o painel do comitê', () => {
    const r = getItemAccessibility(painel, 'leader', [], true, 'tribe_leader', null, null, true);
    assert.equal(r.enabled, false);
  });
});

const url = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
const dbGated = !!(url && key);

describe('#3261 D — o corpo VIVO carrega o sinal', () => {
  it('get_member_by_auth em produção tem o mesmo EXISTS', { skip: dbGated ? false : 'SUPABASE_URL e SERVICE_ROLE_KEY ausentes' }, async () => {
    const sb = createClient(url, key, { auth: { persistSession: false } });
    const { data, error } = await sb.rpc('_audit_function_source', { p_proname: 'get_member_by_auth' });
    assert.ifError(error);
    assert.ok(data?.length > 0, 'get_member_by_auth não existe no banco');
    afirmaBloco(blocoDoSinal(maskLineComments(data[0].prosrc)), 'corpo vivo');
  });
});
