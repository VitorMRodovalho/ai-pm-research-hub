/**
 * Supabase client for the worker (service_role key, bypasses RLS).
 * SECURITY: Never expose this client outside the worker. service_role has full DB access.
 */

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import type { Env, CronRunMetrics } from './types';
import {
  parseBrChapterCode,
  buildBrChapterMatcher,
  type BrChapterMatcher,
  type ChapterMatcherRow
} from './mapper';

export function createDbClient(env: Env): SupabaseClient {
  return createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { 'x-worker': 'pmi-vep-sync' } }
  });
}

// =====================================================================
// Cron run logging helpers
// =====================================================================

export async function logRunStart(
  db: SupabaseClient,
  workerName: string,
  scheduledFor: Date,
  triggerReason: string
): Promise<string> {
  const { data, error } = await db.rpc('log_cron_run_start', {
    p_worker_name: workerName,
    p_scheduled_for: scheduledFor.toISOString(),
    p_metrics: { trigger_reason: triggerReason }
  });
  if (error) throw new Error(`logRunStart failed: ${error.message}`);
  return data as string;
}

export async function logRunComplete(
  db: SupabaseClient,
  runId: string,
  status: 'success' | 'failed' | 'skipped',
  metrics: Partial<CronRunMetrics>,
  errors: any[] = []
): Promise<void> {
  const { error } = await db.rpc('log_cron_run_complete', {
    p_run_id: runId,
    p_status: status,
    p_metrics: metrics as any,
    p_errors: errors
  });
  if (error) {
    console.error('logRunComplete failed:', error.message);
  }
}

// =====================================================================
// Selection cycle helpers
// =====================================================================

export async function getOpenSelectionCycle(db: SupabaseClient): Promise<{ id: string; cycle_code: string } | null> {
  const { data, error } = await db
    .from('selection_cycles')
    .select('id, cycle_code')
    .eq('status', 'open')
    .order('open_date', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    console.error('getOpenSelectionCycle:', error.message);
    return null;
  }
  return data;
}

// p195 BUG-195.B fix: per-app cycle assignment based on application_date.
//
// Returns recent selection_cycles (open + closed) ordered by open_date desc.
// Used by pickCycleForApplicationDate() to redirect mis-assigned apps to
// their semantic-correct cycle when application_date falls in a closed cycle.
export interface CycleWindow {
  id: string;
  cycle_code: string;
  status: string;
  open_date: string | null;     // ISO YYYY-MM-DD
  close_date: string | null;    // ISO YYYY-MM-DD
}

export async function getRecentCycles(db: SupabaseClient): Promise<CycleWindow[]> {
  // Pull all cycles with non-null open_date (sentinel rows like "draft" without
  // dates are excluded). Going back 18 months gives plenty of overlap window
  // for late VEP imports without bloating the response.
  const cutoff = new Date(Date.now() - 18 * 30 * 86400000).toISOString().slice(0, 10);
  const { data, error } = await db
    .from('selection_cycles')
    .select('id, cycle_code, status, open_date, close_date')
    .gte('open_date', cutoff)
    .order('open_date', { ascending: false });

  if (error) {
    console.error('getRecentCycles:', error.message);
    return [];
  }
  return (data ?? []) as CycleWindow[];
}

// Pure function — picks the cycle whose [open_date, close_date] range contains
// applicationDate. If multiple cycles match (overlapping ranges), prefers the
// one with the latest open_date (most-recent applicable). If applicationDate
// is null or no cycle matches, returns null (caller falls back to "open cycle"
// default behavior — matches pre-p195 semantics).
//
// Date semantics: applicationDate is the candidate's VEP submittedDate.
// Cycle windows use [open_date, close_date] INCLUSIVE on both ends. A cycle
// without close_date matches anything >= open_date (still-open cycle).
export function pickCycleForApplicationDate(
  applicationDate: string | null | undefined,
  cycles: CycleWindow[]
): CycleWindow | null {
  if (!applicationDate || cycles.length === 0) return null;
  // Normalize to date-only string for comparison (ISO is sortable).
  const appDate = applicationDate.length >= 10 ? applicationDate.slice(0, 10) : applicationDate;

  // First pass: cycles whose range includes appDate.
  const matches = cycles.filter(c => {
    if (!c.open_date) return false;
    if (appDate < c.open_date) return false;
    if (c.close_date && appDate > c.close_date) return false;
    return true;
  });
  if (matches.length === 0) return null;

  // Multiple matches → prefer latest open_date (most-recent applicable).
  // This handles cycle overlap (e.g., b2 ending while next cycle opening).
  matches.sort((a, b) => (a.open_date! < b.open_date! ? 1 : -1));
  return matches[0];
}

// p195 OPP-196.A heuristic: per-cycle app_id sequence stats for fallback
// cycle assignment when application_date is null (VEP "Active" / legacy
// historical imports).
//
// Returns each cycle's existing applicationId stats:
//   { cycle_id, min_app_id, max_app_id, sample_count }
// Only cycles with ≥1 numeric vep_application_id are returned (bootstrap
// cycles with 0 apps fall back to default open-cycle behavior).
export interface CycleAppIdStats {
  cycle_id: string;
  cycle_code: string;
  min_app_id: number;
  max_app_id: number;
  sample_count: number;
}

export async function getCycleAppIdStats(db: SupabaseClient): Promise<CycleAppIdStats[]> {
  // Aggregate via SQL — single query, indexed (selection_applications.cycle_id
  // has an index). vep_application_id is text but always numeric in practice;
  // filter via regex to skip any non-numeric defensively.
  const { data, error } = await db.rpc('_pmi_vep_sync_cycle_app_id_stats');
  if (error) {
    // Fallback to client-side aggregation if helper RPC not yet deployed.
    console.warn('getCycleAppIdStats RPC unavailable, falling back to client agg:', error.message);
    const { data: rows, error: rowsErr } = await db
      .from('selection_applications')
      .select('cycle_id, vep_application_id')
      .not('vep_application_id', 'is', null);
    if (rowsErr) {
      console.error('getCycleAppIdStats fallback failed:', rowsErr.message);
      return [];
    }
    const cycleMap = new Map<string, { min: number; max: number; count: number }>();
    for (const row of (rows ?? []) as Array<{ cycle_id: string; vep_application_id: string }>) {
      const appId = parseInt(row.vep_application_id, 10);
      if (!Number.isFinite(appId)) continue;
      const cur = cycleMap.get(row.cycle_id);
      if (!cur) cycleMap.set(row.cycle_id, { min: appId, max: appId, count: 1 });
      else { cur.min = Math.min(cur.min, appId); cur.max = Math.max(cur.max, appId); cur.count++; }
    }
    // Need cycle_code — fetch separately
    const cycleIds = [...cycleMap.keys()];
    if (cycleIds.length === 0) return [];
    const { data: cycles } = await db
      .from('selection_cycles')
      .select('id, cycle_code')
      .in('id', cycleIds);
    const codeMap = new Map((cycles ?? []).map((c: any) => [c.id, c.cycle_code as string]));
    return cycleIds.map(id => ({
      cycle_id: id,
      cycle_code: codeMap.get(id) ?? '',
      min_app_id: cycleMap.get(id)!.min,
      max_app_id: cycleMap.get(id)!.max,
      sample_count: cycleMap.get(id)!.count,
    }));
  }
  return (data ?? []) as CycleAppIdStats[];
}

// Pure function — picks the cycle whose existing app_id range [min, max]
// contains the new appId. Falls back to nearest range (smallest delta) if
// no exact containment. Returns null if no cycles have any apps yet
// (bootstrap edge — caller falls back to open-cycle default).
//
// Use case (PM p195 follow-up): importing historical cycle 2 candidates
// who are now Active in VEP (no application_date) — app_ids predate
// cycle 3 (268xxx-277xxx) so heuristic assigns them to cycle 2 once
// at least 1 cycle 2 app has been imported.
//
// Tolerance: ±5000 buffer expands "contains" range to handle near-edge
// app_ids (PMI app_ids increase ~3000-5000 between cycle waves; the buffer
// captures border-case applications).
export function pickCycleByAppIdSequence(
  appId: number | null | undefined,
  stats: CycleAppIdStats[]
): CycleAppIdStats | null {
  if (appId == null || !Number.isFinite(appId) || stats.length === 0) return null;
  const BUFFER = 5000;

  // First pass: exact containment (within [min-BUFFER, max+BUFFER]).
  const contained = stats.filter(s =>
    appId >= s.min_app_id - BUFFER && appId <= s.max_app_id + BUFFER
  );
  if (contained.length === 1) return contained[0];
  if (contained.length > 1) {
    // Multiple matches (cycles with overlapping ranges) → prefer cycle with
    // strictest containment (smallest range that still includes appId).
    contained.sort((a, b) => (a.max_app_id - a.min_app_id) - (b.max_app_id - b.min_app_id));
    return contained[0];
  }

  // No containment → return cycle whose range edge is closest to appId.
  // Computes min distance to either edge of each cycle's range.
  const ranked = stats.map(s => ({
    stats: s,
    delta: Math.min(
      Math.abs(appId - s.min_app_id),
      Math.abs(appId - s.max_app_id)
    ),
  }));
  ranked.sort((a, b) => a.delta - b.delta);
  // Reject if best match is too far (> 20k delta is likely a totally
  // different era — better to fall back to open cycle than misassign).
  if (ranked[0].delta > 20000) return null;
  return ranked[0].stats;
}

// Pure function — #1316 cohort SSOT for APPROVED apps. Picks the cycle whose
// application window OPENED most recently on or before the Núcleo contract
// start (serviceStartDateUTC, scoped to this opportunity). Contract start, not
// application_date, is the determinant: a 1-year contract crosses two semesters,
// and its start deterministically anchors the cohort (e.g. 2026-01-20 -> cycle3,
// 2026-07-01 -> cycle4, 2026-04-01 -> b2). Returns null for pre-cycle3 legacy
// contracts (2025 -> no cycle with open_date <= start; #1284 handles those) or
// when contractStart is absent (rejected/pending — caller uses the temporal
// date/seq heuristic instead). MUST stay byte-equivalent to the DB SSOT
// public.nucleo_contract_cohort_cycle_id(date).
export function pickCohortCycleByContractStart(
  contractStart: string | null | undefined,
  cycles: CycleWindow[]
): CycleWindow | null {
  if (!contractStart || cycles.length === 0) return null;
  const start = contractStart.length >= 10 ? contractStart.slice(0, 10) : contractStart;

  // Cycles that had opened by the contract start; pick the latest-opening one.
  const eligible = cycles.filter(c => c.open_date && c.open_date <= start);
  if (eligible.length === 0) return null;
  eligible.sort((a, b) => (a.open_date! < b.open_date! ? 1 : -1));
  return eligible[0];
}

// =====================================================================
// VEP opportunity helpers
// =====================================================================

import type { VepOpportunityRow } from './types';

/**
 * #1554 — loads EVERY opportunity, active or not.
 *
 * This used to filter `.eq('is_active', true)`, which meant the caller's lookup
 * miss covered two different worlds: "this opportunity was never registered"
 * (someone has to act) and "it exists but the cycle is over" (nothing to do).
 * Both landed in the same error scope, so the ingest report carried a permanent
 * floor of expected errors — and a permanent floor is what teaches an operator
 * to skim past the one error that IS real.
 *
 * Callers must branch on `is_active` themselves; the row carries the flag.
 */
export async function getAllOpportunities(db: SupabaseClient): Promise<VepOpportunityRow[]> {
  const { data, error } = await db
    .from('vep_opportunities')
    .select('opportunity_id, title, chapter_posted, role_default, essay_mapping, vep_url, is_active, evaluation_track, video_invite_by');

  if (error) throw new Error(`getAllOpportunities: ${error.message}`);
  return (data ?? []) as VepOpportunityRow[];
}

/**
 * #1554 — stamps `vep_last_seen_at` on rows the ingest deliberately skipped.
 *
 * The skip path returns before the upsert, so a closed-cycle application that
 * the VEP still exports every run had no record of still being alive on the
 * source side. Batched per opportunity (one UPDATE per opportunity, not per
 * application) because a closed cohort arrives whole on every run.
 *
 * Safe against both reconciliation buckets in `20260805000354_1130_...sql`:
 * the selection bucket requires `selection_cycles.status='open'` and the
 * pre-onboarding bucket requires `vep_status_raw IN ('Submitted','OfferExtended')`.
 * Verify that still holds before extending this to another skip path.
 */
export async function touchVepLastSeen(
  db: SupabaseClient,
  oppId: string,
  applicationIds: string[],
  seenAt: string
): Promise<number> {
  if (applicationIds.length === 0) return 0;
  const { data, error } = await db
    .from('selection_applications')
    .update({ vep_last_seen_at: seenAt })
    .eq('vep_opportunity_id', oppId)
    .in('vep_application_id', applicationIds)
    .select('id');

  if (error) throw new Error(`touchVepLastSeen(opp ${oppId}): ${error.message}`);
  return (data ?? []).length;
}

// =====================================================================
// Application upsert
// =====================================================================

import type {
  SelectionApplicationUpsert,
  ServiceHistoryInsert
} from './types';

export interface UpsertResult {
  id: string;
  was_new: boolean;
  consent_active: boolean;
  /** p153 hotfix7 — true when existing row belonged to a PRIOR cycle and
   *  received a PARTIAL refresh (external PMI data only). False otherwise.
   *  Replaces the legacy `skipped_prior_cycle` flag (which fully skipped). */
  cross_cycle_refresh?: boolean;
  prior_cycle_id?: string;
}

// =====================================================================
// #472 correction #2 — re-import status freeze (B2 root cause)
// =====================================================================

/**
 * Canonical selection-pipeline ladder + terminal set.
 *
 * Kept byte-aligned with `recompute_application_status` (migration
 * 20260805000090): the worker writes status on same-cycle re-import and the
 * daily heal-cron recomputes it from facts — if their status models diverged
 * they would fight (worker clobbers → cron heals → worker clobbers …). The
 * parity contract test (`p472-vep-reimport-status-freeze`) asserts these two
 * literals equal the migration's `v_ladder` + terminal `NOT IN (...)` list.
 */
const SELECTION_STATUS_LADDER = [
  'submitted', 'screening', 'objective_eval', 'objective_cutoff',
  'interview_pending', 'interview_scheduled', 'interview_done', 'final_eval',
];
const SELECTION_TERMINAL_STATUSES = new Set([
  'approved', 'rejected', 'converted', 'withdrawn', 'cancelled', 'waitlist', 'interview_noshow',
]);

/**
 * VEP raw statuses (`vep_status_raw`, written verbatim from the extract script's
 * `app.status`) that represent a HARD, per-application terminal decision: the
 * recruiter declined to extend an offer, the volunteer withdrew, or the
 * application/offer expired or was removed. These all surface via the extract
 * script's `rejected` bucket → `mapBucketAndStatusToNucleo` already maps them to
 * a terminal platform status ('rejected' / 'withdrawn').
 *
 * #693 defect 1 — distinct from the blind 'Submitted' bucket: VEP emits
 * 'Submitted' for EVERY in-flight app (it cannot see the platform pipeline), and
 * the #472 freeze deliberately ignores that so a re-sync never knocks an advanced
 * candidate back. But a HARD terminal decision is authoritative and must pull the
 * candidate OUT of the active funnel even mid-pipeline — otherwise a VEP-declined
 * application lingers at e.g. 'screening' and the candidate surfaces under the
 * wrong, dead application (live case: member B leader app OfferNotExtended stuck
 * at 'screening'). Matched case-insensitively. Kept in sync with the DB-side
 * heal `reconcile_vep_terminal_status` (migration 20260805000171).
 */
const VEP_HARD_TERMINAL_STATUSES = new Set([
  'offernotextended', 'declined', 'withdrawn', 'expired', 'offerexpired', 'removed',
]);

/**
 * Decide the selection_applications.status to persist on a SAME-CYCLE VEP
 * re-import (#472 correction #2, B2 root cause).
 *
 * VEP only knows its own buckets (→ submitted | approved | rejected | cancelled,
 * defaulting to 'submitted'); it is blind to the platform-internal pipeline
 * (screening … final_eval). A naive `status = payload.status` therefore knocks an
 * advanced candidate back to 'submitted' on every re-sync — they vanish from the
 * final ranking (live evidence: all 37 in-flight apps carry vep_status_raw=
 * 'Submitted', the bucket the mapper emits as 'submitted').
 *
 * Rule — forward-only + terminal-safe (symmetric with the heal-cron):
 *   • existing terminal  → freeze (never re-open a decided app via re-import).
 *   • incoming is a HARD terminal VEP decision (vep_status_raw ∈
 *     VEP_HARD_TERMINAL_STATUSES → mapper emits a terminal status) → propagate
 *     even mid-pipeline (#693 defect 1: an explicit recruiter/volunteer terminal
 *     decision is authoritative; it must remove the candidate from the active funnel).
 *   • incoming is a VEP soft exit (not on the in-flight ladder, NOT a hard
 *     terminal) → accept only from the pristine 'submitted' intake; otherwise
 *     freeze (a PMI opportunity-posting expiry / blind bucket must not reject a
 *     candidate already mid-pipeline — the platform owns exits past intake).
 *   • both in-flight → forward-only: write incoming only if it ranks strictly
 *     ahead of existing, else freeze. (VEP can't emit a forward in-flight stage,
 *     so in practice every advanced app is frozen — exactly the B2 fix.)
 */
export function resolveReimportStatus(
  existing: string | null | undefined,
  incoming: string,
  vepStatusRaw?: string | null
): string {
  if (!existing) return incoming;                                  // defensive (status is NOT NULL on update)
  if (SELECTION_TERMINAL_STATUSES.has(existing)) return existing;  // terminal-safe (platform decision stands)

  // #693 defect 1 — a HARD terminal VEP decision (recruiter declined / volunteer
  // withdrew / application or offer expired) overrides the #472 mid-pipeline
  // freeze. The freeze exists because VEP is blind to the internal pipeline for
  // IN-FLIGHT apps (every one carries vep_status_raw='Submitted'); it must NOT
  // also swallow an explicit terminal decision. Guarded twice: (a) the raw VEP
  // status must be in the hard-terminal set, and (b) the mapper must have already
  // resolved `incoming` to a terminal platform status — so a mis-typed or
  // unexpected raw value can never silently terminalize an in-flight candidate.
  if (
    vepStatusRaw &&
    VEP_HARD_TERMINAL_STATUSES.has(vepStatusRaw.toLowerCase()) &&
    SELECTION_TERMINAL_STATUSES.has(incoming)
  ) {
    return incoming;
  }

  const exRank = SELECTION_STATUS_LADDER.indexOf(existing);
  if (exRank === -1) return existing;                              // unknown/non-domain existing → freeze
  const inRank = SELECTION_STATUS_LADDER.indexOf(incoming);
  if (inRank === -1) return existing === 'submitted' ? incoming : existing;  // VEP exit only from intake
  return inRank > exRank ? incoming : existing;                              // forward-only
}

/**
 * Upsert selection_applications by COMPOUND KEY (vep_application_id, vep_opportunity_id).
 *
 * Per migration 20260516200000 B2 fix: PARTIAL COMPOUND UNIQUE on
 * (vep_application_id, vep_opportunity_id) WHERE both NOT NULL.
 *
 * Compound key preserves the dual-track triaged_to_leader pattern where
 * the same PMI applicationId can appear linked to two opportunities
 * (e.g., 64966 leader + 64967 researcher).
 *
 * CYCLE-AWARE BEHAVIOR (p153 hotfix7, replaces post-2026-04-29 full skip):
 * If existing.cycle_id != payload.cycle_id (row belongs to a PRIOR cycle),
 * the upsert performs a PARTIAL refresh:
 *   - PRESERVES decision-history fields: cycle_id, status, role_applied,
 *     motivation_letter, proposed_theme, areas_of_interest, availability_declared,
 *     leadership_experience, academic_background, non_pmi_experience,
 *     reason_for_applying, application_date, imported_at.
 *   - REFRESHES external PMI data: resume_url (Azure SAS ~1-48h TTL),
 *     linkedin_url, phone, email, chapter, profile_*, pmi_memberships,
 *     service_*, vep_status_raw, vep_last_seen_at, pmi_data_fetched_at.
 * Aligns with PM canonical directive p150 (sediment
 * `feedback_pmi_vep_ingest_logic_canonical.md`): "Anti-pattern: diff filtrado
 * por cycle único." Pre-hotfix, prior-cycle rows kept stale resume_url
 * indefinitely, breaking CV access for past candidates.
 *
 * Same-cycle updates proceed with full field update as before.
 */
/**
 * #3019 — the PMI profile came in THIS import (the script marks pmi_data_fetched_at when the API returns it, and the
 * mapper falls back to now() when any profile signal is present), or it is private, which Decision 5 clears.
 */
export function perfilVeioNestaImportacao(
  payload: Pick<SelectionApplicationUpsert, 'community_profile_private' | 'pmi_data_fetched_at'>
): boolean {
  return payload.community_profile_private === true || payload.pmi_data_fetched_at != null;
}

/**
 * #2725 — the two VEP dates of a re-import. The date that came is written. When it did not come, `undefined` keeps the
 * column while the VEP status still matches the date (an open application has a deadline; an expired one, an expiry),
 * and NULL clears it once the status moved on.
 */
export function datasDoVep(
  payload: Pick<SelectionApplicationUpsert, 'vep_status_raw' | 'vep_offer_expires_at' | 'vep_expired_at'>
): { vep_offer_expires_at: string | null | undefined; vep_expired_at: string | null | undefined } {
  const status = payload.vep_status_raw?.toLowerCase();
  const aberta = !status || status === 'submitted';
  const expirada = !status || status === 'expired' || status === 'offerexpired';
  return {
    vep_offer_expires_at: payload.vep_offer_expires_at ?? (aberta ? undefined : null),
    vep_expired_at: payload.vep_expired_at ?? (expirada ? undefined : null),
  };
}

export async function upsertSelectionApplication(
  db: SupabaseClient,
  payload: SelectionApplicationUpsert
): Promise<UpsertResult> {
  const { data: existing } = await db
    .from('selection_applications')
    // email + vep_reconciled_at → #444 reconciled-email freeze;
    // status → #472 corr.#2 re-import status freeze (both applied below).
    // #902: cutoff_approved_email_sent_at → distinguishes a VEP expiry AFTER cutoff
    // approval from a plain evaluation rejection in the audit trail (auditVepTerminalClobber).
    .select('id, cycle_id, email, status, vep_reconciled_at, consent_ai_analysis_at, consent_ai_analysis_revoked_at, cutoff_approved_email_sent_at')
    .eq('vep_application_id', payload.vep_application_id)
    .eq('vep_opportunity_id', payload.vep_opportunity_id)
    .maybeSingle();

  if (existing) {
    // #3019: the profile fields are rewritten only when the profile came in this import, or to clear a private one.
    // Otherwise an import that could not fetch the profile wrote NULL over the good data already in the row. An
    // `undefined` value drops out of the PATCH body, and PostgREST leaves that column as it is. The fields that can
    // also come from the application itself (linkedin_url, applicant_city) keep the value that arrived, and only
    // write NULL with the profile fetched.
    const perfilNestaImportacao = perfilVeioNestaImportacao(payload);
    const doPerfil = <T>(v: T): T | undefined => (perfilNestaImportacao ? v : undefined);
    const datas = datasDoVep(payload);
    // External-PMI-data refresh — fields that legitimately change post-cycle
    // (resume_url SAS rotation, profile data, certifications, chapter, VEP bucket).
    const commonRefresh = {
      pmi_id: payload.pmi_id,
      applicant_name: payload.applicant_name,
      // #444: freeze the email once an admin has manually reconciled this app to a
      // member (vep_reconciled_at set). The worker matches by COMPOUND KEY
      // (vep_application_id, vep_opportunity_id), NOT by email, so a PMI re-sync
      // would otherwise overwrite a reconciled email↔member link back to the raw
      // PMI email — silently breaking invariant R_approved_application_has_member
      // and red-lighting CI for unrelated PRs on every cycle import (live case:
      // member A, app 6259ced2, clobbered a handle over the reconciled
      // member A-junior on the 2026-05-30 sync). Writing back the existing value is a
      // deliberate no-op that preserves the reconciliation across every future sync;
      // non-reconciled rows refresh email from PMI exactly as before.
      email: existing.vep_reconciled_at ? existing.email : payload.email,
      phone: payload.phone,
      linkedin_url: payload.linkedin_url ?? doPerfil(null),
      resume_url: payload.resume_url,
      // p195 Opção B+: include storage mirror path + sync timestamp in commonRefresh
      // so cross-cycle partial refresh also updates these (each new SAS rotation may
      // bring a fresh storage upload if Worker download succeeded).
      // #3332: only when THIS run uploaded the CV. The mapper defaults both to null, and
      // `?? null` wrote NULL over a good path whenever a re-import did not download the
      // file again: the PDF stayed in the bucket with no application pointing at it, out of
      // reach of the evaluator and of the LGPD anonymisation (#3329). `undefined` drops out
      // of the PATCH body, so the existing path is kept.
      resume_storage_path: payload.resume_storage_path ?? undefined,
      resume_synced_at: payload.resume_storage_path ? (payload.resume_synced_at ?? undefined) : undefined,
      chapter: payload.chapter,
      membership_status: payload.membership_status,
      certifications: doPerfil(payload.certifications),
      chapter_affiliation: payload.chapter_affiliation,
      // p126 E2 Phase B fields (per ADR-0076 Princípio 1 + Migration 1)
      applicant_city: payload.applicant_city ?? doPerfil(null),
      profile_location: doPerfil(payload.profile_location),
      profile_state: doPerfil(payload.profile_state),
      profile_city: doPerfil(payload.profile_city),
      profile_country: doPerfil(payload.profile_country),
      pmi_memberships: doPerfil(payload.pmi_memberships),
      profile_industry: doPerfil(payload.profile_industry),
      profile_company: doPerfil(payload.profile_company),
      profile_designation: doPerfil(payload.profile_designation),
      profile_certifications: doPerfil(payload.profile_certifications),
      profile_volunteer_interest: doPerfil(payload.profile_volunteer_interest),
      profile_specialties: doPerfil(payload.profile_specialties),
      profile_linkedin_url: doPerfil(payload.profile_linkedin_url),
      profile_about_me: doPerfil(payload.profile_about_me),
      service_history_count: doPerfil(payload.service_history_count),
      service_history_chapters: doPerfil(payload.service_history_chapters),
      service_first_start_date: doPerfil(payload.service_first_start_date),
      service_latest_end_date: doPerfil(payload.service_latest_end_date),
      // #1316 — Núcleo contract for this opportunity (cohort determinant).
      nucleo_contract_start: payload.nucleo_contract_start,
      nucleo_contract_end: payload.nucleo_contract_end,
      is_open_to_volunteer: doPerfil(payload.is_open_to_volunteer),
      community_profile_private: doPerfil(payload.community_profile_private),
      pmi_data_fetched_at: doPerfil(payload.pmi_data_fetched_at),
      consent_version: payload.consent_version,
      // p152 W1.2 hotfix6: vep_status_raw + vep_last_seen_at added to mapper p151
      // but never reached UPDATE SET clause — silently dropped on every ingest.
      // Worker reported success but vep_status_raw stayed NULL in all 97 apps.
      vep_status_raw: payload.vep_status_raw,
      vep_last_seen_at: payload.vep_last_seen_at,
      // #902 — persist the captured VEP deadline + expiry on every refresh (they were
      // mapped p902 but, like vep_status_raw pre-hotfix6, must reach the UPDATE SET or
      // they silently stay NULL). Included in commonRefresh so cross-cycle partial
      // refresh also keeps the deadline current.
      // #2725: an import without the date does not erase it while the status it belongs to stands.
      vep_offer_expires_at: datas.vep_offer_expires_at,
      vep_expired_at: datas.vep_expired_at,
      updated_at: new Date().toISOString()
    };

    if (existing.cycle_id !== payload.cycle_id) {
      // p153 hotfix7 — cross-cycle PARTIAL refresh. See function-level comment.
      // #693 note: cross-cycle refresh updates vep_status_raw but deliberately
      // does NOT touch `status` (decision history of a prior cycle is preserved).
      // A hard-terminal VEP decision arriving cross-cycle is therefore healed by
      // reconcile_vep_terminal_status (migration 20260805000171), not here.
      const { error } = await db
        .from('selection_applications')
        .update(commonRefresh)
        .eq('id', existing.id);

      if (error) throw new Error(`cross-cycle partial refresh selection_applications: ${error.message}`);

      return {
        id: existing.id,
        was_new: false,
        consent_active: !!existing.consent_ai_analysis_at && !existing.consent_ai_analysis_revoked_at,
        cross_cycle_refresh: true,
        prior_cycle_id: existing.cycle_id
      };
    }

    // Same-cycle full update — decision-history fields also overwritten.
    // #902 — resolve the status up front so a VEP-driven terminal flip can be audited
    // (auditVepTerminalClobber below): the worker writes status directly via PostgREST,
    // bypassing the audited DB-side reconcile_vep_terminal_status, so without this the
    // approved→rejected clobber on a VEP expiry leaves NO admin_audit_log trail.
    const newStatus = resolveReimportStatus(existing.status, payload.status, payload.vep_status_raw);

    const { error } = await db
      .from('selection_applications')
      .update({
        ...commonRefresh,
        // cycle_id intentionally NOT updated (set on insert; preserved on every update)
        role_applied: payload.role_applied,
        motivation_letter: payload.motivation_letter,
        proposed_theme: payload.proposed_theme,
        areas_of_interest: payload.areas_of_interest,
        availability_declared: payload.availability_declared,
        leadership_experience: payload.leadership_experience,
        academic_background: payload.academic_background,
        non_pmi_experience: payload.non_pmi_experience,
        reason_for_applying: payload.reason_for_applying,
        // Wave 3 synth (S-DA-1): application_date refreshed on re-import
        // (PMI may move app across lifecycle timestamps — submitted/expired/withdrawn)
        application_date: payload.application_date,
        // #472 corr.#2 — freeze status (forward-only + terminal-safe): a blind
        // same-cycle re-sync must not regress an advanced candidate back to
        // 'submitted'. VEP is blind to the internal pipeline (every in-flight app
        // carries vep_status_raw='Submitted' → mapper emits 'submitted'), so the
        // pre-fix `status: payload.status` erased scored candidates from the final
        // ranking. Symmetric with recompute_application_status (mig 20260805000090)
        // so the worker and the daily heal-cron never fight.
        // #693 defect 1 — pass vep_status_raw so a HARD terminal VEP decision
        // (OfferNotExtended/Withdrawn/Expired/OfferExpired) terminalizes an
        // in-flight candidate instead of being frozen by the #472 mid-pipeline rule.
        status: newStatus,
        imported_at: payload.imported_at,
      })
      .eq('id', existing.id);

    if (error) throw new Error(`update selection_applications: ${error.message}`);

    // #902 — best-effort audit of a VEP-driven terminal clobber (never blocks ingest).
    await auditVepTerminalClobber(db, existing, newStatus, payload);

    return {
      id: existing.id,
      was_new: false,
      consent_active: !!existing.consent_ai_analysis_at && !existing.consent_ai_analysis_revoked_at
    };
  } else {
    const { data: inserted, error } = await db
      .from('selection_applications')
      .insert(payload)
      .select('id')
      .single();

    if (error) throw new Error(`insert selection_applications: ${error.message}`);

    return {
      id: inserted.id,
      was_new: true,
      consent_active: false
    };
  }
}

/**
 * #902 — audit a VEP-driven terminal status clobber.
 *
 * The worker writes selection_applications.status DIRECTLY via PostgREST (see
 * resolveReimportStatus, applied in the same-cycle UPDATE above). That bypasses the
 * audited DB-side heal `reconcile_vep_terminal_status` (which writes admin_audit_log),
 * so a candidate flipped approved→rejected because their VEP application/offer expired
 * left NO audit trail and the resulting 'rejected' was indistinguishable from an
 * evaluation rejection (the #902 root cause). This restores a trail and tags the
 * specific "expired after cutoff approval" case via metadata.reason.
 *
 * Fires ONLY when the resolved status is a NEW terminal value AND it was driven by a
 * HARD-terminal VEP decision (mirrors the resolveReimportStatus #693 branch) — a normal
 * forward-pipeline move is never audited here. Best-effort: an audit-write failure is
 * logged but never thrown, so it cannot fail the candidate's ingest.
 */
async function auditVepTerminalClobber(
  db: SupabaseClient,
  existing: { id: string; status: string | null; cutoff_approved_email_sent_at?: string | null },
  newStatus: string,
  payload: SelectionApplicationUpsert
): Promise<void> {
  const vepRaw = (payload.vep_status_raw ?? '').toLowerCase();
  const flippedToTerminal = newStatus !== existing.status && SELECTION_TERMINAL_STATUSES.has(newStatus);
  const viaHardTerminal =
    VEP_HARD_TERMINAL_STATUSES.has(vepRaw) && SELECTION_TERMINAL_STATUSES.has(payload.status);
  if (!flippedToTerminal || !viaHardTerminal) return;

  const afterCutoffApproval = existing.cutoff_approved_email_sent_at != null;
  try {
    const { error } = await db.from('admin_audit_log').insert({
      actor_id: null,
      action: 'selection.vep_terminal_clobber',
      target_type: 'selection_application',
      target_id: existing.id,
      changes: { status: { from: existing.status, to: newStatus } },
      metadata: {
        source: 'pmi-vep-sync',
        vep_status_raw: payload.vep_status_raw,
        after_cutoff_approval: afterCutoffApproval,
        reason: afterCutoffApproval ? 'vep_expired_after_cutoff_approval' : 'vep_terminal',
      },
    });
    if (error) {
      console.warn(`[pmi-vep-sync] audit vep_terminal_clobber failed for ${existing.id}: ${error.message}`);
    }
  } catch (e) {
    console.warn(`[pmi-vep-sync] audit vep_terminal_clobber threw for ${existing.id}: ${String(e)}`);
  }
}

// =====================================================================
// p126 E2 — Phase B helpers: persons lookup + chapter_memberships UPSERT
// + service_history INSERT
// (ADR-0076 Princípio 1 + Decisions 2 + S5 + Risk 2 mitigation)
// =====================================================================

/**
 * Resolve persons.id from email match. Used to link PMI Community canonical
 * data (service_history + engagement end_date) to the identity model. Returns
 * NULL if no person found (= ghost case; callers skip the canonical write to
 * preserve the orphan invariant). (#441: pmi_chapter_memberships path retired.)
 *
 * Lookup priority:
 *   1. members.email exact match → members.person_id
 *   2. members.secondary_emails @> [email] → members.person_id
 *
 * Per security-engineer Wave 2 B1: ghost-member path (members.person_id NULL)
 * returns NULL here; canonical UPSERT skipped intentionally. Snapshot in
 * selection_applications.pmi_memberships JSONB still persists.
 */
export async function findPersonIdByEmail(
  db: SupabaseClient,
  email: string
): Promise<string | null> {
  if (!email) return null;
  const lowerEmail = email.toLowerCase().trim();

  // Strategy 1: primary email
  const { data: byPrimary } = await db
    .from('members')
    .select('person_id')
    .eq('email', lowerEmail)
    .not('person_id', 'is', null)
    .limit(1)
    .maybeSingle();

  if (byPrimary?.person_id) return byPrimary.person_id as string;

  // Strategy 2: secondary_emails (text[] array contains)
  const { data: bySecondary } = await db
    .from('members')
    .select('person_id')
    .contains('secondary_emails', [lowerEmail])
    .not('person_id', 'is', null)
    .limit(1)
    .maybeSingle();

  return (bySecondary?.person_id as string) ?? null;
}

/**
 * Wave 3a-iii (#740 / ADR-0104) — populate member_chapter_affiliations from the
 * reliable pmi_memberships snapshot for a resolved person.
 *
 * For each BR membership ("<State>, Brazil Chapter" or a chapter_registry
 * vep_name_aliases entry, #1175 F2) we resolve the chapter_registry code and call
 * the SECURITY DEFINER RPC upsert_chapter_affiliation with
 * is_primary=false: the worker asserts which chapters a person belongs to (FACT), it
 * never decides the headline. The RPC owns the one-primary invariant (it preserves the
 * legacy backfill / the future entry_chapter choice, and only promotes a provisional
 * primary when the person has none). Non-BR entries ("PMI Global", "Washington, DC
 * Chapter", "Angola Chapter") are skipped — chapter_registry is BR-only.
 *
 * Idempotent (ON CONFLICT upsert in the RPC). Tolerates both the runtime shape (an
 * array of plain name strings, as actually stored in selection_applications.pmi_memberships)
 * and the declared { chapterName } object shape. Returns the count of affiliations upserted.
 */
// #1175 F2 — per-isolate cache of the registry-driven matcher. Chapter data changes
// rarely; a short TTL keeps a long-lived isolate from serving a stale alias set while
// avoiding one registry query per application within a single ingest run.
const MATCHER_TTL_MS = 5 * 60 * 1000;
let matcherCache: { at: number; fn: BrChapterMatcher } | null = null;

/**
 * #1175 F2 — resolve membership names via chapter_registry (state + vep_name_aliases),
 * the same SSOT the SQL resolver resolve_br_chapter_code() reads. Falls back to the
 * static parseBrChapterCode map if the registry fetch fails, so an ingest never drops
 * affiliations on a transient read error (the fallback misses aliases, by design).
 */
export async function getBrChapterMatcher(db: SupabaseClient): Promise<BrChapterMatcher> {
  const now = Date.now();
  if (matcherCache && now - matcherCache.at < MATCHER_TTL_MS) return matcherCache.fn;

  const { data, error } = await db
    .from('chapter_registry')
    .select('chapter_code, state, vep_name_aliases')
    .eq('is_active', true)
    .eq('country', 'BR');

  if (error || !Array.isArray(data) || data.length === 0) {
    console.warn(`[pmi-vep-sync] chapter_registry fetch failed (${error?.message ?? 'empty'}); using static fallback matcher`);
    return parseBrChapterCode;
  }

  const fn = buildBrChapterMatcher(data as ChapterMatcherRow[]);
  matcherCache = { at: now, fn };
  return fn;
}

export async function upsertChapterAffiliations(
  db: SupabaseClient,
  personId: string,
  memberships: unknown
): Promise<number> {
  if (!Array.isArray(memberships) || memberships.length === 0) return 0;

  const matcher = await getBrChapterMatcher(db);
  const codes = new Set<string>();
  for (const m of memberships) {
    const name =
      typeof m === 'string'
        ? m
        : (m && typeof m === 'object' ? ((m as any).chapterName ?? null) : null);
    const code = matcher(name);
    if (code) codes.add(code);
  }
  if (codes.size === 0) return 0;

  let upserted = 0;
  for (const code of codes) {
    const { error } = await db.rpc('upsert_chapter_affiliation', {
      p_person_id: personId,
      p_chapter_code: code,
      p_source: 'pmi_vep',
      p_is_primary: false
    });
    if (error) {
      throw new Error(`upsertChapterAffiliations(${code}): ${error.message}`);
    }
    upserted++;
  }
  return upserted;
}

/**
 * UPSERT service_history rows with idempotency guard.
 * Wave 3 synth Wave 2 BLOCKER fix (3-agent convergent):
 *   - Migration 7 (20260518070000) added UNIQUE INDEX on
 *     (application_id, chapter_name, COALESCE(start_date, '1900-01-01'))
 *   - Re-ingest produces no duplicates: ON CONFLICT IGNORE
 * Append-only semantic preserved (no field updates), but row creation is idempotent.
 */
export async function insertServiceHistory(
  db: SupabaseClient,
  rows: ServiceHistoryInsert[]
): Promise<number> {
  if (rows.length === 0) return 0;

  const { error, count } = await db
    .from('selection_application_service_history')
    .upsert(rows, {
      onConflict: 'application_id,chapter_name,start_date',
      ignoreDuplicates: true,
      count: 'exact'
    });

  if (error) {
    throw new Error(`insertServiceHistory: ${error.message}`);
  }
  return count ?? rows.length;
}

/**
 * Set engagements.metadata.end_date_source flag for a person's active engagements.
 * Used by E2 worker for Decision 8 (Issue D fallback strategy):
 *   - 'agreement' if agreement_certificate_id present (handled by Hotfix Wave 0)
 *   - 'pmi_vep' if PMI VEP serviceEndDateUTC available
 *   - 'estimated' last resort with current_date + 6 months
 *
 * Returns count of rows updated. Idempotent — only updates if source not already set.
 *
 * #1372 (2026-07-13): the VEP serviceEndDateUTC is a PER-VAGA fact (one selection
 * application = one Núcleo service contract). A `pmi_vep` write MUST therefore be scoped
 * to the engagement linked to THAT application (`applicationId`). Fanning a single
 * application's end date across all of a person's active engagements was the #1362
 * recurrence: processing a researcher application (contract ended 2026-06-30) stamped that
 * stale end_date onto the person's promoted-leader engagement (contract 2027-06-30) and onto
 * unrelated workgroup engagements (start in July → end<start), silently dropping authority to
 * `guest` on the next trigger fire. See reference-engagement-window-tracks-contract-lazy-cache.
 * The `applicationId` is the selection_applications.id (dbApplicationId) from the upsert.
 */
export async function setEngagementEndDateSource(
  db: SupabaseClient,
  personId: string,
  applicationId: string | null,
  source: 'agreement' | 'pmi_vep' | 'estimated' | 'manual',
  endDate?: string | null
): Promise<number> {
  let query = db
    .from('engagements')
    .select('id, metadata, end_date, start_date')
    .eq('person_id', personId)
    .eq('status', 'active');

  // #1372: only the engagement of this vaga may receive a per-application VEP end date.
  // Without a resolvable application link there is no engagement this end date governs, so
  // touch nothing (never fan out person-wide).
  if (source === 'pmi_vep') {
    if (!applicationId) return 0;
    query = query.eq('selection_application_id', applicationId);
  }

  const { data: rows, error: queryErr } = await query;

  if (queryErr) {
    throw new Error(`setEngagementEndDateSource query: ${queryErr.message}`);
  }
  if (!rows || rows.length === 0) return 0;

  let updated = 0;
  for (const row of rows) {
    const meta = (row.metadata ?? {}) as Record<string, any>;
    // p131 T-3 C3 step 3: refinar guard. Era "skip se source='agreement'" mas
    // Hotfix Wave 0 marcou agreement source SEM popular end_date — gap inicial.
    // p131 backfill (C3 step 2) populou end_date com placeholder agreement_issued_at+365d.
    // Permitimos PMI VEP sobrescrever quando:
    //   (a) end_date IS NULL (Hotfix incompleto, ou nunca rodou)
    //   (b) metadata.end_date_placeholder=true (placeholder C3 step 2 — VEP é mais preciso)
    // Skip apenas quando há end_date REAL agreement-confirmed (não placeholder).
    if (meta.end_date_source === 'agreement'
        && row.end_date !== null
        && meta.end_date_placeholder !== true) continue;
    // Wave 3 synth (D-CONV-1): skip only if same source AND same endDate already stored
    // (avoids redundant DB writes on re-import). Prior `!endDate` check was too narrow.
    if (meta.end_date_source === source && row.end_date === endDate) continue;

    const newMeta = {
      ...meta,
      end_date_source: source,
      end_date_source_set_at: new Date().toISOString(),
      end_date_source_set_by: 'pmi-vep-sync-e2'
    };
    if (meta.end_date_pending) delete (newMeta as any).end_date_pending;
    // p131 T-3 C3 step 3: ao receber dado real (pmi_vep), remover flag placeholder
    if (source === 'pmi_vep' && meta.end_date_placeholder) {
      delete (newMeta as any).end_date_placeholder;
      delete (newMeta as any).end_date_placeholder_set_at;
      delete (newMeta as any).end_date_placeholder_source;
      delete (newMeta as any).end_date_placeholder_basis_cert_id;
    }

    const updatePayload: Record<string, any> = { metadata: newMeta };
    if (endDate && source === 'pmi_vep') {
      // #1372 fail-safe: never write an end_date before the engagement's start_date (an
      // invalid window the new DB CHECK rejects, and which silently voids authority). The
      // per-vaga scoping above should already prevent this; this guard covers data anomalies
      // (e.g. a VEP contract whose serviceEndDateUTC predates the engagement start). Keep the
      // metadata source flag; just skip the invalid end_date.
      if (endDate >= row.start_date) {
        updatePayload.end_date = endDate;
      } else {
        console.warn(`[pmi-vep-sync] skip end_date<start for engagement ${row.id}: end=${endDate} start=${row.start_date}`);
      }
    }

    const { error: updErr } = await db
      .from('engagements')
      .update(updatePayload)
      .eq('id', row.id);

    if (updErr) {
      console.error(`setEngagementEndDateSource update failed for ${row.id}:`, updErr.message);
      continue;
    }
    updated++;
  }
  return updated;
}
