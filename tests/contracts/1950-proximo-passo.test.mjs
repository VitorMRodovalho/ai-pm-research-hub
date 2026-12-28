/**
 * Contract: #1950 — a lista de entrada destaca o próximo passo.
 *
 *   A  próximo = o primeiro passo aberto que a pessoa pode fazer; o que espera outro é pulado, não destacado;
 *   B  o passo da tribo diz o que espera, com o pedido pendente antes do prazo encerrado;
 *   C  passo dispensado conta como feito, como na RPC;
 *   D  os textos existem nos três idiomas, e o passo do VEP tem saída.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const C = maskJsComments(readFileSync('src/components/onboarding/OnboardingChecklist.tsx', 'utf8')).replace(/\s+/g, ' ');

test('#1950 A: destaca o primeiro passo aberto que não espera outra pessoa', () => {
  assert.match(C, /const waits = steps\.map\(\(s\) => \(isDone\(s\) \? null : waitOf\(s, !!member\?\.tribe_id, tribeCtx\)\)\);/);
  assert.match(C, /const nextIndex = steps\.findIndex\(\(s, i\) => !isDone\(s\) && !waits\[i\]\);/);
  assert.match(C, /aria-current=\{i === nextIndex \? 'step' : undefined\}/);
  assert.match(C, /\{i === nextIndex && \( <span [^>]*>\{l\.nextStep\}<\/span> \)\}/);
  assert.match(C, /setTribeCtx\(trc\?\.data \?\? null\);/);
});

test('#1950 B: o que segura o passo da tribo, na ordem certa', () => {
  assert.match(C, /if \(s\.step_id !== 'meet_tribe' \|\| hasTribe \|\| !ctx\) return null; if \(ctx\.pending\) return 'waitLeader'; if \(ctx\.ineligible_reason === 'window_closed'\) return 'waitTeam'; if \(ctx\.ineligible_reason === 'pending_term'\) return 'waitTerm'; return null;/);
});

test('#1950 C: dispensado é feito, e nenhuma parte da lista decide por outro critério', () => {
  assert.match(C, /const isDone = \(s: Step\) => s\.status === 'completed' \|\| s\.status === 'skipped';/);
  assert.equal([...C.matchAll(/s\.status/g)].length, 2, 'uma parte da lista voltou a ler s.status direto');
});

test('#1950 D: textos nos três idiomas, e saída no passo do VEP', () => {
  for (const loc of ['pt-BR', 'en-US', 'es-LATAM']) {
    const e = C.match(new RegExp(`'${loc}': \\{ openVep: [^{}]*\\}`));
    assert.ok(e, `dicionário ${loc} sumiu`);
    for (const k of ['openVep', 'nextStep', 'waiting', 'waitLeader', 'waitTeam', 'waitTerm']) assert.match(e[0], new RegExp(`\\b${k}: '[^']+'`), `${loc} sem ${k}`);
  }
  assert.match(C, /\{s\.step_id === 'vep_acceptance' && \( <a href="https:\/\/volunteer\.pmi\.org"[^>]*rel="noopener noreferrer"[^>]*> 🌐 \{l\.openVep\}/);
});
