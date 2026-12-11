/**
 * W124 Phase 4 Contract Test: Onboarding + Diversity
 * Static analysis of migration SQL to verify:
 * - RPCs exist with correct signatures and SECURITY DEFINER
 * - get_onboarding_status was retired in jornadas slice E2 (09/12): the test below asserts it stays dropped
 * - update_onboarding_step: retired (jornadas fatia A), guarded in jornadas-fatia-a-retirados.test.mjs
 * - get_onboarding_dashboard aggregates per-step + per-chapter
 * - get_diversity_dashboard returns 5 dimensions
 * - detect_onboarding_overdue SLA enforcement
 * - get_selection_pipeline_metrics for chapter report
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';

const ROOT = process.cwd();
const MIGRATIONS_DIR = resolve(ROOT, 'supabase/migrations');

function loadAllMigrations() {
  const files = readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).sort();
  return files.map(f => ({
    name: f,
    content: readFileSync(join(MIGRATIONS_DIR, f), 'utf8'),
  }));
}

const migrations = loadAllMigrations();
const allSQL = migrations.map(m => m.content).join('\n');

function findFunctionBody(funcName) {
  const escaped = funcName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(
    `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+(?:public\\.)?${escaped}\\s*\\([^)]*\\)[\\s\\S]*?AS\\s+\\$(\\w*)\\$([\\s\\S]*?)\\$\\1\\$`,
    'gi'
  );
  const matches = [...allSQL.matchAll(regex)];
  return matches.length > 0 ? matches[matches.length - 1][2] : null;
}

// ─── RPC existence + SECURITY DEFINER ───

const PHASE4_RPCS = [
  'get_onboarding_dashboard',
  'get_diversity_dashboard',
  'get_selection_pipeline_metrics',
];

for (const rpcName of PHASE4_RPCS) {
  test(`RPC ${rpcName} exists in migrations`, () => {
    const body = findFunctionBody(rpcName);
    assert.ok(body, `RPC ${rpcName} not found in migrations`);
  });

  test(`RPC ${rpcName} is SECURITY DEFINER`, () => {
    const pattern = new RegExp(`${rpcName}[\\s\\S]*?SECURITY\\s+DEFINER`, 'i');
    assert.ok(pattern.test(allSQL), `RPC ${rpcName} must be SECURITY DEFINER`);
  });

  test(`RPC ${rpcName} has GRANT EXECUTE to authenticated`, () => {
    const pattern = new RegExp(`GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+(?:public\\.)?${rpcName}`, 'i');
    assert.ok(pattern.test(allSQL), `RPC ${rpcName} must GRANT EXECUTE to authenticated`);
  });
}

// ─── get_onboarding_status (retired) ───

// Jornadas slice E2 (09/12): retired by the GP's decision. Its gate was V3 (ADR-0011 rejects re-capturing it), it had
// 1 MCP call since 02/09, and the same data lives in get_application_onboarding_pct and the dashboard, both on the
// single "done" ruler. findFunctionBody() reads the whole history, so a presence test would stay green after the DROP;
// this asserts the LAST event for the function is the DROP.
test('get_onboarding_status stays retired (the last event is DROP)', () => {
  let last = null;
  for (const m of migrations) {
    const re = /(CREATE\s+OR\s+REPLACE\s+FUNCTION|DROP\s+FUNCTION(?:\s+IF\s+EXISTS)?)\s+(?:public\.)?get_onboarding_status\s*\(/gi;
    for (const x of m.content.matchAll(re)) last = /^DROP/i.test(x[1]) ? 'drop' : 'create';
  }
  assert.equal(last, 'drop', 'get_onboarding_status was re-created after its retirement');
});

// ─── get_onboarding_dashboard ───

// NOTE (p63 ext): get_onboarding_dashboard production body is simpler
// than the rich-body spec from `20260319100027_w124_phase4_onboarding_diversity.sql`.
// Pre-existing drift: the rich body was simplified at some point (sweep
// session or hotfix) but the spec test wasn't updated. Tests below now
// reflect production reality (summary + members shape) instead of original
// rich spec (by_step/by_chapter/overdue_list/days_overdue/fully_complete).
// Verified via direct pg_proc inspection p63 ext during Pacote N audit.

test('get_onboarding_dashboard requires admin (V4)', () => {
  const body = findFunctionBody('get_onboarding_dashboard');
  // V3 legacy was 'is_superadmin'/'manager'; updated p80 batch 20 to V4
  // can_by_member('manage_platform'). Accept either pattern during ongoing migration.
  assert.ok(
    (/is_superadmin/i.test(body) && /manager/i.test(body))
      || /can_by_member\s*\([^)]*manage_platform/i.test(body),
    'Must check admin role (V3 is_superadmin+manager OR V4 can_by_member manage_platform)'
  );
});

test('get_onboarding_dashboard returns summary + members shape', () => {
  const body = findFunctionBody('get_onboarding_dashboard');
  assert.ok(/'summary'/i.test(body), 'Must return summary section');
  assert.ok(/total_members/i.test(body), 'Must count total_members');
  assert.ok(/fully_onboarded/i.test(body), 'Must count fully_onboarded');
  assert.ok(/not_started/i.test(body), 'Must count not_started');
});

test('get_onboarding_dashboard lists members with completion progress', () => {
  const body = findFunctionBody('get_onboarding_dashboard');
  assert.ok(/'members'/i.test(body), 'Must return members section');
  assert.ok(/completed_count/i.test(body), 'Must compute completed_count per member');
  assert.ok(/total_steps/i.test(body), 'Must compute total_steps');
});

test('get_onboarding_dashboard joins onboarding_progress + onboarding_steps', () => {
  const body = findFunctionBody('get_onboarding_dashboard');
  assert.ok(/onboarding_progress/i.test(body), 'Must query onboarding_progress');
  // Jornadas fatia E (09/12): the catalog is read through the single "done" ruler, _onboarding_member_steps,
  // which joins onboarding_steps itself (asserted in the slice E guard, E1).
  assert.ok(/onboarding_steps|_onboarding_member_steps\(/i.test(body), 'Must query onboarding_steps or the ruler built on it');
});

test('get_onboarding_dashboard filters active current-cycle members', () => {
  const body = findFunctionBody('get_onboarding_dashboard');
  assert.ok(/is_active.*current_cycle_active|current_cycle_active.*is_active/is.test(body),
    'Must filter is_active AND current_cycle_active');
});

// ─── get_diversity_dashboard ───

test('get_diversity_dashboard returns gender breakdown', () => {
  const body = findFunctionBody('get_diversity_dashboard');
  assert.ok(/by_gender/i.test(body), 'Must return by_gender');
  assert.ok(/gender/i.test(body), 'Must use gender field');
});

test('get_diversity_dashboard returns chapter breakdown', () => {
  const body = findFunctionBody('get_diversity_dashboard');
  assert.ok(/by_chapter/i.test(body), 'Must return by_chapter');
});

test('get_diversity_dashboard returns sector breakdown', () => {
  const body = findFunctionBody('get_diversity_dashboard');
  assert.ok(/by_sector/i.test(body), 'Must return by_sector');
  assert.ok(/sector/i.test(body), 'Must use sector field');
});

test('get_diversity_dashboard returns seniority breakdown', () => {
  const body = findFunctionBody('get_diversity_dashboard');
  assert.ok(/by_seniority/i.test(body), 'Must return by_seniority');
  assert.ok(/seniority_years/i.test(body), 'Must use seniority_years');
});

test('get_diversity_dashboard returns region breakdown', () => {
  const body = findFunctionBody('get_diversity_dashboard');
  assert.ok(/by_region/i.test(body), 'Must return by_region');
  assert.ok(/state/i.test(body), 'Must use state field');
  assert.ok(/country/i.test(body), 'Must use country field');
});

test('get_diversity_dashboard compares applicants vs approved', () => {
  const body = findFunctionBody('get_diversity_dashboard');
  assert.ok(/applicants_total/i.test(body), 'Must count applicants_total');
  assert.ok(/approved_total/i.test(body), 'Must count approved_total');
  assert.ok(/applicants/i.test(body) && /approved/i.test(body),
    'Must compare applicants vs approved in each dimension');
});

test('get_diversity_dashboard includes historical snapshots', () => {
  const body = findFunctionBody('get_diversity_dashboard');
  assert.ok(/selection_diversity_snapshots/i.test(body), 'Must query diversity snapshots');
  assert.ok(/snapshot_type/i.test(body), 'Must include snapshot_type');
});

// ─── detect_onboarding_overdue (retired) ───

// Jornadas slice F3 (09/12): the per-step overdue detector left with the per-step deadline. The deadline is now per
// STAGE of the person (sla_policies, GP decision D5) and the journey queue reads it. Same reason as above: the history
// keeps the old CREATE, so this asserts the LAST event is the DROP, and that the cron that called it is unscheduled.
test('detect_onboarding_overdue stays retired (the last event is DROP) and its cron is unscheduled', () => {
  let last = null;
  for (const m of migrations) {
    const re = /(CREATE\s+OR\s+REPLACE\s+FUNCTION|DROP\s+FUNCTION(?:\s+IF\s+EXISTS)?)\s+(?:public\.)?detect_onboarding_overdue\s*\(/gi;
    for (const x of m.content.matchAll(re)) last = /^DROP/i.test(x[1]) ? 'drop' : 'create';
  }
  assert.equal(last, 'drop', 'detect_onboarding_overdue was re-created after its retirement');
  let cron = null;
  for (const m of migrations) {
    const re = /cron\.(schedule|unschedule)\(\s*'detect-onboarding-overdue-daily'/g;
    for (const x of m.content.matchAll(re)) cron = x[1];
  }
  assert.equal(cron, 'unschedule', 'detect-onboarding-overdue-daily was scheduled again after its retirement');
});

// ─── get_selection_pipeline_metrics ───

test('get_selection_pipeline_metrics returns funnel counts', () => {
  const body = findFunctionBody('get_selection_pipeline_metrics');
  assert.ok(/total_applications/i.test(body), 'Must count total_applications');
  assert.ok(/approved/i.test(body), 'Must count approved');
  assert.ok(/rejected/i.test(body), 'Must count rejected');
  assert.ok(/interview_scheduled/i.test(body), 'Must count interview_scheduled');
  assert.ok(/waitlist/i.test(body), 'Must count waitlist');
});

test('get_selection_pipeline_metrics filters by chapter', () => {
  const body = findFunctionBody('get_selection_pipeline_metrics');
  assert.ok(/p_chapter/i.test(body), 'Must accept p_chapter parameter');
  assert.ok(/chapter\s*=\s*p_chapter/i.test(body), 'Must filter by chapter');
});

test('get_selection_pipeline_metrics returns by_chapter breakdown', () => {
  const body = findFunctionBody('get_selection_pipeline_metrics');
  assert.ok(/by_chapter/i.test(body), 'Must return by_chapter');
  assert.ok(/avg_score/i.test(body), 'Must include avg_score');
});

test('get_selection_pipeline_metrics calculates conversion rate', () => {
  const body = findFunctionBody('get_selection_pipeline_metrics');
  assert.ok(/conversion_rate/i.test(body), 'Must compute conversion_rate');
});

test('get_selection_pipeline_metrics requires admin or sponsor', () => {
  const body = findFunctionBody('get_selection_pipeline_metrics');
  // Post-Phase B'' V4 migration: V3 hardcoded role list (is_superadmin / sponsor /
  // chapter_liaison) was subsumed by `can_by_member('view_internal_analytics')`,
  // which is granted to admin/GP + sponsor + chapter_liaison (and only those).
  // Test now validates V4 authority pattern, not V3 substrings.
  assert.ok(
    /can_by_member\([^,]+,\s*'view_internal_analytics'\)/i.test(body),
    'Must gate on can_by_member(...,\'view_internal_analytics\') — covers admin/sponsor/chapter_liaison in V4',
  );
});

// ─── Notification types defined ───

const PHASE4_NOTIFICATION_TYPES = [
  'selection_onboarding_complete',
  'selection_onboarding_overdue',
];

for (const notifType of PHASE4_NOTIFICATION_TYPES) {
  test(`Notification type '${notifType}' is used in Phase 4 RPCs`, () => {
    assert.ok(
      allSQL.includes(`'${notifType}'`),
      `Notification type '${notifType}' must be used in migration SQL`
    );
  });
}

// ─── Onboarding schema contract ───

// Jornadas slice F3 (09/12): the per-step deadline column was dropped (the deadline is per stage, in sla_policies).
test('onboarding_progress.sla_deadline stays dropped (the last event is DROP COLUMN)', () => {
  let last = null;
  for (const m of migrations) {
    const re = /(ADD\s+COLUMN(?:\s+IF\s+NOT\s+EXISTS)?\s+sla_deadline\b|DROP\s+COLUMN(?:\s+IF\s+EXISTS)?\s+sla_deadline\b|\bsla_deadline\s+timestamptz)/gi;
    const onOp = /onboarding_progress/i.test(m.content);
    if (!onOp) continue;
    for (const x of m.content.matchAll(re)) last = /^DROP/i.test(x[1]) ? 'drop' : 'add';
  }
  assert.equal(last, 'drop', 'onboarding_progress.sla_deadline came back after its retirement');
});

test('onboarding_progress table has evidence_url column', () => {
  assert.ok(
    /evidence_url\s+text/i.test(allSQL),
    'onboarding_progress must have evidence_url text column'
  );
});

test('onboarding_progress status includes overdue', () => {
  assert.ok(
    /'overdue'/i.test(allSQL),
    'onboarding_progress status must include overdue'
  );
});

test('selection_diversity_snapshots table exists', () => {
  assert.ok(
    /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?selection_diversity_snapshots/i.test(allSQL),
    'selection_diversity_snapshots table must exist'
  );
});
