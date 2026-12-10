/**
 * Fila de e-mail, onda 1a (#2755), migration 2 de 2: o cron `dispatch-pending-emails` passa a rodar a cada 5 min.
 *
 *   C0. a migration existe e é uma só;
 *   C1. o job é achado pelo NOME (não por jobid fixo) e muda para '* /5 * * * *' (sem o espaço);
 *   C2. a pós-condição aborta a migration se o schedule não mudou;
 *   C3. o intervalo do cron é maior que o orçamento do EF por chamada (RUN_BUDGET_MS), para duas execuções não se
 *       sobreporem dentro do orçamento; a trava de envio (campaign_send_lease) cobre o resto.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIG_DIR = resolve(ROOT, 'supabase/migrations');
const files = readdirSync(MIG_DIR).filter((f) => f.endsWith('_fila_de_email_cron_a_cada_5_min.sql'));
const MIG = files.length === 1 ? maskLineComments(readFileSync(join(MIG_DIR, files[0]), 'utf8')) : '';
const EF = maskJsComments(readFileSync(resolve(ROOT, 'supabase/functions/send-campaign/index.ts'), 'utf8'));

test('C0. a migration é uma só', () => {
  assert.equal(files.length, 1, `uma migration *_fila_de_email_cron_a_cada_5_min.sql (achadas: ${files.length})`);
});

test('C1. o job é achado pelo nome e muda de schedule', () => {
  const m = MIG.match(/SELECT jobid INTO v_jobid FROM cron\.job WHERE jobname = 'dispatch-pending-emails';\s+IF v_jobid IS NULL THEN\s+RAISE EXCEPTION[^;]*;\s+END IF;\s+PERFORM cron\.alter_job\(v_jobid, schedule := '\*\/(\d+) \* \* \* \*'\);/);
  assert.ok(m, 'alter_job amarrado ao jobid achado pelo nome, com aborto se o job não existe');
  assert.equal(m[1], '5');
  assert.doesNotMatch(MIG, /cron\.alter_job\(\d+/, 'sem jobid fixo');
});

test('C2. a pós-condição aborta se o schedule não mudou', () => {
  assert.match(MIG, /IF \(SELECT schedule FROM cron\.job WHERE jobid = v_jobid\) IS DISTINCT FROM '\*\/5 \* \* \* \*' THEN\s+RAISE EXCEPTION/);
});

test('C3. o intervalo do cron é maior que o orçamento do EF', () => {
  const min = Number(MIG.match(/schedule := '\*\/(\d+) \* \* \* \*'/)?.[1]);
  const budget = Number(EF.match(/const RUN_BUDGET_MS = ([\d_]+)/)?.[1]?.replace(/_/g, ''));
  assert.ok(min > 0 && budget > 0, 'intervalo e orçamento legíveis');
  assert.ok(min * 60_000 > budget, `cron de ${min} min precisa ser maior que o orçamento de ${budget} ms`);
});
