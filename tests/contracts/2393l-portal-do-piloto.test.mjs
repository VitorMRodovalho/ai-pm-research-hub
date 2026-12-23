/**
 * Contract: #2393, fatia A2 (ADR-0134) — o portal da candidatura de vaga piloto da linha fala da vaga, não do ciclo.
 *
 *   C1 (D27): a vaga fica no ciclo 4, então o portal do piloto mostra o período da vaga no lugar do ciclo;
 *   C2, X1: o piloto vê a própria jornada (quem avalia, a data do convite do vídeo, o resultado), e não o texto do
 *       comitê do fluxo geral;
 *   C6: depois do consentimento, a pessoa vê que a escolha ficou registrada e o que vem a seguir;
 *   C10, C12: status com rótulo e validade do link com data;
 *   ux 6: as saídas "ajuda ou adaptação" e "desistir";
 *   #3014 (emenda de 06/11/2026 à ADR-0134 §4): quem avalia, com o texto aprovado nas 3 línguas.
 * Tudo depende de 'opening' no payload (M1); sem ele, o portal fica como era.
 * Camada S (estática): cada asserção casa a condição com o resultado no trecho que decide.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const SRC = maskJsComments(readFileSync(resolve(ROOT, 'src/components/pmi-onboarding/PMIOnboardingPortal.tsx'), 'utf8')).replace(/\s+/g, ' ');
const CHAVES = ['introPilot', 'periodLabel', 'periodValue', 'expiresOn', 'journeyTitle', 'journeyReceived', 'journeyNow', 'journeyVideo',
  'journeyFit', 'journeyFitNoVideo', 'journeyResult', 'journeyResultNoDate', 'journeyWho', 'journeyWhoNoVideo', 'consentDone', 'consentDonePilot',
  'consentDonePilotNoVideo', 'helpLine', 'withdrawLine',
  'withdrawSubject', 'helpSubject'];

test('#2393l: a trilha vem da vaga no payload, e sem ela o portal fica como era', () => {
  assert.match(SRC, /opening\?: \{ opportunity_id: string; title: string \| null; start_date: string \| null; end_date: string \| null; evaluation_track: [^;]*; video_invite_by: string \| null; result_by\?: string \| null; \} \| null;/,
    'o tipo da vaga no payload mudou');
  assert.match(SRC, /const opening = payload\.opening \?\? null; const isLinePilot = opening\?\.evaluation_track === 'line_pilot';/,
    'a trilha deixou de vir da vaga');
});

test('#2393l C1: no piloto, a abertura e o selo falam do período da vaga, não do ciclo', () => {
  // Renovacao (item interno 66): a abertura da vaga com periodo vale para toda candidatura com vaga datada (o piloto
  // inclusive, pois toda vaga do piloto tem periodo), e a candidatura aprovada tem texto proprio, sem "em avaliacao".
  assert.match(SRC, /const isLinePilot = opening\?\.evaluation_track === 'line_pilot'; .*?const hasOpeningPeriod = Boolean\(opening\?\.start_date && opening\?\.end_date\);/);
  assert.match(SRC,
    /\{\(isApprovedApp \? \(hasOpeningPeriod \? T\('pmi\.onboarding\.introApprovedOpening'\) : T\('pmi\.onboarding\.introApproved'\)\) : \(hasOpeningPeriod \? T\('pmi\.onboarding\.introPilot'\) : T\('pmi\.onboarding\.intro'\)\)\) \.replace\('\{opening\}', openingName\) \.replace\('\{start\}', fmtData\(opening\?\.start_date\)\) \.replace\('\{end\}', fmtData\(opening\?\.end_date\)\) \.replace\('\{role\}', roleLabel\) \.replace\('\{cycle\}', cycle\.title\)\}/,
    'a abertura do piloto voltou a falar do ciclo');
  assert.match(SRC,
    /\{hasOpeningPeriod \? \( <span [^>]*> \{T\('pmi\.onboarding\.periodLabel'\)\}: <strong>\{T\('pmi\.onboarding\.periodValue'\)\.replace\('\{start\}', fmtData\(opening\?\.start_date\)\)\.replace\('\{end\}', fmtData\(opening\?\.end_date\)\)\}<\/strong> <\/span> \) : \( <span [^>]*> \{T\('pmi\.onboarding\.cycleCode'\)\}: <strong>\{cycle\.cycle_code\}<\/strong> <\/span> \)\}/,
    'o selo do piloto voltou a mostrar o ciclo');
});

test('#2393l C2 e X1: o piloto vê a jornada, e o texto do comitê fica para as outras candidaturas', () => {
  const ini = SRC.indexOf('{isLinePilot && ( <section data-testid="pilot-journey"');
  assert.ok(ini >= 0, 'a jornada do piloto sumiu ou deixou de depender da trilha');
  const jornada = SRC.slice(ini, SRC.indexOf('</section>', ini));
  for (const k of ['journeyReceived', 'journeyNow', 'journeyFit', 'journeyWho'])
    assert.ok(jornada.includes(`T('pmi.onboarding.${k}')`), `a jornada perdeu ${k}`);
  // #3250 (GP 04/12/2026): sem data de convite, a vaga não tem etapa de vídeo; o passo some, e nada promete vídeo sem data.
  assert.match(jornada, /\{opening\?\.video_invite_by && \( <li>\{T\('pmi\.onboarding\.journeyVideo'\)\.replace\('\{date\}', fmtData\(opening\.video_invite_by\)\)\}<\/li> \)\}/,
    'o passo do vídeo deixou de depender da data que a vaga declara');
  assert.doesNotMatch(jornada, /journeyVideoSoon/, 'voltou a promessa de vídeo sem data');
  assert.match(jornada, /<li>\{opening\?\.video_invite_by \? T\('pmi\.onboarding\.journeyFit'\) : T\('pmi\.onboarding\.journeyFitNoVideo'\)\}<\/li>/,
    'a conversa voltou a vir "depois do vídeo" numa vaga sem vídeo');
  assert.match(jornada, /\{opening\?\.video_invite_by \? T\('pmi\.onboarding\.journeyWho'\) : T\('pmi\.onboarding\.journeyWhoNoVideo'\)\}/,
    'quem avalia voltou a citar avaliadores de vídeo numa vaga sem vídeo');
  assert.match(jornada, /\{opening\?\.result_by \? T\('pmi\.onboarding\.journeyResult'\)\.replace\('\{date\}', fmtData\(opening\.result_by\)\) : T\('pmi\.onboarding\.journeyResultNoDate'\)\}/,
    'o resultado deixou de mostrar a data que o servidor conta da emissão do token');
  assert.match(jornada, /href=\{mailto\(T\('pmi\.onboarding\.helpSubject'\)\)\}/, 'a saída de ajuda sumiu');
  assert.match(jornada, /href=\{mailto\(T\('pmi\.onboarding\.withdrawSubject'\)\)\}/, 'a saída de desistência sumiu');
  assert.match(SRC, /\{isInPreOnboarding && !isLinePilot && \( <section className="bg-blue-50 border border-blue-200 rounded-xl p-6"> <h2 [^>]*> 📋 \{T\('pmi\.onboarding\.evaluationPhase'\)\}/,
    'o texto do comitê voltou a aparecer para o piloto');
});

test('#2393l C6: depois do consentimento, a pessoa vê que a escolha ficou registrada e o próximo passo', () => {
  assert.match(SRC, /application: \{ \.\.\.app, has_consent: grant, has_revoked: !grant \} \}\); setConsentConfirmed\(true\);/,
    'a confirmação deixou de vir depois do registro');
  assert.match(SRC,
    /\{consentConfirmed && \( <p role="status" data-testid="consent-done" [^>]*> (?:\{\s*\} )?\{isLinePilot \? \(opening\?\.video_invite_by \? T\('pmi\.onboarding\.consentDonePilot'\)\.replace\('\{date\}', fmtData\(opening\.video_invite_by\)\) : T\('pmi\.onboarding\.consentDonePilotNoVideo'\)\) : T\('pmi\.onboarding\.consentDone'\)\} <\/p> \)\}/,
    'a confirmação do consentimento mudou de condição ou de texto');
});

test('#2393l C10 e C12: status com rótulo e validade do link com data', () => {
  assert.match(SRC, /const statusHumano = i18n\[`meStatus\.statusBadge\.\$\{app\?\.status\}`\] \?\? app\?\.status;/, 'o rótulo do status deixou de vir do dicionário');
  // #3354: na etapa do fit em vídeo, o status diz a etapa; fora dela, continua o rótulo do dicionário.
  assert.match(SRC, /\{T\('pmi\.onboarding\.status'\)\}: <strong>\{isFitStage \? T\('pmi\.onboarding\.statusFitStage'\) : statusHumano\}<\/strong>/, 'o status voltou a sair cru');
  assert.match(SRC, /⏰ \{T\('pmi\.onboarding\.expiresOn'\)\.replace\('\{date\}', fmtData\(token_metadata\.expires_at\)\)\}/, 'a validade voltou a ser em dias');
  // #2265: en e es renderizam a página da raiz (guard 2265b), então a entrega dos rótulos é uma só.
  for (const p of ['src/pages/pmi-onboarding/[token].astro'])
    assert.match(readFileSync(resolve(ROOT, p), 'utf8'), /buildPageI18n\(\['pmi\.onboarding', 'pmi\.enrichment', 'meStatus\.statusBadge'\], lang\)/, `${p} não entrega os rótulos de status`);
});

test('#2393l: as chaves do portal do piloto existem nas 3 línguas', () => {
  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const d = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8');
    for (const k of CHAVES) assert.match(d, new RegExp(`\\n  'pmi\\.onboarding\\.${k}': '[^'\\n]{5,}`), `${lang}: falta ${k}`);
    for (const k of ['journeyVideo', 'consentDonePilot', 'journeyResult']) assert.match(d, new RegExp(`'pmi\\.onboarding\\.${k}': '[^'\\n]*\\{date\\}`), `${lang}: ${k} sem {date}`);
    assert.doesNotMatch(d.split('\n').filter((l) => /'pmi\.onboarding\.(journey|intro|consentDone|help|withdraw|period|expiresOn)/.test(l)).join('\n'), /—|–/, `${lang}: travessão no texto do piloto`);
  }
});

test('#3014 (ADR-0134 §4, emenda de 06/11/2026): quem avalia é o texto aprovado, nas 3 línguas', () => {
  // A objetiva passa a ser do líder da linha com uma pessoa de fora; o vídeo segue com duas de fora. Sem a promessa
  // "cada uma sem ver a nota da outra": a gestão lê as notas do piloto, e um avaliador da objetiva pode ter esse papel.
  const aprovado = {
    'pt-BR': 'Quem avalia: o líder da linha e uma pessoa de fora dela avaliam seu currículo e suas respostas, e duas pessoas de fora da linha avaliam seu vídeo. O líder da linha faz a conversa. A decisão final é da gestão do Núcleo.',
    'en-US': 'Who evaluates: the line leader and one person from outside the line review your résumé and answers, and two people from outside the line review your video. The line leader holds the conversation. The final decision is made by the Núcleo management.',
    'es-LATAM': 'Quién evalúa: quien lidera la línea y una persona de fuera de ella evalúan su currículum y sus respuestas, y dos personas de fuera de la línea evalúan su video. Quien lidera la línea hace la conversación. La decisión final es de la gestión del Núcleo.',
  };
  for (const [lang, texto] of Object.entries(aprovado)) {
    const linhas = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8').split('\n')
      .filter((l) => l.startsWith("  'pmi.onboarding.journeyWho': "));
    assert.equal(linhas.length, 1, `${lang}: journeyWho tem de aparecer uma vez`);
    assert.equal(linhas[0], `  'pmi.onboarding.journeyWho': '${texto}',`, `${lang}: quem avalia não é o texto aprovado`);
  }
});
