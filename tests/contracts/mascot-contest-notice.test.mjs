/**
 * Contract: aviso do concurso da nova mascote do Núcleo na home (pt-BR, /en e /es), logo depois do hero.
 *
 * HISTÓRIA
 *   O GP pediu em 04/12/2026 um aviso na home durante a campanha. O AnnouncementBanner do banco não chega ao
 *   visitante anônimo (política restritiva de RLS), então o aviso é código estático, sem leitura do banco. O
 *   endereço do formulário foi lido do QR code mostrado na Reunião Geral de 03/12/2026. As inscrições vão até
 *   15/01/2027, inclusive, em Brasília, e o aviso some sozinho à meia-noite de 16/01/2027.
 *
 * O QUE ESTE GUARD AFIRMA
 *   A. A regra de saída, nos dois lados do limite, e a constante do formulário.
 *   B. O componente só renderiza quando a regra deixa, e o único botão abre o formulário em outra aba.
 *   C. As três homes renderizam o aviso logo depois do hero.
 *   D. As quatro chaves existem nas três línguas, com o texto aprovado em pt-BR, sem travessão longo.
 *   E. Entre os arquivos do aviso, só o módulo da regra tem data.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { maskJsComments } from '../helpers/guard-pin-staleness.mjs';
import {
  isMascotContestNoticeVisible,
  MASCOT_CONTEST_NOTICE_UNTIL,
  MASCOT_CONTEST_URL,
} from '../../src/lib/mascotContestNotice.ts';

const ROOT = process.cwd();
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const maskAstro = (src) => maskJsComments(src).replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
const FORM_URL = 'https://docs.google.com/forms/d/e/1FAIpQLSdlvpVi6JlBUmVh-hS_5YJ1JrL3ppqRtBXAbcMbBQexn8dFxQ/viewform';

test('A: o aviso aparece até o fim de 15/01/2027 em Brasília, e o botão leva ao formulário', () => {
  const visible = (iso) => isMascotContestNoticeVisible(new Date(iso));
  assert.equal(visible('2026-12-04T12:00:00-03:00'), true, 'hoje');
  assert.equal(visible('2027-01-15T23:59:59-03:00'), true, 'último segundo do prazo, em Brasília');
  assert.equal(visible('2027-01-16T02:59:59Z'), true, 'o mesmo instante, em UTC');
  assert.equal(visible('2027-01-16T00:00:00-03:00'), false, 'meia-noite de 16/01 em Brasília');
  assert.equal(visible('2027-01-16T03:00:00Z'), false, 'o mesmo instante, em UTC');
  assert.equal(visible('2027-03-01T00:00:00-03:00'), false, 'depois');
  assert.equal(MASCOT_CONTEST_NOTICE_UNTIL.toISOString(), '2027-01-16T03:00:00.000Z');
  assert.equal(MASCOT_CONTEST_URL, FORM_URL);
  const lib = maskJsComments(read('src/lib/mascotContestNotice.ts'));
  assert.match(lib, /return now\.getTime\(\) < MASCOT_CONTEST_NOTICE_UNTIL\.getTime\(\);/);
});

test('B: o componente só renderiza quando a regra deixa, e o botão abre o formulário em outra aba', () => {
  const src = maskAstro(read('src/components/sections/MascotContestNotice.astro'));
  assert.match(src, /import \{ isMascotContestNoticeVisible, MASCOT_CONTEST_URL \} from '\.\.\/\.\.\/lib\/mascotContestNotice';/);
  assert.match(src, /const visible = isMascotContestNoticeVisible\(new Date\(\)\);/);
  const body = src.split(/^---$/m)[2] || '';
  assert.match(body, /^\s*\{visible && \(\s*<div[^>]*>\s*<aside id="mascot-contest-notice"[\s\S]*<\/aside>\s*<\/div>\s*\)\}\s*$/,
    'todo o markup fica dentro de {visible && (...)}');
  assert.match(body,
    /<a href=\{MASCOT_CONTEST_URL\} target="_blank" rel="noopener noreferrer"[^>]*>\s*\{t\('mascotContest\.cta', lang\)\} →\s*<\/a>/);
  assert.equal((body.match(/<a\b/g) || []).length, 1, 'um link só: o botão do formulário');
  for (const k of ['badge', 'title', 'body']) assert.match(body, new RegExp(`\\{t\\('mascotContest\\.${k}', lang\\)\\}`), k);
});

test('C: as três homes renderizam o aviso logo depois do hero', () => {
  const pages = { 'src/pages/index.astro': '../', 'src/pages/en/index.astro': '../../', 'src/pages/es/index.astro': '../../' };
  for (const [page, pre] of Object.entries(pages)) {
    const src = maskAstro(read(page));
    const [, front = '', tpl = ''] = src.split(/^---$/m);
    assert.ok(front.includes(`import MascotContestNotice from '${pre}components/sections/MascotContestNotice.astro';`), `${page}: import`);
    assert.match(tpl, /<HomepageHero lang=\{lang\} stats=\{homeStats\} \/>\s*<MascotContestNotice lang=\{lang\} \/>/, `${page}: depois do hero`);
  }
});

test('D: as quatro chaves existem nas três línguas, com o texto aprovado em pt-BR', () => {
  const approvedPt = {
    badge: 'Concurso aberto',
    title: 'Concurso da nova mascote do Núcleo',
    body: 'Crie a proposta da nova mascote do Núcleo IA & GP. O concurso é aberto a membros e a não membros, com inscrições até 15 de janeiro de 2027. Pode usar IA, desde que declare a ferramenta. Os finalistas vão à votação dos membros.',
    cta: 'Enviar proposta',
  };
  for (const dict of ['pt-BR', 'en-US', 'es-LATAM']) {
    const src = read(`src/i18n/${dict}.ts`);
    for (const k of ['badge', 'title', 'body', 'cta']) {
      const m = src.match(new RegExp(`^  'mascotContest\\.${k}': '((?:[^'\\\\]|\\\\.)+)',$`, 'm'));
      assert.ok(m, `${dict}: mascotContest.${k} ausente`);
      assert.doesNotMatch(m[1], /—/, `${dict} ${k}: travessão longo`);
      if (dict === 'pt-BR') assert.equal(m[1], approvedPt[k], `pt-BR ${k}`);
    }
  }
});

test('E: entre os arquivos do aviso, só o módulo da regra tem data', () => {
  const related = [];
  const dated = [];
  const walk = (dir) => {
    for (const name of readdirSync(join(ROOT, dir))) {
      const rel = `${dir}/${name}`;
      if (statSync(join(ROOT, rel)).isDirectory()) { walk(rel); continue; }
      if (!/\.(ts|tsx|astro|mjs|js)$/.test(name) || rel.startsWith('src/i18n/')) continue;
      const src = maskAstro(read(rel));
      if (!/mascotContest/i.test(src)) continue;
      related.push(rel);
      if (/\b20\d\d-\d\d-\d\d|new Date\(\s*\d/.test(src)) dated.push(rel);
    }
  };
  walk('src');
  assert.ok(related.includes('src/components/sections/MascotContestNotice.astro'), 'a varredura acha o componente');
  assert.deepEqual(dated, ['src/lib/mascotContestNotice.ts']);
});
