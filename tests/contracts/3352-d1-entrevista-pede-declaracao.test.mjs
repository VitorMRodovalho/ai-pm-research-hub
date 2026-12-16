/**
 * #3352 D1 (decisão do GP, 16/12/2026): a nota de ENTREVISTA também pede a declaração de relação do avaliador.
 *
 * - submit_interview_scores recusa a nota sem a declaração "não" daquele avaliador na candidatura da entrevista,
 *   depois do portão de quem entrevista e antes do cálculo;
 * - declare_evaluator_relationship aceita quem está em interviewer_ids de uma entrevista da candidatura (sem isso,
 *   entrevistador fora do comitê do ciclo não teria como responder: 6 das 20 entrevistas com entrevistador em 120
 *   dias, medido em 16/12);
 * - a tela da entrevista e os dois caminhos do MCP declaram "não" antes de chamar submit_interview_scores.
 * O guard lê a ÚLTIMA migration que define cada função, com comentários SQL mascarados.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { maskLineComments as mask } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const DIR = resolve(ROOT, 'supabase/migrations');
const FILES = readdirSync(DIR).filter((f) => /^\d{14}_.*\.sql$/.test(f)).sort();

function latest(name) {
  const head = `CREATE OR REPLACE FUNCTION public.${name}(`;
  const hits = FILES.filter((f) => mask(readFileSync(resolve(DIR, f), 'utf8')).includes(head));
  assert.ok(hits.length > 0, `alguma migration define ${name}`);
  const file = hits.at(-1);
  const sql = mask(readFileSync(resolve(DIR, file), 'utf8'));
  const start = sql.indexOf(head);
  const end = sql.indexOf('$function$;', start);
  assert.ok(end > start, `${file}: fim do corpo de ${name}`);
  return { file, body: sql.slice(start, end) };
}

test('D1: submit_interview_scores recusa a nota sem a declaração "não", depois do portão e antes do cálculo', () => {
  const { file, body } = latest('submit_interview_scores');
  const gate = body.match(
    /IF NOT EXISTS \(SELECT 1 FROM public\.selection_relationship_declarations d\s+WHERE d\.application_id = v_interview\.application_id AND d\.evaluator_member_id = v_caller\.id\s+AND d\.has_relation = false\) THEN([\s\S]*?)\n  END IF;/,
  );
  assert.ok(gate, `${file}: o portão lê a declaração "não" do próprio avaliador na candidatura da entrevista`);
  assert.match(gate[1], /AND d\.has_relation = true\) THEN\s+RAISE EXCEPTION 'Você declarou relação/,
    `${file}: quem declarou "sim" recebe a recusa própria`);
  assert.match(gate[1], /END IF;\s+RAISE EXCEPTION 'Antes da nota, responda/,
    `${file}: sem declaração nenhuma, a nota é recusada`);
  const iPortao = body.search(/RAISE EXCEPTION 'Unauthorized: not an assigned interviewer'/);
  const iCalculo = body.search(/v_criteria := v_cycle\.interview_criteria;/);
  const iGrava = body.search(/INSERT INTO public\.selection_evaluations/);
  assert.ok(iPortao >= 0 && iPortao < gate.index, `${file}: a declaração vem depois do portão de quem entrevista`);
  assert.ok(iCalculo > gate.index && iGrava > gate.index, `${file}: a declaração vem antes do cálculo e da gravação`);
});

test('D1: declare_interview_relationship acha a candidatura no servidor e declara pela mesma regra', () => {
  const { file, body } = latest('declare_interview_relationship');
  assert.match(body, /SECURITY DEFINER/, `${file}: SECURITY DEFINER`);
  assert.match(body, /SELECT si\.application_id INTO v_app FROM public\.selection_interviews si WHERE si\.id = p_interview_id;\s+IF v_app IS NULL THEN\s+RETURN jsonb_build_object\('error'/,
    `${file}: entrevista inexistente devolve erro, sem declarar`);
  assert.match(body, /RETURN public\.declare_evaluator_relationship\(v_app, p_has_relation\);/, `${file}: a regra é a mesma`);
  const sql = FILES.map((f) => readFileSync(resolve(DIR, f), 'utf8')).join('\n');
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.declare_interview_relationship\(uuid, boolean\) FROM PUBLIC, anon;/, 'anon não chama');
});

test('D1: quem entrevista a candidatura pode declarar', () => {
  const { file, body } = latest('declare_evaluator_relationship');
  const auth = body.match(/IF NOT \(([\s\S]*?)\) THEN\s+RETURN jsonb_build_object\('error', 'Unauthorized'\);/);
  assert.ok(auth, `${file}: o bloco de quem pode declarar`);
  assert.match(auth[1],
    /OR EXISTS \(SELECT 1 FROM public\.selection_interviews si\s+WHERE si\.application_id = p_application_id AND v_caller = ANY\(si\.interviewer_ids\)\)/,
    `${file}: entrevistador designado nesta candidatura declara`);
});

test('D1: a tela da entrevista declara "não" antes de enviar a nota, e liga o "sim"', () => {
  const page = readFileSync(resolve(ROOT, 'src/pages/admin/selection.astro'), 'utf8');
  assert.match(page, /<input type="radio" name="intv-relation" value="no" \/>[\s\S]{0,40}<input type="radio" name="intv-relation" value="yes" \/>/,
    'a pergunta aparece no formulário da entrevista');
  const handler = page.match(/querySelector\('#submit-interview-scores-btn'\)\?\.addEventListener\('click', async \(\) => \{([\s\S]*?)sb\.rpc\('submit_interview_scores'/);
  assert.ok(handler, 'o envio da nota da entrevista');
  assert.match(handler[1], /^\s*if \(!\(await declareNoRelation\(scoringDiv!, 'intv', row\.id\)\)\) return;/,
    'a primeira coisa do envio é declarar "não"; sem resposta, não envia');
  assert.match(page, /wireRelationYes\(scoringDiv, 'intv', row\.id, \(\) => loadInterviewForm\(row\)\);/, 'o "sim" retira e avisa');
});

test('D1: os dois caminhos do MCP exigem relationship=none e declaram antes de submit_interview_scores', () => {
  const ef = readFileSync(resolve(ROOT, 'supabase/functions/nucleo-mcp/index.ts'), 'utf8');
  const modo = ef.match(/case "interview_scores":([\s\S]*?)source = "submit_interview_scores"; break;/);
  assert.ok(modo, 'evaluation_submit mode interview_scores');
  assert.match(modo[1], /if \(params\.relationship !== "none"\) return invalid\(/, 'o modo recusa sem relationship=none');
  assert.match(modo[1], /sb\.rpc\("declare_interview_relationship", \{ p_interview_id: params\.interview_id, p_has_relation: false \}\)[\s\S]*sb\.rpc\("submit_interview_scores"/,
    'o modo declara "não" pela entrevista antes de enviar');
  assert.doesNotMatch(modo[1], /sb\.from\("selection_interviews"\)/, 'selection_interviews é só por RPC: o modo não lê a tabela');
  const tool = ef.match(/mcp\.registerTool\("submit_interview_scores"[\s\S]*?const \{ data, error \} = await sb\.rpc\("submit_interview_scores"/);
  assert.ok(tool, 'ferramenta submit_interview_scores');
  const confirma = tool[0].slice(tool[0].indexOf('if (params.confirm !== true)'));
  const depoisDoPreview = confirma.slice(confirma.indexOf('Re-call submit_interview_scores with confirm=true'));
  assert.match(depoisDoPreview, /if \(params\.relationship !== "none"\) \{[\s\S]*?return err\(/, 'a ferramenta recusa o confirm sem relationship=none');
  assert.match(depoisDoPreview, /sb\.rpc\("declare_interview_relationship", \{ p_interview_id: params\.interview_id, p_has_relation: false \}\)/,
    'a ferramenta declara "não" pela entrevista antes de enviar');
});
