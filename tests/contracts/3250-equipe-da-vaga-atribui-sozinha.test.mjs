/**
 * #3250 (GP 04/12/2026): a atribuição é da VAGA. Quem está calibrado numa vaga e parte entra sozinho na fila
 * de toda candidatura aberta dela, inclusive das que chegarem depois. As regras da atribuição manual valem
 * iguais: cada asserção amarra a regra ao INSERT que ela protege, dentro do laço que decide.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIG = resolve(ROOT, 'supabase/migrations');

function captura(nome) {
  const cap = latestFunctionCapture(ROOT, nome);
  assert.ok(cap, `${nome}: nenhuma migration cria esta função`);
  return maskLineComments(cap.block).replace(/\s+/g, ' ');
}
const todas = () => readdirSync(MIG).filter((f) => f.endsWith('.sql')).sort()
  .map((f) => maskLineComments(readFileSync(join(MIG, f), 'utf8')).replace(/\s+/g, ' '));

test('#3250: candidatura encerrada fica fora e só vaga piloto entra', () => {
  const c = captura('_atribui_equipe_da_vaga');
  assert.match(c, /WHERE vo\.opportunity_id = p_opportunity_id AND vo\.evaluation_track = 'line_pilot'; IF v_vo\.opportunity_id IS NULL THEN RETURN 0; END IF;/,
    'a função deixou de se restringir à vaga piloto');
  assert.match(c, /AND sa\.status NOT IN \('rejected', 'withdrawn', 'cancelled', 'approved', 'converted'\) LOOP/,
    'candidatura encerrada voltou a receber avaliador');
});

test('#3250: teto, vínculo, conflito e impedimento vêm ANTES do insert, no mesmo laço', () => {
  const c = captura('_atribui_equipe_da_vaga');
  assert.match(c,
    /v_cap := CASE WHEN v_part = 'fit' THEN 1 ELSE 2 END;/, 'o teto por parte mudou');
  assert.match(c,
    /LOOP EXIT WHEN \(SELECT count\(\*\) FROM public\.selection_evaluation_assignments a WHERE a\.application_id = v_app\.id AND a\.part = v_part AND a\.withdrawn_at IS NULL\) >= v_cap; CONTINUE WHEN NOT public\.can_by_member\(v_cand\.member_id, 'evaluate_assigned_application'\); CONTINUE WHEN public\.selection_coi_recused\(v_cand\.member_id, v_app\.cycle_id\); CONTINUE WHEN public\._impedimento_na_linha\(v_cand\.member_id, v_app\.id, v_part\) IS NOT NULL; v_prazo := [^;]*; INSERT INTO public\.selection_evaluation_assignments/,
    'alguma regra (teto, vínculo, conflito, impedimento) deixou de guardar o insert');
  assert.match(c, /JOIN public\.members m ON m\.id = c\.member_id AND m\.is_active WHERE c\.opportunity_id = p_opportunity_id AND c\.part = v_part/,
    'a equipe deixou de ser a calibragem da vaga e parte, de membro ativo');
});

test('#3250: a função não é chamável pela API', () => {
  const ult = todas().filter((s) => /(GRANT|REVOKE)[^;]*_atribui_equipe_da_vaga\(/.test(s)).pop() || '';
  assert.match(ult, /REVOKE ALL ON FUNCTION public\._atribui_equipe_da_vaga\(text, uuid, uuid\) FROM PUBLIC, anon, authenticated;/);
  for (const s of todas()) assert.doesNotMatch(s, /GRANT[^;]*_atribui_equipe_da_vaga\(/, 'a função foi aberta a algum papel');
});

test('#3250: registrar calibragem põe a pessoa na fila das candidaturas abertas', () => {
  const c = captura('record_selection_evaluator_calibration');
  assert.match(c,
    /INSERT INTO public\.selection_evaluator_calibrations [^;]*;.*v_atribuidas := public\._atribui_equipe_da_vaga\(p_opportunity_id, NULL, v_caller\); RETURN jsonb_build_object\('success', true, 'assigned', v_atribuidas\);/,
    'a calibragem deixou de atribuir as candidaturas abertas da vaga');
});

test('#3250: candidatura nova entra sozinha, e a falha fica visível sem derrubar a importação', () => {
  const t = todas().filter((s) => s.includes('trg_atribui_equipe_da_vaga ON public.selection_applications')).pop();
  assert.ok(t, 'o gatilho da candidatura não existe');
  assert.match(t, /CREATE TRIGGER trg_atribui_equipe_da_vaga AFTER INSERT OR UPDATE OF vep_opportunity_id ON public\.selection_applications FOR EACH ROW EXECUTE FUNCTION public\._trg_atribui_equipe_da_vaga\(\);/);
  const f = captura('_trg_atribui_equipe_da_vaga');
  assert.match(f,
    /BEGIN PERFORM public\._atribui_equipe_da_vaga\(NEW\.vep_opportunity_id, NEW\.id, NULL\); EXCEPTION WHEN OTHERS THEN INSERT INTO public\.admin_audit_log [^;]*'selection_evaluator\.auto_assign_failed'/,
    'a falha do gatilho deixou de ir ao histórico da aba Avaliadores');
});

test('#3250: a varredura diária roda a mesma função', () => {
  const ult = todas().filter((s) => s.includes("'selection-vaga-team-auto-assign-daily'")).pop();
  assert.ok(ult, 'a varredura diária não está agendada');
  assert.match(ult, /SELECT cron\.schedule\( 'selection-vaga-team-auto-assign-daily', '[^']+', \$cron\$SELECT public\._atribui_equipe_das_vagas_cron\(\);\$cron\$ \);/);
  assert.match(captura('_atribui_equipe_das_vagas_cron'), /v_total := v_total \+ public\._atribui_equipe_da_vaga\(v_vaga, NULL, NULL\);/);
});
