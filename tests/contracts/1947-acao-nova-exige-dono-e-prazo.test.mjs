/**
 * #1947: ação nova de reunião nasce com responsável e prazo.
 *   A. a recusa vale para 'action', com qualquer um dos dois ausente, e vem antes de toda escrita;
 *   B. a mensagem vai em 'error' e diz os campos e a saída, porque o MCP só repassa essa chave.
 *   C. as duas ferramentas do MCP que criam ação anunciam a exigência, em vez de dizer "opcional".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const b = maskLineComments(latestFunctionCapture(process.cwd(), 'create_action_item').block).replace(/\s+/g, ' ');
const RECUSA = /IF COALESCE\(p_kind, 'action'\) = 'action' AND \(p_assignee_id IS NULL OR p_due_date IS NULL\) THEN RETURN jsonb_build_object\( 'error', '([^;]*?)', 'missing', [^;]*\); END IF;/;

test('A. sem responsável ou sem prazo a ação é recusada antes de escrever', () => {
  const m = b.match(RECUSA);
  assert.ok(m, 'create_action_item aceita ação sem responsável ou sem prazo');
  assert.ok(m.index < b.indexOf('INSERT INTO'), 'a recusa vem depois da escrita');
});

test('B. a recusa diz o que falta e a saída, na chave que o MCP repassa', () => {
  const msg = b.match(RECUSA)[1];
  for (const p of ['assignee_id', 'due_date', 'kind=followup']) assert.ok(msg.includes(p), `a mensagem não cita ${p}`);
  const mcp = readFileSync('supabase/functions/nucleo-mcp/index.ts', 'utf8');
  assert.match(mcp, /if \(\(data as any\)\?\.error\) \{ await logUsage\(sb, member\.id, "meeting_actions", false, \(data as any\)\.error, start\); return ok\(buildSemanticError\(\{ tool: "meeting_actions", semantic_domain: dom, code: "invalid_input", message: String\(\(data as any\)\.error\)/);
});

test('C. as duas ferramentas anunciam responsável e prazo obrigatórios para ação', () => {
  const mcp = readFileSync('supabase/functions/nucleo-mcp/index.ts', 'utf8');
  for (const nome of ['create_action_item', 'meeting_actions']) {
    const ini = mcp.search(new RegExp(`mcp\\.registerTool\\(\\s*"${nome}"`));
    assert.ok(ini > 0, `${nome} não está registrada`);
    const schema = mcp.slice(ini, mcp.indexOf('async (params', ini));
    for (const campo of ['assignee_id', 'due_date']) {
      assert.match(schema, new RegExp(`\\b${campo}: z\\.string\\(\\)\\.optional\\(\\)\\.describe\\("[^"\\n]*REQUIRED when kind='action' \\(the default\\)`),
        `${nome}.${campo} não diz que é obrigatório para ação`);
    }
    assert.ok(!schema.includes('optional assignee_id/due_date'), `${nome} ainda chama os dois de opcionais`);
  }
});
