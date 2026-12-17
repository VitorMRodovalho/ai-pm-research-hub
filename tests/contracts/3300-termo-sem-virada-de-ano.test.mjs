/**
 * #3300 slice 1: the volunteer term no longer expires with the calendar year.
 *
 * Before: six functions decided "has a valid term" with EXTRACT(YEAR FROM c.issued_at) =
 * EXTRACT(YEAR FROM now()) or cycle = v_cycle, and two pages filtered by c.cycle === currentYear.
 * On 01/01 every volunteer who signed the year before read as unsigned and could sign the same text
 * again. Now a term is valid while it is issued (and, where the function already reads it, not
 * revoked), whatever its year.
 *
 * Each assertion binds the decision to the predicate that feeds it: the block that returns
 * already_signed, the EXISTS that becomes 'signed', the NOT EXISTS that picks who gets the reminder.
 * Reintroducing the year predicate in any of those blocks fails here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const body = (name) => maskLineComments(latestFunctionCapture(ROOT, name).body);
const YEAR_SCOPE = /EXTRACT\(YEAR FROM c\.issued_at\)|cycle\s*=\s*v_cycle|c\.cycle\s*===?\s*currentYear/;

test('#3300 sign_volunteer_agreement: already_signed comes from a live issued term of any year', () => {
  const FN = body('sign_volunteer_agreement');
  const m = FN.match(/SELECT id INTO v_existing FROM certificates\s+([\s\S]*?);\s*IF v_existing IS NOT NULL THEN RETURN jsonb_build_object\('error', 'already_signed'/);
  assert.ok(m, 'the already_signed return must be fed by the v_existing lookup');
  assert.match(m[1], /^WHERE member_id = v_member\.id AND type = 'volunteer_agreement' AND status = 'issued'\s+AND revoked_at IS NULL\s+ORDER BY issued_at DESC LIMIT 1$/);
  assert.doesNotMatch(m[1], /cycle|YEAR/i);
});

test('#3300 check_my_tcv_readiness: signed=true comes from a live issued term of any year', () => {
  const FN = body('check_my_tcv_readiness');
  const m = FN.match(/SELECT EXISTS \(\s*SELECT 1 FROM certificates\s+([\s\S]*?)\) INTO v_has_signed;\s*IF v_has_signed THEN\s*(?:v_validade := public\._volunteer_term_validity\(v_member\.id\);\s*)?RETURN jsonb_build_object\('applicable', true, 'signed', true/);
  // fatia 3 (#3300): entre a condição e o retorno cabe só a leitura da validade calculada, que não decide 'signed'.
  assert.ok(m, 'signed=true must be fed by the v_has_signed EXISTS');
  assert.match(m[1], /status = 'issued' AND revoked_at IS NULL/);
  assert.doesNotMatch(m[1], /cycle|YEAR/i);
});

test('#3300 get_volunteer_agreement_status: no term predicate is scoped to the calendar year', () => {
  const FN = body('get_volunteer_agreement_status');
  assert.doesNotMatch(FN, /EXTRACT\(YEAR/);
  const signed = FN.match(/'signed', EXISTS \(\s*SELECT 1 FROM public\.certificates c WHERE ([\s\S]*?)\),\s*'signed_at'/);
  assert.ok(signed, "the per-row 'signed' must be an EXISTS over certificates");
  assert.match(signed[1], /^c\.member_id = m\.id AND c\.type = 'volunteer_agreement'\s+AND c\.status = 'issued'\s*$/);
  const summary = FN.match(/'signed', count\(\*\) FILTER \(WHERE EXISTS \(\s*SELECT 1 FROM public\.certificates c WHERE ([\s\S]*?)\)\),\s*'unsigned'/);
  assert.ok(summary, "the summary 'signed' must be a FILTER over an EXISTS");
  assert.match(summary[1], /^c\.member_id = m\.id AND c\.type = 'volunteer_agreement'\s+AND c\.status = 'issued'\s*$/);
});

test('#3300 notify_pending_volunteer_agreements: the reminder skips anyone with an issued term of any year', () => {
  const FN = body('notify_pending_volunteer_agreements');
  const m = FN.match(/AND NOT EXISTS \(\s*SELECT 1 FROM public\.certificates c\s+([\s\S]*?)\)\s*LOOP/);
  assert.ok(m, 'the target loop must be filtered by NOT EXISTS over certificates');
  assert.match(m[1], /c\.status = 'issued'/);
  assert.doesNotMatch(m[1], /YEAR|cycle/i);
});

test('#3300 reissue_agreement: supersedes the live term of any year', () => {
  const FN = body('reissue_agreement');
  const m = FN.match(/SELECT \* INTO v_cert FROM certificates\s+([\s\S]*?);\s*IF v_cert IS NULL THEN RETURN jsonb_build_object\('error', 'no_active_agreement'\)/);
  assert.ok(m, 'no_active_agreement must be fed by the v_cert lookup');
  assert.match(m[1], /status = 'issued' AND revoked_at IS NULL/);
  assert.doesNotMatch(m[1], /cycle|YEAR/i);
});

test('#3300 _trg_auto_link_volunteer_engagement_to_cycle_cert: links the live term of any year', () => {
  const FN = body('_trg_auto_link_volunteer_engagement_to_cycle_cert');
  const m = FN.match(/SELECT id INTO v_cert_id\s+FROM public\.certificates\s+([\s\S]*?);\s*IF v_cert_id IS NOT NULL THEN\s*NEW\.agreement_certificate_id := v_cert_id;/);
  assert.ok(m, 'the link must be fed by the v_cert_id lookup');
  assert.match(m[1], /status = 'issued'\s+AND revoked_at IS NULL/);
  assert.doesNotMatch(m[1], /cycle|YEAR/i);
});

test('#3300 /volunteer-agreement: "already signed" is decided without the calendar year', () => {
  const src = maskJsComments(readFileSync(resolve(ROOT, 'src/pages/volunteer-agreement.astro'), 'utf8'));
  const m = src.match(/const vaCerts = \(certs \|\| \[\]\)\.filter\(([^;]*)\);\s*const validCert = vaCerts\.find/);
  assert.ok(m, 'validCert must come from vaCerts');
  assert.doesNotMatch(m[1], YEAR_SCOPE);
  assert.match(m[1], /c\.type === 'volunteer_agreement'/);
});

test('#3300 /profile: the rejected-term copy is decided without the calendar year', () => {
  const src = maskJsComments(readFileSync(resolve(ROOT, 'src/pages/profile.astro'), 'utf8'));
  const m = src.match(/const rejected = ([^;]*);\s*if \(rejected\)/);
  assert.ok(m, 'the rejected banner must be fed by the rejected predicate');
  assert.doesNotMatch(m[1], YEAR_SCOPE);
  assert.match(m[1], /c\.status === 'rejected'/);
});
