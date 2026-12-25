/**
 * W-CAMP-ANALYTICS Contract Tests: Resend Webhook Analytics
 * Static analysis — reads migration files, Edge Functions, UI files.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskJsComments, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();

/**
 * #2130 — as asserções sobre `process_email_webhook` liam um `.sql` FIXADO de marco/2026.
 *
 * Por que isso virou defeito em 12/09/2026: a onda de #2130 substituiu o corpo da funcao por
 * `CREATE OR REPLACE` numa migration nova. O guard continuou lendo o arquivo de marco, entao passou
 * a afirmar TEXTO MORTO — ficaria verde mesmo se a funcao vigente fosse quebrada inteira. E o
 * scanner de pinos vencidos do #1932 nao enxerga esse par, porque este arquivo nomeia a funcao por
 * `mig.includes(...)` em vez da forma `bodyOf(MIG, 'nome')` que o scanner reconhece (e exatamente a
 * #2116).
 *
 * As asserções de SCHEMA (colunas, indice, tabela com RLS) seguem fixadas no arquivo original de
 * proposito: elas afirmam uma entrega HISTORICA, que nasceu ali e nao se move.
 */
const capturaWebhookRPC = () => maskLineComments(latestFunctionCapture(ROOT, 'process_email_webhook').block);

function readFile(rel) {
  const p = resolve(ROOT, rel);
  assert.ok(existsSync(p), `${rel} must exist`);
  return readFileSync(p, 'utf8');
}

// ═══════════════════════════════════════════════
// Schema
// ═══════════════════════════════════════════════

test('campaign_recipients has tracking columns', () => {
  const mig = readFile('supabase/migrations/20260319100061_w_camp_analytics_resend_webhooks.sql');
  const cols = ['resend_id', 'delivered_at', 'opened_at', 'open_count', 'clicked_at', 'click_count', 'bounced_at', 'bounce_type', 'complained_at'];
  for (const c of cols) {
    assert.ok(mig.includes(c), `Migration must add ${c} column`);
  }
});

test('resend_id index exists', () => {
  const mig = readFile('supabase/migrations/20260319100061_w_camp_analytics_resend_webhooks.sql');
  assert.ok(mig.includes('idx_campaign_recipients_resend_id'), 'Must create resend_id index');
});

test('email_webhook_events table exists with RLS', () => {
  const mig = readFile('supabase/migrations/20260319100061_w_camp_analytics_resend_webhooks.sql');
  assert.ok(mig.includes('email_webhook_events'), 'Must create email_webhook_events table');
  assert.ok(mig.includes('ENABLE ROW LEVEL SECURITY'), 'Must enable RLS on webhook events');
  assert.ok(mig.includes('is_superadmin'), 'RLS must restrict to superadmin');
});

// ═══════════════════════════════════════════════
// RPCs
// ═══════════════════════════════════════════════

test('process_email_webhook RPC handles all 5 event types', () => {
  const body = capturaWebhookRPC();
  const events = ['email.delivered', 'email.opened', 'email.clicked', 'email.bounced', 'email.complained'];
  for (const e of events) {
    assert.ok(body.includes(e), `process_email_webhook must handle ${e} (captura VIGENTE, nao o .sql de marco)`);
  }
});

test('process_email_webhook is SECURITY DEFINER', () => {
  // `CREATE OR REPLACE` que OMITE o atributo o reseta em silencio, entao esta asserção so vale
  // contra a captura vigente.
  assert.match(capturaWebhookRPC(), /SECURITY\s+DEFINER/i);
});

test('process_email_webhook uses COALESCE for idempotent timestamps', () => {
  const body = capturaWebhookRPC();
  const coalesceCount = (body.match(/COALESCE\(delivered_at|COALESCE\(opened_at|COALESCE\(clicked_at|COALESCE\(bounced_at|COALESCE\(complained_at/g) || []).length;
  assert.ok(coalesceCount >= 4,
    `Must use COALESCE for idempotent timestamp updates (captura VIGENTE; achei ${coalesceCount})`);
});

// #3432: abertura classificada pela evidencia do evento
test('#3432: automatica = ate 30 s da entrega OU agente de verificador', () => {
  const body = maskLineComments(latestFunctionCapture(ROOT, '_email_open_is_automatic').block);
  assert.match(body, /p_opened_at - p_delivered_at < interval '30 seconds', false\)\s+OR COALESCE\(p_user_agent ~\*/);
  const agentes = body.match(/p_user_agent ~\* '\(([^']+)\)'/);
  assert.ok(agentes, 'a lista de agentes de verificador tem de existir');
  const re = new RegExp(agentes[1], 'i');
  const win = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)';
  assert.ok(re.test(`${win} Chrome/42.0.2311.135 Safari/537.36 Edge/12.246 Mozilla/5.0`), 'verificador');
  // Os agentes que a lista antiga chamava de robo, e que sao pessoas.
  for (const pessoa of [
    'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)',
    'YahooMailProxy; https://help.yahoo.com/kb/yahoo-mail-proxy-SLN28749.html',
    `${win} Chrome/159.0.0.0 Safari/537.36`,
    `${win} Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0 OneOutlook/1.2026.1207.200`,
    'Outlook-iOS/2.0',
  ]) assert.ok(!re.test(pessoa), `agente de pessoa classificado como automatico: ${pessoa}`);
});

test('#3432: "so automatica" exige TODAS as aberturas, lidas do campo que a Resend manda', () => {
  const body = maskLineComments(latestFunctionCapture(ROOT, '_email_opens_only_automatic').block);
  assert.match(body, /SELECT bool_and\(public\._email_open_is_automatic\(\s+o\.payload->'data'->'open'->>'userAgent',/);
  assert.match(body, /WHERE o\.resend_id = p_resend_id AND o\.event_type = 'email\.opened'/);
});

test('#3432: uma abertura de pessoa, ou um clique, tira a marca de robo', () => {
  const body = capturaWebhookRPC();
  const ramo = body.slice(body.indexOf("WHEN 'email.opened' THEN"), body.indexOf("WHEN 'email.clicked' THEN"));
  assert.match(ramo, /v_only_automatic := COALESCE\(\s+public\._email_opens_only_automatic\(p_resend_id\),/);
  assert.match(ramo, /bot_suspected = CASE\s+WHEN clicked_at IS NOT NULL THEN false\s+WHEN v_only_automatic THEN \(open_count = 0 OR bot_suspected\)\s+ELSE false\s+END/);
});

test('#3432: o EF le o agente em data.open.userAgent', () => {
  const ef = maskJsComments(readFile('supabase/functions/resend-webhook/index.ts'));
  assert.match(ef, /eventType === 'email\.opened'\) \{\s+const ua = data\?\.open\?\.userAgent\s+if \(ua\) updateFields\.user_agent = String\(ua\)/);
});

test('#3432: o numero de "Abriram" e a taxa ao lado medem a mesma coisa', () => {
  const page = maskJsComments(readFile('src/pages/admin/campaigns.astro'));
  assert.match(page, /'ai18n-c-fopened', 'Abriram'\), count: f\.human_opened \|\| 0, rate: rates\.open_rate \?/);
});

test('#3432: "entregue" nos relatorios e a entrega confirmada, nao o aceite do envio', () => {
  const corpo = (f) => maskLineComments(latestFunctionCapture(ROOT, f).block);
  const analytics = corpo('get_campaign_analytics');
  assert.doesNotMatch(analytics, /\bdelivered\s*=\s*true|\bdelivered\s+IS\s+TRUE/i);
  assert.match(analytics, /'delivered', \(SELECT count\(\*\) FROM campaign_recipients WHERE send_id = p_send_id AND delivered_at IS NOT NULL\)/);
  assert.match(corpo('admin_get_campaign_stats'), /'delivered_count', \(SELECT COUNT\(\*\) FROM public\.campaign_recipients WHERE send_id = cs\.id AND delivered_at IS NOT NULL\)/);
  assert.match(corpo('process_email_webhook'), /delivered_count = \(SELECT count\(\*\) FROM campaign_recipients WHERE send_id = v_send_id AND delivered_at IS NOT NULL\)/);
});

test('#3432: `delivered` continua sendo a trava de reenvio, gravada no aceite', () => {
  // Trocar a trava por delivered_at faria a fila reenviar para quem devolveu ou ainda nao confirmou.
  const ef = maskJsComments(readFile('supabase/functions/send-campaign/index.ts'));
  assert.match(ef, /if \(res\.ok\) \{[\s\S]{0,400}?update\(\{\s+delivered: true,/);
  assert.match(ef, /if \(r\.unsubscribed \|\| r\.delivered\) continue/);
  const fila = maskLineComments(latestFunctionCapture(ROOT, 'process_pending_email_queue').block);
  assert.match(fila, /cr\.delivered = false AND cr\.unsubscribed = false/);
});

test('#3432: as telas por pessoa so dizem "Entregue" com a confirmacao', () => {
  const painel = maskJsComments(readFile('src/components/admin/members/MemberCommunicationsPanel.tsx'));
  assert.match(painel, /if \(r\.delivered_at\) return 'delivered';\s+if \(r\.delivered\) return 'sent';/);
  const selecao = maskJsComments(readFile('src/pages/admin/selection.astro'));
  assert.match(selecao, /c\.recipient_bounced_at \? 'Bounced' : c\.recipient_delivered_at \? 'Entregue' : \(c\.recipient_delivered \? 'Enviado'/);
});

test('get_campaign_analytics RPC exists and requires admin', () => {
  const mig = readFile('supabase/migrations/20260319100061_w_camp_analytics_resend_webhooks.sql');
  assert.ok(mig.includes('get_campaign_analytics'), 'Must create get_campaign_analytics RPC');
  assert.ok(mig.includes('auth.uid()'), 'Must check auth');
  assert.ok(mig.includes('RAISE EXCEPTION'), 'Must raise on unauthorized');
  assert.ok(mig.includes('is_superadmin'), 'Must check superadmin');
});

test('get_campaign_analytics returns funnel data', () => {
  const mig = readFile('supabase/migrations/20260319100061_w_camp_analytics_resend_webhooks.sql');
  const fields = ['funnel', 'rates', 'recipients', 'by_role', 'delivery_rate', 'open_rate', 'click_rate'];
  for (const f of fields) {
    assert.ok(mig.includes(`'${f}'`), `get_campaign_analytics must include ${f}`);
  }
});

test('get_campaign_analytics supports both specific and aggregate mode', () => {
  const mig = readFile('supabase/migrations/20260319100061_w_camp_analytics_resend_webhooks.sql');
  assert.ok(mig.includes('p_send_id uuid DEFAULT NULL'), 'Must accept optional send_id');
  assert.ok(mig.includes('recent_sends'), 'Aggregate mode must include recent_sends');
  assert.ok(mig.includes('total_sends'), 'Aggregate mode must include total_sends');
});

// ═══════════════════════════════════════════════
// Edge Functions
// ═══════════════════════════════════════════════

test('resend-webhook Edge Function exists', () => {
  readFile('supabase/functions/resend-webhook/index.ts');
});

test('resend-webhook processes valid event types', () => {
  const ef = readFile('supabase/functions/resend-webhook/index.ts');
  assert.ok(ef.includes('email.delivered'), 'Must handle email.delivered');
  assert.ok(ef.includes('email.opened'), 'Must handle email.opened');
  assert.ok(ef.includes('email.clicked'), 'Must handle email.clicked');
  assert.ok(ef.includes('email.bounced'), 'Must handle email.bounced');
  assert.ok(ef.includes('email.complained'), 'Must handle email.complained');
});

test('resend-webhook logs raw events', () => {
  const ef = readFile('supabase/functions/resend-webhook/index.ts');
  assert.ok(ef.includes('email_webhook_events'), 'Must log to email_webhook_events');
});

test('resend-webhook calls process_email_webhook RPC', () => {
  const ef = readFile('supabase/functions/resend-webhook/index.ts');
  assert.ok(ef.includes('process_email_webhook'), 'Must call process_email_webhook RPC');
});

test('resend-webhook accepts svix headers (Resend webhook signatures)', () => {
  const ef = readFile('supabase/functions/resend-webhook/index.ts');
  assert.ok(ef.includes('svix-id'), 'Must accept svix-id header');
  assert.ok(ef.includes('svix-timestamp'), 'Must accept svix-timestamp header');
  assert.ok(ef.includes('svix-signature'), 'Must accept svix-signature header');
});

test('send-campaign stores resend_id on success', () => {
  const ef = readFile('supabase/functions/send-campaign/index.ts');
  assert.ok(ef.includes('resend_id'), 'Must store resend_id');
  assert.ok(ef.includes('JSON.parse(rt)'), 'Must parse Resend response for ID');
});

// ═══════════════════════════════════════════════
// Frontend
// ═══════════════════════════════════════════════

test('/admin/campaigns has analytics modal', () => {
  const page = readFile('src/pages/admin/campaigns.astro');
  assert.ok(page.includes('analytics-modal'), 'Must have analytics modal');
  assert.ok(page.includes('analytics-funnel'), 'Must have funnel container');
  assert.ok(page.includes('analytics-by-role'), 'Must have by-role container');
  assert.ok(page.includes('analytics-recipients'), 'Must have recipients container');
});

test('/admin/campaigns calls get_campaign_analytics RPC', () => {
  const page = readFile('src/pages/admin/campaigns.astro');
  assert.ok(page.includes('get_campaign_analytics'), 'Must call get_campaign_analytics');
});

test('/admin/campaigns shows mini-stats in history rows', () => {
  const page = readFile('src/pages/admin/campaigns.astro');
  assert.ok(page.includes('miniStats'), 'Must show mini-stats in history');
});

// ═══════════════════════════════════════════════
// i18n
// ═══════════════════════════════════════════════

test('i18n keys exist for campaign analytics', () => {
  const keys = ['campaigns.analytics', 'campaigns.funnel', 'campaigns.delivered', 'campaigns.opened',
    'campaigns.clicked', 'campaigns.bounced', 'campaigns.byTier', 'campaigns.recipients'];
  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const content = readFile(`src/i18n/${lang}.ts`);
    for (const k of keys) {
      assert.ok(content.includes(k), `${lang} must have ${k}`);
    }
  }
});

// ═══════════════════════════════════════════════
// Governance
// ═══════════════════════════════════════════════

test('GC-071 governance entry exists', () => {
  const gc = readFile('docs/GOVERNANCE_CHANGELOG.md');
  assert.ok(gc.includes('GC-071'), 'Must have GC-071 entry');
  assert.ok(gc.includes('W-CAMP-ANALYTICS'), 'GC-071 must reference W-CAMP-ANALYTICS');
  assert.ok(gc.includes('Resend webhook'), 'GC-071 must mention Resend webhooks');
});
