/**
 * #3419: a chamada recusada na validacao de entrada entra no registro de uso, com o tipo do erro e o nome do campo,
 * e nunca com o valor. Falha no registro nao muda a resposta de quem chamou.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { z as zod } from 'zod';
import { comObjetoEstrito, observarRecusa } from '../../supabase/functions/nucleo-mcp/strict-input.mjs';

const EF = readFileSync(new URL('../../supabase/functions/nucleo-mcp/index.ts', import.meta.url), 'utf8');
const z = comObjetoEstrito(zod);
const esquema = () => z.object({ acao: z.enum(['ler', 'gravar']), itens: z.array(z.object({ ordem: z.number() })).optional() });

test('#3419 a recusa registra campo e tipo, sem o valor', async () => {
  const s = esquema(); const visto = [];
  observarRecusa(s, async (r) => { visto.push(r); });
  await s['~standard'].validate({ acao: 'ler', cpf: 'SEGREDO-1' });
  await s['~standard'].validate({ acao: 'SEGREDO-2' });
  await s['~standard'].validate({ acao: 'ler', itens: [{ ordem: 'SEGREDO-3', janela: 'SEGREDO-4' }] });
  assert.equal(visto.length, 3);
  assert.equal(visto[0], 'input_validation: unrecognized_keys [cpf]');
  assert.match(visto[1], /^input_validation: invalid_value em acao$/);
  assert.match(visto[2], /invalid_type em itens\.0\.ordem/);
  assert.match(visto[2], /unrecognized_keys em itens\.0 \[janela\]/);
  assert.doesNotMatch(visto.join(' '), /SEGREDO/);
});

test('#3419 nome de campo hostil sai limpo e curto', async () => {
  const s = esquema(); const visto = [];
  observarRecusa(s, async (r) => { visto.push(r); });
  await s['~standard'].validate({ acao: 'ler', [`fulano@exemplo.com ${'x'.repeat(200)}`]: 1 });
  assert.doesNotMatch(visto[0], /@|\sx/);
  assert.ok(visto[0].length < 100, visto[0]);
});

test('#3419 chamada valida nao registra, e o resultado e o mesmo com o registro quebrado', async () => {
  const s = esquema(); let n = 0;
  observarRecusa(s, async () => { n++; throw new Error('banco fora'); });
  assert.deepEqual(await s['~standard'].validate({ acao: 'ler' }), { value: { acao: 'ler' } });
  assert.equal(n, 0);
  const r = await s['~standard'].validate({ acao: 'ler', x: 1 });
  assert.equal(n, 1);
  assert.equal(r.issues[0].code, 'unrecognized_keys');
});

test('#3419 os dois registradores observam antes de registrar a ferramenta', () => {
  assert.equal((EF.match(/registrarRecusas\(name, args\[1\], sb\);\n {4}const reg = orig\(\.\.\.args\);/g) || []).length, 2);
  const f = EF.slice(EF.indexOf('function registrarRecusas('), EF.indexOf('// --- Knowledge Layer'));
  assert.match(f, /await logUsage\(sb, member\?\.id \?\? null, name, false, resumo\);/);
});
