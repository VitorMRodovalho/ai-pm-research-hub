/**
 * Jornadas, fatia F2: os prazos da jornada de entrada em configuração (decisão do GP em 09/12, D5, opção a).
 *
 *   Q0. a migration existe e é uma só, e só insere em sla_policies (nenhuma função muda);
 *   Q1. os 7 prazos, com os valores da decisão, na categoria 'sla' e com mínimo e máximo;
 *   Q2. os 7 ESPERAM LEITOR, e isso não fica em silêncio: nenhuma função os lê ainda (a lista abaixo é a verdade, e
 *       quem ligar um prazo tira o nome daqui);
 *   Q3. a expiração do pedido nasce igual ao '7 days' que request_tribe_assignment grava (o que o guia e a ajuda
 *       prometem, 2899 C): quem ligar depois não parte de um valor divergente;
 *   Q4. a tela mostra os 7 no grupo "Jornada de entrada", cada um com o selo "ainda não ligado", nos 3 idiomas, e os
 *       limites da tela são os mesmos do banco.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIG_DIR = resolve(ROOT, 'supabase/migrations');
const ALL = readdirSync(MIG_DIR).filter((f) => f.endsWith('.sql')).sort();
const migFiles = ALL.filter((f) => f.endsWith('_jornadas_f2_prazos_em_configuracao.sql'));
const RAW = migFiles.length === 1 ? readFileSync(join(MIG_DIR, migFiles[0]), 'utf8') : '';
const MIG = maskLineComments(RAW);
const SETTINGS = readFileSync(resolve(ROOT, 'src/pages/admin/settings.astro'), 'utf8');
const I18N = Object.fromEntries(['pt-BR', 'en-US', 'es-LATAM'].map((l) => [l, readFileSync(resolve(ROOT, `src/i18n/${l}.ts`), 'utf8')]));

// key, dias, mínimo, máximo, campo da tela
const PRAZOS = [
  ['onboarding_approved_no_account', 7, 1, 60, 'ApprovedNoAccount'],
  ['onboarding_visitor_no_term', 21, 1, 90, 'VisitorNoTerm'],
  ['onboarding_term_no_tribe', 14, 1, 90, 'TermNoTribe'],
  ['onboarding_tribe_request_alert', 5, 1, 30, 'TribeRequestAlert'],
  ['onboarding_tribe_request_expiry', 7, 1, 30, 'TribeRequestExpiry'],
  ['onboarding_no_first_meeting', 14, 1, 90, 'NoFirstMeeting'],
  ['onboarding_engagement_ending_lead', 30, 1, 120, 'EngagementEndingLead'],
];
// Q2: os que ainda não têm leitor. Quem ligar um prazo tira o nome daqui, e o teste exige que o leitor exista.
const ESPERAM_LEITOR = new Set(PRAZOS.map((p) => p[0]));

test('Q0. a migration é uma só e só insere em sla_policies', () => {
  assert.equal(migFiles.length, 1, `uma migration *_jornadas_f2_prazos_em_configuracao.sql (achadas: ${migFiles.length})`);
  assert.doesNotMatch(MIG, /CREATE|ALTER|DROP|UPDATE|DELETE|GRANT|REVOKE|TRUNCATE/i, 'a F2 só declara: nada além do INSERT');
  assert.equal((MIG.match(/INSERT INTO/g) || []).length, 1);
  assert.match(MIG, /^INSERT INTO public\.sla_policies \(policy_key, value_interval, category, description, min_interval, max_interval\)$/m);
});

test('Q1. os 7 prazos com os valores da decisão', () => {
  for (const [k, d, mn, mx] of PRAZOS) {
    const re = new RegExp(`\\('${k}', interval '${d} days', 'sla',\\s+'[^']+',\\s+interval '${mn} days', interval '${mx} days'\\)`);
    assert.match(MIG, re, `${k}: ${d} dias, limites ${mn}..${mx}`);
  }
  assert.equal((MIG.match(/\('onboarding_/g) || []).length, PRAZOS.length, 'só estes 7');
});

test('Q2. os prazos que esperam leitor estão nomeados, e nenhuma função os lê sem sair da lista', () => {
  const files = ALL.filter((f) => !f.endsWith('_jornadas_f2_prazos_em_configuracao.sql'));
  const leitores = {};
  for (const f of files) {
    const sql = maskLineComments(readFileSync(join(MIG_DIR, f), 'utf8'));
    for (const [k] of PRAZOS) if (sql.includes(`'${k}'`)) (leitores[k] ||= []).push(f);
  }
  for (const [k] of PRAZOS) {
    if (ESPERAM_LEITOR.has(k)) {
      assert.equal(leitores[k], undefined, `${k} ganhou leitor (${leitores[k]}): tire-o de ESPERAM_LEITOR e afirme o leitor`);
    } else {
      assert.ok(leitores[k], `${k} saiu de ESPERAM_LEITOR, mas nenhuma migration o lê`);
    }
  }
  assert.equal(ESPERAM_LEITOR.size, 7, 'hoje os 7 esperam leitor');
});

test('Q3. a expiração do pedido nasce igual ao que request_tribe_assignment grava', () => {
  const rta = maskLineComments(latestFunctionCapture(ROOT, 'request_tribe_assignment').block);
  const gravado = rta.match(/'volunteer', p_message, now\(\) \+ interval '(\d+) days'\)/);
  assert.ok(gravado, 'request_tribe_assignment não grava mais uma janela fixa em dias: reveja este guard e o 2899 C');
  const declarado = MIG.match(/\('onboarding_tribe_request_expiry', interval '(\d+) days'/);
  assert.ok(declarado);
  assert.equal(declarado[1], gravado[1], 'a policy nasce divergente do que o pedido grava e do que o guia promete');
});

test('Q4. a tela mostra os 7 no grupo, com o selo de "ainda não ligado", nos 3 idiomas', () => {
  assert.match(SETTINGS, /\{t\('admin\.settings\.slaGroupOnboarding', lang\)\}<\/div>\s+<div id="sla-group-onboarding" class="space-y-3"><\/div>/);
  assert.match(SETTINGS, /onboarding: document\.getElementById\('sla-group-onboarding'\),/);
  for (const [k, , mn, mx, campo] of PRAZOS) {
    const re = new RegExp(`\\{ key: '${k}', group: 'onboarding', labelKey: 'slaOnb${campo}Label', helpKey: 'slaOnb${campo}Help', minHours: ${mn * 24}, maxHours: ${mx * 24}, notWired: true \\}`);
    assert.match(SETTINGS, re, `${k}: campo na tela, com os limites do banco e marcado como não ligado`);
    for (const l of Object.keys(I18N)) {
      assert.match(I18N[l], new RegExp(`'admin\\.settings\\.slaOnb${campo}Label': '[^']+'`), `${l}: rótulo de ${k}`);
      assert.match(I18N[l], new RegExp(`'admin\\.settings\\.slaOnb${campo}Help': '[^']+'`), `${l}: ajuda de ${k}`);
    }
  }
  // o selo é desenhado para todo campo notWired, no rótulo e numa linha própria
  assert.match(SETTINGS, /\$\{f\.notWired \? ` <span[^`]*\$\{escapeHtml\(T\.slaNotWiredBadge\)\}<\/span>` : ''\}<\/label>/);
  assert.match(SETTINGS, /\$\{f\.notWired \? `\s+<p class="text-\[\.6rem\] text-amber-700 mt-0\.5">\$\{escapeHtml\(T\.slaNotWiredHint\)\}<\/p>` : ''\}/);
  for (const l of Object.keys(I18N)) {
    assert.match(I18N[l], /'admin\.settings\.slaNotWiredBadge': '[^']+'/, `${l}: selo`);
    assert.match(I18N[l], /'admin\.settings\.slaNotWiredHint': '[^']+'/, `${l}: aviso`);
    assert.match(I18N[l], /'admin\.settings\.slaGroupOnboarding': '[^']+'/, `${l}: grupo`);
  }
});
