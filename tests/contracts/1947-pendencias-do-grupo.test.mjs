/**
 * #1947: pendências do grupo na tela da reunião.
 *   A. a leitura só devolve ação aberta do mesmo grupo, até a data da reunião, com os portões de visibilidade;
 *   B. só encerra quem enxerga E gere a reunião de origem, e a recusa vem antes da escrita;
 *      Sem iniciativa (Liderança, Geral), o grupo é o tipo da reunião e só a gestão encerra;
 *   C. anon não executa nenhuma das duas;
 *   D. encerrar ação sem responsável não pontua quem clicou;
 *   E. o quadro aparece no detalhe da reunião e no editor de ata, e só mostra os botões a quem pode encerrar.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const norm = (s) => maskLineComments(s).replace(/\s+/g, ' ');
const corpo = (n) => norm(latestFunctionCapture(ROOT, n).block);
const tela = (p) => maskJsComments(readFileSync(p, 'utf8')).replace(/\s+/g, ' ');

test('A. a leitura recusa quem não enxerga e limita ao grupo, à data e ao que está aberto', () => {
  const b = corpo('get_group_pending_actions');
  assert.match(b, /IF v_caller IS NULL OR NOT public\.rls_is_authoritative_member\(\) THEN RETURN jsonb_build_object\('error', 'event_not_found'\);/);
  assert.match(b, /IF v_event\.id IS NULL OR NOT public\.rls_can_see_initiative\(v_event\.initiative_id\) OR NOT public\.rls_can_see_event_tier\(v_event\.visibility, v_event\.initiative_id, v_event\.id\) THEN RETURN jsonb_build_object\('error', 'event_not_found'\);/);
  assert.match(b, /WHERE \(o\.initiative_id = v_event\.initiative_id OR \(v_event\.initiative_id IS NULL AND o\.initiative_id IS NULL AND v_event\.type IN \('lideranca', 'geral'\) AND o\.type = v_event\.type\)\) AND o\.date <= v_event\.date AND a\.status = 'open' AND a\.kind <> 'decision' AND public\.rls_can_see_event_tier\(o\.visibility, o\.initiative_id, o\.id\) AND \(a\.board_item_id IS NULL OR public\.rls_can_see_item\(a\.board_item_id\)\);/);
  assert.match(b, /'can_close', public\._manage_event_scope_ok\(v_caller, p_event_id\) AND \(v_event\.initiative_id IS NOT NULL OR public\.can_by_member\(v_caller, 'manage_platform'\)\)\)/);
});

test('B. encerra só quem enxerga e gere a reunião de origem, com motivo quando não foi feita', () => {
  const b = corpo('close_group_action_item');
  assert.match(b, /IF v_origem\.id IS NULL OR NOT public\.rls_can_see_initiative\(v_origem\.initiative_id\) OR NOT public\.rls_can_see_event_tier\(v_origem\.visibility, v_origem\.initiative_id, v_origem\.id\) OR \(v_origem\.board_item_id IS NOT NULL AND NOT public\.rls_can_see_item\(v_origem\.board_item_id\)\) OR NOT public\._manage_event_scope_ok\(v_caller, v_origem\.id\) OR \(v_origem\.initiative_id IS NULL AND NOT public\.can_by_member\(v_caller, 'manage_platform'\)\) THEN RETURN jsonb_build_object\('success', false, 'error', 'not_found_or_closed'\); END IF;.*IF p_outcome = 'cancelled' AND v_note IS NULL THEN RETURN jsonb_build_object\('success', false, 'error', 'reason_required'\); END IF;.*UPDATE public\.meeting_action_items a SET status = p_outcome, resolved_at = now\(\), resolved_by = v_caller, resolution_note = v_note, updated_at = now\(\) WHERE a\.id = p_action_item_id AND a\.status = 'open' AND a\.kind <> 'decision'/);
  assert.equal(b.split('UPDATE public.').length - 1, 1, 'há outra escrita');
});

test('C. anon não executa', () => {
  const mig = norm(readFileSync(join(ROOT, 'supabase/migrations', latestFunctionCapture(ROOT, 'close_group_action_item').file), 'utf8'));
  assert.match(mig, /REVOKE ALL ON FUNCTION public\.get_group_pending_actions\(uuid\) FROM PUBLIC, anon;/);
  assert.match(mig, /REVOKE ALL ON FUNCTION public\.close_group_action_item\(uuid, text, text\) FROM PUBLIC, anon;/);
});

test('D. encerrar ação sem responsável não pontua', () => {
  assert.match(corpo('trg_meeting_action_resolved_xp'),
    /BEGIN IF TG_OP = 'UPDATE' AND NEW\.assignee_id IS NULL THEN RETURN NEW; END IF; IF NEW\.resolved_at IS NOT NULL/);
});

test('E. o quadro está nas duas telas e só oferece encerrar a quem pode', () => {
  const q = tela('src/components/meetings/GroupPendingActions.tsx');
  assert.match(q, /rpc\('get_group_pending_actions', \{ p_event_id: eventId \}\)/);
  assert.match(q, /setPodeEncerrar\(data\.can_close === true\)/);
  assert.match(q, /\{podeEncerrar && \( <ActionCloseControls id=\{it\.id\} rpc="close_group_action_item"/);
  assert.match(tela('src/components/meetings/MeetingsPage.tsx'), /\{selectedEventId && <GroupPendingActions key=\{selectedEventId\} eventId=\{selectedEventId\}/);
  assert.match(tela('src/components/events/EventMinutesEditor.tsx'), /\{isMinutes && <GroupPendingActions eventId=\{eventId\}/);
});
