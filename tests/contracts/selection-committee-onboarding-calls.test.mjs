/**
 * The selection page calls two onboarding RPCs that refuse callers without the right
 * permission, and a refusal arrives as HTTP 400. A selection-committee evaluator opens this
 * page without manage_platform, so before this guard every load printed one 400 per approved
 * application in the evaluator's console (measured 2026-12-04).
 *
 * The guard binds the CONDITION to the CALL: the `if` that opens the block holding each rpc()
 * must carry the client-side permission the RPC enforces on the server.
 *   - get_onboarding_blocked_cohort  -> manage_platform
 *   - get_application_onboarding_pct -> manage_platform OR view_pii (committee seat is checked
 *                                       server-side; the client cannot know the cycle seat here)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const PAGE = resolve(process.cwd(), 'src/pages/admin/selection.astro');
const src = readFileSync(PAGE, 'utf8');

/** The condition of the nearest `if (...) {` that opens before `rpc('<name>'`. */
function guardingCondition(rpcName) {
  const at = src.indexOf(`rpc('${rpcName}'`);
  assert.ok(at > 0, `rpc('${rpcName}') not found in the selection page`);
  const before = src.slice(0, at);
  const ifs = [...before.matchAll(/\bif \(([^\n]*)\) \{\s*\n/g)];
  assert.ok(ifs.length > 0, `no if-block before rpc('${rpcName}')`);
  const last = ifs[ifs.length - 1];
  // The rpc must sit inside that block: between the if and the call there are no more
  // closing braces than opening ones.
  const between = before.slice(last.index + last[0].length);
  const opens = (between.match(/\{/g) || []).length;
  const closes = (between.match(/\}/g) || []).length;
  assert.ok(closes <= opens, `rpc('${rpcName}') is not inside the nearest if-block`);
  return last[1];
}

test('get_onboarding_blocked_cohort is called only with manage_platform', () => {
  const cond = guardingCondition('get_onboarding_blocked_cohort');
  assert.match(cond, /canFor\('manage_platform'\)/, `condition was: ${cond}`);
  assert.doesNotMatch(cond, /\|\|/, `an OR would let a caller without manage_platform through: ${cond}`);
});

test('get_application_onboarding_pct is called only with manage_platform or view_pii', () => {
  const cond = guardingCondition('get_application_onboarding_pct');
  assert.match(cond, /canFor\('manage_platform'\)\s*\|\|\s*canFor\('view_pii'\)/, `condition was: ${cond}`);
  assert.match(cond, /&&\s*\(canFor\('manage_platform'\)/, `the permission must be AND-ed with the rest: ${cond}`);
});
