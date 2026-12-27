/**
 * #1947: o dono encerra a própria ação de reunião.
 *   A1. close_my_action_item só alcança ação aberta de quem chama, e grava quem encerrou;
 *   A2. sem execução exige motivo, antes de qualquer escrita;
 *   A3. fechada a anon;
 *   B.  encerrar sem execução não pontua;
 *   C.  a tela oferece os dois desfechos e chama a função com o escolhido.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const norm = (s) => maskLineComments(s).replace(/\s+/g, ' ');
const corpo = (n) => norm(latestFunctionCapture(ROOT, n).block);
const tsx = (p) => maskJsComments(readFileSync(p, 'utf8')).replace(/\s+/g, ' ');
const WIDGET = tsx('src/components/workspace/MyActionItemsWidget.tsx');
const TELA = tsx('src/components/shared/ActionCloseControls.tsx');

test('A1. a escrita amarra id, dono e estado aberto, com quem encerrou', () => {
  const b = corpo('close_my_action_item');
  assert.match(b, /SELECT m\.id INTO v_caller FROM public\.members m WHERE m\.auth_id = auth\.uid\(\); IF v_caller IS NULL THEN RAISE EXCEPTION/);
  assert.match(b, /UPDATE public\.meeting_action_items a SET status = p_outcome, resolved_at = now\(\), resolved_by = v_caller, resolution_note = v_note, updated_at = now\(\) WHERE a\.id = p_action_item_id AND a\.assignee_id = v_caller AND a\.status = 'open' RETURNING a\.id INTO v_id; IF v_id IS NULL THEN RETURN jsonb_build_object\('success', false, 'error', 'not_found_or_closed'\);/);
  assert.equal(b.split('UPDATE public.').length - 1, 1, 'há outra escrita sem o filtro do dono');
});

test('A2. só dois desfechos, e sem execução exige motivo antes de escrever', () => {
  const b = corpo('close_my_action_item');
  assert.match(b, /IF p_outcome IS NULL OR p_outcome NOT IN \('done', 'cancelled'\) THEN RETURN jsonb_build_object\('success', false, 'error', 'invalid_outcome'\); END IF; IF p_outcome = 'cancelled' AND v_note IS NULL THEN RETURN jsonb_build_object\('success', false, 'error', 'reason_required'\); END IF;.*UPDATE public\.meeting_action_items/);
});

test('A3. anon não executa', () => {
  const mig = norm(readFileSync(join(ROOT, 'supabase/migrations', latestFunctionCapture(ROOT, 'close_my_action_item').file), 'utf8'));
  assert.match(mig, /REVOKE ALL ON FUNCTION public\.close_my_action_item\(uuid, text, text\) FROM PUBLIC, anon;/);
});

test('B. encerrar sem execução não pontua', () => {
  assert.match(corpo('trg_meeting_action_resolved_xp'),
    /IF NEW\.resolved_at IS NOT NULL AND NEW\.status IS DISTINCT FROM 'cancelled' AND \(TG_OP = 'INSERT' OR OLD\.resolved_at IS NULL\) THEN [^;]*;.*PERFORM public\._grant_auto_xp\( 'action_resolved',/);
});

test('C. a tela oferece os dois desfechos e exige o motivo', () => {
  assert.match(WIDGET, /<ActionCloseControls id=\{it\.id\} rpc="close_my_action_item"/);
  assert.match(TELA, /onClick=\{\(\) => escolher\('done'\)\}[^>]*> ✓ \{minha \? t\.doneMine : t\.doneGroup\} <\/button>/);
  assert.match(TELA, /onClick=\{\(\) => escolher\('cancelled'\)\}[^>]*> \{t\.drop\} <\/button>/);
  assert.match(TELA, /if \(desfecho === 'cancelled' && !nota\.trim\(\)\) \{ setErro\(t\.errReason\); return; \}/);
  assert.match(TELA, /rpc\(rpc, \{ p_action_item_id: id, p_outcome: desfecho, p_note: nota\.trim\(\) \|\| null, \}\)/);
  assert.match(TELA, /if \(error \|\| !data\?\.success\) \{ setErro\([^;]*\); return; \}/);
});
