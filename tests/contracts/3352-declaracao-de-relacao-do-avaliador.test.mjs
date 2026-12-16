/**
 * #3352: antes da nota, a pessoa que avalia declara se tem relação pessoal ou profissional com quem se candidatou.
 *
 * - submit_evaluation só aceita a nota com a declaração "não" daquele avaliador naquela candidatura;
 * - declare_evaluator_relationship: "sim" retira a atribuição vigente com motivo, registra no audit log e avisa a
 *   gestão; "sim" não volta para "não" pela tela;
 * - o aviso é imediato no helper e no catálogo da ADR-0022, e não leva nome de candidato;
 * - get_pilot_decision_proposal mostra, por candidatura, quantas notas e quantas têm a declaração "não";
 * - as duas telas e o MCP perguntam antes de enviar.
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

test('#3352: submit_evaluation recusa a nota sem a declaração "não", antes de gravar', () => {
  const { file, body } = latest('submit_evaluation');
  const gate = body.match(
    /IF NOT EXISTS \(SELECT 1 FROM public\.selection_relationship_declarations d\s+WHERE d\.application_id = p_application_id AND d\.evaluator_member_id = v_caller\.id\s+AND d\.has_relation = false\) THEN([\s\S]*?)\n  END IF;/,
  );
  assert.ok(gate, `${file}: o portão lê a declaração "não" do próprio avaliador nesta candidatura`);
  const ramo = gate[1];
  assert.match(ramo, /AND d\.has_relation = true\) THEN\s+RAISE EXCEPTION 'Você declarou relação/,
    `${file}: quem declarou "sim" recebe a recusa própria`);
  assert.match(ramo, /END IF;\s+RAISE EXCEPTION 'Antes da nota, responda/,
    `${file}: sem declaração nenhuma, a nota é recusada`);
  const iInsert = body.search(/INSERT INTO public\.selection_evaluations/);
  assert.ok(iInsert > gate.index, `${file}: o portão vem antes de gravar a nota`);
});

test('#3352: "sim" retira a atribuição, registra e avisa a gestão; "sim" não volta para "não"', () => {
  const { file, body } = latest('declare_evaluator_relationship');
  assert.match(body, /SECURITY DEFINER/, `${file}: SECURITY DEFINER`);
  assert.match(body,
    /IF v_prev IS TRUE AND p_has_relation IS FALSE THEN\s+RETURN jsonb_build_object\('error'/,
    `${file}: a declaração "sim" não se desfaz pela tela`);
  // Só quem pode avaliar declara.
  assert.match(body,
    /IF NOT \(\s+EXISTS \(SELECT 1 FROM public\.selection_committee c WHERE c\.cycle_id = v_app\.cycle_id AND c\.member_id = v_caller\)\s+OR EXISTS \(SELECT 1 FROM public\.selection_evaluation_assignments x\s+WHERE x\.application_id = p_application_id AND x\.evaluator_member_id = v_caller AND x\.withdrawn_at IS NULL\)\s+OR public\.can_by_member\(v_caller, 'manage_platform'\)\s+(?:OR EXISTS \(SELECT 1 FROM public\.selection_interviews si\s+WHERE si\.application_id = p_application_id AND v_caller = ANY\(si\.interviewer_ids\)\)\s+)?\) THEN\s+RETURN jsonb_build_object\('error', 'Unauthorized'\);/,
    `${file}: declara quem é do comitê, quem tem atribuição vigente, a gestão ou (D1) quem entrevista`);
  const iNao = body.search(/IF NOT p_has_relation THEN\s+RETURN jsonb_build_object\('success', true, 'has_relation', false\);/);
  assert.ok(iNao >= 0, `${file}: "não" só registra`);
  const sim = body.slice(iNao);
  assert.match(sim,
    /UPDATE public\.selection_evaluation_assignments x\s+SET withdrawn_at = now\(\),\s+withdrawn_reason = '[^']+'\s+WHERE x\.application_id = p_application_id AND x\.evaluator_member_id = v_caller AND x\.withdrawn_at IS NULL/,
    `${file}: "sim" retira a atribuição vigente dessa pessoa nesta candidatura, com motivo`);
  assert.match(sim, /INSERT INTO public\.admin_audit_log[\s\S]*?'selection_evaluator\.relationship_declared'/,
    `${file}: "sim" fica no audit log`);
  assert.match(sim,
    /PERFORM public\.create_notification\(\s+m\.id, 'selection_relationship_declared',[\s\S]*?FROM public\.members m\s+WHERE m\.is_active AND m\.auth_id IS NOT NULL AND public\.can_by_member\(m\.id, 'manage_platform'\);/,
    `${file}: o aviso vai à gestão`);
  assert.doesNotMatch(body, /applicant_name|full_name|\.email\b/, `${file}: o aviso não lê nome nem e-mail`);
});

test('#3352: o aviso é imediato no helper e no catálogo da ADR-0022', () => {
  const { body } = latest('_delivery_mode_for');
  assert.match(body, /WHEN 'selection_relationship_declared'\s+THEN 'transactional_immediate'/);
  const cat = JSON.parse(readFileSync(resolve(ROOT, 'docs/adr/ADR-0022-notification-types-catalog.json'), 'utf8'));
  assert.equal(cat.types.selection_relationship_declared?.delivery_mode, 'transactional_immediate');
});

test('#3352: a proposta de decisão conta as notas e as que têm a declaração "não"', () => {
  const { file, body } = latest('get_pilot_decision_proposal');
  assert.match(body,
    /'relationship_declaration', \(SELECT jsonb_build_object\(\s+'notes', count\(\*\),\s+'declared_no', count\(\*\) FILTER \(WHERE EXISTS \(\s+SELECT 1 FROM public\.selection_relationship_declarations d\s+WHERE d\.application_id = e\.application_id AND d\.evaluator_member_id = e\.evaluator_id\s+AND d\.has_relation = false\)\)\)\s+FROM public\.selection_evaluations e\s+WHERE e\.application_id = p\.application_id AND e\.evaluation_type IN \('objective', 'fit'\)\s+AND e\.submitted_at IS NOT NULL\)/,
    `${file}: por candidatura, total de notas enviadas e quantas têm a declaração "não"`);
});

test('#3352: as telas e o MCP perguntam antes de enviar', () => {
  const minhas = readFileSync(resolve(ROOT, 'src/pages/minhas-avaliacoes.astro'), 'utf8');
  const iCheck = minhas.search(/const relation = body\.querySelector<HTMLInputElement>\('input\[name="me-relation"\]:checked'\)\?\.value;\s+if \(relation !== 'no'\) \{/);
  const iDecl = minhas.search(/sb\.rpc\('declare_evaluator_relationship', \{\s+p_application_id: applicationId, p_has_relation: false,/);
  const iSubmit = minhas.search(/sb\.rpc\('submit_evaluation'/);
  assert.ok(iCheck >= 0 && iDecl > iCheck && iSubmit > iDecl, 'minhas-avaliacoes: pergunta, declara "não", depois envia');
  assert.match(minhas, /sb\.rpc\('declare_evaluator_relationship', \{\s+p_application_id: applicationId, p_has_relation: true,/,
    'minhas-avaliacoes: "sim" é declarado na hora');

  const admin = readFileSync(resolve(ROOT, 'src/pages/admin/selection.astro'), 'utf8');
  assert.equal((admin.match(/if \(!\(await declareNoRelation\((?:container|leaderContainer), '(?:eval|leader)', applicationId\)\)\) return;/g) || []).length, 2,
    'admin/selection: os dois envios passam pela declaração');
  assert.match(admin, /async function declareNoRelation[\s\S]*?if \(v !== 'no'\) \{[\s\S]*?return false;[\s\S]*?p_has_relation: false/);

  const mcp = readFileSync(resolve(ROOT, 'supabase/functions/nucleo-mcp/index.ts'), 'utf8');
  const iGate = mcp.search(/if \(params\.relationship !== "none"\) return invalid\("mode='submit' requires relationship='none'/);
  const iMcpDecl = mcp.search(/sb\.rpc\("declare_evaluator_relationship", \{ p_application_id: params\.application_id, p_has_relation: false \}\)/);
  const iMcpSubmit = mcp.search(/sb\.rpc\("submit_evaluation", \{ p_application_id: params\.application_id/);
  assert.ok(iGate >= 0 && iMcpDecl > iGate && iMcpSubmit > iMcpDecl, 'MCP: exige relationship=none, declara, depois envia');

  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const dict = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8');
    for (const k of ['question', 'hint', 'no', 'yes', 'required', 'yesConfirm', 'yesDone']) {
      assert.match(dict, new RegExp(`'myEvals\\.relation\\.${k}': '`), `${lang}: myEvals.relation.${k}`);
    }
  }
});
