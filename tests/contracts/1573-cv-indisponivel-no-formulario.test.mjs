/**
 * #1573: no formulário de avaliação, uma candidatura sem texto de currículo extraído não pode mostrar o bloco vazio
 * calado. A extração (extract_cv_text_batch) só roda com o consentimento de análise por IA, de propósito; o
 * avaliador precisa saber por que o texto falta e que o PDF está no botão acima. Na vaga piloto o bloco de IA vem
 * vazio (get_evaluation_form, #2393), e a mensagem não pode revelar o consentimento: sem a chave, fica a neutra.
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

test('#1573: o estado sai do PDF e do consentimento, e só diz "sem consentimento" quando a chave veio', () => {
  assert.match(page, /const hasPdf = !!app\.resume_storage_path;/);
  assert.match(page, /const consentKnown = Object\.prototype\.hasOwnProperty\.call\(app, 'consent_ai_analysis_at'\);/);
  assert.match(page,
    /const cvState = !hasPdf \? 'none' : \(consentKnown && !app\.consent_ai_analysis_at \? 'no_consent' : 'unavailable'\);/,
    'sem PDF => none; chave presente e nula => no_consent; senão (inclusive piloto) => unavailable');
  assert.match(page,
    /const cvNote = cvState === 'none'\s+\? I\.fieldCvNone\s+: cvState === 'no_consent'\s+\? I\.fieldCvTextNoConsent\s+: I\.fieldCvTextUnavailable;/,
    'cada estado tem a sua mensagem');
});

test('#1573: as três mensagens existem nos três idiomas', () => {
  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const src = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8');
    for (const k of ['cvTextNoConsent', 'cvTextUnavailable', 'cvNone']) {
      assert.match(src, new RegExp(`'myEvals\\.field\\.${k}': '[^']{10,}'`), `${lang}: myEvals.field.${k}`);
    }
  }
  for (const k of ['CvTextNoConsent', 'CvTextUnavailable', 'CvNone']) {
    assert.match(page, new RegExp(`field${k}: t\\('myEvals\\.field\\.${k[0].toLowerCase()}${k.slice(1)}', lang\\)`));
  }
});
