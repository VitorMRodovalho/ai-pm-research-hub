/**
 * #1573: no formulário de avaliação, uma candidatura sem texto de currículo extraído não pode mostrar o bloco vazio
 * calado: o avaliador precisa saber que o texto falta e que o PDF está no botão acima. Desde 13/12/2026 (GP) a
 * extração não espera o consentimento de IA, então a mensagem não fala dele.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = process.cwd();
const page = readFileSync(resolve(ROOT, 'src/pages/minhas-avaliacoes.astro'), 'utf8');

test('#1573: sem texto, o formulário mostra o aviso do estado no lugar do vazio', () => {
  assert.match(page,
    /\$\{cvText\s+\? `<details class="mt-2" data-me-cv-state="text">[\s\S]*?<\/details>`\s+: `<p class="[^"]*" data-me-cv-state="\$\{cvState\}">\$\{esc\(cvNote\)\}<\/p>`\}/,
    'o ramo sem texto renderiza o aviso com o estado, não string vazia');
});

test('#1573: o estado sai só do PDF; a falta de texto não fala de consentimento (GP 13/12/2026)', () => {
  assert.match(page, /const hasPdf = !!app\.resume_storage_path;/);
  assert.match(page, /const cvState = !hasPdf \? 'none' : 'unavailable';/,
    'sem PDF => none; com PDF e sem texto => unavailable');
  assert.match(page, /const cvNote = cvState === 'none' \? I\.fieldCvNone : I\.fieldCvTextUnavailable;/,
    'cada estado tem a sua mensagem');
  assert.doesNotMatch(page, /no_consent|fieldCvTextNoConsent/,
    'a extração não espera mais o consentimento de IA: a mensagem que dizia isso não pode voltar');
});

test('#1573: as duas mensagens existem nos três idiomas, e a de consentimento saiu', () => {
  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const src = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8');
    for (const k of ['cvTextUnavailable', 'cvNone']) {
      assert.match(src, new RegExp(`'myEvals\\.field\\.${k}': '[^']{10,}'`), `${lang}: myEvals.field.${k}`);
    }
    assert.doesNotMatch(src, /'myEvals\.field\.cvTextNoConsent'/, `${lang}: chave de consentimento removida`);
  }
  for (const k of ['CvTextUnavailable', 'CvNone']) {
    assert.match(page, new RegExp(`field${k}: t\\('myEvals\\.field\\.${k[0].toLowerCase()}${k.slice(1)}', lang\\)`));
  }
});
