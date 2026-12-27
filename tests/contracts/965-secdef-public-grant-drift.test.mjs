// tests/contracts/965-secdef-public-grant-drift.test.mjs
//
// #965 forward-defense (ratchet): SECURITY DEFINER functions in `public` that do a
// write / http_post and are reachable by anon/PUBLIC EXECUTE through PostgREST are a
// systemic privilege-drift class (Postgres CREATE FUNCTION grants EXECUTE to PUBLIC by
// default). The worst (campaign_send_one_off open-relay) was fixed in #963; this PR
// revokes 6 verified cron/trigger/SECDEF-only side-effect functions, and installs THIS
// test so a NEW ungated PUBLIC grant fails CI (issue #965 "Proposed forward-defense").
//
// _audit_secdef_public_grant_drift() (the live sweep, has_function_privilege per-oid)
// MUST return a name-set EQUAL to the categorized allowlist below. To make this pass
// when you add such a function, do ONE of:
//   (a) add an authority gate / token check to its body (it leaves the sweep), OR
//   (b) revoke its PUBLIC/anon/authenticated EXECUTE (it leaves the sweep), OR
//   (c) add it to the allowlist below WITH a justification comment (by-design anon).
// Mechanically mass-revoking is forbidden ([LL] #588: orthogonal gates).
//
// Two layers: (A) static migration-file guard (always runs); (B) DB-aware ratchet
// (skipped without SUPABASE_URL + SERVICE_ROLE_KEY). ADR-0118.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = join(
  __dirname,
  '../../supabase/migrations/20260805000306_965_secdef_public_grant_drift_revoke.sql',
);
// Defensive read (684 pattern): a missing file becomes a clean assertion, not an ENOENT module crash.
const sql = existsSync(MIGRATION_PATH) ? readFileSync(MIGRATION_PATH, 'utf8') : '';

// The 6 side-effect functions revoked by this PR (cron + trigger + SECDEF-only caller graph).
const REVOKED = [
  'process_pending_email_queue()',
  'analyze_application_video_async(uuid, text, boolean)',
  'retry_pending_ai_analyses()',
  'retry_pending_ai_triages()',
  'generate_weekly_leader_digest_cron()',
  '_grant_auto_xp(text, uuid, uuid, text, boolean)',
];
const REVOKED_NAMES = ['process_pending_email_queue', 'analyze_application_video_async', 'retry_pending_ai_analyses', 'retry_pending_ai_triages', 'generate_weekly_leader_digest_cron', '_grant_auto_xp'];

// The flagged set that legitimately remains anon/PUBLIC-reachable AFTER this PR.
// Set EQUALITY is asserted below — keep this in sync as the class ratchets down.
const ALLOWLIST = new Set([
  // ── Token-gated (anon-with-token IS the design; body validates a token + RAISEs on invalid) ──
  'request_application_enrichment',       // onboarding_tokens 'profile_completion' — EnrichmentCard.tsx (#965: NOT drift)
  // #2130 — descadastro de campanha pelo link do e-mail. O token (uuid v4 por linha de destinatário) é a
  // credencial; token desconhecido devolve invalid_token sem escrever nada, e a resposta não leva o endereço.
  'campaign_unsubscribe',
  'opt_out_all_pillars',                  // onboarding_tokens 'video_screening' — interview opt-out flow (review F1)
  'confirm_account_claim',
  'confirm_secondary_email',
  'consume_onboarding_token',
  // #2273 — segunda via de acesso do portal do token, para candidatura `approved` cujo membro
  // ainda não tem conta. É da MESMA classe das vizinhas acima: o portal é anônimo e o token de 32
  // bytes É a credencial, então sem token não há resposta (`invalid_or_expired`) e não há
  // enumeração a proteger. O que ela protege é a caixa de entrada de terceiro, com teto de 3
  // pedidos por hora por candidatura contados no próprio audit.
  // O ponto que a torna segura NÃO é o gate, e sim o que ela recusa carregar: ela não aceita
  // e-mail por parâmetro. O destinatário é o primário do MEMBRO, resolvido no servidor — se o
  // cliente pudesse escolher, um acesso nasceria num endereço que o reconhecimento não conhece e
  // a pessoa entraria como ghost.
  'request_portal_account_setup',
  // #2265 — pedido de link novo na tela de link vencido, mesma classe da vizinha acima. O link vencido só identifica
  // a candidatura: não abre o portal, não aceita e-mail por parâmetro e a resposta é igual para link desconhecido,
  // candidatura encerrada e pedido repetido. Teto por IP e por candidatura (guard 2265b).
  'request_new_portal_link',
  'give_consent_via_token',
  'revoke_consent_via_token',
  'update_application_profile_via_token',
  'update_pmi_onboarding_step',
  'validate_interview_booking_token',
  'revert_interview_optout',
  // #3286 — vídeo no lugar da entrevista, mesma classe das vizinhas: o token de onboarding É o portão.
  // submit_video_answers_via_token exige escopo 'video_screening' e choose_live_interview_via_token exige
  // 'profile_completion'; as duas leem o token com `expires_at > now()` e recusam (insufficient_privilege)
  // token vencido ou desconhecido, e só agem sobre a candidatura dona do token.
  'submit_video_answers_via_token',
  'choose_live_interview_via_token',
  // #2179: já era aberta ao portal; entrou na varredura porque passou a gravar o rastro do pedido. Exige token vivo.
  'request_interview_booking_link_via_token',
  // #2529 / ADR-0133 — inscrição pública em competição. As três pelo link são da classe acima: o
  // token de 32 bytes, guardado só em hash e com validade, É a credencial, e sem ele a resposta é
  // `not_found`. O portão de IP e limite fica em competition.gate (fora de public, por isso a
  // varredura não o enxerga no corpo destas), e o guard 2529 afirma que cada uma passa por ele
  // antes de ler dado.
  'competition_registration_confirm',
  'competition_registration_update',
  'competition_registration_withdraw',
  // ── Public counter / lead capture (anon by design) ──
  // #2529 — o formulário de inscrição é anônimo por desenho. Não grava pessoa nem consentimento
  // (só a confirmação pelo link grava), responde igual para e-mail novo e já inscrito, recusa
  // anônimo sem IP e tem teto por IP, por inscrição e por edição (guard 2529).
  'competition_register',
  'capture_visitor_lead',
  'increment_blog_view',
  'increment_publication_view',
  'log_topic_view',
  // ── Ratcheted DOWN (mig 20260805000453, EPIC #1383 board-write hardening): create_initiative and
  //    create_notification had their caller-graph reviewed (create_initiative ← admin/initiatives.astro;
  //    create_notification ← VolunteerAgreementPanel + send_notification_to_tribe) and PUBLIC/anon EXECUTE
  //    revoked while KEEPING authenticated (legit callers use a session JWT). Per-orthogonal-gate, not mass
  //    revoke ([LL] #588). They therefore left the sweep and are no longer allowlisted.
  //    #1631 (mig 20260806000100): create_notification lost `authenticated` too — the two direct
  //    session callers moved to gated RPCs (notify_pending_volunteer_agreements, send_notification_to_tribe).
  //    This allowlist is about PUBLIC/anon, so the sweep is unaffected; the note above is not. ──
  // ── Ratcheted DOWN (mig 20260805000500, #1551): the ten "PENDING revoke" helpers this list used to
  //    carry had their caller-graph checked and their PUBLIC/anon/authenticated EXECUTE revoked —
  //    _compute_pert_cutoff_core, _enqueue_engagement_welcome, _log_gate_attempt,
  //    _recompute_application_pert, _refresh_preview_gate_eligibles_for_member, _sync_interview_to_event,
  //    log_cron_run_start, log_cron_run_complete, recompute_all_active_pert_cutoffs, record_milestone.
  //    The check that unblocked them: every in-database caller is itself SECURITY DEFINER (so EXECUTE is
  //    resolved as the OWNER, not the caller), pg_cron runs as postgres, and the out-of-database callers
  //    (pmi-vep-sync worker, send-weekly-member-digest EF) use the service_role key. record_milestone was
  //    confirmed anon-callable live before the revoke (HTTP 204). The MCP-wrapper hint on
  //    recompute_all_active_pert_cutoffs was a comment reference only, not a call site.
  //    Locked by tests/contracts/1551-cron-family-acl-sweep.test.mjs. ──
  // ── Ratcheted DOWN (mig 20260903022949, #2159): log_mcp_usage saiu da varredura, e por
  //    DERIVACAO, nao por revoke. A entrada anterior dizia, com razao, que revogar anon aqui
  //    encerraria o rastro em silencio: `createAuthenticatedClient(token?)` usa a anon-key e so
  //    acrescenta Authorization SE houver token, entao o caminho que registra "Not authenticated"
  //    (388 chamadas de logUsage(sb, null, ...)) roda como anon, e logUsage engole a excecao. O
  //    revoke foi tentado na mig 20260903015614 e DESFEITO na 20260903022949 exatamente por isso.
  //    O que tirou a funcao da varredura foi o corpo passar a fazer
  //    COALESCE(p_auth_user_id, auth.uid()) — e a varredura exclui quem consulta auth.uid().
  //    Ou seja, a correcao que a propria nota de #1551 pedia ("the fix is a body derivation, not
  //    an ACL change") foi feita, e o spoofing de p_auth_user_id deixou de existir: o valor da
  //    sessao vence o que o chamador manda. `anon` MANTEM EXECUTE de proposito. ──
  // ── Ratcheted DOWN (mig 20260925183649): _audit_secdef_initiative_reader_gates perdeu
  //    PUBLIC/anon/authenticated. O unico chamador fora do banco e o guard da #785, que usa a
  //    service_role key; a funcao continua executavel por service_role. ──
  'register_video_screening',
]);

// ─────────────────────────────────────────────────────────────────────────
// (A) Static migration-file guard — always runs
// ─────────────────────────────────────────────────────────────────────────
test('#965 migration revokes PUBLIC/anon/authenticated on the 6 side-effect fns + keeps service_role', () => {
  assert.ok(sql, `migration file missing at expected path: ${MIGRATION_PATH}`);
  // Literal substring checks (no RegExp built from a variable — avoids incomplete-escaping, js/incomplete-sanitization).
  for (const sig of REVOKED) {
    assert.ok(sql.includes(`REVOKE EXECUTE ON FUNCTION public.${sig} FROM PUBLIC, anon, authenticated`), `must revoke ${sig}`);
    assert.ok(sql.includes(`GRANT  EXECUTE ON FUNCTION public.${sig} TO service_role`), `must keep service_role on ${sig}`);
  }
  // token-gated dispatchers must NOT be revoked here
  assert.ok(!sql.includes('REVOKE EXECUTE ON FUNCTION public.request_application_enrichment'), 'token-gated request_application_enrichment must NOT be revoked');
  assert.ok(!sql.includes('REVOKE EXECUTE ON FUNCTION public.opt_out_all_pillars'), 'token-gated opt_out_all_pillars must NOT be revoked');
  // forward-defense audit RPC present, has_function_privilege-based, + itself locked down
  assert.ok(sql.includes('CREATE OR REPLACE FUNCTION public._audit_secdef_public_grant_drift()'), 'audit RPC must be defined');
  assert.ok(sql.includes("has_function_privilege('anon', p.oid, 'EXECUTE')"), 'audit RPC must use has_function_privilege per-oid');
  assert.ok(sql.includes('REVOKE EXECUTE ON FUNCTION public._audit_secdef_public_grant_drift() FROM PUBLIC, anon, authenticated'), 'audit RPC must be locked down');
});

// ─────────────────────────────────────────────────────────────────────────
// (B) DB-aware ratchet — require live DB
// ─────────────────────────────────────────────────────────────────────────
const SUPABASE_URL = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const canRun = !!(SUPABASE_URL && SERVICE_ROLE_KEY);
const skipMsg = 'Skipped: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY required';

async function audit() {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/_audit_secdef_public_grant_drift`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
    body: JSON.stringify({}),
  });
  if (!res.ok) throw new Error(`audit RPC failed: HTTP ${res.status} — ${await res.text()}`);
  return res.json();
}

test('#965 live sweep set EQUALS the categorized allowlist (ratchet)', { skip: !canRun && skipMsg }, async () => {
  const rows = await audit();
  const live = [...new Set(rows.map((r) => r.proname))].sort();
  const allow = [...ALLOWLIST].sort();
  const newDrift = live.filter((n) => !ALLOWLIST.has(n));
  const stale = allow.filter((n) => !live.includes(n));
  assert.deepEqual(
    live, allow,
    `#965 PUBLIC-grant drift mismatch.\n` +
      `NEW ungated anon/PUBLIC grant(s) — gate, revoke, or allowlist with justification: ${JSON.stringify(newDrift)}\n` +
      `Allowlist entries no longer in the sweep (revoked OR gated elsewhere — remove from allowlist to ratchet down): ${JSON.stringify(stale)}`,
  );
});

test('#965 the 6 revoked side-effect fns are no longer anon/PUBLIC-reachable', { skip: !canRun && skipMsg }, async () => {
  const rows = await audit();
  const live = new Set(rows.map((r) => r.proname));
  for (const name of REVOKED_NAMES) {
    assert.ok(!live.has(name), `${name} must have been revoked (no longer in the anon/PUBLIC sweep)`);
  }
});
