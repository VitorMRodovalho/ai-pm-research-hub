/**
 * Contract: #2199 — o CV que falha ao salvar é tentado de novo, e o que não entrou vira alerta.
 *   R  a importação repete só falha passageira, e desiste depois da terceira tentativa;
 *   A  o alerta lista candidatura em andamento, de ciclo aberto, com CV no VEP e sem arquivo, sem nome de pessoa;
 *   V  (vivo) o alerta diz exatamente o que a tabela diz.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';
import { syncResumeToStorage } from '../../cloudflare-workers/pmi-vep-sync/src/resume-sync.ts';

const ARGS = { resumeUrl: 'https://origem.test/cv.pdf', applicantId: 1, cycleCode: 'c' };
const pdf = () => new Response('pdf', { status: 200 });

/** Roda com respostas roteirizadas: `origem` para a leitura e `destino` para a subida. */
async function roda(origem, destino) {
  const real = globalThis.fetch;
  const n = { origem: 0, destino: 0 };
  globalThis.fetch = async (url) => {
    const lado = String(url).startsWith('https://origem.test') ? 'origem' : 'destino';
    const passo = (lado === 'origem' ? origem : destino)[n[lado]++];
    if (!passo) throw new Error(`chamada a mais em ${lado}`);
    return passo();
  };
  try { return { r: await syncResumeToStorage('https://destino.test', 'k', ARGS, [0, 0]), n }; }
  finally { globalThis.fetch = real; }
}
const st = (s) => () => new Response('x', { status: s });
const rede = () => { throw new TypeError('rede'); };

test('#2199 R: 520 na subida é tentado de novo, sem baixar o CV outra vez', async () => {
  const { r, n } = await roda([pdf], [st(520), st(200)]);
  assert.equal(r.storage_path, 'cycle-c/1.pdf'); assert.deepEqual(n, { origem: 1, destino: 2 });
});

test('#2199 R: falha de rede e 429 na origem também são passageiras', async () => {
  const { r, n } = await roda([rede, st(429), pdf], [st(200)]);
  assert.equal(r.storage_path, 'cycle-c/1.pdf'); assert.deepEqual(n, { origem: 3, destino: 1 });
});

test('#2199 R: link vencido ou arquivo inexistente não se repete', async () => {
  for (const s of [403, 404]) {
    const { r, n } = await roda([st(s)], []);
    assert.equal(r.error, `azure_fetch_${s}`); assert.deepEqual(n, { origem: 1, destino: 0 });
  }
});

test('#2199 R: desiste depois da terceira tentativa e devolve o erro', async () => {
  const a = await roda([pdf], [st(520), st(520), st(520)]);
  assert.match(a.r.error, /^storage_upload_520:/); assert.equal(a.n.destino, 3);
  const b = await roda([pdf], [rede, rede, rede]);
  assert.match(b.r.error, /^storage_upload_exception:/); assert.equal(b.r.storage_path, null);
});

test('#2199 A: o que o alerta lista', () => {
  const c = maskLineComments(latestFunctionCapture(process.cwd(), '_prazos_alertas').block).replace(/\s+/g, ' ');
  assert.match(c, /'cv_nao_salvo'::text[^;]*? FROM public\.selection_applications sa JOIN public\.selection_cycles c ON c\.id = sa\.cycle_id AND c\.status = 'open' WHERE sa\.resume_url IS NOT NULL AND sa\.resume_storage_path IS NULL AND sa\.anonymized_at IS NULL AND sa\.status NOT IN \('approved', 'rejected', 'converted', 'withdrawn', 'cancelled'\) GROUP BY sa\.vep_opportunity_id UNION ALL/);
});

const URL_ = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

test('#2199 V: o alerta vivo diz o que a tabela diz', { skip: URL_ && KEY ? false : 'requer SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY' }, async () => {
  const sb = createClient(URL_, KEY, { auth: { persistSession: false } });
  const [a, t] = await Promise.all([
    sb.rpc('_prazos_alertas'),
    sb.from('selection_applications').select('id, selection_cycles!inner(status)').eq('selection_cycles.status', 'open')
      .not('resume_url', 'is', null).is('resume_storage_path', null).is('anonymized_at', null)
      .not('status', 'in', '(approved,rejected,converted,withdrawn,cancelled)'),
  ]);
  assert.ifError(a.error); assert.ifError(t.error);
  assert.deepEqual(a.data.filter((x) => x.kind === 'cv_nao_salvo').flatMap((x) => x.detail.candidaturas).sort(), t.data.map((x) => x.id).sort());
});
