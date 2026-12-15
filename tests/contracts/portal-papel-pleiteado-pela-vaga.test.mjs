// Portal do candidato: "Papel pleiteado" mostra a VAGA quando ela vem no payload.
// O sync grava role_applied='researcher' para toda vaga da trilha geral, entao o mapa por role_applied dizia
// "Pesquisador" a quem se candidatou a curadoria ou publicacoes, e a pessoa leu como a selecao antiga (12/12).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../../src/components/pmi-onboarding/PMIOnboardingPortal.tsx', import.meta.url), 'utf8');

function bloco(inicio) {
  const i = SRC.indexOf(inicio);
  assert.ok(i >= 0, `bloco ausente: ${inicio}`);
  return SRC.slice(i, SRC.indexOf('})();', i));
}

test('roleLabel devolve a vaga antes do mapa por role_applied', () => {
  const b = bloco('const roleLabel = (() => {');
  const ret = b.indexOf('if (openingName) return openingName;');
  const mapa = b.indexOf('const map: Record<string, string>');
  assert.ok(ret >= 0, 'sem o retorno pela vaga');
  assert.ok(mapa > ret, 'o retorno pela vaga precisa vir antes do mapa');
});

test('openingName vem do titulo da vaga e e declarado antes de roleLabel', () => {
  const dec = SRC.indexOf("const openingName = (opening?.title ?? '')");
  assert.ok(dec >= 0 && dec < SRC.indexOf('const roleLabel = (() => {'));
});

test('a linha "Papel pleiteado" usa roleLabel', () => {
  assert.match(SRC, /T\('pmi\.onboarding\.role'\)\}: <strong>\{roleLabel\}<\/strong>/);
});
