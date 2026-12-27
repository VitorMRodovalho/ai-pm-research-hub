/**
 * #1947: taxa de conclusão das ações de reunião.
 *   A. só a gestão lê, e a recusa vem antes da leitura; anon não executa;
 *   B. feita e encerrada sem fazer são contas separadas, no total, por grupo e por mês;
 *   C. nenhum dado de pessoa sai da função;
 *   D. a tela mostra as duas taxas sobre o mesmo total, está no painel e some para quem não pode ver.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const norm = (s) => maskLineComments(s).replace(/\s+/g, ' ');
const cap = latestFunctionCapture(ROOT, 'get_meeting_actions_completion');
const b = norm(cap.block);
const tela = maskJsComments(readFileSync('src/components/admin/MeetingActionsCompletionWidget.tsx', 'utf8')).replace(/\s+/g, ' ');

test('A. só a gestão lê', () => {
  const m = b.match(/IF v_caller IS NULL OR NOT public\.can_by_member\(v_caller, 'manage_platform'\) THEN RETURN jsonb_build_object\('error', 'forbidden'\); END IF;/);
  assert.ok(m, 'o portão da gestão sumiu');
  assert.ok(m.index < b.indexOf('public.meeting_action_items'), 'a leitura vem antes do portão');
  assert.match(norm(readFileSync(join(ROOT, 'supabase/migrations', cap.file), 'utf8')),
    /REVOKE ALL ON FUNCTION public\.get_meeting_actions_completion\(\) FROM PUBLIC, anon;/);
});

test('B. feita e encerrada sem fazer nunca se somam', () => {
  assert.equal(b.match(/count\(\*\) FILTER \(WHERE status = 'done'\)/g)?.length, 2, 'total e grupo contam feitas só por done');
  assert.equal(b.match(/count\(\*\) FILTER \(WHERE status = 'cancelled'\)/g)?.length, 2, 'total e grupo contam sem fazer só por cancelled');
  assert.match(b, /SELECT mes_fim, 0, \(status = 'done'\)::int, \(status = 'cancelled'\)::int FROM base/);
  assert.match(b, /WHERE a\.kind = 'action' AND a\.status IN \('open', 'done', 'cancelled'\) AND public\.rls_can_see_initiative\(e\.initiative_id\)/);
});

test('C. nenhum dado de pessoa', () => {
  assert.doesNotMatch(b, /assignee|resolved_by|created_by|description|resolution_note/);
});

test('D. a tela mostra as duas taxas e só existe para a gestão', () => {
  assert.match(tela, /\{pct\(totals\.done, totals\.total\)\}/);
  assert.match(tela, /\{pct\(totals\.cancelled, totals\.total\)\}/);
  assert.match(tela, /data\?\.error === 'forbidden'\) return;/);
  assert.match(tela, /if \(!dados\) return null;/);
  assert.match(readFileSync('src/pages/admin/index.astro', 'utf8'), /<MeetingActionsCompletionWidget client:load lang=\{lang\} \/>/);
});
