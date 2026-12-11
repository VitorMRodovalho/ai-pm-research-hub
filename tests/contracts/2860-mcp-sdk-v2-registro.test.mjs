// tests/contracts/2860-mcp-sdk-v2-registro.test.mjs
//
// #2860 caminho B (09/12/2026): a nucleo-mcp saiu de `@modelcontextprotocol/sdk@1.32.2` para
// `@modelcontextprotocol/server@2.5.0`, mantendo o transporte stateless e a spec 2025. O v2 removeu
// o `.tool()` variádico, e a troca tem três modos de falha que nenhum outro guard vê:
//
// 1. Um import do v1 esquecido ao lado do v2, ou uma versão abaixo de 2.3.0 (GHSA-jm63).
// 2. Um wrapper que continua remendando `.tool` enquanto as registrações chamam `.registerTool`.
//    No v2 `mcp.tool` não existe: `mcp.tool.bind` lança TypeError dentro do handler e a superfície
//    inteira responde 500. Se o wrapper fosse tolerante, as anotações sumiriam caladas (/mcp e
//    /actions), ou o filtro do /actions deixaria passar o catálogo todo.
// 3. O contador do /health com a chave `tool:` no shim: as registrações chamariam `registerTool`
//    de um objeto que não tem esse método, e o /health derrubaria a EF no cold start.
//
// Tudo é lido do código com comentários mascarados: a prosa deste arquivo e os comentários da EF
// citam os mesmos nomes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const EF_PATH = resolve(process.cwd(), 'supabase/functions/nucleo-mcp/index.ts');
const CODE = maskJsComments(readFileSync(EF_PATH, 'utf8'));
const GHSA_JM63_FLOOR = [2, 3, 0];

/** Corpo de `function <name>(...) { ... }`, por casamento de chaves a partir da primeira `{`. */
function functionBody(code, name) {
  const at = code.search(new RegExp(`\\nfunction ${name}\\(`));
  assert.ok(at > -1, `function ${name} não encontrada`);
  const open = code.indexOf('{', code.indexOf(')', at));
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}' && --depth === 0) return code.slice(open, i + 1);
  }
  throw new Error(`corpo de ${name} sem fechamento`);
}

test('#2860: a EF importa só o SDK v2, numa versão exata >= 2.3.0', () => {
  const v1 = [...CODE.matchAll(/["']npm:@modelcontextprotocol\/sdk@[^"']*["']/g)].map((m) => m[0]);
  assert.deepEqual(v1, [], `import do SDK v1 sobrou: ${v1.join(', ')}`);

  const v2 = [...CODE.matchAll(/from\s+["']npm:@modelcontextprotocol\/server@([^"']+)["']/g)].map((m) => m[1]);
  assert.equal(v2.length, 1, `esperado 1 import de @modelcontextprotocol/server, achei ${v2.length}`);
  assert.match(v2[0], /^\d+\.\d+\.\d+$/, `versão não é exata: ${v2[0]}`);
  const parts = v2[0].split('.').map(Number);
  const cmp = parts[0] - GHSA_JM63_FLOOR[0] || parts[1] - GHSA_JM63_FLOOR[1] || parts[2] - GHSA_JM63_FLOOR[2];
  assert.ok(cmp >= 0, `@modelcontextprotocol/server@${v2[0]} está abaixo do piso 2.3.0 (GHSA-jm63)`);
});

test('#2860: nenhuma ferramenta usa o .tool() variádico; toda registração tem description + z.object', () => {
  const variadic = (CODE.match(/\bmcp\.tool\(/g) || []).length;
  assert.equal(variadic, 0, `${variadic} chamada(s) ao mcp.tool() removido no v2`);

  const opens = (CODE.match(/\bmcp\.registerTool\(/g) || []).length;
  const shaped = [...CODE.matchAll(/\bmcp\.registerTool\(\s*"([a-zA-Z0-9_]+)",\s*\{ description: "(?:[^"\\\n]|\\.)*",\s*inputSchema: z\.object\(\{/g)].map((m) => m[1]);
  assert.ok(opens > 0, 'nenhuma registração encontrada');
  assert.equal(shaped.length, opens,
    `${opens - shaped.length} registração(ões) fora da forma ("nome", { description, inputSchema: z.object({...}) }, cb)`);
  assert.equal(new Set(shaped).size, shaped.length, 'nome de ferramenta registrado duas vezes');
});

for (const name of ['applySemanticAnnotations', 'applyRawAnnotations', 'filterToAllowlist']) {
  test(`#2860: ${name} remenda registerTool, o método que as registrações chamam`, () => {
    const body = functionBody(CODE, name);
    assert.match(body, /const orig = mcp\.registerTool\.bind\(mcp\)/, `${name} não captura o registerTool original`);
    assert.match(body, /\)\.registerTool = \(\.\.\.args: unknown\[\]\) => \{[\s\S]*?orig\(\.\.\.args\)/,
      `${name} não substitui registerTool por um wrapper que delega ao original`);
    assert.doesNotMatch(body, /\.tool\b/, `${name} ainda cita o .tool do v1`);
  });
}

test('#2860: o shim do countRegisteredTools conta registerTool', () => {
  const body = functionBody(CODE, 'countRegisteredTools');
  assert.match(body, /const counter = \{\s*registerTool: \(\) => \{ n\+\+; return undefined; \},/,
    'o contador do /health precisa incrementar em registerTool');
  assert.doesNotMatch(body, /\btool:/, 'chave tool: do v1 no shim');
});
