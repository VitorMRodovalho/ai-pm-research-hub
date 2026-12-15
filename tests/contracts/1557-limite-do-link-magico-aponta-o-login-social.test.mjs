// #1557: quando o envio do link magico bate no limite, a tela nao mostra o erro cru
// ("email rate limit exceeded"): aponta o login social, que nao depende de e-mail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const modal = readFileSync(join(ROOT, 'src/components/ui/AuthModal.astro'), 'utf8');

test('#1557 o erro de limite do link magico vira a mensagem que aponta o login social', () => {
  // o bloco que decide: o resultado de signInWithOtp com erro escolhe rateLimited quando ha limite
  const m = modal.match(/signInWithOtp\([\s\S]*?if \(res\.error\) \{([\s\S]*?)\n    \}/);
  assert.ok(m, 'o tratamento de res.error do signInWithOtp nao foi encontrado');
  const body = m[1];
  const det = body.match(/var limited = ([^;]+);/);
  assert.ok(det, 'falta a deteccao do limite');
  assert.match(det[1], /e\.status === 429/, 'a deteccao precisa aceitar o HTTP 429');
  assert.match(det[1], /rate\.\?limit\/i\.test\(/, 'a deteccao precisa aceitar o codigo/mensagem de rate limit');
  assert.match(
    body,
    /msg\.textContent = limited \? ui\.rateLimited : ui\.errorPrefix \+ e\.message;/,
    'com limite, a tela mostra ui.rateLimited; sem limite, o erro original',
  );
  assert.match(modal, /rateLimited: t\('authModal\.rateLimited', lang\)/, 'ui.rateLimited vem do i18n');
});

test('#1557 a mensagem de limite existe nos 3 idiomas e cita o login social', () => {
  for (const [f, words] of [
    ['pt-BR.ts', ['Google', 'Microsoft', 'LinkedIn']],
    ['en-US.ts', ['Google', 'Microsoft', 'LinkedIn']],
    ['es-LATAM.ts', ['Google', 'Microsoft', 'LinkedIn']],
  ]) {
    const src = readFileSync(join(ROOT, 'src/i18n', f), 'utf8');
    const v = src.match(/'authModal\.rateLimited': '([^']+)'/);
    assert.ok(v, `${f}: falta authModal.rateLimited`);
    for (const w of words) assert.ok(v[1].includes(w), `${f}: a mensagem precisa citar ${w}`);
  }
});
