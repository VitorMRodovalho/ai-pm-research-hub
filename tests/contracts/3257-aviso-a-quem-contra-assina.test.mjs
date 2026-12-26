// #3257: quem contra-assina recebe um aviso por lote e até dois lembretes, só enquanto há certificado pendente.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';

const DIR = 'supabase/migrations';
const FILES = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort().reverse();
function corpo(fn) {
  for (const f of FILES) {
    const s = readFileSync(`${DIR}/${f}`, 'utf8');
    const i = s.indexOf(`CREATE OR REPLACE FUNCTION public.${fn}(`);
    if (i >= 0) return { f, c: s.slice(i).split('$function$')[1].replace(/--[^\n]*/g, '').replace(/\s+/g, ' ') };
  }
  assert.fail(`sem captura de ${fn}`);
}
const { f, c } = corpo('_certificate_countersign_notice_cron');

test('A: a fila é a da tela, e lote vazio ou ainda sendo emitido não avisa', () => {
  assert.match(c, /WHERE c\.counter_signed_by IS NULL AND COALESCE\(c\.status, 'issued'\) = 'issued' AND c\.type <> 'volunteer_agreement'; IF v_total = 0 OR v_ultimo > now\(\) - interval '15 minutes' THEN RETURN/);
});

test('B: um aviso por lote, dois lembretes a cada 3 dias, só a quem pode assinar', () => {
  assert.match(c, /AND n\.type = 'certificate_countersign_pending' AND n\.created_at >= v_ultimo \) av WHERE m\.is_active IS TRUE AND public\.can_by_member\(m\.id, 'manage_member'\) AND \(av\.n = 0 OR \(av\.n < 3 AND av\.ultimo <= now\(\) - interval '3 days'\)\);/);
});

test('C: o link abre a aba dos certificados, e o modo vem do catálogo', () => {
  assert.match(c, /'\/admin\/certificates\?aba=certificados', 'certificate', false, public\._delivery_mode_for\('certificate_countersign_pending'\)/);
  assert.match(readFileSync('src/pages/admin/certificates.astro', 'utf8'), /data-cert-tab="certificados"/);
  assert.match(corpo('_delivery_mode_for').c, /WHEN 'certificate_countersign_pending' THEN 'transactional_immediate'/);
  const cat = JSON.parse(readFileSync('docs/adr/ADR-0022-notification-types-catalog.json', 'utf8'));
  assert.equal(cat.types.certificate_countersign_pending?.delivery_mode, 'transactional_immediate');
});

test('D: agendado, e fechado para a API', () => {
  const s = readFileSync(`${DIR}/${f}`, 'utf8');
  assert.match(s, /SELECT cron\.schedule\('certificate-countersign-notice', '20 11-22 \* \* \*', 'SELECT public\._certificate_countersign_notice_cron\(\)'\);/);
  assert.match(s, /REVOKE ALL ON FUNCTION public\._certificate_countersign_notice_cron\(\) FROM PUBLIC, anon, authenticated;/);
});

const U = process.env.SUPABASE_URL, K = process.env.SUPABASE_SERVICE_ROLE_KEY;
test('viva: ninguém recebe mais de 3 avisos desde o último certificado pendente', { skip: !(U && K) && 'sem credencial do banco' }, async () => {
  const sb = createClient(U, K, { auth: { persistSession: false } });
  const modo = await sb.rpc('_delivery_mode_for', { p_type: 'certificate_countersign_pending' });
  assert.equal(modo.data, 'transactional_immediate', 'controle: o tipo está no catálogo vivo');
  const pend = await sb.from('certificates').select('issued_at').is('counter_signed_by', null).eq('status', 'issued')
    .neq('type', 'volunteer_agreement').order('issued_at', { ascending: false }).limit(1);
  assert.equal(pend.error, null);
  if (!pend.data.length) return;
  const { data, error } = await sb.from('notifications').select('recipient_id').eq('type', 'certificate_countersign_pending')
    .gte('created_at', pend.data[0].issued_at).limit(100);
  assert.equal(error, null);
  const n = {};
  for (const r of data) n[r.recipient_id] = (n[r.recipient_id] ?? 0) + 1;
  assert.ok(Object.values(n).every((x) => x <= 3), JSON.stringify(Object.values(n)));
});
