/**
 * Contract: #3382 — notas da entrevista do dono da vaga, independentes do fit.
 *
 * O dono da vaga de linha envia o fit antes da entrevista, e o fit enviado trava. Aqui ele anota por candidatura:
 *   - só o dono escreve (mesma regra de get_my_opening_setup), com o portão de iniciativa confidencial, o conflito
 *     de interesse, a candidatura aberta e a declaração de relação "não" da #3352;
 *   - o registro guarda a mudança, nunca o texto;
 *   - o dono lê as próprias notas, a gestão lê todas, e cada leitura grava no pii_access_log;
 *   - a tabela é só por RPC (deny-all, sem grant a anon e authenticated);
 *   - a LGPD apaga as notas junto com o resto da pessoa;
 *   - a aba Entrevistas declara a relação antes de gravar e não grava com "sim".
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { latestFunctionCapture, maskJsComments, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const body = (name) => {
  const cap = latestFunctionCapture(ROOT, name);
  assert.ok(cap, `${name} was not captured by any migration`);
  return maskLineComments(cap.body).replace(/\s+/g, ' ');
};
const MIG_FILE = readdirSync(join(ROOT, 'supabase/migrations')).filter((f) => f.endsWith('_3382_notas_da_entrevista_do_dono.sql')).sort().pop();
const MIG = MIG_FILE ? maskLineComments(readFileSync(join(ROOT, 'supabase/migrations', MIG_FILE), 'utf8')).replace(/\s+/g, ' ') : '';
const PAGINA = readFileSync(join(ROOT, 'src/pages/minhas-vagas.astro'), 'utf8');
const SCRIPT = maskJsComments(PAGINA.slice(PAGINA.indexOf('<script>'))).replace(/\s+/g, ' ');

test('#3382 N1 only the vacancy owner writes, behind the confidential gate', () => {
  const b = body('set_opening_interview_notes');
  assert.match(b, /IF v_opp\.opportunity_id IS NULL OR v_opp\.initiative_id IS NULL OR NOT \(v_opp\.interview_owner_member_id = v_caller OR EXISTS \(SELECT 1 FROM public\.engagements e WHERE e\.person_id = v_person AND e\.initiative_id = v_opp\.initiative_id AND e\.role = 'leader' AND e\.status = 'active'\)\) OR NOT public\.rls_can_see_initiative\(v_opp\.initiative_id\) THEN RETURN jsonb_build_object\('ok', false, 'reason', 'not_authorized'\);/,
    'the write must refuse anyone but the owner, and a confidential initiative the caller cannot see');
});

test('#3382 N2 the write refuses conflict of interest, a closed application and a missing "no" declaration', () => {
  const b = body('set_opening_interview_notes');
  assert.match(b, /IF public\.selection_coi_recused\(v_caller, v_app\.cycle_id\) THEN RETURN jsonb_build_object\('ok', false, 'reason', 'recused_conflict_of_interest'\);/);
  assert.match(b, /IF v_app\.status IN \('approved', 'rejected', 'converted', 'withdrawn', 'cancelled', 'waitlist'\) THEN RETURN jsonb_build_object\('ok', false, 'reason', 'application_closed'/);
  assert.match(b, /IF NOT EXISTS \(SELECT 1 FROM public\.selection_relationship_declarations d WHERE d\.application_id = p_application_id AND d\.evaluator_member_id = v_caller AND d\.has_relation = false\) THEN RETURN jsonb_build_object\('ok', false, 'reason', 'relationship_declaration_required'\);/);
  assert.match(b, /IF v_app\.id IS NULL OR v_app\.anonymized_at IS NOT NULL THEN RETURN jsonb_build_object\('ok', false, 'reason', 'not_found'\);/);
});

test('#3382 N3 the audit row records the change, never the text', () => {
  const b = body('set_opening_interview_notes');
  const i = b.indexOf("'selection.owner_interview_notes_set'");
  assert.ok(i >= 0, 'the write must audit');
  const audit = b.slice(i, b.indexOf(');', b.indexOf("jsonb_build_object('issue', 3382", i)) + 2);
  assert.ok(!/v_novo\s*[,)]|p_notes/.test(audit.replace(/length\(v_novo\)|v_novo IS NOT NULL/g, '')), 'the audit row must not carry the note text');
});

test('#3382 N4 the owner reads only their own notes; management reads all; every read is logged', () => {
  const b = body('get_opening_interview_notes');
  assert.match(b, /IF NOT \(v_dono OR v_gestao\) THEN RETURN jsonb_build_object\('error', 'Unauthorized'\);/);
  assert.match(b, /AND \(v_gestao OR n\.author_member_id = v_caller\)/, 'an owner must not read another author');
  assert.match(b, /LOOP PERFORM public\._log_opening_application_access\(v_r\.application_id, v_caller, ARRAY\['interview_notes'\], 'get_opening_interview_notes'\);/,
    'each returned note must be logged before it is added');
  assert.match(b, /OR NOT public\.rls_can_see_initiative\(v_opp\.initiative_id\) THEN RETURN jsonb_build_object\('error', 'Unauthorized'\);/);
  assert.match(b, /IF public\.selection_coi_recused\(v_caller, v_opp\.cycle_id\) THEN RETURN jsonb_build_object\('error', 'recused_conflict_of_interest'\);/);
});

test('#3382 N5 the table is reachable only through the RPCs', () => {
  assert.match(MIG, /CREATE POLICY selection_owner_interview_notes_deny_all ON public\.selection_owner_interview_notes FOR ALL USING \(false\);/);
  assert.match(MIG, /REVOKE ALL ON TABLE public\.selection_owner_interview_notes FROM anon;/);
  assert.match(MIG, /REVOKE ALL ON TABLE public\.selection_owner_interview_notes FROM authenticated;/);
  for (const f of ['set_opening_interview_notes\\(uuid, text\\)', 'get_opening_interview_notes\\(text\\)']) {
    assert.match(MIG, new RegExp(`REVOKE ALL ON FUNCTION public\\.${f} FROM PUBLIC, anon;`), `${f} must not be callable by anon`);
  }
});

test('#3382 N6 LGPD erasure deletes the notes', () => {
  assert.match(body('_erase_application_pii'), /DELETE FROM public\.selection_owner_interview_notes WHERE application_id = p_application_id;/);
});

test('#3382 N7 the screen declares "no" before writing and never writes on "yes"', () => {
  assert.match(SCRIPT, /if \(rel === 'yes'\) \{ marca\(msg, P\('relationBlocked'\), false\); return; \} if \(rel !== 'no'\) \{ marca\(msg, P\('relationRequired'\), false\); return; \}/,
    'only an explicit "no" goes on to the server');
  assert.match(SCRIPT, /const dec = await sb\.rpc\('declare_evaluator_relationship', \{ p_application_id: id, p_has_relation: false \}\); if \(dec\.error \|\| dec\.data\?\.error \|\| dec\.data\?\.success === false\) \{ marca\(msg, P\('notesFailed'\), false\); return; \} const \{ data, error \} = await sb\.rpc\('set_opening_interview_notes'/,
    'the declaration must succeed before the note is written');
});
