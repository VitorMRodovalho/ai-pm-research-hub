/**
 * Fila de e-mail, onda 1a (#3260, #2755, #3259): um envio por vez, uma chamada por execução, 429 volta para a fila, e o
 * avulso de corpo livre sai com o corpo.
 *
 *   Q0. a migration existe e é uma só; só ACRESCENTA (coluna nova), não apaga nada;
 *   Q1. campaign_send_claim: trava sob advisory lock; com OUTRO envio em 'sending' dentro da trava responde 'busy' sem
 *       tocar no envio; só ela marca 'sending', e carimba sending_started_at; só o service_role a executa;
 *   Q2. a trava (campaign_send_lease) é maior, com folga, que o orçamento do EF e que o teto da Edge Function (400 s);
 *   Q3. process_pending_email_queue (captura vigente): UMA chamada por execução, com send_id + send_ids; sem pg_sleep;
 *       não despacha com envio em curso; retoma 'sending' com trava vencida;
 *   Q4. campaign_send_one_off grava freeform a partir do template ({{content_html}});
 *   Q5. EF: 'busy' → 202 e nada muda no envio; a lista para no 202;
 *   Q6. EF: 429 → para o lote e o envio fica 'throttled'; o orçamento esgotado também;
 *   Q7. EF: no máximo 4 chamadas por segundo à Resend; marcador {{nome}} que sobrou não é entregue.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIG_DIR = resolve(ROOT, 'supabase/migrations');
const ALL = readdirSync(MIG_DIR).filter((f) => f.endsWith('.sql')).sort();
const migFiles = ALL.filter((f) => f.endsWith('_fila_de_email_um_envio_por_vez.sql'));
const RAW = migFiles.length === 1 ? readFileSync(join(MIG_DIR, migFiles[0]), 'utf8') : '';
const MIG = maskLineComments(RAW);
const cap = (n) => maskLineComments(latestFunctionCapture(ROOT, n).block);
const EF = maskJsComments(readFileSync(resolve(ROOT, 'supabase/functions/send-campaign/index.ts'), 'utf8'));

test('Q0. a migration é uma só e só acrescenta', () => {
  assert.equal(migFiles.length, 1, `uma migration *_fila_de_email_um_envio_por_vez.sql (achadas: ${migFiles.length})`);
  assert.match(MIG, /^ALTER TABLE public\.campaign_sends ADD COLUMN sending_started_at timestamptz;$/m);
  assert.doesNotMatch(MIG, /\bDROP\b|\bDELETE\b|\bTRUNCATE\b|cron\.(un)?schedule/i, 'nada destrutivo; o cron muda na migration 2');
});

test('Q1. a trava única responde busy sem tocar no envio, e só ela marca sending', () => {
  const c = cap('campaign_send_claim');
  assert.match(c, /PERFORM pg_advisory_xact_lock\(hashtext\('campaign_send_claim'\)\);/);
  // o ramo busy: OUTRO envio em sending dentro da trava => RETURN 'busy', ANTES do UPDATE
  const busy = c.match(/IF EXISTS \(SELECT 1 FROM public\.campaign_sends o\s+WHERE o\.id <> p_send_id AND o\.status = 'sending'\s+AND o\.sending_started_at > now\(\) - public\.campaign_send_lease\(\)\) THEN\s+RETURN 'busy';\s+END IF;/);
  assert.ok(busy, 'ramo busy amarrado à condição');
  const upd = c.indexOf("UPDATE public.campaign_sends SET status = 'sending', sending_started_at = now() WHERE id = p_send_id;");
  assert.ok(upd > busy.index, 'o envio só é marcado depois de passar pelo busy');
  assert.equal((c.match(/UPDATE public\.campaign_sends/g) || []).length, 1, 'um único UPDATE, o do claimed');
  assert.match(c, /IF v_status = 'sent' THEN\s+RETURN 'already_sent';/);
  assert.match(MIG, /REVOKE ALL ON FUNCTION public\.campaign_send_claim\(uuid\) FROM PUBLIC, anon, authenticated;\s+GRANT EXECUTE ON FUNCTION public\.campaign_send_claim\(uuid\) TO service_role;/);
});

test('Q2. a trava é maior, com folga, que o orçamento do EF e que o teto da Edge Function', () => {
  const lease = cap('campaign_send_lease').match(/SELECT interval '(\d+) minutes'/);
  assert.ok(lease, 'trava em minutos');
  const leaseMs = Number(lease[1]) * 60_000;
  const budget = EF.match(/const RUN_BUDGET_MS = ([\d_]+)/);
  assert.ok(budget, 'orçamento do EF');
  const budgetMs = Number(budget[1].replace(/_/g, ''));
  assert.ok(leaseMs >= 3 * budgetMs, `trava ${leaseMs} ms precisa ser >= 3x o orçamento ${budgetMs} ms`);
  assert.ok(leaseMs > 400_000, 'trava maior que o teto de execução da Edge Function (400 s)');
  // e o EF usa o orçamento: na lista e por destinatário
  assert.match(EF, /const deadline = Date\.now\(\) \+ RUN_BUDGET_MS/);
  assert.match(EF, /if \(Date\.now\(\) >= deadline\) \{ stoppedEarly = 'out_of_time'; break \}/);
});

test('Q3. a fila faz UMA chamada por execução e não despacha com envio em curso', () => {
  const q = cap('process_pending_email_queue');
  assert.equal((q.match(/net\.http_post\(/g) || []).length, 1);
  assert.doesNotMatch(q, /\bLOOP\b/, 'sem laço de despacho');
  assert.doesNotMatch(q, /pg_sleep/, 'o pg_sleep não espaça chamadas do pg_net');
  assert.match(q, /body := jsonb_build_object\('send_id', v_send_ids\[1\], 'send_ids', to_jsonb\(v_send_ids\)\)/);
  const busy = q.indexOf("IF EXISTS (SELECT 1 FROM campaign_sends cs\n             WHERE cs.status = 'sending' AND cs.sending_started_at > now() - public.campaign_send_lease()) THEN\n    RETURN");
  assert.ok(busy > 0 && busy < q.indexOf('net.http_post('), 'com envio em curso, retorna antes do despacho');
  assert.match(q, /OR \(cs\.status = 'sending' AND cs\.sending_started_at <= now\(\) - public\.campaign_send_lease\(\)\)/);
});

test('Q4. o avulso grava freeform a partir do template', () => {
  const o = cap('campaign_send_one_off');
  assert.match(o, /SELECT id, position\('\{\{content_html\}\}' IN body_html::text\) > 0\s+INTO v_template_id, v_freeform/);
  assert.match(o, /'variables', p_variables,\s+'freeform', v_freeform\s+\),/);
});

test('Q5. EF: busy vira 202 e o envio fica como estava; a lista para no 202', () => {
  const ini = EF.indexOf("await sb.rpc('campaign_send_claim', { p_send_id: sendId })");
  const busy = EF.indexOf("if (claim === 'busy') return json({ deferred: 'busy', send_id: sendId, message: 'outro envio em curso; o cron retoma' }, 202)");
  assert.ok(ini > 0 && busy > ini, 'a trava é chamada e o busy responde 202');
  assert.doesNotMatch(EF.slice(ini, busy), /\.update\(/, 'nada é escrito entre a trava e o busy');
  assert.doesNotMatch(EF, /update\(\{ status: 'sending' \}\)/, 'só a trava marca sending');
  assert.match(EF, /if \(one\.status === 202 \|\| one\.body\.stopped\) break/);
});

test('Q6. EF: 429 para o lote e o envio fica throttled', () => {
  assert.match(EF, /\} else if \(res\.status === 429\) \{\s+errors\.push\(`\$\{toEmail\}: \$\{rt\}`\)\s+stoppedEarly = 'rate_limited'\s+break\s+\}/);
  assert.match(EF, /const finalStatus = \(pendingLater > 0 \|\| stoppedEarly\) \? 'throttled' : \(delivered > 0 \|\| alreadyDelivered\) \? 'sent' : 'failed'/);
});

test('Q7. EF: no máximo 4 por segundo; marcador que sobrou não é entregue', () => {
  const gap = EF.match(/const RESEND_GAP_MS = (\d+)/);
  assert.ok(gap && Number(gap[1]) >= 250, 'intervalo >= 250 ms entre chamadas à Resend');
  assert.match(EF, /await new Promise\(resolve => setTimeout\(resolve, RESEND_GAP_MS\)\)/);
  assert.match(EF, /if \(UNRESOLVED_PLACEHOLDER\.test\(subject\) \|\| UNRESOLVED_PLACEHOLDER\.test\(html\)\) \{\s+errors\.push\(`\$\{toEmail\}: unresolved_placeholder`\)\s+continue\s+\}/);
  const net = EF.indexOf('UNRESOLVED_PLACEHOLDER.test(subject)');
  assert.ok(net > 0 && net < EF.indexOf("fetch('https://api.resend.com/emails'"), 'a rede vem antes do envio');
  assert.ok(new RegExp(EF.match(/const UNRESOLVED_PLACEHOLDER = \/(.+)\//)[1]).test('<p>{{content_html}}</p>'), 'controle: o padrão pega o defeito da #3259');
});
