/**
 * #2113: o MCP nao pode ser mais estreito que a RPC em silencio.
 * A: chave desconhecida e recusada, em qualquer nivel. B: todo parametro de RPC que nenhuma ferramenta passa esta
 * declarado aqui, com o motivo. C: gate, desligamento, correcao de data e distrato chegam inteiros a RPC.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { z as zod } from 'zod';
import { comObjetoEstrito } from '../../supabase/functions/nucleo-mcp/strict-input.mjs';

const EF = readFileSync(new URL('../../supabase/functions/nucleo-mcp/index.ts', import.meta.url), 'utf8');
const TIPOS = readFileSync(new URL('../../src/lib/database.gen.ts', import.meta.url), 'utf8');

const bloco = (s, i) => { let d = 1, j = i; while (d && j < s.length) { if (s[j] === '{') d++; else if (s[j] === '}') d--; j++; } return s.slice(i, j - 1); };
const ferramenta = (nome) => { const i = EF.indexOf(`mcp.registerTool(\n    "${nome}",`); assert.ok(i > 0, nome); return EF.slice(i, EF.indexOf('mcp.registerTool(', i + 20)); };

test('#2113 A: objeto com campos recusa chave desconhecida, no topo e aninhado', () => {
  const z = comObjetoEstrito(zod);
  const s = z.object({ a: z.string(), itens: z.array(z.object({ k: z.number() })).optional() });
  assert.equal(s.safeParse({ a: 'x', itens: [{ k: 1 }] }).success, true);
  const topo = s.safeParse({ a: 'x', b: 1 });
  assert.equal(topo.success, false);
  assert.match(JSON.stringify(topo.error.issues), /unrecognized_keys.*"b"/);
  assert.equal(s.safeParse({ a: 'x', itens: [{ k: 1, extra: true }] }).success, false);
  assert.equal(z.object({}).safeParse({ enchimento: 1 }).success, true, 'ferramenta sem parametro segue tolerante');
});

test('#2113 A: o servidor usa o objeto estrito em todos os schemas', () => {
  assert.match(EF, /import \{ z as zod \} from "npm:zod@/);
  assert.match(EF, /^const z = comObjetoEstrito\(zod\);$/m);
  assert.equal((EF.match(/\bzod\b(?!@)/g) || []).length, 2, 'zod cru so aparece no import e na linha que o torna estrito');
  assert.doesNotMatch(EF, /looseObject|passthrough\(\)|\.catchall\(/);
});

// Parametro de RPC que nenhuma ferramenta passa, ou que so vai como null fixo. Quem chama com a chave recebe erro (parte A),
// entao nao ha perda em silencio; a lista existe para que um parametro NOVO na RPC seja exposto ou justificado.
const NAO_EXPOSTO = JSON.parse(readFileSync(new URL('./fixtures/2113-parametros-nao-expostos.json', import.meta.url), 'utf8'));

function naoExpostos() {
  const F = TIPOS.slice(TIPOS.indexOf('    Functions: {'));
  const assin = new Map();
  for (const m of F.matchAll(/\n {6}(\w+): (?:\{ Args: |\n {8}\| \{ Args: |\{\n {8}Args: )(\{[^}]*\})?/g)) {
    assin.set(m[1], [...(m[2] || '').matchAll(/(\w+)\??:/g)].map((x) => x[1]));
  }
  const usados = new Map();
  for (const re of [/\.rpc\(\s*"(\w+)"\s*(?:as any)?\s*,\s*\{/g, /rpc = "(\w+)"; rpcArgs = \{/g]) {
    for (const m of EF.matchAll(re)) {
      const corpo = bloco(EF, m.index + m[0].length);
      const set = usados.get(m[1]) ?? new Set(); usados.set(m[1], set);
      for (const k of corpo.matchAll(/\b(\w+)\b\s*(?=[:,}]|$)/g)) {
        const depois = corpo.slice(k.index + k[0].length);
        if (!/^:\s*null\s*(,|$)/.test(depois.trimEnd())) set.add(k[1]);
      }
    }
  }
  const out = {};
  for (const [f, u] of usados) {
    assert.ok(assin.has(f), `${f}: RPC chamada pelo MCP e ausente dos tipos gerados`);
    const x = assin.get(f).filter((p) => !u.has(p)).sort();
    if (x.length) out[f] = x;
  }
  return { out, lidas: usados.size };
}

test('#2113 B: parametro de RPC fora do MCP esta declarado, e a declaracao nao envelhece', () => {
  const { out, lidas } = naoExpostos();
  assert.ok(lidas > 200, `so ${lidas} RPCs lidas: o recorte quebrou`);
  const declarado = Object.fromEntries(Object.entries(NAO_EXPOSTO).map(([f, o]) => [f, Object.keys(o).sort()]));
  assert.deepEqual(out, declarado);
  for (const [f, o] of Object.entries(NAO_EXPOSTO)) for (const [p, motivo] of Object.entries(o)) assert.ok(motivo.length > 10, `${f}.${p} sem motivo`);
});

test('#2113 C: as chaves opcionais do gate entram nas duas ferramentas', () => {
  for (const t of [EF.slice(EF.indexOf('mcp.registerTool("lock_document_version"'), EF.indexOf('mcp.registerTool("lock_document_version"') + 3500), ferramenta('document_version_write')]) {
    const g = t.match(/gates: z\.array\(z\.object\(\{[\s\S]*?\}\)\)/)?.[0];
    assert.match(g, /blocking: z\.boolean\(\)\.optional\(\)/);
    assert.match(g, /window_business_days: z\.number\(\)\.int\(\)\.min\(1\)\.optional\(\)/);
  }
});

test('#2113 C: desligamento e correcao de data', () => {
  const t = ferramenta('member_lifecycle');
  assert.match(t, /new_status: z\.enum\(\["alumni", "inactive"\]\)/);
  assert.match(t, /next_call: \{ \.\.\.params, confirm: true \}/);
  const cobra = t.indexOf('return invalid("offboard requires member_id'); const previa = t.indexOf('// ADR-0018 confirm-gate for destructive verbs');
  assert.ok(cobra > 0 && cobra < previa, 'a previa cobra os mesmos campos que a execucao');
  assert.match(t, /rpc = "amend_offboarding_date"; rpcArgs = \{ p_member_id: params\.member_id, p_new_date: efd\.ok \? efd\.value : null, p_justification: params\.reason \}/);
  assert.match(t, /"create", "amend_offboarding_date"\]\);/, 'exige manage_member');
  assert.match(t, /params\.action === "amend_offboarding_date" && \(data as any\)\?\.ok !== true\) \{[^\n]*return invalid\(/);
});

test('#2113 C: o distrato do termo passa pela confirmacao e pela RPC certa', () => {
  const t = ferramenta('certificate_manage');
  assert.match(t, /const anula = params\.action === "revoke" \|\| params\.action === "reject_agreement";/);
  assert.match(t, /if \(\(params\.action === "issue" \|\| params\.action === "update" \|\| anula\) && params\.confirm !== true\)/);
  assert.match(t, /case "reject_agreement":\s*\(\{ data, error \} = await sb\.rpc\("reject_certificate", \{ p_certificate_id: params\.cert_id, p_reason:/);
});
