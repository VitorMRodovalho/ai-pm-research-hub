/**
 * Contract: MCP operator surface for p238b LGPD Art. 18 §IV retroactive RPCs
 * (p239b #332 close — operator path unblock).
 *
 * Origin: p238b shipped infrastructure RPCs (`lgpd_record_retroactive_notification`
 * + `lgpd_execute_retroactive_deletion`) via migration 20260805000023. Both gate
 * on `can_by_member('manage_member')` which reads `auth.uid()` to resolve caller.
 * The service-role MCP exec_sql path cannot satisfy this gate (auth.uid() = NULL),
 * so PM had no authenticated channel to invoke the RPCs.
 *
 * p239b ships +2 MCP tools wrapping the RPCs so PM invokes from authenticated
 * MCP-Claude session (the nucleo-mcp EF routes through PM's JWT; auth.uid()
 * resolves correctly inside the RPC body):
 *   - lgpd_record_retroactive_notification — audit-row only, no confirm gate
 *   - lgpd_execute_retroactive_deletion — destructive, ADR-0018 W1 confirm gate
 *
 * Both add JS-layer canV4('manage_member') defense-in-depth (convention match
 * with analyze_application_video p199-a) — even if a downstream change removes
 * the SQL gate, the MCP layer still rejects.
 *
 * Static-only (no DB, no live HTTP). Verifies source-code invariants that survive
 * refactors: tool registrations, gate presence, confirm pattern compliance,
 * version bump consistency, and matrix coverage.
 *
 * Cross-ref:
 *   - GH #332 (operator-path enablement)
 *   - GH #221 + #218 (parent umbrella, decomposed p236)
 *   - Migration: supabase/migrations/20260805000023_p238_332_lgpd_art18_retroactive_deletion_log.sql
 *   - Sibling test: tests/contracts/lgpd-art-18-retroactive-deletion.test.mjs
 *   - ADR-0018 W1 (destructive write confirm gate)
 *   - ADR-0007 (canV4 as MCP layer V4 authority)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = process.cwd();
const EF_PATH = resolve(ROOT, 'supabase/functions/nucleo-mcp/index.ts');
const MATRIX_JSON_PATH = resolve(ROOT, 'docs/reference/mcp-tool-matrix.json');
const MATRIX_MD_PATH = resolve(ROOT, 'docs/reference/MCP_TOOL_MATRIX.md');

const EF = readFileSync(EF_PATH, 'utf8');

// Pull the full text of an mcp.registerTool block by name (greedy across multiline body).
// Stops at the matching closing `});` at the same depth.
function toolBlock(name) {
  const start = EF.indexOf(`mcp.registerTool("${name}"`);
  if (start < 0) return null;
  // Walk forward counting balanced parens to find the closer.
  let depth = 0;
  let i = start;
  let seenOpen = false;
  while (i < EF.length) {
    const ch = EF[i];
    if (ch === '(') {
      depth++;
      seenOpen = true;
    } else if (ch === ')') {
      depth--;
      if (seenOpen && depth === 0) {
        // Look for the trailing semicolon after `})`
        const semi = EF.indexOf(';', i);
        return EF.slice(start, semi >= 0 ? semi + 1 : i + 1);
      }
    }
    i++;
  }
  return null;
}

// ─── 1. Tool registrations exist ─────────────────────────────────────────────

test('p239b #332: mcp.registerTool("lgpd_record_retroactive_notification") is registered', () => {
  const block = toolBlock('lgpd_record_retroactive_notification');
  assert.ok(block, 'expected mcp.registerTool block for lgpd_record_retroactive_notification');
  assert.match(
    block,
    /lgpd_art_18_retroactive_notification/i,
    'tool description must mention the canonical context literal'
  );
});

test('p239b #332: mcp.registerTool("lgpd_execute_retroactive_deletion") is registered', () => {
  const block = toolBlock('lgpd_execute_retroactive_deletion');
  assert.ok(block, 'expected mcp.registerTool block for lgpd_execute_retroactive_deletion');
  assert.match(
    block,
    /lgpd_art_18_deletion_executed|deletion_artifacts/i,
    'tool description must mention deletion_artifacts / canonical context'
  );
});

// ─── 2. canV4('manage_member') defense-in-depth gate ─────────────────────────

test('p239b #332: lgpd_record_retroactive_notification gates on canV4(manage_member)', () => {
  const block = toolBlock('lgpd_record_retroactive_notification');
  assert.match(
    block,
    /canV4\(\s*sb\s*,\s*member\.id\s*,\s*'manage_member'\s*\)/,
    'expected JS-layer canV4(manage_member) gate'
  );
});

test('p239b #332: lgpd_execute_retroactive_deletion gates on canV4(manage_member)', () => {
  const block = toolBlock('lgpd_execute_retroactive_deletion');
  assert.match(
    block,
    /canV4\(\s*sb\s*,\s*member\.id\s*,\s*'manage_member'\s*\)/,
    'expected JS-layer canV4(manage_member) gate'
  );
});

// ─── 3. Zod input schemas correct ────────────────────────────────────────────

test('p239b #332: notification tool declares 5 params with correct Zod shapes', () => {
  const block = toolBlock('lgpd_record_retroactive_notification');
  assert.match(block, /p_application_id:\s*z\.string\(\)/);
  assert.match(block, /p_template_version:\s*z\.string\(\)/);
  assert.match(block, /p_lang:\s*z\.string\(\)/);
  assert.match(
    block,
    /p_notification_method:\s*z\.enum\(\[\s*"email"\s*,\s*"whatsapp"\s*,\s*"in_person"\s*,\s*"other"\s*\]\)\.optional\(\)/,
    'p_notification_method must be z.enum optional matching RPC CHECK'
  );
  assert.match(
    block,
    /p_dispatched_at:\s*z\.string\(\)\.optional\(\)/,
    'p_dispatched_at must be optional ISO string'
  );
});

test('p239b #332: deletion tool declares 5 params (including confirm) with correct Zod shapes', () => {
  const block = toolBlock('lgpd_execute_retroactive_deletion');
  assert.match(block, /p_application_id:\s*z\.string\(\)/);
  assert.match(block, /p_video_id:\s*z\.string\(\)/);
  assert.match(block, /p_deletion_reason:\s*z\.string\(\)/);
  assert.match(block, /p_drive_deletion_ref:\s*z\.string\(\)\.optional\(\)/);
  assert.match(
    block,
    /confirm:\s*z\.boolean\(\)\.optional\(\)/,
    'confirm param required for ADR-0018 W1 destructive gate'
  );
});

// ─── 4. ADR-0018 confirm gate behavior ───────────────────────────────────────

test('p239b #332: deletion tool implements ADR-0018 W1 confirm gate (preview default; execute on confirm=true)', () => {
  const block = toolBlock('lgpd_execute_retroactive_deletion');
  // Must branch on params.confirm !== true → preview return.
  assert.match(
    block,
    /if\s*\(\s*params\.confirm\s*!==\s*true\s*\)/,
    'must check params.confirm !== true before executing'
  );
  // Must log result_kind="preview" on the preview branch.
  assert.match(
    block,
    /logUsage\([\s\S]*?"lgpd_execute_retroactive_deletion"[\s\S]*?"preview"/,
    'preview branch must log result_kind=preview to mcp_usage_log'
  );
  // Preview must surface impact + cross_app_check for evaluator inspection.
  assert.match(block, /preview:\s*true/, 'preview envelope must declare preview:true');
  assert.match(block, /will_clear_transcription/, 'preview must surface will_clear_transcription');
  assert.match(block, /cross_app_check/, 'preview must surface cross-app validation');
  // Must include next_call hint with confirm:true for operator UX.
  assert.match(block, /next_call:[\s\S]*?confirm:\s*true/, 'preview must hint next_call with confirm:true');
});

test('p239b #332: notification tool does NOT include a confirm gate (audit-row insert, not destructive)', () => {
  const block = toolBlock('lgpd_record_retroactive_notification');
  // The notification tool MUST NOT include a `confirm` Zod schema field — adding one
  // would imply destructive scope and conflict with ADR-0018 W1 boundary.
  assert.doesNotMatch(
    block,
    /confirm:\s*z\.boolean/,
    'notification tool is audit-write only — must not include confirm gate (keeps ADR-0018 W1 scope clean)'
  );
});

// ─── 5. Deletion reason length guard mirrored at JS layer ────────────────────

test('p239b #332: deletion tool JS layer guards p_deletion_reason >= 8 chars (mirrors RPC sanity)', () => {
  const block = toolBlock('lgpd_execute_retroactive_deletion');
  assert.match(
    block,
    /p_deletion_reason[\s\S]*?trim\(\)[\s\S]*?length\s*<\s*8/,
    'JS layer must guard p_deletion_reason >= 8 chars before RPC dispatch'
  );
});

// ─── 6. UUID validation at JS layer for both tools ───────────────────────────

test('p239b #332: both tools validate UUID params via isUUID helper before RPC call', () => {
  const rec = toolBlock('lgpd_record_retroactive_notification');
  const del = toolBlock('lgpd_execute_retroactive_deletion');
  assert.match(rec, /isUUID\(params\.p_application_id\)/);
  assert.match(del, /isUUID\(params\.p_application_id\)/);
  assert.match(del, /isUUID\(params\.p_video_id\)/);
});

// ─── 7. Version + tool count bump consistency ────────────────────────────────

test('#1418: nucleo-ia-hub MCP server bumped to 2.80.0 (was 2.79.0 pre-#1418 raw annotations)', () => {
  assert.match(
    EF,
    /name:\s*"nucleo-ia-hub"\s*,\s*version:\s*"2\.80\.0"/,
    'nucleo-ia-hub must declare version 2.80.0 in McpServer constructor'
  );
});

// #1590 onda C (13/08/2026): 2.95.0 -> 2.96.0. A superficie de selecao ganhou o scope 'routing' e
// as acoes block/unblock/committee-update; o /health e a testemunha do deploy por UMA chamada.
// #1586 (14/08/2026): 2.97.0 -> 2.98.0. interview_manage ganhou action='rescue_unbooked', o caso
// complementar do 'rescue' (convite emitido e NUNCA agendado). Sem essa acao o unico caminho era
// SQL direto por service_role, que registrava ato humano como 'cron' com actor nulo.
// #1778 (15/08/2026): 2.98.0 -> 2.99.0. O fail-fast do card_checklist passou a ler
// can_manage_card_checklist em vez de canV4('write_board'): o MCP era mais ESTRITO que a RPC que
// ele mesmo chama, e recusava o autor do card que o SQL aceitava.
// #1780 (15/08/2026): 2.99.0 -> 2.100.0. card_write ganhou assign_role/unassign_role. A auditoria
// da Fase 1 achou 13 verbos do dominio sem porta MCP nenhuma, e os papeis do card (autor,
// revisor, contribuidor) eram justamente o vocabulario da queixa que abriu o EPIC.
// #1779 (15/08/2026): 2.100.0 -> 2.101.0. O log de ciclo de vida ganhou nome proprio
// (get_board_lifecycle_log) e as tarefas do board ganharam porta agregada no semantico
// (board_overview scope='tasks'). Sem tool nova: acao dentro de tool existente, porque o conector
// cacheia tools/list.
// #1819 (16/08/2026): 2.101.0 -> 2.102.0. A descricao de get_lgpd_cron_health passou a cobrir a
// varredura diaria de retencao (#1812) e o bloco data_retention, e corrigiu o "3 monthly crons"
// que estava desatualizado desde o #905. Sem tool nova: so descricao, porque o conector cacheia
// tools/list. O bump e o que torna o deploy verificavel por UMA chamada a /health.
// #1836 (17/08/2026): 2.102.0 -> 2.103.0. `interview_manage` ganhou action='set_notes', que grava
// a nota de BRIEFING lida pelo entrevistador antes da entrevista. Aqui houve acao NOVA, nao so
// descricao, e o conector cacheia tools/list: sem o bump, a unica forma de saber se o deploy pegou
// seria tentar a acao e ver se falha.
// #2217 (30/10/2026): 2.103.0 -> 2.104.0. SDK do MCP 1.30.0 -> 1.32.2, zod 4.3.6 -> 4.6.7 e hono
// 4.12.9 -> 4.13.14, com `maxToolInputElements` ligado nas tres superficies. Sem tool nova; o bump
// e o que mostra, numa chamada a /health, que o deploy pegou o SDK novo (o campo `sdk` sobe junto).
// #2860 (09/12/2026): 2.104.0 -> 2.105.0. SDK do MCP 1.32.2 (`@modelcontextprotocol/sdk`) ->
// `@modelcontextprotocol/server@2.5.0`, mesmo transporte stateless, spec 2025. Sem tool nova; o bump
// e o campo `sdk` mostram, numa chamada a /health, que o deploy pegou o SDK v2.
test('ef_version is 2.105.0 and /health reports the v2 SDK (#2860; 2.104.0 no #2217; 2.103.0 no #1836)', () => {
  assert.match(EF, /ef_version:\s*"2\.105\.0"/, '/health must report ef_version 2.105.0');
  assert.match(EF, /\n  sdk: "@modelcontextprotocol\/server@2\.5\.0",\n\}\)\);/, '/health must report sdk @modelcontextprotocol/server@2.5.0');
});

test('#1392: /health /mcp surface derives its tool count + keeps version 2.80.0', () => {
  // #1392 retired the drift-prone literal (was 323 vs live 342); /health derives from the registrar.
  assert.match(
    EF,
    /"\/mcp":\s*\{\s*server:\s*"nucleo-ia-hub"\s*,\s*version:\s*"2\.80\.0"\s*,\s*tools:\s*MCP_TOOL_COUNT\s*\}/,
    '/health /mcp must derive from MCP_TOOL_COUNT (version pinned 2.80.0)'
  );
});

// ─── 8. Header changelog entry references this work ──────────────────────────

test('p239b #332: header changelog mentions v2.80.0 + p239b #332 LGPD provenance', () => {
  assert.match(EF, /v2\.80\.0\s*\(p239b\s*#332\s*W3\s*LGPD/i, 'header must include v2.80.0 changelog entry for p239b #332');
  assert.match(EF, /lgpd_record_retroactive_notification/, 'header must name the notification tool');
  assert.match(EF, /lgpd_execute_retroactive_deletion/, 'header must name the deletion tool');
});

// ─── 9. Matrix coverage (regen'd via scripts/audit-mcp-tool-matrix.mjs) ──────

test('p239b #332: mcp-tool-matrix.json lists both new tools', () => {
  assert.ok(existsSync(MATRIX_JSON_PATH), 'matrix json must exist (re-run audit script if missing)');
  const matrix = JSON.parse(readFileSync(MATRIX_JSON_PATH, 'utf8'));
  const tools = Array.isArray(matrix) ? matrix : (matrix.tools || []);
  const names = new Set(tools.map((t) => t.name));
  assert.ok(names.has('lgpd_record_retroactive_notification'), 'matrix must include lgpd_record_retroactive_notification');
  assert.ok(names.has('lgpd_execute_retroactive_deletion'), 'matrix must include lgpd_execute_retroactive_deletion');
});

test('p239b #332: MCP_TOOL_MATRIX.md H1 count is self-consistent with the json row count', () => {
  assert.ok(existsSync(MATRIX_MD_PATH), 'matrix md must exist');
  const md = readFileSync(MATRIX_MD_PATH, 'utf8');
  // Anti-brittleness (mcp.md: "the exact tool count changes every session — never recite it"):
  // derive the expected number from the freshly-generated json rather than a hardcoded literal,
  // so adding/removing a tool never breaks this gate. As of #188 (+3 curator-native /mcp tools)
  // the flat matrix count is 312 (308 /mcp + 4 /semantic); the json is the source of truth.
  const json = JSON.parse(readFileSync(MATRIX_JSON_PATH, 'utf8'));
  const total = Array.isArray(json) ? json.length : (json.tools?.length ?? json.rows?.length ?? json.total);
  assert.ok(typeof total === 'number' && total > 0, 'json must yield a numeric tool total');
  assert.match(md, new RegExp(`MCP\\s+${total}-Tool\\s+Contract\\s+Matrix`, 'i'), `matrix MD H1 must reflect the json total (${total})`);
  assert.match(md, new RegExp(`Total tools \\(static parser\\):\\**\\s*${total}`, 'i'), `matrix MD summary must declare ${total}`);
});

// ─── 10. Forward-defense: future PRs cannot silently drop either tool ────────

test('p239b #332: forward-defense — both tool names must remain present in index.ts', () => {
  // This guards against accidental removal via blanket refactor. To intentionally
  // remove either tool, the offending PR must update both this assertion AND
  // file an ADR documenting the operator path migration.
  assert.match(EF, /mcp\.registerTool\(\s*"lgpd_record_retroactive_notification"/);
  assert.match(EF, /mcp\.registerTool\(\s*"lgpd_execute_retroactive_deletion"/);
});
