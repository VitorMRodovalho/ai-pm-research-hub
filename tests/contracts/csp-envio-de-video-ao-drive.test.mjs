// O portal do candidato envia o video direto do navegador para a sessao resumable do Drive
// (https://www.googleapis.com/upload/drive/v3/...). Sem esse host no connect-src da CSP, o navegador
// recusa o fetch ("Failed to fetch") e nenhum video chega: medido em 15/12/2026, com o init do envio
// respondendo 200 e o finalize nunca chamado. A CSP vive em dois lugares (middleware e public/_headers),
// e os dois precisam liberar o host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ler = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

function connectSrc(texto, fonte) {
  // Ancora em 'self': o comentario de securityHeaders.ts cita "(connect-src)" antes da diretiva.
  const m = texto.match(/connect-src ('self'[^;]*);/);
  assert.ok(m, `${fonte}: sem connect-src`);
  return m[1].trim().split(/\s+/);
}

const EF = ler('supabase/functions/pmi-video-init-upload/index.ts');
const PORTAL = ler('src/components/pmi-onboarding/PMIOnboardingPortal.tsx');

test('o envio de video vai do navegador para www.googleapis.com', () => {
  assert.match(EF, /fetch\(\s*"https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\?uploadType=resumable/);
  assert.match(PORTAL, /await fetch\(init\.upload_url, \{\s*method: 'PUT'/);
});

for (const [fonte, texto] of [
  ['src/lib/securityHeaders.ts', ler('src/lib/securityHeaders.ts')],
  ['public/_headers', ler('public/_headers')],
]) {
  test(`${fonte}: connect-src libera https://www.googleapis.com`, () => {
    assert.ok(connectSrc(texto, fonte).some((h) => h === 'https://www.googleapis.com'), `${fonte}: connect-src sem googleapis`);
  });
}
