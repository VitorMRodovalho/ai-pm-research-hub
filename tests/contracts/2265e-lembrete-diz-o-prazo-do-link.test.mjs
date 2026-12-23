/**
 * Contract: #2265 — o lembrete de consentimento diz o prazo do link que ele leva.
 * O e-mail dizia 7 dias (parâmetro do cron) com link de até 45, e o link criado por ele nascia com 7.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const F = maskLineComments(latestFunctionCapture(process.cwd(), '_dispatch_consent_nudge_core').block).replace(/\s+/g, ' ');

test('#2265 o prazo de um link novo é o do processo, nunca menor', () => {
  assert.match(F, /v_prazo int := greatest\(p_ttl_days, extract\(day FROM public\._prazo_do_resultado_do_piloto\(\)\)::int\);/);
  assert.match(F, /v_path := 'reissue_expired_token'; v_dias := v_prazo;/);
  assert.match(F, /now\(\), now\(\) \+ make_interval\(days => v_dias\), p_actor_id/);
});

test('#2265 só reaproveita link com pelo menos 7 dias, e diz o que resta dele', () => {
  assert.match(F, /AND t\.expires_at > now\(\) \+ interval '7 days' AND t\.consumed_at IS NULL ORDER BY t\.expires_at DESC LIMIT 1;/);
  assert.match(F, /v_path := 'reuse_valid_token'; v_dias := floor\(extract\(epoch FROM v_existing_token\.expires_at - now\(\)\) \/ 86400\)::int;/);
});

test('#2265 o e-mail e a auditoria levam o prazo do link, não o parâmetro', () => {
  assert.match(F, /'onboarding_url', v_onboarding_url, 'expires_in_days', v_dias \)/);
  assert.match(F, /'path', v_path, 'expires_in_days', v_dias, 'email', v_app\.email/);
  assert.equal(F.split('p_ttl_days').length - 1, 2, 'p_ttl_days só aparece na assinatura e no cálculo do prazo');
});
