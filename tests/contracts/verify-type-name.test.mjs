// /verify mostrava o código cru do tipo (`event_participation`) para quem conferia um certificado.
// A tela agora traduz o código pelo idioma e cai no próprio código quando falta a chave.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const page = readFileSync('src/pages/verify/[code].astro', 'utf8');
const LANGS = ['pt-BR', 'en-US', 'es-LATAM'];
// Os tipos que existem hoje em certificates.type e event_guest_certificates.type.
const TYPES = ['participation', 'volunteer_agreement', 'excellence', 'contribution', 'alumni_recognition', 'event_participation'];

test('A: a linha "Tipo" passa pelo typeName, não imprime data.type cru', () => {
  const typeRow = page.match(/row\(t\('verify\.type', lang\), ([^\n]+)\),/);
  assert.ok(typeRow, 'linha do tipo não encontrada');
  assert.match(typeRow[1], /^esc\(typeName\(data, lang\)\)$/);
});

test('B: chave ausente cai no código, nunca na chave nem em vazio', () => {
  const body = page.match(/function typeName\(data: any, lang: Lang\): string \{([\s\S]*?)\n  \}/);
  assert.ok(body, 'typeName não encontrada');
  assert.match(body[1], /const key = `verify\.typeName\.\$\{code\}`;/);
  assert.match(body[1], /return label && label !== key \? label : code;/);
});

test('C: os tipos existentes têm nome nos três idiomas', () => {
  for (const lang of LANGS) {
    const dict = readFileSync(`src/i18n/${lang}.ts`, 'utf8');
    for (const type of TYPES) {
      const m = dict.match(new RegExp(`'verify\\.typeName\\.${type}': '([^']+)'`));
      assert.ok(m && m[1].trim() && m[1] !== type, `${lang} sem nome para ${type}`);
    }
  }
});
