---
description: MCP server rules (nucleo-mcp) — pre-deploy checks (duplicate names, Zod 3→4, contract matrix drift), tool-count grounding, MCP↔RPC alias map, OAuth/Streamable-HTTP transport, auto-refresh
paths:
  - "supabase/functions/nucleo-mcp/**"
  - "src/pages/mcp.ts"
  - "scripts/audit-mcp-tool-matrix.mjs"
---

# MCP Server Rules (nucleo-mcp — /mcp full catalog + /semantic bridge + /actions overflow)

## Current State (do NOT pin counts here)

Three surfaces:
- `/mcp` (server: `nucleo-ia-hub`) — the full internal capability registry (~340 tools + 4 prompts + 3 resources).
- `/semantic` (server: `nucleo-ia-semantic`, v0.13.0) — public semantic gateway (SPEC-280 / EPIC #1383).
  **55 tools** (v0.17.0; a fonte é `countRegisteredTools`, não esta linha):
  4 bridge (`get_my_context`, `search_nucleo_knowledge`, `get_board_or_initiative_context`,
  `get_operational_status`) + 8 **Wave 1 boards/cards** (`card_checklist`, `card_write`, `card_comment`,
  `card_search`, `card_get`, `board_overview`, `platform_context`, `portfolio_report`) + 9 **Wave 2
  members/engagements/initiatives** (`member_search`, `member_get`, `member_emails`, `member_lifecycle`,
  `engagement_write`, `initiative_roster`, `initiative_directory`, `initiative_report`, `my_status`) + 6
  **Wave 3 events/attendance/meetings** (`event_search`, `event_write`, `attendance_record`,
  `attendance_report`, `meeting_minutes`, `meeting_actions`) + `attendance_seal` (#1710 — selar/reverter a
  lista de um evento; destrutiva, com confirm-gate: sem `confirm=true` devolve o ensaio) + `agenda_blocks`
  (#1548) + 6 **Wave 4 selection/evaluation**
  (`selection_dashboard`, `application_get`, `evaluation_submit`, `interview_manage`, `selection_decide`,
  `visitor_leads`) + 7 **Wave 5 governance/docs/certificates** (`document_get`, `document_version_write`,
  `document_comment`, `change_request`, `signature_flow`, `certificate_manage`, `ip_exclusion`) + 7 **Wave 6a
  comms/drive/partners** (`comms_report`, `comms_post`, `webinar_manage`, `idea_pipeline`, `drive_links`,
  `drive_access_admin`, `partner_crm`) + 5 **Wave 6b knowledge/gamification/admin/audit/lgpd**
  (`gamification_report`, `champion_award`, `admin_dashboard`, `audit_log`, `lgpd_admin`; the `knowledge_search`
  intent folds into the existing `search_nucleo_knowledge` bridge, expanded in place with a `mode` discriminator —
  kept name, no break) + `wiki_write` (#2495 / ADR-0132: rascunho, envio e sugestão no wiki pelas funções da tela,
  sempre com prévia e `confirm=true`; rótulo padrão `sintese_ia`; decidir e auditar ficam na tela).
  Stable envelope `{ok,data,summary,warnings,next_actions,audit}`; writes carry authority + the #785
  (ADR-0105) fail-fast gate as a CONTRACT (`canSee()` helper → `rls_can_see_item/board/initiative`); the PII
  surface (member_search/member_get/member_emails) masks email/auth_id unless `view_pii` (`canSeePII()`).
  **Event-domain writes go through `eventWriteGate()` = `canSee(initiative)` + `can(manage_event,
  resource=event.initiative_id)`** — the SEMANTIC mirror of the SQL helper `_manage_event_scope_ok`
  (migrations 444 + 455). A resourceless `can(manage_event)` is the Wave-0 bypass shape: never reintroduce
  one inline in a W3 tool (the w3 guard fails on it).
  **Wave 4 selection tools pass through RPC-internal authority** (committee-of-cycle / `manage_member` /
  `manage_platform` / `promote` + ADR-0109 COI recusal); write tools add a proactive `canV4()` fail-fast.
  Migration `20260805000458` widened `get_application_interviews` (GP-only → committee + COI) and revoked an
  anon EXECUTE drift on `recalculate_cycle_rankings`. Kept RAW on purpose: `compute_application_scores`
  (service-role helper), `generate_interview_briefing` (inline-Haiku), `capture_visitor_lead` (public entry).
  **Wave 5 governance tools pass through RPC-internal authority** (the READ RPCs enforce the `visibility_class`
  ceiling — migs 450/451; version writes = `manage_member`, manual-version 2-of-N + CRs = `manage_platform`/
  `curate_content`; certificates + ip-exclusion self-gate). W5 corrects two always-fail-and-masked enum bugs:
  `document_comment` visibility = `curator_only|submitter_only|change_notes` (RPC `create_document_comment`),
  `change_request` cr_type = `editorial|operational|structural|emergency`. Additional W5 dispatch divergences:
  `add_document_comment`→`create_document_comment`, `list_change_requests`→`get_change_requests`,
  `list_my_signatures`→`get_my_signatures`. Migration `20260805000459` clamped `submit_change_request`
  priority (`critical`→`high`, was a hard CHECK fail) and REVOKEd dead anon/PUBLIC EXECUTE on 14 governance/cert
  write RPCs (all fail-closed). **Kept RAW on purpose:** `counter_sign_certificate` (second-signature authority only, never auto).
  **#1397 (migration `20260805000462`, ef 2.88.0 / semantic v0.10.0):** `review_change_request`/
  `approve_change_request` are now absorbed into `change_request` (`review`/`approve`). The unilateral
  `implement` branch was retired (`approved→implemented` is 2-of-N only, via `document_version_write
  propose_manual/confirm_manual`, ADR-0044); the quorum numerator is sponsor-only; two latent crashers
  (a `submitted_by` field ref that had made the RPC non-functional, and a `create_notification` overload
  ambiguity) were fixed. Owner Option A: both approval paths kept (`approved` is a triage state; publication
  remains the 2-of-N control).
  **#1402 (ef 2.89.0 / semantic v0.11.0):** all 52 semantic tools now carry standard MCP tool
  annotations (`readOnlyHint`/`destructiveHint`/`idempotentHint`/`openWorldHint`) — what an MCP host
  reads to badge a read-only tool or warn before a destructive call (distinct from our own `audit`
  envelope block, which the host does not read). Classification: 24 reads = `readOnlyHint`; 8 with an
  ADR-0018 confirm-gated irreversible/removal verb (`card_write`, `engagement_write`, `event_write`,
  `member_lifecycle`, `selection_decide`, `document_version_write`, `ip_exclusion`, `lgpd_admin`) =
  `destructiveHint`; `openWorldHint=false` everywhere (server only touches its own Núcleo DB/Drive).
  Applied via a `mcp.registerTool` wrapper (`applySemanticAnnotations` → `RegisteredTool.update({annotations})`,
  merge-only) driven by the `SEMANTIC_TOOL_ANNOTATIONS` map — annotations are advisory hints, NEVER a
  substitute for the per-action confirm-gate/`canV4` server-side guard. Parity guarded by
  `tests/contracts/1402-semantic-tool-annotations.test.mjs`.
  **#1418 (ef 2.90.0 / `/mcp` 2.80.0 / `/actions` 0.2.0):** extended the same MCP annotations to the RAW
  catalog (`registerTools` → covers both `/mcp` and `/actions`, which reuses the defs via `filterToAllowlist`).
  Unlike the consolidated semantic tools, each raw tool is one verb, so it is classified by NAME via
  `classifyRawTool()` (not a hand map): read prefixes (`get_/list_/search_/exec_/explain_/knowledge_/wiki_`)
  + a few explicit reads → `readOnlyHint`; irreversible/removal verbs (`delete_/archive_/offboard_/drop_/
  leave_/withdraw_/revoke_/unlink_` + explicit `lgpd_execute_retroactive_deletion`,
  `member_remove_alternate_email`, `force_revoke_curation_drive_access`) → `destructiveHint`; else a plain
  write; `openWorldHint=false` for all. Live distribution: 203 read / 122 write / 17 destructive (342).
  Wrapper `applyRawAnnotations` (called at the top of `registerTools`, composes with `filterToAllowlist`
  and the `countRegisteredTools` shim). Parity + a destructive-NAME safety net (any irreversible-verb tool
  MUST be destructive — closes the silent-misclassification gap) guarded by
  `tests/contracts/1418-raw-tool-annotations.test.mjs`.
  **Wave 6a comms/drive/partners tools pass through RPC-internal authority** (comms reads = `manage_comms`/
  `manage_member`/`write_board`; partner reads = `view_partner`, writes = `manage_partner`; webinar review/convert
  = `manage_event`; drive-admin = `manage_platform`/`manage_member`). Migration `20260805000460` added the #785
  gate (`rls_can_see_item`) to `search_partner_cards` + granted it to authenticated (was unreachable), and REVOKEd
  the anon/PUBLIC EXECUTE drift on 9 webinar/idea write RPCs. Enum fix: `partner_crm` (and the raw
  `log_partner_interaction` schema) use the live `interaction_type` CHECK (`email|whatsapp|linkedin|call|meeting|
  note|status_change`; the raw `document`/`other` always failed). The SA Drive writers
  `upload_text_to_drive_folder`/`create_drive_subfolder` gained an ownership gate (`write_board`/`manage_event`/
  `manage_member`). **Kept RAW on purpose:** those two SA writers + `provision_initiative_drive`/
  `reconcile_initiative_drive_access` (SA orchestrations, #1376) + `create_notification` (shared helper;
  authenticated-user spoofing surface tracked as a follow-up, not patched mid-wave).
  **Wave 6b knowledge/gamification/admin/audit/lgpd tools (FINAL wave) pass through RPC-internal authority**
  (readers self-gate `manage_platform`/`view_internal_analytics`/`view_chapter_dashboards`/`manage_member`/self;
  `champion_award` = org-scope grantor OR `can_by_member(award_champion, initiative)` + merit-immutability;
  `lgpd_admin` adds a PROACTIVE `canV4(manage_member)` + an ADR-0018 confirm-gate on the irreversible transcription
  deletion). The `knowledge_search` intent is the `search_nucleo_knowledge` bridge **expanded in place** (kept name,
  no break) with `mode`=search|page|latest, absorbing `get_wiki_page`+`knowledge_assets_latest`. Migration
  `20260805000461`: GRANT authenticated on `knowledge_assets_latest` (was service-role only → permission denied),
  and REVOKE the anon/PUBLIC EXECUTE drift on 10 fail-closed admin/audit/lgpd RPCs (`get_admin_dashboard`,
  `get_audit_log`, `export_audit_log_csv`, `get_my_pii_access_log`, `get_vep_divergence_report`,
  `get_volunteer_funnel_stats`, `list_ai_suggestions`, `exec_cycle_report`, `lgpd_execute_retroactive_deletion`,
  `lgpd_record_retroactive_notification`); public feeds (`get_public_impact_data`/`get_public_trail_ranking`/
  `get_cpmai_leaderboard`) intentionally kept anon. **Kept RAW on purpose:** `knowledge_insights_*` (internal
  ops backlog, dead, service-role); `counter_sign_certificate` (second-signature authority only). Re-grounding: the
  `lgpd_record_retroactive_notification` FK failure + `award_champion invalid_criteria` in the 180d log were NOT
  live bugs (p239b hotfix already live; invalid_criteria = legitimate slug-not-in-catalog error).
  Raw tools stay registered (additive/deprecation). Operator SSOT: `docs/reference/SEMANTIC_TOOL_CATALOG.md`.
  Contract guards: `tests/contracts/semantic-envelope-w{1,2,3,4,5,6a,6b}.test.mjs`. NOTE: `mcp.registerTool(` registrations are counted
  differently per surface — `/semantic` tools live in `registerSemanticTools()` and must be excluded from
  the `/mcp` 256-cap computation (see the SEMANTIC_ONLY set in the #1377 test).
- `/actions` (server: `nucleo-ia-actions` v0.2.0, #1377; annotated in #1418) — **overflow surface** for the Claude chat connector's
  **256-tool per-connector cap**. The connector ingests tools ALPHABETICALLY by display name and drops
  everything past the ~`manage_*` boundary — i.e. almost the entire write/action tail (schedule_interview,
  submit_interview_scores, move_card, offboard_member, …). `/actions` re-exposes that dropped tail as a SECOND
  connector, reusing the SAME `registerTools` definitions via `ACTIONS_ALLOWLIST` + `filterToAllowlist()` (zero
  body duplication; no `registerKnowledge`). Consumed alongside `/mcp` (reads/browse) as a separate connector
  URL. Coverage is guarded by `tests/contracts/1377-mcp-actions-overflow-coverage.test.mjs` — a future tool
  addition that shifts the /mcp 256-cut and drops a write tool fails CI until it is added to the allowlist.
  **The 256 cap is per-connector, not global** (validated when /actions' write tools became callable with /mcp
  still connected); if that ever changes, the fix reverts to shrinking /mcp below 256 (consolidate thin tools).
  Worker proxy: `/mcp/actions` → EF `/nucleo-mcp/actions` (`src/pages/mcp/actions.ts`, mirrors `semantic.ts`).

**The exact tool count changes every session — never recite it from memory or pin it here.** Get the live count:
```bash
curl -sS -X POST https://nucleoia.org/mcp -H 'Authorization: Bearer test' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | grep -oE '"name":"[^"]+"' | wc -l
# or structured per-surface report:
curl https://ldrfrvwhxsmgaabwmaik.supabase.co/functions/v1/nucleo-mcp/health
```
The per-session tool-count change-history is archived at `docs/audit/MCP_RULES_TOOLCOUNT_HISTORY_ARCHIVED_2026-05-30.md`.

Worker proxy paths (`nucleoia.org`; `nucleoia.vitormr.dev` is co-hosted with its own OAuth identity): `/mcp` → EF `/nucleo-mcp/mcp`; `/mcp/semantic` → EF `/nucleo-mcp/semantic`.
Both shave the SDK `execution.taskSupport` field via post-process strip (Perplexity-spec compat). Since SDK v2
(#2860) the field is no longer emitted (measured locally: 0 on the three surfaces), so the strip is a no-op kept as
defense. See
`docs/MCP_SETUP_GUIDE.md` for client routing.

- Transport: `@modelcontextprotocol/server@2.5.0` `WebStandardStreamableHTTPServerTransport` (native, stateless, spec 2025; #2860).
- Tool params: Zod schemas wrapped in `z.object({...})` as `inputSchema` of `registerTool` — NOT plain JSON Schema objects.
- **An undeclared key is refused, at any depth (#2113).** In this file `z` is `comObjetoEstrito(zod)`: `z.object` with fields is strict. A new RPC parameter must be exposed or justified in `tests/contracts/fixtures/2113-parametros-nao-expostos.json`, and every key a tool suggests in `next_call` must exist in its own schema.
- Auth: OAuth 2.1 via Workers (nucleoia.org; nucleoia.vitormr.dev co-hosted) → Supabase JWT. All tools log to `mcp_usage_log`.
- Health observability tools: `get_invitation_health`, `get_lgpd_cron_health`, `get_digest_health`, `get_ots_pipeline_health`.

**Audit-script note:** `scripts/audit-mcp-tool-matrix.mjs` hardcodes the /mcp endpoint and treats all `mcp.registerTool(`
calls as a flat list (total = /mcp + 4 /semantic). It flags the 4 semantic tools as "static-only" — expected
post-bridge, NOT drift; a surface-aware audit is on the #280 follow-up backlog.

## MCP tool name ↔ RPC name divergences (alias map)

Most MCP tools share the underlying RPC name (e.g., `submit_evaluation` tool → `submit_evaluation` RPC). A handful diverge intentionally to give consumers a more discoverable tool name without renaming the SQL surface. Known divergences:

- `sign_ratification_gate` (MCP tool) → `public.sign_ip_ratification` (RPC). Registered at `supabase/functions/nucleo-mcp/index.ts:5337` and dispatched via `sb.rpc("sign_ip_ratification", { ... })`. The tool name reads better for cross-document consumers ("sign a gate on a ratification chain") while the RPC keeps the IP-3d-era body name. **Implication for migrations**: fixes to `sign_ip_ratification` body apply transparently to all consumers (MCP host calling `sign_ratification_gate`, native UI calling the RPC directly). Do NOT rename either side — the divergence is stable and consumer-breaking to undo. Verified during p269 SEDIMENT-268.A audit (`approval_signoffs.organization_id` remediation).
- `propose_new_version` + `edit_document_version_draft` (MCP tools) → `public.upsert_document_version` (RPC única). Ambas despacham a MESMA RPC (`index.ts` ~6368/~6400: create passa `p_version_id=null`, edit passa o id do draft). NÃO existe RPC `propose_new_version` — fixes de corpo entram em `upsert_document_version` e valem para as duas tools. Registrado no import #632 (2026-06-11), quando o fallback impersonado precisou localizar a RPC real após o conector expirar.
- `get_governance_document_body` (MCP tool, #459) → `public.get_governance_document_reader` (RPC). Dispatched via `sb.rpc("get_governance_document_reader", { p_document_id })`. The tool name reads as "read the body/clauses of a governance document"; the RPC keeps its p263 W4d "reader" name (also called directly by the member-facing `/governance/document/[id]` route). The tool **wraps** the RPC and enriches in the EF layer (Markdown + section anchors via `./governance-html.mjs`, ratification caveat, MCP-channel `visibility_class` ceiling = `public`/`active_members` only) — so RPC body fixes apply transparently to both consumers. **Do NOT** mirror `get_version_diff`'s gate for any governance body read (its active-member-only check is weaker than the canonical visibility model). Legal gate cleared GO-com-condições (`docs/council/decisions/2026-06-07-459-governance-document-body-build.md`).

## Pre-Deploy Check (MANDATORY)

### 1. Duplicate tool names
```bash
# -z reads the file as one record, so the multi-line semantic form (name on the next line) is also caught
/usr/bin/grep -ozP 'mcp\.registerTool\(\s*"\K[a-zA-Z0-9_]+' supabase/functions/nucleo-mcp/index.ts | tr '\0' '\n' | sort | uniq -d
```
Must return empty. Duplicate names make `registerTool` throw `Tool X is already registered` → HTTP 500 on ALL requests including `initialize`. If 500 with "already registered": rename the duplicate tool.

### 2. Zod 3→4 incompatibilities (sediment p122b — silent tools/list breakage)
The project pins `npm:zod@4.6.7`. Zod-3-style usage compiles fine but breaks tools/list at request time with `Cannot read properties of undefined (reading '_zod')` — the SDK's JSON-Schema converter reaches into a key that doesn't exist and the whole list fails. Initialize keeps working, so the breakage is invisible in basic smoke tests.
```bash
# Single-arg z.record (Zod 3) — must be z.record(keySchema, valueSchema) in Zod 4
grep -nE 'z\.record\([^,)]*\)' supabase/functions/nucleo-mcp/index.ts | grep -v ', '

# Top-level format helpers that moved (Zod 4 has them, but the canonical spelling is z.string().X())
grep -nE 'z\.(uuid|email|url|cuid|cuid2|ulid|emoji|datetime|nanoid)\s*\(' supabase/functions/nucleo-mcp/index.ts
```
Both must return empty. The first command caught the `capture_visitor_lead` regression (p122b commit `65ad84b`); the second is preventive for future tools.

### 3. Smoke after deploy — verify both initialize AND tools/list
```bash
# initialize
curl -sS -X POST "https://ldrfrvwhxsmgaabwmaik.supabase.co/functions/v1/nucleo-mcp/mcp" \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "Authorization: Bearer test" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}' \
  -w "\nHTTP:%{http_code}\n"

# tools/list — required to catch _zod-style failures that initialize misses
curl -sS -X POST "https://ldrfrvwhxsmgaabwmaik.supabase.co/functions/v1/nucleo-mcp/mcp" \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "Authorization: Bearer test" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```
Expected: HTTP 200 + serverInfo on initialize, AND a non-empty `result.tools[]` array on tools/list. If tools/list returns `{"error":{"code":-32603,"message":"Cannot read properties of undefined..."}}` despite initialize succeeding, you have a Zod 3→4 issue — re-run grep #2 above.

### 4. Contract matrix drift (issue #162, p202)

The MCP tool contract matrix is generated by `scripts/audit-mcp-tool-matrix.mjs` and stored in `docs/reference/MCP_TOOL_MATRIX.md` + `docs/reference/mcp-tool-matrix.json`. Pre-deploy:

```bash
# Regenerate matrix + cross-check static vs runtime tools/list
node scripts/audit-mcp-tool-matrix.mjs --runtime
```

Expected: `[runtime] clean (N runtime ≡ N static)`. If drift is reported (`drift: X static-only, Y runtime-only`), investigate before deploy — common causes:
- Tool added to `index.ts` but EF not redeployed (static>runtime)
- Tool removed from `index.ts` but EF still has stale version (runtime>static)
- Duplicate name collapsed by SDK (rename one)

Re-running the matrix is also useful after migrations that change RPC signatures — diff `mcp-tool-matrix.json` to see which tools call the changed RPC.

## SDK Compatibility
- **SDK v2, `@modelcontextprotocol/server@2.5.0`** (#2860, path B, 09/12/2026): same `WebStandardStreamableHTTPServerTransport`,
  stateless, serving the 2025 spec (initialize negotiates 2025-06-18 / 2025-11-25 as before). Imported from the package
  root, pinned exact; never below 2.3.0 (GHSA-jm63). Guard: `tests/contracts/2860-mcp-sdk-v2-registro.test.mjs`.
  Behavior changes measured locally against v1 (Deno, the three surfaces): tools/list identical in names, order,
  descriptions, annotations and schema bodies; `inputSchema.$schema` moved from draft-07 to 2020-12; an unknown tool
  now answers a JSON-RPC error `-32602` instead of an `isError` result; `isError` texts lost the `MCP error -32602: `
  prefix; `execution.taskSupport` is gone. Content-Type != json was already `415` on 1.32.2; `listChanged: true` was
  already advertised. Deno 2.9 refuses npm versions younger than 24 h by default (`minimumDependencyAge`): a fresh
  pin fails `deno check` until then.
- **v1 history**: SDK 1.32.2 was the last v1 pin (#2217).
- **v1.x is the MAINTENANCE line** (its README, read 2026-10-30): bug and security fixes for at least six months after the
  v2 release of 2026-07-27, and the 2026-07-28 spec is not planned for v1.x. v2 ships as separate packages
  (`@modelcontextprotocol/server`, `@modelcontextprotocol/client`). Moving to v2 changes architecture decision #3
  in CLAUDE.md, so it is a decision, never a dependency bump.
- **1.30.1+ caps the request body at 4 MiB** (`413`, `maxRequestBodySize` on the transport) and JSON-RPC batches at 100.
  **1.32.0 adds `maxToolInputElements`** (off by default); the EF sets it on the three surfaces.
- **Zod import**: `import { z } from "npm:zod@4.6.7";` — pinned exact (MCP is critical infra; minor zod bumps could change validation behavior silently). SDK v2 requires `zod ^4.2.0` (it converts through the authoring Zod's `~standard.jsonSchema`). Update consciously when reading release notes.
  The pin is also a security floor: GHSA-mrhx-c7xc-m3w5 (high) affects zod < 4.6.6, and this server validates arguments
  sent by external MCP clients. A zod bump also changes the advertised JSON Schema: 4.5 (#6339) writes a simple
  `anyOf` of bare types as a `type` array, which changed 2 tools per surface on the 4.3.6 → 4.6.7 bump.
- **`LATEST_PROTOCOL_VERSION` is `2025-11-25` in 1.29.0, 1.30.0 AND 1.32.2** — 1.30.0 shipped 2026-07-27, one day
  BEFORE the 2026-07-28 spec, so it does NOT advance the spec migration (#1620), and no 1.x will. Bumping the pin is hygiene;
  do not read a version bump as spec progress without grepping `LATEST_PROTOCOL_VERSION` in the tarball.
- **A bump must re-measure the `execution.taskSupport` strip, not just re-read it.** The proxies strip a
  literal JSON substring; if a future SDK changes the field's shape the regex silently becomes a no-op while
  the code still looks like a defense. The tripwire in `tests/contracts/mcp-tools-list-execution-strip.test.mjs`
  (`STRIP_VERIFIED_AGAINST`) fails the build until the live upstream→proxy delta is re-measured.
- **History**: SDK 1.27.1 worked but required manual SSE wrapping (85 lines). 1.29.0 native transport works after converting tools to Zod + upgrading deps. 1.30.0 (#1620) is a no-behavior-change bump for our surface: `server/mcp.js` is byte-identical, and the deltas are SSE keep-alive frames + `X-Accel-Buffering: no` on stream responses, `_closed` race guards, resumable-stream fixes, a parsed `Content-Type` check (`isJsonContentType`), and zod-compat error-message formatting.

## Tool Pattern
```typescript
import { z } from "npm:zod@4.6.7";

// Tools with parameters — MUST use Zod schemas (SDK v2: registerTool + z.object; the variadic .tool() is gone)
mcp.registerTool("tool_name", { description: "Description.", inputSchema: z.object({
  param: z.string().describe("Parameter description"),
  optional_param: z.number().optional().describe("Optional param. Default: 10")
}) }, async (params) => {
  const start = Date.now();
  const member = await getMember(sb);
  if (!member) { await logUsage(sb, null, "tool_name", false, "Not authenticated", start); return err("Not authenticated"); }
  const { data, error } = await sb.rpc("rpc_name", { p_param: params.param });
  if (error) { await logUsage(sb, member.id, "tool_name", false, error.message, start); return err(error.message); }
  await logUsage(sb, member.id, "tool_name", true, undefined, start);
  return ok(data);
});

// Tools without parameters — z.object({}) keeps the (args, ctx) callback shape
mcp.registerTool("tool_name", { description: "Description.", inputSchema: z.object({}) }, async () => { ... });
```

## Write Permission (V4 — ADR-0007)
- `canV4(sb, member.id, action)` gates all write tools via RPC `can_by_member()` → `can()` (engagement-derived authority)
- Actions: `write`, `write_board`, `manage_partner`, `promote`, `manage_member`, `manage_event`, `view_pii`
- Permissions seeded in `engagement_kind_permissions` table (kind × role × action)
- Fail-closed: if RPC errors, access is denied
- NEVER skip the canV4 check for write tools
- Legacy `canWrite`/`canWriteBoard`/`WRITE_ROLES`/`BOARD_ROLES` removed in cutover 2026-04-13

## OAuth Flow — Supabase NATIVE OAuth 2.1 server (#1210, 2026-07-08)
Token issuance lives in GoTrue's native OAuth server (dashboard: Authentication →
OAuth Server, enabled, authorization path `/oauth/consent`; OAuth app "Nucleo IA
MCP" `8636c0d0-…`, public + PKCE, claude.ai/claude.com redirect URIs). Each OAuth
client gets a DEDICATED client-scoped session/refresh chain — the browser session
is only the approver identity on the consent page.

- Discovery: /.well-known/oauth-{authorization-server,protected-resource} — Worker
  routes, ORIGIN-AWARE (issuer/resource = request origin; alias-ready). The AS
  metadata is hybrid: authorize/token → `https://<ref>.supabase.co/auth/v1/oauth/*`,
  registration → our shim.
- Register: /oauth/register (DCR shim, returns the fixed pre-registered client_id —
  keeps Supabase dynamic registration OFF)
- Authorize: GoTrue `/auth/v1/oauth/authorize` validates client_id/redirect_uri/PKCE
  → redirects to Site URL + `/oauth/consent?authorization_id=…`
- Consent: `src/pages/oauth/consent.astro` — login (browser session) + settle via
  `supabase.auth.oauth.{getAuthorizationDetails,approveAuthorization,denyAuthorization}`
- Token + refresh: GoTrue `/auth/v1/oauth/token` (code exchange + rotation). The
  Worker `/oauth/token` is a RETIRED STUB (400 invalid_grant → stale clients re-auth);
  `/oauth/exchange` is deleted.
- Scopes: GoTrue supports only openid/email/profile/phone (default email). NEVER
  advertise custom scopes in metadata. Access tokens are standard Supabase JWTs
  (+ `client_id` claim) — RLS/EF surface unchanged.
- Per-client revocation: `supabase.auth.oauth.revokeGrant(clientId)` / grants list
  via `listGrants` (closes the #1051 self-service gap).
- Guarded by `tests/contracts/1210-mcp-native-oauth.test.mjs`.

## Streamable HTTP (native transport)
- `WebStandardStreamableHTTPServerTransport` handles all protocol details
- Stateless mode: `sessionIdGenerator: undefined`
- Workers proxy streams SSE responses through without buffering
- **GET on any surface → 405** (`statelessGetNotAllowed` guard, #1497), with `Allow: POST, OPTIONS`.
  Stateless mode has no session to hang a server→client stream on, so the spec answer is 405 and the
  client falls straight through to POST. Before the guard, `app.all` handed the GET to `handleRequest`,
  which opened an SSE that never emitted and never closed: measured 2026-07-28 on `/mcp`, `/semantic`
  and `/actions` (and direct on the EF, so not the Worker) — a GET with `Accept: text/event-stream`
  hung until the client's own timeout without even returning response headers, and because the stream
  opened BEFORE bearer validation, an invalid token got no 401 either. The old "406" note described
  only the no-SSE-header case (`Accept` missing → 406 in ~1s), which is why the hang went unnoticed.
  Guarded by `tests/contracts/1497-mcp-stateless-get-405.test.mjs` (includes an ordering assertion: the
  guard must precede `handleRequest`).
- Transport handles: initialize, tools/list, tool/call, notifications, SSE streams

## Token refresh — history: #1053 single-refresher → #1210 native server
**Current model (#1210): NOTHING in the Worker issues or refreshes tokens.** Claude
refreshes directly against GoTrue's `/auth/v1/oauth/token` on its own client-scoped
chain; the browser session rotates independently. The #1053 model below is retained
as history because it explains the failure class (two holders of one rotating chain).

#1053 (2026-07-05, superseded by #1210): Claude was the sole refresher THROUGH our
`/oauth/token`, which kept a KV copy (`mcp_refresh:{sub}`, 30-day TTL) in sync. That
still shared ONE chain with the BROWSER session (consent copied it) — the residual
collision #1210 eliminated. KV refresh entries are dead; left to expire by TTL.

### Why the proxies must NEVER refresh (the #1053 bug)
The proxies (`src/pages/mcp.ts`, `src/pages/mcp/semantic.ts`) used to auto-refresh
server-side (`tryAutoRefresh`) on any expiring request. That was a **second refresher**
racing Claude over the SAME rotating Supabase refresh token: whoever refreshed first
rotated R→R' and invalidated the other's copy. When the proxy won, Claude's next
refresh 400'd ("already used") → `token.ts` returned `invalid_grant` → **Claude
re-logged-in every ~1h**. #580's KV re-store could not fix it (keeps the *server*
copy fresh; no channel pushes R' back to Claude). Fix = remove the proxy refresh.
- `tryAutoRefresh` / `isExpiringSoon` remain in `src/lib/mcp-refresh.ts` (unit-tested)
  but are **deprecated for proxy use** — do NOT re-wire them into the proxies.
- Guarded by `tests/contracts/1053-mcp-single-refresher.test.mjs`.
- Diagnostic note: `kvLog` in both proxies + `token.ts` is a **no-op** (KV free-tier
  write protection) — there is no `token-refresh-fail`/`auto-refresh-*` telemetry to
  read; classify refresh issues from code + a live `/oauth/token` smoke, not KV logs.
- Dashboard (owner-only, Auth → Sessions): keep refresh-token rotation as-is; ensure
  no aggressive session/inactivity timeout (would re-login even with a perfect flow).
