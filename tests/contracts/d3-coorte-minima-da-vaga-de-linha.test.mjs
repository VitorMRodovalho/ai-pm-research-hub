/**
 * Contract: D3 (GP 17/12/2026) — coorte mínima nas vagas piloto da linha.
 *
 * Com uma candidatura só, o PERT da vaga usa a mesma nota como mínimo, média e máximo, e ela sempre passa no piso.
 * Abaixo da coorte mínima de médias objetivas completas:
 *   C  a coorte mínima e a referência vêm da configuração, que nasce com 2 e 113 (GP 17/12/2026, opção a);
 *   P  nenhum piso é calculado, e a candidatura completa recebe 'decisao_manual' antes de qualquer comparação com o piso;
 *   M  o motivo 'sem_coorte' traz o tamanho da coorte, o mínimo e a referência; 'sem_corte' fica só para o caso sem coorte nenhuma;
 *   R  a referência é informativa: nunca vira v_corte nem decide etapa;
 *   T  o painel do dono da vaga recebe os campos e mostra o aviso, nos 3 idiomas.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIGRATIONS = resolve(ROOT, 'supabase/migrations');

function corpo(nome) {
  const cap = latestFunctionCapture(ROOT, nome);
  assert.ok(cap, `${nome}: nenhuma migration cria esta função`);
  return maskLineComments(cap.block).replace(/\s+/g, ' ');
}

function migration() {
  const f = readdirSync(MIGRATIONS).filter((x) => /_d3_coorte_minima_da_vaga_de_linha\.sql$/.test(x)).sort().pop();
  assert.ok(f, 'a migration da D3 não existe');
  return maskLineComments(readFileSync(join(MIGRATIONS, f), 'utf8')).replace(/\s+/g, ' ');
}

test('D3 C: coorte mínima e referência vêm da configuração, que nasce com 2 e 113', () => {
  const c = corpo('_pilot_decision_proposal');
  assert.match(c, /SELECT c\.value INTO v_cfg FROM public\.site_config c WHERE c\.key = 'selection_line_cohort'; v_coorte_minima := COALESCE\(\(v_cfg->>'min_cohort'\)::int, 2\); v_referencia := \(v_cfg->>'reference_floor'\)::numeric;/);
  assert.match(c, /v_sem_coorte := v_coorte\.n > 0 AND v_coorte\.n < v_coorte_minima;/, 'a régua da coorte mínima mudou');
  assert.match(migration(), /SELECT 'selection_line_cohort', '\{"min_cohort": 2, "reference_floor": 113\}'::jsonb WHERE NOT EXISTS/);
});

test('D3 P: abaixo da coorte mínima não há piso, e a completa vira decisão manual antes do piso', () => {
  const c = corpo('_pilot_decision_proposal');
  const coorte = c.indexOf('v_sem_coorte := v_coorte.n > 0 AND v_coorte.n < v_coorte_minima;');
  const piso = c.indexOf('IF v_coorte.n > 0 AND NOT v_sem_coorte THEN SELECT f.alvo, f.faixa_inferior INTO v_alvo, v_corte');
  assert.ok(coorte > 0 && piso > coorte, 'o piso é calculado sem olhar a coorte mínima, ou antes dela');
  assert.match(c, /CASE WHEN NOT b\.completa OR b\.media IS NULL THEN 'pendente' WHEN v_sem_coorte THEN 'decisao_manual' WHEN v_corte IS NULL THEN 'pendente' WHEN b\.media < v_corte THEN 'convidar_comunidade'/,
    "'decisao_manual' precisa vir antes de qualquer comparação com o piso");
});

test('D3 M: o motivo sem_coorte leva coorte, mínimo e referência; sem_corte só sem coorte nenhuma', () => {
  const c = corpo('_pilot_decision_proposal');
  assert.match(c, /CASE WHEN p\.completa AND v_sem_coorte THEN jsonb_build_object\('code', 'sem_coorte', 'cohort_n', v_coorte\.n, 'min_cohort', v_coorte_minima, 'objective_average', round\(p\.media, 4\), 'reference_floor', v_referencia, 'at_or_above_reference', p\.media >= v_referencia\) END,/);
  assert.match(c, /CASE WHEN p\.completa AND v_corte IS NULL AND NOT v_sem_coorte THEN jsonb_build_object\('code', 'sem_corte'\) END,/);
  assert.match(c, /'min_cohort', v_coorte_minima, 'below_min_cohort', v_sem_coorte, 'reference_floor', v_referencia\)/,
    'o bloco cutoff deixou de dizer que a vaga está abaixo da coorte mínima');
});

test('D3 R: a referência é informativa, nunca vira piso nem decide etapa', () => {
  const c = corpo('_pilot_decision_proposal');
  assert.doesNotMatch(c, /v_corte\s*:=\s*v_referencia|INTO v_corte[^;]*v_referencia|v_referencia[^;]*INTO v_corte/, 'a referência virou o piso');
  const etapa = c.slice(c.indexOf("CASE WHEN NOT b.completa OR b.media IS NULL THEN 'pendente'"), c.indexOf('END AS etapa'));
  assert.doesNotMatch(etapa, /v_referencia/, 'a referência passou a decidir a etapa');
});

test('D3 T: o painel recebe os campos e mostra o aviso nos 3 idiomas', () => {
  const g = corpo('get_opening_interview_panel');
  assert.match(g, /'cutoff_below_min_cohort', v_prop -> 'cutoff' -> 'below_min_cohort', 'cutoff_reference_floor', v_prop -> 'cutoff' -> 'reference_floor',/);
  assert.match(g, /'cutoff_cohort_n', v_prop -> 'cutoff' -> 'cohort_n', 'cutoff_min_cohort', v_prop -> 'cutoff' -> 'min_cohort',/);
  const tela = maskJsComments(readFileSync(join(ROOT, 'src/pages/minhas-vagas.astro'), 'utf8')).replace(/\s+/g, ' ');
  assert.match(tela, /const semCoorte = data\?\.cutoff_below_min_cohort === true \? `[^`]*data-testid="mv-panel-no-cohort"[^`]*P\('noCohort'\)/);
  assert.match(tela, /\$\{semCoorte\} <\/header>/, 'o aviso saiu do cabeçalho do painel');
  // #3382 acrescentou chaves depois de noCohort: o que importa é a chave estar na lista do painel.
  assert.match(tela, /const PANEL_KEYS = \[[^\]]*'noCohort'[,\]]/, 'noCohort saiu da lista de textos do painel');
  for (const l of ['pt-BR', 'en-US', 'es-LATAM']) {
    const d = readFileSync(join(ROOT, `src/i18n/${l}.ts`), 'utf8');
    assert.match(d, /^ {2}'myOpenings\.panel\.prop\.decisao_manual': '[^']{5,}',$/m, `${l}: falta o rótulo`);
    const aviso = d.match(/^ {2}'myOpenings\.panel\.noCohort': '([^']+)',$/m);
    assert.ok(aviso, `${l}: falta o aviso`);
    for (const ph of ['{n}', '{min}', '{ref}']) assert.ok(aviso[1].includes(ph), `${l}: o aviso perdeu ${ph}`);
  }
});

test('D3 A: as duas funções seguem fechadas a quem não deve', () => {
  const m = migration();
  assert.match(m, /REVOKE ALL ON FUNCTION public\._pilot_decision_proposal\(text\) FROM PUBLIC, anon, authenticated;/);
  assert.match(m, /REVOKE ALL ON FUNCTION public\.get_opening_interview_panel\(text\) FROM PUBLIC, anon;/);
});
