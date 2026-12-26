// #3438: a sonda diária precisa saber dizer "cortada" e "não medi", e não só "ok".
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { classify, probe, verdict } from '../../scripts/home-integrity-probe.mjs';

const FULL = `<!doctype html><html><body>${'x'.repeat(5000)}<footer>f</footer></body></html>\n`;
const serve = async (handler, run) => {
  const server = createServer(handler);
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  try { return await run(`http://127.0.0.1:${server.address().port}`); } finally { server.closeAllConnections(); server.close(); }
};

test('classifica pelo fim do documento, não pelo status', () => {
  assert.equal(classify(200, FULL), 'inteira');
  assert.equal(classify(200, FULL.slice(0, 3000)), 'cortada');
  assert.equal(classify(200, '<html></html>'), 'cortada', 'sem rodapé');
  assert.equal(classify(200, FULL.replace('</html>', '')), 'cortada', 'com rodapé e sem fechamento');
  assert.equal(classify(503, FULL), 'indisponivel');
});

test('uma página cortada basta; indisponível isolado não alerta, e a partir de um terço não houve medição', () => {
  const p = (inteira, cortada, indisponivel) => ({ '/': { inteira, cortada, indisponivel } });
  assert.equal(verdict(p(44, 1, 0)), 'cortada');
  assert.equal(verdict(p(44, 0, 1)), 'ok');
  assert.equal(verdict(p(30, 0, 15)), 'nao_medido');
  assert.equal(verdict({}), 'nao_medido');
});

test('servidor bom: ok, nas três páginas', async () => {
  const seen = new Set();
  const r = await serve((q, s) => { seen.add(q.url); s.end(FULL); }, (b) => probe(b, 1, 0));
  assert.equal(r.state, 'ok');
  assert.deepEqual([...seen].sort(), ['/', '/en/', '/es/']);
});

test('o defeito real: só corta depois de um abandono, sempre com status 200', async () => {
  let abandoned = false;
  const r = await serve((q, s) => {
    if (abandoned) return void s.end(FULL.slice(0, 3000));
    s.write(FULL.slice(0, 3000));
    s.on('close', () => { if (!s.writableEnded) abandoned = true; });
    setTimeout(() => { if (!s.destroyed) s.end(FULL.slice(3000)); }, 150);
  }, (b) => probe(b, 1, 0));
  assert.equal(r.state, 'cortada');
});

test('conexão derrubada no meio do corpo é cortada; site fora do ar é não medido', async () => {
  const cut = await serve((q, s) => { s.write(FULL.slice(0, 3000)); setTimeout(() => s.destroy(), 20); }, (b) => probe(b, 1, 0));
  assert.equal(cut.state, 'cortada');
  const down = await serve((q, s) => { s.statusCode = 503; s.end('x'); }, (b) => probe(b, 1, 0));
  assert.equal(down.state, 'nao_medido');
});

test('o workflow roda todo dia, e a falta do resultado vira alerta', () => {
  const yml = readFileSync('.github/workflows/home-integrity-daily.yml', 'utf8');
  assert.match(yml, /schedule:\s+- cron: '\d+ \d+ \* \* \*'/);
  assert.match(yml, /issues: write/);
  // site que aceita a conexão e não responde: a medição para antes do job, e o passo do alerta roda mesmo assim
  const job = Number(yml.match(/runs-on: ubuntu-latest\n    timeout-minutes: (\d+)/)[1]);
  const step = Number(yml.match(/id: probe\n        continue-on-error: true\n        timeout-minutes: (\d+)/)[1]);
  assert.ok(step + 5 <= job, `medição ${step} min, job ${job} min`);
  assert.match(yml, /- name: Abre, atualiza ou fecha o alerta\n        if: always\(\)\n/);
  assert.match(yml, /existsSync\('home-probe\.json'\) \? [^\n]+ : \{ state: 'nao_medido', pages: \{\} \};/);
  assert.match(yml, /if \(result\.state === 'ok'\) \{[\s\S]*?return;\s+\}[\s\S]*issues\.create\([\s\S]*core\.setFailed\(what\);/);
});
