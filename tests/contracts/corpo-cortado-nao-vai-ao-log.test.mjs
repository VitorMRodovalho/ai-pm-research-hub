// tests/contracts/corpo-cortado-nao-vai-ao-log.test.mjs
/**
 * O log do CI é público. Uma resposta JSON cortada no meio não pode levar o corpo dela à mensagem de erro do teste.
 *   A. pelo caminho real (supabase-js com o fetch da suíte), o erro não traz o corpo e a chamada continua falhando;
 *   B. resposta inteira, erro de verdade do banco e resposta vazia passam intactos.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createClient } from '@supabase/supabase-js';
import { instalarNoFetchGlobal, semCorpoCortado } from '../helpers/db-fetch.mjs';

const MARCA = 'TITULO-QUE-NAO-PODE-SAIR';
const json = (corpo, status = 200) => new Response(corpo, { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

test('A. o corpo cortado não chega ao erro, e a chamada falha', async () => {
  const srv = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(`[{"title":"${MARCA}"},{"title":"${MARCA}`);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const antes = { fetch: globalThis.fetch, url: process.env.SUPABASE_URL };
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    process.env.SUPABASE_URL = url;
    globalThis.fetch = antes.fetch[Symbol.for('nucleo.db-fetch.embrulho')] ?? antes.fetch;
    // controle: sem o embrulho, o corpo vai mesmo para o erro
    const cru = await createClient(url, 'chave', { auth: { persistSession: false } }).rpc('x');
    assert.match(cru.error.message, new RegExp(MARCA), 'o supabase-js deixou de pôr o corpo no erro: esta guarda ficou sem objeto');
    instalarNoFetchGlobal();
    const { data, error } = await createClient(url, 'chave', { auth: { persistSession: false } }).rpc('x');
    assert.equal(data, null);
    assert.equal(error.code, 'CORPO_CORTADO');
    assert.doesNotMatch(JSON.stringify(error), new RegExp(MARCA));
  } finally {
    globalThis.fetch = antes.fetch;
    if (antes.url === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = antes.url;
    await new Promise((r) => srv.close(r));
  }
});

test('B. o que chega inteiro passa intacto', async () => {
  for (const r of [json('[{"a":1}]'), json('{"code":"42501","message":"negado"}', 403), json(''), new Response('<html>', { status: 520 })]) {
    assert.equal(await semCorpoCortado(r), r);
  }
});
