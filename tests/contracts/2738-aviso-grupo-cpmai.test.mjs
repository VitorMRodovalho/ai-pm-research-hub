/**
 * Contract #2738 / #3091: aviso do Grupo de Estudos PMI-CPMAI na home, perto da escada (#trail).
 *
 * HISTÓRIA
 *   #2738 (GP, 19/10/2026): aviso "Em breve", só texto, saiu do ar em 06/11/2026. O grupo é pago, com preço
 *   diferenciado para filiados ao PMI (correção de 20/10), e o aviso nunca levou a entrar no Núcleo.
 *   #2553 (GP, 22/10/2026): o site nunca anuncia inscrição antes de a coordenação do grupo abri-la.
 *   #3091 (GP, 01/12/2026, opção A): com a inscrição aberta no Sympla, o aviso volta como "Inscrições abertas",
 *   leva à página /grupo-de-estudos-cpmai e some no início da 1ª turma (20/02/2027, meia-noite de Brasília).
 *
 * O QUE ESTE GUARD AFIRMA
 *   A. A regra de saída, nos dois lados do limite, e a regra de abertura: sem endereço do Sympla o aviso não
 *      aparece, em data nenhuma. É assim que a decisão de 22/10 continua valendo: dizer "inscrições abertas" só
 *      é possível com a chave de abertura preenchida.
 *   B. O componente só renderiza quando a regra deixa, a escada o renderiza, e o único botão leva à página do
 *      grupo na língua da página; não há link para entrar no Núcleo.
 *   C. O texto é o aprovado, palavra por palavra, nas três línguas; sem preço, sem PDU.
 *   D. A data de saída aparece uma vez só no código.
 *   E. O anúncio antigo do CPMAI não promete mais "anúncio em breve" do grupo.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { maskJsComments } from '../helpers/guard-pin-staleness.mjs';
import { isCpmaiStudyGroupNoticeVisible, CPMAI_STUDY_GROUP_NOTICE_UNTIL } from '../../src/lib/cpmaiStudyGroupNotice.ts';
import { SYMPLA_URL } from '../../src/lib/cpmaiStudyGroupPage.ts';

const ROOT = process.cwd();
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const maskAstro = (src) => maskJsComments(src).replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));

test('A: o aviso aparece até o fim de 19/02/2027 em Brasília, e só com a inscrição aberta', () => {
  const url = 'https://www.sympla.com.br/evento-exemplo';
  const visible = (iso, u = url) => isCpmaiStudyGroupNoticeVisible(new Date(iso), u);
  assert.equal(visible('2026-12-01T12:00:00-03:00'), true, 'hoje');
  assert.equal(visible('2027-02-19T23:59:59-03:00'), true, 'último segundo antes da turma, em Brasília');
  assert.equal(visible('2027-02-20T02:59:59Z'), true, 'o mesmo instante, em UTC');
  assert.equal(visible('2027-02-20T00:00:00-03:00'), false, 'meia-noite de 20/02 em Brasília');
  assert.equal(visible('2027-02-20T03:00:00Z'), false, 'o mesmo instante, em UTC');
  assert.equal(visible('2027-06-01T00:00:00-03:00'), false, 'depois');
  assert.equal(CPMAI_STUDY_GROUP_NOTICE_UNTIL.toISOString(), '2027-02-20T03:00:00.000Z');
  // A chave de abertura: sem Sympla, nada, nem dentro da janela.
  assert.equal(visible('2026-12-01T12:00:00-03:00', null), false, 'sem endereço do Sympla o aviso não aparece');
  // O padrão do segundo argumento é a chave da página, e hoje ela está preenchida.
  assert.equal(isCpmaiStudyGroupNoticeVisible(new Date('2026-12-01T12:00:00-03:00')), SYMPLA_URL !== null);
  const lib = maskJsComments(read('src/lib/cpmaiStudyGroupNotice.ts'));
  assert.match(lib, /enrollmentUrl: string \| null = SYMPLA_URL,/);
  assert.match(lib, /return enrollmentUrl !== null && now\.getTime\(\) < CPMAI_STUDY_GROUP_NOTICE_UNTIL\.getTime\(\);/);
});

test('B: o componente só renderiza quando a regra deixa, e a escada o renderiza', () => {
  const src = maskAstro(read('src/components/sections/CpmaiStudyGroupNotice.astro'));
  assert.match(src, /import \{ isCpmaiStudyGroupNoticeVisible \} from '\.\.\/\.\.\/lib\/cpmaiStudyGroupNotice';/);
  assert.match(src, /const visible = isCpmaiStudyGroupNoticeVisible\(new Date\(\)\);/);
  const body = src.split(/^---$/m)[2] || '';
  assert.match(body, /^\s*\{visible && \(\s*<aside id="cpmai-study-group-notice"[\s\S]*<\/aside>\s*\)\}\s*$/, 'todo o markup fica dentro de {visible && (...)}');
  assert.match(body, /<a href=\{`\$\{langPrefix\}\/grupo-de-estudos-cpmai`\}[^>]*>\s*\{t\('cpmaiStudyGroup\.cta', lang\)\} →\s*<\/a>/);
  assert.doesNotMatch(body, /href="#join"|cpmaiStudyGroup\.join/, 'o aviso não leva a entrar no Núcleo (correção de 20/10)');
  assert.equal((body.match(/<a\b/g) || []).length, 1, 'um link só: o botão da página do grupo');
  const ladder = maskAstro(read('src/components/sections/LadderSection.astro'));
  assert.match(ladder, /import CpmaiStudyGroupNotice from '\.\/CpmaiStudyGroupNotice\.astro';/);
  assert.match(ladder, /<section class="[^"]*" id="trail">[\s\S]*?<CpmaiStudyGroupNotice lang=\{lang\} \/>/);
});

test('C: o texto é o aprovado nas três línguas, sem preço nem PDU, e o link de entrada não existe', () => {
  const approved = {
    'pt-BR': {
      badge: 'Inscrições abertas',
      title: 'Grupo de Estudos PMI-CPMAI',
      body: 'Estudo crítico e aplicado da metodologia CPMAI, à luz dos padrões do PMI e de casos reais. Não é curso preparatório para a prova. São 8 encontros semanais ao vivo pelo Zoom, com início previsto em 20 de fevereiro de 2027. O grupo é pago, com valor diferenciado para filiados ao PMI.',
      cta: 'Conheça o grupo e inscreva-se',
    },
    'en-US': {
      badge: 'Enrollment open',
      body: 'A critical, applied study of the CPMAI methodology, in light of PMI standards and real cases. It is not an exam prep course. Eight weekly live sessions on Zoom, expected to start on February 20, 2027. The group is paid, with a special price for PMI members.',
      cta: 'See the group and enroll',
    },
    'es-LATAM': {
      badge: 'Inscripciones abiertas',
      body: 'Estudio crítico y aplicado de la metodología CPMAI, a la luz de los estándares del PMI y de casos reales. No es un curso preparatorio para el examen. Son 8 encuentros semanales en vivo por Zoom, con inicio previsto el 20 de febrero de 2027. El grupo es de pago, con un valor diferenciado para miembros del PMI.',
      cta: 'Conoce el grupo e inscríbete',
    },
  };
  for (const [dict, keys] of Object.entries(approved)) {
    const src = read(`src/i18n/${dict}.ts`);
    for (const [k, v] of Object.entries(keys)) {
      assert.ok(src.includes(`  'cpmaiStudyGroup.${k}': '${v}',\n`), `${dict} cpmaiStudyGroup.${k}`);
    }
    for (const k of ['badge', 'title', 'body', 'cta']) assert.match(src, new RegExp(`'cpmaiStudyGroup\\.${k}': '[^']+',`), `${dict} ${k}`);
    const notice = [...src.matchAll(/'cpmaiStudyGroup\.\w+': '([^']+)',/g)].map((m) => m[1]).join(' ');
    // Preço e lote ficam no Sympla; o site nunca promete PDU.
    assert.doesNotMatch(notice, /R\$|US\$|\bPDUs?\b|\d+[.,]\d{2}\b/i, `${dict}: preço ou PDU no aviso`);
    assert.doesNotMatch(notice, /—/, `${dict}: travessão longo`);
    assert.doesNotMatch(src, /'cpmaiStudyGroup\.join'/, `${dict}: a chave do link de entrada saiu`);
  }
});

test('E: o anúncio antigo do CPMAI não promete mais "anúncio em breve" do grupo', () => {
  // Pedido do GP (19/10/2026): com o aviso próprio do grupo, a frase do anúncio antigo ficou repetida.
  const gone = {
    'pt-BR': /em formação\s*—\s*anúncio em breve/i,
    'en-US': /study group forming\s*—\s*announcement coming soon/i,
    'es-LATAM': /en formación\s*—\s*anuncio próximamente/i,
  };
  for (const [dict, re] of Object.entries(gone)) {
    const src = read(`src/i18n/${dict}.ts`);
    assert.doesNotMatch(src, re, dict);
    assert.match(src, /'cpmai\.announce\.body': '[^']+\.',/, `${dict}: o resto do anúncio continua`);
  }
  assert.match(maskAstro(read('src/components/sections/LadderSection.astro')), /\{t\('cpmai\.announce\.body', lang\)\}/);
});

test('D: entre os arquivos do aviso, só o módulo da regra tem data', () => {
  const related = [];
  const dated = [];
  const walk = (dir) => {
    for (const name of readdirSync(join(ROOT, dir))) {
      const rel = `${dir}/${name}`;
      if (statSync(join(ROOT, rel)).isDirectory()) { walk(rel); continue; }
      if (!/\.(ts|tsx|astro|mjs|js)$/.test(name) || rel.startsWith('src/i18n/')) continue;
      const src = maskAstro(read(rel));
      if (!/cpmaiStudyGroup/i.test(src)) continue;
      related.push(rel);
      if (/\b20\d\d-\d\d-\d\d|new Date\(\s*\d/.test(src)) dated.push(rel);
    }
  };
  walk('src');
  assert.ok(related.includes('src/components/sections/CpmaiStudyGroupNotice.astro'), 'a varredura acha o componente');
  assert.deepEqual(dated, ['src/lib/cpmaiStudyGroupNotice.ts']);
});
