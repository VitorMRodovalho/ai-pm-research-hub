/**
 * Forward-defense: MCP /mcp worker proxy strips non-spec `execution.taskSupport`
 * field from tools/list responses for spec-strict clients (Perplexity).
 *
 * Origin: p220 session (2026-05-22) — after fixing the OAuth allowlist
 * (Perplexity subdomain coverage via host endsWith), the connector
 * authenticated successfully but Perplexity UI showed "No tools to display"
 * despite the upstream MCP server returning tools/list with all 299 tools.
 * Diagnosis: each tool definition carries `execution:{taskSupport:"forbidden"}`,
 * an Anthropic-internal extension added by @modelcontextprotocol/sdk@1.29.0
 * (Claude Managed Agents task-scheduling hint). This field is NOT part of the
 * public MCP spec — stricter validators (Perplexity, possibly Cursor) silently
 * drop the entire tools array on unknown top-level fields.
 *
 * Fix: post-process tools/list responses in the Worker proxy at src/pages/mcp.ts.
 * The SDK serializes the field with a constant value, so a literal regex is
 * safe and avoids JSON parse cost on the hot path.
 *
 * Cross-ref:
 *   - src/pages/mcp.ts (the proxy with the strip)
 *   - PR #275 (Perplexity OAuth allowlist fix that unblocked the auth step)
 *   - https://spec.modelcontextprotocol.io (no `execution` field in spec)
 *
 * Static-only bundle: source-code checks (no SSE parser to run).
 *   1. Detection of tools/list method via regex on request body
 *   2. Strip applied universally (not gated on client User-Agent — defensive)
 *   3. Two regex variants cover leading-comma + trailing-comma positions
 *   4. content-length header deleted so client receives correct length
 *   5. Strip happens BEFORE the SSE streaming branch (so SSE tools/list also cleaned)
 *   6. kvLog instrumented to record rawLen/cleanedLen/stripped delta
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SRC = readFileSync(resolve(process.cwd(), 'src/pages/mcp.ts'), 'utf8');
const EF = readFileSync(resolve(process.cwd(), 'supabase/functions/nucleo-mcp/index.ts'), 'utf8');

/**
 * The SDK version whose tools/list output the strip was last MEASURED against
 * (not merely read). #1620, 2026-08-06 — live upstream→proxy delta per surface:
 * /mcp 342→0, /semantic 53→0, /actions 88→0, tool counts preserved on both sides.
 *
 * Every assertion above this line is a source grep: it proves the regex EXISTS.
 * None of them can prove it still MATCHES. The strip targets a literal JSON
 * substring (`"execution":{"taskSupport":"forbidden"}`), so an SDK that renames
 * the field, adds a sibling key inside `execution`, or changes the emitted value
 * turns the defense into a silent no-op while the code keeps looking correct.
 * That is the failure class this constant exists to catch.
 *
 * When bumping the SDK pin: re-run the measurement against the DEPLOYED EF
 * (POST tools/list to the EF surface and to the proxy, compare the count of
 * `"execution":{"taskSupport":"forbidden"}` occurrences), then update this value.
 *
 * #2217, 2026-10-30 — 1.30.0 → 1.32.2, measured BEFORE deploy: the EF from main and
 * from the branch, each run locally on Deno 2.9.5, tools/list on the three surfaces,
 * then the two regexes copied from src/pages/mcp.ts applied to each body. Upstream
 * literal count /mcp 339, /semantic 55, /actions 88 on both versions; 0 after the
 * strip; tool counts preserved. The live upstream→proxy delta on the deployed EF is
 * the post-deploy step of the same change.
 *
 * #2860, 2026-12-09 — `@modelcontextprotocol/sdk@1.32.2` → `@modelcontextprotocol/server@2.5.0`
 * (SDK v2, same stateless WebStandardStreamableHTTPServerTransport, spec 2025), measured BEFORE
 * deploy: the EF from main and from the branch, each run locally on Deno, tools/list on the three
 * surfaces. Upstream literal count v1 /mcp 338, /semantic 55, /actions 88; v2 0 on all three (v2's
 * registerTool passes `execution` as undefined, so the field is no longer serialized). Tool counts,
 * names, descriptions, annotations and inputSchema bodies identical; only the inputSchema `$schema`
 * dialect moved from draft-07 to 2020-12. The strip is therefore a no-op on 2.5.0 and stays as
 * defense in case a later SDK reintroduces the field. The live upstream→proxy delta (expected 0)
 * is the post-deploy step of the same change.
 */
const STRIP_VERIFIED_AGAINST = 'server@2.5.0';

test('mcp proxy: detects tools/list method via request body regex', () => {
  assert.match(SRC, /const\s+isToolsList\s*=\s*[\s\S]*?"method"\s*[\\]*?[\s\S]*?"tools\\?\/list"/,
    'Worker must detect tools/list via regex on reqBody — used to gate the strip behavior');
});

test('mcp proxy: strips execution field with leading-comma variant', () => {
  assert.match(SRC, /\.replace\(\s*\/,\\s\*"execution"\\s\*:\\s\*\\\{\\s\*"taskSupport"\\s\*:\\s\*"forbidden"\\s\*\\\}\/g/,
    'Must strip ",execution:{taskSupport:forbidden}" (field appears mid-object)');
});

test('mcp proxy: strips execution field with trailing-comma variant', () => {
  assert.match(SRC, /\.replace\(\s*\/"execution"\\s\*:\\s\*\\\{\\s\*"taskSupport"\\s\*:\\s\*"forbidden"\\s\*\\\}\\s\*,\?\/g/,
    'Must also strip "execution:{taskSupport:forbidden}" with optional trailing comma (field appears at start of object)');
});

test('mcp proxy: deletes content-length header after strip (length mismatch prevention)', () => {
  // After mutation, the body is shorter; forwarding original content-length
  // would cause some clients (or CDNs) to truncate. Must drop the header.
  assert.match(SRC, /respHeadersOut\.delete\(['"]content-length['"]\)/,
    'Must delete content-length header on the cleaned response');
});

test('mcp proxy: tools/list strip happens BEFORE SSE streaming branch', () => {
  // Order matters — if SSE branch fires first, tools/list passes through unprocessed
  const isToolsListIdx = SRC.indexOf('isToolsList');
  const sseStreamIdx = SRC.indexOf('For SSE responses');
  assert.ok(isToolsListIdx > 0 && sseStreamIdx > 0,
    'Both markers must be present in src/pages/mcp.ts');
  // Need the isToolsList HANDLING (the `if (isToolsList)` block) to appear before
  // the SSE branch. Find the `if (isToolsList)` line.
  const ifToolsListIdx = SRC.indexOf('if (isToolsList)');
  assert.ok(ifToolsListIdx > 0 && ifToolsListIdx < sseStreamIdx,
    'The `if (isToolsList)` handling block must appear before the SSE streaming branch — otherwise SSE-wrapped tools/list bypasses the cleanup');
});

test('mcp proxy: kvLog instruments raw vs cleaned length delta', () => {
  assert.match(SRC, /kvLog\(["']mcp-upstream-tools-list["'],/,
    'A dedicated kvLog event must be emitted for tools/list (separable from generic mcp-upstream)');
  assert.match(SRC, /rawLen[\s\S]{0,200}cleanedLen[\s\S]{0,200}stripped/,
    'kvLog payload must include rawLen, cleanedLen, stripped (=delta) for observability');
});

test('mcp proxy: rationale comment documents the Perplexity / spec-strict client gap', () => {
  assert.match(SRC, /Perplexity/i,
    'Comment must reference Perplexity as the spec-strict client motivating this strip');
  assert.match(SRC, /spec\.modelcontextprotocol\.io|MCP spec/i,
    'Comment must reference the official MCP spec as the contract being honored');
});

test('mcp proxy: strip applies universally (not gated on User-Agent)', () => {
  // Defensive choice: every client benefits from a spec-compliant payload, and
  // gating on UA would create a "works on Claude.ai but not Perplexity" matrix
  // that future devs would have to maintain. Strip universally.
  const conditionMatch = SRC.match(/if\s*\(\s*isToolsList\s*\)/);
  assert.ok(conditionMatch, 'Strip must be gated only on `isToolsList`, no UA / client-name check');
  const block = SRC.slice(conditionMatch.index, conditionMatch.index + 2000);
  assert.doesNotMatch(block, /user-agent|userAgent/i,
    'Strip block must NOT branch on User-Agent — universal application');
});

test('#1620 tripwire: EF SDK pin still matches the version the strip was MEASURED against', () => {
  // Iterate every import (a single assert.match would pass on any ONE matching
  // pin and miss a second import left behind on the old version).
  // #2860: v1 imported `npm:@modelcontextprotocol/sdk@X/<path>` twice; v2 imports the package root
  // `npm:@modelcontextprotocol/server@X` once. Both forms are read, so a v1 import left behind next
  // to the v2 one shows up as a second distinct pin instead of passing unseen.
  const pins = [...EF.matchAll(/npm:@modelcontextprotocol\/(sdk|server)@([0-9]+\.[0-9]+\.[0-9]+)(?=[\/"'])/g)]
    .map((m) => `${m[1]}@${m[2]}`);
  assert.ok(pins.length >= 1,
    `expected the EF to import the SDK on a pinned version, found ${pins.length} import(s)`);

  const distinct = [...new Set(pins)];
  assert.equal(distinct.length, 1,
    `all SDK imports must pin the SAME version — found: ${distinct.join(', ')}`);

  assert.equal(distinct[0], STRIP_VERIFIED_AGAINST,
    `The EF now pins SDK ${distinct[0]}, but the execution.taskSupport strip was last measured ` +
    `against ${STRIP_VERIFIED_AGAINST}. The strip matches a LITERAL JSON substring, so a shape ` +
    `change turns it into a silent no-op that no source grep can detect. Re-measure the live ` +
    `upstream→proxy delta on all three surfaces, then update STRIP_VERIFIED_AGAINST.`);
});
