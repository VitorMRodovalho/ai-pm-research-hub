// #3308: o painel de saúde da seleção conta só o que a gestão pode agir.
//
// stale_tokens_48h contava token vencido, token substituído pela reemissão e link de quem já é membro ativo; o
// welcome_backlog contava aprovada que já entrou como membro. Cada asserção amarra o recorte ao SELECT que alimenta
// a variável certa, dentro da captura vigente de get_selection_health.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cap = latestFunctionCapture(ROOT, 'get_selection_health');
const body = maskLineComments(cap.block).replace(/\s+/g, ' ');

// O SELECT que alimenta cada variável, até o ponto e vírgula que o encerra.
function selectInto(v) {
  const m = body.match(new RegExp(`SELECT count\\(\\*\\) INTO ${v} (.*?);`));
  assert.ok(m, `SELECT count(*) INTO ${v} não encontrado na captura vigente`);
  return m[1];
}

test('#3308 A: stale_tokens conta só link vivo, nunca aberto, emitido há mais de 48h', () => {
  const s = selectInto('v_stale_tokens');
  assert.match(s, /COALESCE\(t\.access_count, 0\) = 0/);
  assert.match(s, /t\.issued_at < now\(\) - interval '48 hours'/);
  assert.match(s, /t\.expires_at > now\(\)/, 'sem o filtro de link vivo, token vencido ou substituído volta a contar');
});

test('#3308 B: stale_tokens ignora candidatura encerrada e quem já é membro ativo', () => {
  const s = selectInto('v_stale_tokens');
  assert.match(s, /a\.status NOT IN \('rejected', 'withdrawn', 'cancelled'\)/);
  assert.match(s, /NOT EXISTS \(SELECT 1 FROM public\.members m WHERE lower\(m\.email\) = lower\(a\.email\) AND m\.is_active\)/);
});

test('#3308 C: welcome_backlog ignora quem já é membro ativo', () => {
  const s = selectInto('v_welcome_backlog');
  assert.match(s, /a\.status IN \('approved','converted'\)/);
  assert.match(s, /NOT EXISTS \(SELECT 1 FROM public\.members m WHERE lower\(m\.email\) = lower\(a\.email\) AND m\.is_active\)/);
});

test('#3308 D: welcome_backlog conta só quem está sem link vivo (quem precisa de reemissão)', () => {
  const s = selectInto('v_welcome_backlog');
  assert.match(s, /NOT EXISTS \( SELECT 1 FROM public\.onboarding_tokens t WHERE t\.source_id = a\.id AND t\.source_type = 'pmi_application' AND t\.expires_at > now\(\) \)/);
});

test('#3308 E: o limiar do sinal continua o mesmo (o vermelho segue quando os links parados são reais)', () => {
  assert.match(body, /WHEN v_critical_cron_down OR v_stale_tokens >= 5 THEN 'red'/);
  assert.match(body, /WHEN v_stale_tokens > 0 OR v_welcome_backlog > 0 OR v_unjustified_active > 0 THEN 'yellow'/);
});
