/**
 * Contract: piloto da linha sem vídeo (ADR-0134; #3250, PRs #3254/#3255) e a regra de decisão do GP (05/12/2026).
 *
 *   A. _fit_aberto: vaga line_pilot com video_invite_by NULL (o marcador da #3255) abre o fit com a objetiva completa;
 *      as demais seguem a 1ª nota de vídeo enviada. Nenhum número de vaga no código.
 *   B. _objetiva_completa: ao menos 1 atribuição objetiva ativa, e toda atribuição ativa com nota ENVIADA pela pessoa.
 *   C. _faixa_pert_do_corte: espelho da faixa de _compute_pert_cutoff_core, alvo (2*min + 4*avg + 2*max) / 8 e faixa
 *      inferior = alvo * 0.75; sem SQL dinâmico.
 *   D. get_pilot_decision_proposal:
 *      - gate manage_platform antes de qualquer leitura; recusa vaga que não é piloto ou que tem vídeo;
 *      - piso = FAIXA INFERIOR do PERT (nunca o alvo) sobre min/avg/max das médias objetivas COMPLETAS da coorte
 *        (GP, 05/12/2026); a saída traz alvo e faixa e diz qual é o piso;
 *      - final = 0,65 objetiva/máximo + 0,35 fit (média por item de 1 a 3, (m - 1) / 2);
 *      - fit elimina só abaixo do min_level COM justificativa escrita;
 *      - ordem da classificação: incompleta → pendente; abaixo do piso → comunidade; sem fit → pendente;
 *        fit eliminatório → comunidade; o resto ranqueia, e as positions_available primeiras são propor_aprovacao;
 *      - só propõe: STABLE, nenhum UPDATE/INSERT/DELETE no corpo;
 *      - grants: a proposta a authenticated (não anon); os auxiliares a ninguém do cliente.
 * Camada S (estática): cada asserção casa a condição com o resultado dentro do trecho que decide.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIG_DIR = resolve(ROOT, 'supabase/migrations');
const norm = (s) => maskLineComments(s).replace(/\s+/g, ' ');
const MIG = (() => {
  const f = readdirSync(MIG_DIR).filter((n) => /^\d{14}_piloto_sem_video_fit_e_proposta_de_decisao\.sql$/.test(n));
  assert.equal(f.length, 1, 'a migration do fit sem vídeo e da proposta existe uma vez');
  return f[0];
})();
const SQL = norm(readFileSync(resolve(MIG_DIR, MIG), 'utf8'));
const cap = (n) => {
  const c = latestFunctionCapture(ROOT, n);
  assert.ok(c.file >= MIG, `${n}: a captura vigente (${c.file}) é anterior a ${MIG}`);
  return norm(c.block);
};
const cap0 = (n) => norm(latestFunctionCapture(ROOT, n).block);
const ordem = (corpo, marcos, rotulo) => {
  let antes = -1;
  for (const m of marcos) {
    const i = typeof m === 'string' ? corpo.indexOf(m) : corpo.search(m);
    assert.ok(i > antes, `${rotulo}: fora de ordem ou ausente: ${String(m).slice(0, 90)}`);
    antes = i;
  }
};

test('A. o fit abre com a objetiva completa na vaga piloto sem vídeo; com vídeo, com a 1ª nota de vídeo', () => {
  // #3261: o marcador "sem vídeo" passou para _fit_abre_pela_objetiva, lido também pela mensagem do fit fechado.
  const c = cap('_fit_aberto');
  assert.match(c,
    /SELECT CASE WHEN public\._fit_abre_pela_objetiva\(p_application_id\) THEN public\._objetiva_completa\(p_application_id\) ELSE EXISTS \(SELECT 1 FROM public\.selection_evaluations e WHERE e\.application_id = p_application_id AND e\.evaluation_type = 'video' AND e\.submitted_at IS NOT NULL\) END;/,
    'o fit deixou de decidir pelo marcador "sem vídeo" ou trocou o que abre cada ramo');
  const h = cap0('_fit_abre_pela_objetiva');
  assert.match(h,
    /SELECT EXISTS \(SELECT 1 FROM public\.selection_applications sa JOIN public\.vep_opportunities vo ON vo\.opportunity_id = sa\.vep_opportunity_id WHERE sa\.id = p_application_id AND vo\.evaluation_track = 'line_pilot' AND vo\.video_invite_by IS NULL\);/,
    'o marcador "sem vídeo" deixou de ser vaga line_pilot com video_invite_by nulo');
  assert.doesNotMatch(c + h, /'\d{5}'/, 'o fit voltou a citar um número de vaga');
});

test('B. objetiva completa = ao menos uma atribuição ativa e nenhuma ativa sem nota enviada da pessoa', () => {
  assert.match(cap('_objetiva_completa'),
    /SELECT EXISTS \(SELECT 1 FROM public\.selection_evaluation_assignments a WHERE a\.application_id = p_application_id AND a\.part = 'objective' AND a\.withdrawn_at IS NULL\) AND NOT EXISTS \(SELECT 1 FROM public\.selection_evaluation_assignments a WHERE a\.application_id = p_application_id AND a\.part = 'objective' AND a\.withdrawn_at IS NULL AND NOT EXISTS \(SELECT 1 FROM public\.selection_evaluations e WHERE e\.application_id = a\.application_id AND e\.evaluator_id = a\.evaluator_member_id AND e\.evaluation_type = 'objective' AND e\.submitted_at IS NOT NULL\)\);/,
    'a regra de objetiva completa mudou');
});

test('C. a faixa do corte espelha _compute_pert_cutoff_core, sem SQL dinâmico', () => {
  const c = cap('_faixa_pert_do_corte');
  assert.match(c, /SELECT t\.alvo, t\.alvo \* 0\.75 FROM \(SELECT \(2 \* p_min \+ 4 \* p_avg \+ 2 \* p_max\) \/ 8 AS alvo\) t;/,
    'a faixa deixou de ser alvo (2*min + 4*avg + 2*max) / 8 e faixa inferior = alvo * 0.75');
  // A referência: a função do corte geral ainda faz a mesma conta (se ela mudar, o espelho tem de mudar junto).
  const core = cap0('_compute_pert_cutoff_core');
  assert.match(core, /v_target := \(2 \* v_cohort\.s_min \+ 4 \* v_cohort\.s_avg \+ 2 \* v_cohort\.s_max\) \/ 8;/, 'o alvo do corte geral mudou');
  assert.match(core, /v_band_lower := v_target \* 0\.75;/, 'a faixa inferior do corte geral mudou');
  assert.doesNotMatch(SQL, /\bEXECUTE\b(?! ON FUNCTION)/, 'a migration voltou a ter SQL dinâmico');
  assert.doesNotMatch(SQL, /objective_cutoff_formula/, 'a migration voltou a ler a fórmula ambígua do ciclo');
});

test('D1. a proposta: gate antes de ler, e só vaga piloto sem vídeo', () => {
  // #3261 (GP 16/12/2026): o cálculo passou para _pilot_decision_proposal, interno; a função da gestão é o portão
  // e a chamada. O portão vem antes do cálculo, e o cálculo começa pelo escopo.
  ordem(cap('get_pilot_decision_proposal'), [
    "IF v_caller IS NULL OR NOT public.can_by_member(v_caller, 'manage_platform') THEN RETURN jsonb_build_object('error', 'Unauthorized'); END IF;",
    'RETURN public._pilot_decision_proposal(p_opportunity_id);',
  ], 'gate');
  ordem(cap('_pilot_decision_proposal'), [
    /FROM public\.vep_opportunities vo WHERE vo\.opportunity_id = p_opportunity_id AND vo\.evaluation_track = 'line_pilot'; IF v_vo\.opportunity_id IS NULL THEN RETURN jsonb_build_object\('error'/,
    /IF v_vo\.video_invite_by IS NOT NULL THEN RETURN jsonb_build_object\('error'/,
    'FROM public.selection_applications sa',
  ], 'escopo');
});

test('D2. o piso é a faixa inferior do PERT sobre as médias objetivas completas da coorte', () => {
  const c = cap('_pilot_decision_proposal');
  assert.match(c, /SELECT count\(\*\)::int AS n, min\(x\.media\) AS mn, avg\(x\.media\) AS av, max\(x\.media\) AS mx INTO v_coorte FROM jsonb_to_recordset\(v_base\) AS x\(completa boolean, media numeric\) WHERE x\.completa AND x\.media IS NOT NULL;/,
    'a coorte do piso deixou de ser as médias objetivas completas');
  // D3 (GP 17/12/2026): abaixo da coorte mínima não há piso calculado (guard d3-coorte-minima).
  assert.match(c, /IF v_coorte\.n > 0 AND NOT v_sem_coorte THEN SELECT f\.alvo, f\.faixa_inferior INTO v_alvo, v_corte FROM public\._faixa_pert_do_corte\(v_coorte\.mn, v_coorte\.av, v_coorte\.mx\) f; END IF;/,
    'o piso (v_corte) deixou de ser a faixa inferior da coorte');
  assert.match(c, /WHEN b\.media < v_corte THEN 'convidar_comunidade'/, 'o piso deixou de decidir pela faixa inferior');
  assert.match(c, /'cutoff', jsonb_build_object\('method', 'pert_band_lower', 'floor_is', 'band_lower', [^;]*'target', round\(v_alvo, 4\), 'band_lower', round\(v_corte, 4\), 'value', round\(v_corte, 4\)/,
    'a saída deixou de trazer alvo e faixa, ou de dizer que o piso é a faixa');
});

test('D3. notas normalizadas, pesos e eliminação do fit', () => {
  const c = cap('_pilot_decision_proposal');
  assert.match(c, /c_peso_objetiva constant numeric := 0\.65; c_peso_fit constant numeric := 0\.35;/, 'os pesos da regra mudaram');
  assert.match(c, /CASE WHEN c\.obj_norm IS NOT NULL AND c\.fit_norm IS NOT NULL THEN c_peso_objetiva \* c\.obj_norm \+ c_peso_fit \* c\.fit_norm END AS final/, 'a nota final não é 0,65 objetiva + 0,35 fit');
  assert.match(c, /CASE WHEN b\.completa AND b\.media IS NOT NULL AND b\.maximo > 0 THEN b\.media \/ b\.maximo END AS obj_norm/, 'a objetiva deixou de ser média / máximo ponderado');
  assert.match(c, /SELECT sum\(COALESCE\(\(c ->> 'weight'\)::numeric, 1\) \* COALESCE\(\(c ->> 'max'\)::numeric, 10\)\) FROM public\.selection_cycles sc, jsonb_array_elements\(sc\.objective_criteria\) c WHERE sc\.id = sa\.cycle_id\) AS maximo/,
    'o máximo ponderado não segue os padrões de peso e máximo de submit_evaluation');
  assert.match(c, /SELECT avg\(\(e\.weighted_subtotal \/ jsonb_array_length\(r\.items\) - 1\) \/ 2\) FROM public\.selection_evaluations e JOIN public\.selection_opening_rubrics r ON r\.id = e\.rubric_id AND jsonb_array_length\(r\.items\) > 0 WHERE e\.application_id = sa\.id AND e\.evaluation_type = 'fit' AND e\.submitted_at IS NOT NULL\) AS fit_norm/,
    'o fit deixou de normalizar a escala 1..3 como (média - 1) / 2');
  assert.match(c, /AND \(i ->> 'min_level'\) IS NOT NULL AND \(e\.scores ->> \(i ->> 'key'\)\)::numeric < \(i ->> 'min_level'\)::numeric AND COALESCE\(btrim\(e\.criterion_notes ->> \(i ->> 'key'\)\), ''\) <> ''\) AS eliminatorios/,
    'o fit elimina sem exigir critério abaixo do mínimo COM justificativa');
});

test('D4. a ordem da classificação e o corte pelas vagas', () => {
  const c = cap('_pilot_decision_proposal');
  assert.match(c,
    // D3 (GP 17/12/2026): abaixo da coorte mínima a etapa é 'decisao_manual', antes de olhar o piso (guard d3-coorte-minima).
    /CASE WHEN NOT b\.completa OR b\.media IS NULL THEN 'pendente' WHEN v_sem_coorte THEN 'decisao_manual' WHEN v_corte IS NULL THEN 'pendente' WHEN b\.media < v_corte THEN 'convidar_comunidade' WHEN b\.n_fit = 0 OR b\.fit_norm IS NULL THEN 'pendente' WHEN jsonb_array_length\(b\.eliminatorios\) > 0 THEN 'convidar_comunidade' ELSE 'ranquear' END AS etapa/,
    'a ordem da classificação mudou');
  assert.match(c, /CASE WHEN f\.etapa = 'ranquear' THEN row_number\(\) OVER \(PARTITION BY f\.etapa = 'ranquear' ORDER BY f\.final DESC, f\.media DESC, f\.application_id\) END AS posicao/,
    'o ranking deixou de ser só dos ranqueáveis, pela nota final');
  assert.match(c, /CASE WHEN k\.etapa <> 'ranquear' THEN k\.etapa WHEN k\.posicao <= COALESCE\(v_vo\.positions_available, 0\) THEN 'propor_aprovacao' ELSE 'lista_de_espera' END AS proposta/,
    'as positions_available primeiras deixaram de ser a proposta de aprovação');
});

test('D5. só propõe: STABLE e nenhuma escrita no corpo', () => {
  for (const n of ['get_pilot_decision_proposal', '_pilot_decision_proposal']) {
    assert.match(cap(n), /RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''/, `${n} deixou de ser STABLE, definer ou de search_path vazio`);
    const corpo = norm(latestFunctionCapture(ROOT, n).body);
    assert.doesNotMatch(corpo, /\b(UPDATE|INSERT INTO|DELETE FROM|PERFORM)\b/i, `${n} passou a escrever`);
  }
});

test('E. grants: a proposta só a authenticated; os auxiliares a ninguém do cliente', () => {
  assert.ok(SQL.includes('REVOKE ALL ON FUNCTION public.get_pilot_decision_proposal(text) FROM PUBLIC, anon; GRANT EXECUTE ON FUNCTION public.get_pilot_decision_proposal(text) TO authenticated;'),
    'a proposta perdeu o REVOKE de anon ou o GRANT a authenticated');
  for (const f of ['_objetiva_completa(uuid)', '_fit_aberto(uuid)', '_faixa_pert_do_corte(numeric, numeric, numeric)']) {
    assert.ok(SQL.includes(`REVOKE ALL ON FUNCTION public.${f} FROM PUBLIC, anon, authenticated;`), `${f} exposta ao cliente`);
  }
  assert.doesNotMatch(SQL, /'\d{5}'/, 'a migration cita um número de vaga');
});
