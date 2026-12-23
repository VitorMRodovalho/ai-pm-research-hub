/**
 * Contract: #2111 — a data do desligamento é a do pedido, e uma data gravada errada tem conserto.
 *   T  a tela manda a data escolhida, vazia ao abrir para cada pessoa, e nunca futura;
 *   A  amend_offboarding_date: portão, data, justificativa e início do vínculo recusam antes de escrever; o cadastro e
 *      os vínculos só acompanham quando guardam a mesma data; tudo fica na auditoria;
 *   M  "Falta de participação" está na lista, não é falta do voluntário e permite voltar, e o MCP a aceita.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { latestFunctionCapture, maskJsComments, maskLineComments } from '../helpers/guard-pin-staleness.mjs';
import { dbFetch } from '../helpers/db-fetch.mjs';

const TELA = maskJsComments(readFileSync('src/components/admin/members/MemberListIsland.tsx', 'utf8')).replace(/\s+/g, ' ');
const A = maskLineComments(latestFunctionCapture(process.cwd(), 'amend_offboarding_date').body).replace(/\s+/g, ' ');

test('#2111 T: a data do pedido vai na chamada e não passa de uma pessoa para outra', () => {
  assert.match(TELA, /sb\.rpc\('admin_offboard_member', \{[^}]*p_effective_date: offboardDate \|\| null, \}\)/);
  assert.match(TELA, /const openOffboard = \(m: MemberRow\) => \{\s*setOffboardMember\(m\);[^}]*setOffboardDate\(''\);/);
  assert.match(TELA, /<input id="offboard-date" type="date" value=\{offboardDate\} max=\{hojeBrasilia\(\)\}/);
  assert.match(TELA, /setTransitions\(\[\]\); setExitDate\(null\); setAmendDate\(''\); setAmendWhy\(''\); setAmendMsg\(null\); void loadExitDate\(m\.id\);/);
  assert.match(TELA, /if \(error \|\| data\?\.ok !== true\) \{ setAmendMsg\(\{ ok: false,/);
});

test('#2111 A: as recusas vêm antes de escrever', () => {
  assert.match(A, /IF v_caller IS NULL OR NOT public\.can_by_member\(v_caller, 'manage_member'\) THEN RETURN jsonb_build_object\('ok', false, 'reason', 'not_authorized'\); END IF; IF p_new_date IS NULL OR p_new_date > CURRENT_DATE THEN RETURN jsonb_build_object\('ok', false, 'reason', 'invalid_date'\); END IF; IF length\(v_just\) < 10 THEN RETURN jsonb_build_object\('ok', false, 'reason', 'justification_required'\);/);
  const inicio = A.match(/e\.status = 'offboarded' AND e\.end_date = v_old AND e\.start_date > p_new_date\) THEN RETURN jsonb_build_object\('ok', false, 'reason', 'before_engagement_start'\);/);
  assert.ok(inicio && inicio.index < A.search(/\bUPDATE public\./));
});

test('#2111 A: cadastro e vínculos só mudam se guardam a data antiga, e a auditoria leva a justificativa', () => {
  assert.match(A, /UPDATE public\.members SET offboarded_at = p_new_date::timestamptz, updated_at = now\(\) WHERE id = p_member_id AND member_status IN \('alumni', 'inactive'\) AND offboarded_at::date = v_old;/);
  assert.match(A, /UPDATE public\.engagements SET end_date = p_new_date, updated_at = now\(\) WHERE person_id = v_member\.person_id AND status = 'offboarded' AND end_date = v_old;/);
  assert.match(A, /VALUES \(v_caller, 'offboarding\.date_amended', 'member', p_member_id, jsonb_build_object\('before', v_old, 'after', p_new_date\), jsonb_build_object\([^;]*'justification', v_just,/);
});

test('#2111 M: o MCP aceita os motivos novos nas três ferramentas', () => {
  const mcp = readFileSync('supabase/functions/nucleo-mcp/index.ts', 'utf8');
  const listas = [...mcp.matchAll(/reason_category(?:_code)?: z\.enum\(\[([^\]]+)\]\)/g)].map((m) => m[1]);
  assert.equal(listas.length, 3);
  for (const l of listas) assert.match(l, /"low_participation","membership_lapse"/);
});

test('#2111 C: o certificado de alumni não imprime o motivo da saída', () => {
  const o = maskLineComments(latestFunctionCapture(process.cwd(), 'admin_offboard_member').body).replace(/\s+/g, ' ');
  const cert = o.match(/INSERT INTO public\.certificates \([^)]*\) VALUES \([\s\S]*?RETURNING id INTO v_certificate_id;/)?.[0];
  assert.match(cert, /Saída amigável em ' \|\| to_char\(v_effective_ts, 'DD\/MM\/YYYY'\) \|\| '\. Elegível/);
  assert.doesNotMatch(cert, /v_reason|p_reason/);
});

const URL_ = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ANON = process.env.PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
test('#2111 V: a lista tem o motivo novo, e anon não executa nenhuma das duas', { skip: URL_ && KEY && ANON ? false : 'requer SUPABASE_URL e chaves' }, async () => {
  const c = await (await dbFetch(`${URL_}/rest/v1/offboard_reason_categories?code=eq.low_participation&select=is_active,is_system_only,is_volunteer_fault,preserves_return_eligibility`,
    { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } })).json();
  assert.deepEqual(c, [{ is_active: true, is_system_only: false, is_volunteer_fault: false, preserves_return_eligibility: true }]);
  const nil = '00000000-0000-0000-0000-000000000000';
  for (const [fn, body] of [['amend_offboarding_date', { p_member_id: nil, p_new_date: '2026-01-01', p_justification: 'x' }],
    ['admin_offboard_member', { p_member_id: nil, p_new_status: 'alumni', p_reason_category: 'other' }]]) {
    const r = await dbFetch(`${URL_}/rest/v1/rpc/${fn}`, { method: 'POST',
      headers: { apikey: ANON, Authorization: `Bearer ${ANON}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.match(await r.text(), /"code":"42501"/, fn);
  }
});
