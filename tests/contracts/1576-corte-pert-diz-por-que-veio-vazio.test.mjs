// #1576: o corte PERT do formulário de avaliação nunca vem vazio em silêncio.
//
// Cada ramo do CASE amarra a condição ao status que devolve: piloto -> nao_se_aplica; candidatura com corte ->
// calculado com os próprios valores; sem corte -> fora_da_coorte com a faixa vigente da MESMA função no MESMO ciclo,
// e sem_calculo quando a função não tem faixa.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const body = maskLineComments(latestFunctionCapture(ROOT, 'get_evaluation_form').block).replace(/\s+/g, ' ');

const m = body.match(/'pert_cutoff', CASE (.*?) END, 'vaga'/);
const pert = m ? m[1] : '';

test('#1576 A: o corte é um CASE por status dentro do RETURN', () => {
  assert.ok(m, "'pert_cutoff' não é mais um CASE seguido de 'vaga'");
});

test('#1576 B: piloto da linha devolve nao_se_aplica (regra 65/35), antes de olhar os valores', () => {
  assert.match(pert, /^WHEN NOT public\._na_avaliacao_geral\(p_application_id\) THEN jsonb_build_object\( 'status', 'nao_se_aplica', 'in_cohort', false,/);
});

test('#1576 C: com corte gravado, calculado com os valores da própria candidatura', () => {
  assert.match(pert, /WHEN v_app\.pert_target_score IS NOT NULL THEN jsonb_build_object\( 'status', 'calculado', 'in_cohort', true, 'target_score', v_app\.pert_target_score, 'band_lower', v_app\.pert_band_lower, 'band_upper', v_app\.pert_band_upper,/);
});

test('#1576 D: sem corte, fora_da_coorte com a faixa da mesma função e ciclo, a mais recente', () => {
  assert.match(pert, /ELSE COALESCE\( \(SELECT jsonb_build_object\( 'status', 'fora_da_coorte', 'in_cohort', false,.*?'target_score', x\.pert_target_score,.*?FROM public\.selection_applications x WHERE x\.cycle_id = v_app\.cycle_id AND x\.role_applied = v_app\.role_applied AND x\.pert_target_score IS NOT NULL ORDER BY x\.pert_calc_at DESC NULLS LAST LIMIT 1\),/);
});

test('#1576 E: sem faixa na função, sem_calculo (nunca o objeto de nulos sem status)', () => {
  assert.match(pert, /LIMIT 1\), jsonb_build_object\( 'status', 'sem_calculo', 'in_cohort', false,/);
});

test('#1576 F: todo ramo diz o escopo da coorte (ciclo + função, não a vaga)', () => {
  assert.equal((pert.match(/'cohort_scope', 'ciclo_e_funcao'/g) || []).length, 4);
});
