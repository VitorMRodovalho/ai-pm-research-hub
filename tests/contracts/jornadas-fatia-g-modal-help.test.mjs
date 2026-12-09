/**
 * Jornadas, fatia G (item 2, decisão do GP em 09/12): o modal de /help leva à jornada.
 *
 *   M1. o botão principal do modal vai para /workspace e diz "ver minha jornada" nos 3 idiomas;
 *   M2. sem a lista fixa de passos e sem o papel cru: a jornada mora no catálogo, não no modal;
 *   M3. os dois botões continuam gravando o fechamento (dismiss_onboarding), de que o adoption_pct do piloto depende;
 *   M4. o modal continua só para quem não completou o perfil e nunca o fechou.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = process.cwd();
const HELP = readFileSync(resolve(ROOT, 'src/pages/help.astro'), 'utf8');
const I18N = Object.fromEntries(['pt-BR', 'en-US', 'es-LATAM'].map((l) => [l, readFileSync(resolve(ROOT, `src/i18n/${l}.ts`), 'utf8')]));
const ini = HELP.indexOf('<div id="onb-modal-backdrop"');
const MODAL = ini >= 0 ? HELP.slice(ini, HELP.indexOf('</BaseLayout>', ini)) : '';
const key = (l, k) => (I18N[l].match(new RegExp(`'${k.replace('.', '\\.')}': '([^']*)'`)) || [])[1];

test('M1. o botão principal leva a /workspace e diz "ver minha jornada"', () => {
  assert.ok(MODAL, 'o modal sumiu de /help');
  assert.match(MODAL, /<a href=\{`\$\{langPrefix\}\/workspace`\} id="onb-modal-cta"[\s\S]*?\{t\('onb\.modalCta', lang\)\}\s*<\/a>/,
    'o botão principal não vai para /workspace');
  assert.equal(key('pt-BR', 'onb.modalCta'), 'Ver minha jornada');
  assert.equal(key('en-US', 'onb.modalCta'), 'See my journey');
  assert.equal(key('es-LATAM', 'onb.modalCta'), 'Ver mi recorrido');
  for (const l of Object.keys(I18N)) assert.ok(key(l, 'onb.modalJourney'), `${l}: falta onb.modalJourney`);
  assert.match(MODAL, /\{t\('onb\.modalJourney', lang\)\}/);
});

test('M2. sem lista fixa de passos e sem o papel cru', () => {
  assert.doesNotMatch(MODAL, /onb\.modalStep|onb\.modalSteps|onb-modal-role/);
  for (const l of Object.keys(I18N)) assert.doesNotMatch(I18N[l], /'onb\.modal(Step\d?|Steps|Role)':/, `${l}: chave morta da lista fixa`);
  assert.doesNotMatch(HELP, /operational_role \|\| 'researcher'|Você é \$\{roleLabel\}/, 'o papel cru voltou ao script');
});

test('M3. os dois botões gravam o fechamento', () => {
  assert.match(HELP, /async function dismissOnboarding\(\) \{\s+\$modal\.classList\.add\('hidden'\);\s+try \{ await sb\.rpc\('dismiss_onboarding'\); \}/);
  assert.match(HELP, /getElementById\('onb-modal-dismiss'\)\?\.addEventListener\('click', dismissOnboarding\);/);
  assert.match(HELP, /getElementById\('onb-modal-cta'\)\?\.addEventListener\('click', dismissOnboarding\);/);
});

test('M4. só para quem não completou o perfil e nunca fechou o modal', () => {
  assert.match(HELP, /if \(member && !member\.profile_completed_at\) \{/);
  assert.match(HELP, /shouldShowPopup = !dismissRow\?\.onboarding_dismissed_at;/);
  assert.match(HELP, /if \(shouldShowPopup\) \{[\s\S]*?\$modal\.classList\.remove\('hidden'\);/);
});
