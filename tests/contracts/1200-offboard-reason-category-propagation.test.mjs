/**
 * #1200 — the offboard reason category must reach member_offboarding_records.
 *
 * Root cause (2ª reincidência: T7 03/07, member A 08/07): the MCP wrapper and the deployed EF both
 * propagate p_reason_category to admin_offboard_member correctly, but the record used to be written
 * only by trg_offboarding_stub (AFTER UPDATE OF member_status), which infers the category from
 * members.status_change_reason ('^[a-z_]+:\s' prefix) and lands on 'other' whenever a free-text
 * detail is passed — for EVERY caller, direct RPC included.
 *
 * Fix (mig 20260805000375): admin_offboard_member is the authoritative writer — it inserts the
 * record with the FK-validated caller category BEFORE the members UPDATE, so the trigger's EXISTS
 * guard skips its inference stub. Trigger stays as fallback for status changes that bypass the RPC.
 *
 * Static guards (offline) over the migration + EF wrapper source. Non-no-op: against the pre-#1200
 * bodies these fail — no INSERT INTO member_offboarding_records existed in admin_offboard_member.
 * The behavioral proof was run live via RAISE-rollback smoke (documented in the PR):
 *   BEFORE mig 375: offboard with 'end_of_cycle' + free detail → record 'other'
 *   AFTER  mig 375: same call → record 'end_of_cycle'; invalid category → 'other' (#449a; since #2111 it is refused)
 * Live==file is enforced by the Phase C body-drift gate.
 *
 * Cross-ref: #1200, #449a (never-crash stub), #1022 (offboard targets), mig 20260805000078 (trigger).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const R = (p) => { const f = join(__dirname, p); return existsSync(f) ? readFileSync(f, 'utf8') : ''; };

const MIG = latestFunctionCapture(process.cwd(), 'admin_offboard_member').block; // a definição vigente (#1932)
const EF = R('../../supabase/functions/nucleo-mcp/index.ts');
// executable SQL only (strip `-- ...` comment lines; the header narrates the old 'other' behavior).
const code = MIG.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');

test('#1200/#1571 a definição vigente é a que recebe a data efetiva', () => {
  assert.match(MIG.replace(/\s+/g, ' '), /^CREATE OR REPLACE FUNCTION public\.admin_offboard_member\( p_member_id uuid, p_new_status text, p_reason_category text, p_reason_detail text DEFAULT NULL::text, p_reassign_to uuid DEFAULT NULL::uuid, p_effective_date date DEFAULT NULL::date \)/);
});

// #2111 (GP 23/12/2026): o corpo vivo recusa motivo fora da lista antes de escrever, em vez de cair em 'other'.
const VIVO = maskLineComments(latestFunctionCapture(process.cwd(), 'admin_offboard_member').body).replace(/\s+/g, ' ');

test('#1200/#2111 a RPC grava o motivo escolhido e recusa o que não está na lista, antes de qualquer escrita', () => {
  const recusa = VIVO.match(/SELECT code INTO v_reason_code FROM public\.offboard_reason_categories WHERE code = p_reason_category AND is_active; IF v_reason_code IS NULL THEN RETURN jsonb_build_object\('error',/);
  assert.ok(recusa, 'motivo fora da lista não é recusado');
  assert.ok(recusa.index < VIVO.search(/\b(INSERT INTO|UPDATE) public\./), 'a recusa vem depois de uma escrita');
  assert.equal((VIVO.match(/v_reason_code\s*:=/g) || []).length, 0, 'o motivo é trocado depois de validado');
  assert.match(VIVO, /INSERT INTO public\.member_offboarding_records \([^)]*\) VALUES \( p_member_id, v_effective_ts, v_caller\.id, v_reason_code,[\s\S]*?ON CONFLICT \(member_id\) DO NOTHING;/);
  assert.ok(VIVO.indexOf('INSERT INTO public.member_offboarding_records') < VIVO.indexOf('UPDATE public.members SET'));
});

test('#1200 record insert runs BEFORE the members UPDATE (trigger EXISTS guard must skip the stub)', () => {
  const insertAt = code.indexOf('INSERT INTO public.member_offboarding_records');
  const updateAt = code.indexOf('UPDATE public.members SET');
  assert.ok(insertAt > -1 && updateAt > -1, 'both statements must exist in the body');
  assert.ok(insertAt < updateAt,
    'the record insert must precede the members UPDATE, otherwise trg_offboarding_stub writes the inferred stub first');
});

test('#1200 trigger fallback stays intact — migration must not touch the stub path', () => {
  assert.doesNotMatch(code, /_offboarding_create_stub/,
    'the #449a inference stub must NOT be redefined here (it remains the fallback for non-RPC status changes)');
  assert.doesNotMatch(code, /DROP TRIGGER/i, 'trg_offboarding_stub must not be dropped');
});

test('#1200 MCP wrapper propagates reason_category to the RPC (no hardcode regression)', () => {
  assert.ok(EF, 'nucleo-mcp/index.ts missing at expected path');
  const call = EF.match(/sb\.rpc\("admin_offboard_member",\s*\{[\s\S]*?\}\)/);
  assert.ok(call, 'wrapper must dispatch via sb.rpc("admin_offboard_member", {...})');
  assert.match(call[0], /p_reason_category:\s*params\.reason_category/,
    'wrapper must pass the caller-supplied reason_category through');
  assert.doesNotMatch(call[0], /p_reason_category:\s*['"]/,
    'wrapper must not hardcode a reason_category literal');
});
