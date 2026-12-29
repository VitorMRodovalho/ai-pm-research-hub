/**
 * #3468: a gestão libera um endereço bloqueado por devolução.
 *
 * O bloqueio (#2130) só saía com uma entrega posterior, e todo envio consulta o bloqueio antes de sair.
 *  A. a liberação vale como a entrega, e é um evento próprio: nunca 'email.delivered' fingido;
 *  B. só manage_platform libera, com motivo; reclamação de spam em vigor é recusada; tudo antes de gravar;
 *  C. a situação do endereço usa a MESMA regra do envio e o portão do histórico de comunicações;
 *  D. a tela só oferece a liberação quando o banco diz que pode, e falha de leitura não vira "sem bloqueio".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskJsComments, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const corpo = (n) => maskLineComments(latestFunctionCapture(ROOT, n).block).replace(/\s+/g, ' ');

test('A. liberação libera como a entrega, com evento próprio', () => {
  assert.ok(corpo('email_suppressed_among').includes(
    "FILTER (WHERE w.event_type IN ('email.delivered', 'email.suppression_released')) AS last_ok"));
  const f = corpo('admin_release_member_email');
  assert.match(f, /INSERT INTO public\.email_webhook_events \(resend_id, event_type, recipient_email, payload, processed\) SELECT 'manual:' \|\| gen_random_uuid\(\), 'email\.suppression_released',/);
  assert.doesNotMatch(f, /'email\.delivered'/);
});

test('B. portão, motivo e spam vêm antes da gravação', () => {
  const f = corpo('admin_release_member_email');
  const passos = [
    "IF v_caller IS NULL OR NOT public.can_by_member(v_caller, 'manage_platform') THEN RAISE EXCEPTION",
    'IF length(v_reason) NOT BETWEEN 5 AND 300 THEN RAISE EXCEPTION',
    "IF NOT (v_block->>'blocked')::boolean THEN RAISE EXCEPTION",
    "IF v_block->>'reason' = 'complained' THEN RAISE EXCEPTION",
    'INSERT INTO public.email_webhook_events',
    "INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, changes, metadata) VALUES (v_caller, 'member.email_released',",
  ].map((s) => f.indexOf(s));
  assert.ok(passos.every((p) => p >= 0), `passos presentes: ${passos}`);
  assert.deepEqual(passos, [...passos].sort((a, b) => a - b), 'na ordem');
});

test('C. a situação vem da regra do envio, e spam prevalece sobre os outros motivos', () => {
  const f = corpo('get_member_email_block');
  assert.ok(f.includes("IF v_caller IS NULL OR NOT (public.can_by_member(v_caller, 'manage_member') OR v_platform) THEN RAISE EXCEPTION"));
  assert.ok(f.includes("cardinality(public.email_suppressed_among(ARRAY[v_email], false)) = 0 THEN RETURN jsonb_build_object('blocked', false);"));
  assert.ok(f.includes("CASE WHEN v_spam THEN 'complained'"));
  assert.ok(f.includes("'can_release', v_platform AND NOT v_spam)"));
});

test('D. a tela', () => {
  const t = maskJsComments(readFileSync(resolve(ROOT, 'src/components/admin/members/MemberCommunicationsPanel.tsx'), 'utf8'));
  assert.match(t, /setBlock\(res\.error \|\| !res\.data \? 'error' : res\.data\)/);
  assert.match(t, /\{block === 'error' && \(\s*<p role="status"/);
  assert.match(t, /\{block\.can_release && \([\s\S]*?onClick=\{releaseEmail\}/);
  assert.match(t, /if \(err\) \{ setRelease\('error'\); return; \}\s*setBlock\(\{ blocked: false \}\);/);
  for (const l of ['pt-BR', 'en-US', 'es-LATAM']) {
    const d = readFileSync(resolve(ROOT, `src/i18n/${l}.ts`), 'utf8');
    for (const k of ['bounced', 'provider', 'complained']) assert.ok(d.includes(`'comp.memberDetail.comms.block.reason.${k}'`), `${l}: ${k}`);
  }
});
