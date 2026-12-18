// tests/contracts/2023-via-do-pmigo-no-drive.test.mjs
// Picked up from disk by scripts/run-suite.mjs; nothing to register.
/**
 * #2023 (slice 2) — the PMI-GO's copy of each signed Volunteer Term, in a restricted Drive folder.
 *
 * The privacy policy promises three things about this copy (S4 signedTerm, S6 row13), and the GP decided four
 * more on 18/12/2026. Each assertion below binds one of them to the block that decides it:
 *
 *  - only the chapter's account (owner) and the Volunteering Directorate (reader) may see the folder, and the check
 *    of that is a pure function the guard runs (evaluateAcl);
 *  - the folder is shared as READER and without Google's notice e-mail;
 *  - deposits and deletions only run with the switch on, and the switch is born off;
 *  - what is deposited: current, counter-signed, with a PDF, holder not anonymized, not deposited yet;
 *  - a file is deleted only when the holder is anonymized (the policy's 5 years, or an Art. 18 request), and only
 *    inside the configured folder;
 *  - a configured folder is never replaced by a call;
 *  - an ACL finding alerts management at most once a day;
 *  - nothing here is executable by anon or authenticated.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { latestFunctionCapture, maskJsComments, maskLineComments } from '../helpers/guard-pin-staleness.mjs';
import { evaluateAcl } from '../../supabase/functions/_shared/term-custody-acl.ts';

const ROOT = process.cwd();
const EF = maskJsComments(readFileSync(join(ROOT, 'supabase/functions/term-institutional-copy/index.ts'), 'utf8'));
const MIGRATION_FILE = readdirSync(join(ROOT, 'supabase/migrations')).filter((f) => f.endsWith('_2023d_via_do_pmigo_no_drive.sql')).sort().pop();
const MIGRATION = MIGRATION_FILE ? maskLineComments(readFileSync(join(ROOT, 'supabase/migrations', MIGRATION_FILE), 'utf8')) : '';
const body = (name) => {
  const cap = latestFunctionCapture(ROOT, name);
  assert.ok(cap, `${name} was not captured by any migration`);
  return maskLineComments(cap.body);
};
const fnBlock = (src, signature) => {
  const i = src.indexOf(signature);
  assert.ok(i >= 0, `${signature} not found in the edge function`);
  const next = src.indexOf('\nasync function ', i + signature.length);
  return src.slice(i, next < 0 ? undefined : next);
};

const CFG = { owner_email: 'nucleoia@pmigo.org.br', reader_email: 'diretoriavoluntariado@pmigo.org.br' };
const OWNER = { type: 'user', role: 'owner', emailAddress: 'nucleoia@pmigo.org.br' };
const READER = { type: 'user', role: 'reader', emailAddress: 'diretoriavoluntariado@pmigo.org.br' };

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;

test('#2023 M1 the ACL check: owner + directorate reader is clean, everything else is a finding', () => {
  assert.deepEqual(evaluateAcl([OWNER, READER], CFG), [], 'the expected folder must be clean (positive control)');
  assert.deepEqual(evaluateAcl([OWNER, READER, { type: 'anyone', role: 'reader' }], CFG).map((f) => f.kind), ['acesso_nao_nominal'],
    'a link open to anyone must be a finding');
  assert.deepEqual(evaluateAcl([OWNER, READER, { type: 'domain', role: 'reader', domain: 'pmigo.org.br' }], CFG).map((f) => f.kind), ['acesso_nao_nominal'],
    'a whole-domain share must be a finding');
  assert.deepEqual(evaluateAcl([OWNER, READER, { type: 'user', role: 'writer', emailAddress: 'x@example.org' }], CFG).map((f) => f.kind), ['pessoa_fora_da_lista'],
    'a person outside the list must be a finding');
  assert.deepEqual(evaluateAcl([OWNER, { ...READER, role: 'writer' }], CFG).map((f) => f.kind), ['diretoria_com_papel_errado', 'diretoria_sem_acesso'],
    'the directorate as writer is not the decided reader');
  assert.deepEqual(evaluateAcl([OWNER], CFG).map((f) => f.kind), ['diretoria_sem_acesso'], 'the directorate missing is a finding');
  assert.deepEqual(evaluateAcl([OWNER, READER, { type: 'anyone', role: 'reader', deleted: true }], CFG), [],
    'a deleted entry is not access');
});

test('#2023 M2 setup shares as READER without the notice e-mail, and refuses a second folder', () => {
  const setup = fnBlock(EF, 'async function setup(');
  assert.match(setup, /if \(cfg\.folder_id\) return json\(\{ ok: false, reason: "pasta_ja_configurada"/,
    'setup must refuse when a folder is already configured');
  assert.match(setup, /grantUrl\.searchParams\.set\("sendNotificationEmail", "false"\)/,
    'the share must not send Google\'s notice e-mail');
  assert.match(setup, /JSON\.stringify\(\{ role: "reader", type: "user", emailAddress: cfg\.reader_email \}\)/,
    'the directorate must be shared as reader, by name');
  assert.match(setup, /if \(!confirm\) \{\s*return json\(\{ ok: true, dry_run: true/,
    'without confirm, setup only reports');
  const setFolder = body('_term_custody_set_folder');
  assert.match(setFolder, /IF v_current IS NOT NULL AND v_current <> '' THEN\s*RAISE EXCEPTION/,
    'the database must refuse to replace a configured folder');
});

test('#2023 M3 deposits and deletions run only with the switch on, and the switch is born off', () => {
  assert.match(EF, /case "delete": \{\s*if \(!cfg\.enabled\) return json\(\{ ok: false, reason: "desligado" \}, 409\);/,
    'the edge function must refuse deposit/delete with the switch off');
  assert.match(MIGRATION, /VALUES \('term_institutional_copy', jsonb_build_object\(\s*'enabled', false,\s*'folder_id', NULL,/,
    'the configuration must be born off and without a folder');
  const dispatch = body('_term_custody_dispatch');
  assert.match(dispatch, /IF COALESCE\(\(v_cfg->>'enabled'\)::boolean, false\) IS NOT TRUE OR COALESCE\(v_cfg->>'folder_id', ''\) = '' THEN\s*RETURN/,
    'the dispatcher must do nothing with the switch off or without a folder');
});

test('#2023 M4 what is deposited: current, counter-signed, with a PDF, holder not anonymized, not deposited', () => {
  const pending = body('_term_custody_pending');
  const where = pending.slice(pending.indexOf('WHERE'), pending.indexOf('ORDER BY'));
  for (const cond of [
    /c\.type = 'volunteer_agreement'/,
    /c\.status = 'issued'/,
    /c\.counter_signed_at IS NOT NULL/,
    /c\.pdf_url IS NOT NULL/,
    /m\.anonymized_at IS NULL/,
    /NOT public\._term_custody_deposited\(c\.id\)/,
  ]) assert.match(where, cond, `the pending list lost ${cond}`);
  const deposit = fnBlock(EF, 'async function deposit(');
  assert.match(deposit, /if \(!cert\.counter_signed_at\) return json\(\{ ok: false, reason: "sem_contra_assinatura" \}/,
    'the edge function must refuse a term without both signatures');
  assert.match(deposit, /if \(already === true\) return json\(\{ ok: true, reason: "ja_depositado" \}\);[\s\S]*storage\.from\("certificates"\)\.download/,
    'the already-deposited check must come before the download');
  assert.match(deposit, /p_channel: "drive",\s*p_recipient_kind: "institutional",\s*p_recipient_member_id: null,\s*p_recipient_ref: cfg\.folder_id,\s*p_recipient_secret: null,/,
    'the deposit is recorded as an institutional drive delivery, with no personal address');
});

test('#2023 M5 deletion: only with the holder anonymized, and only inside the configured folder', () => {
  const target = body('_term_custody_delete_target');
  assert.match(target, /IF v_anonymized IS NULL THEN\s*RETURN jsonb_build_object\('reason', 'titular_nao_anonimizado'\);/,
    'a holder not anonymized must not yield a file to delete');
  assert.ok(target.indexOf("'titular_nao_anonimizado'") < target.indexOf("jsonb_build_object('drive_file_id'"),
    'the anonymization check must come before the file id is returned');
  const due = body('_term_custody_due_for_deletion');
  assert.match(due.slice(due.indexOf('WHERE')), /m\.anonymized_at IS NOT NULL\s+AND public\._term_custody_deposited\(c\.id\)/,
    'only deposited copies of anonymized holders are due');
  const remove = fnBlock(EF, 'async function remove(');
  const guardAt = remove.search(/if \(!parents\.includes\(cfg\.folder_id\)\) return json\(\{ ok: false, reason: "arquivo_fora_da_pasta" \}, 409\);/);
  const deleteAt = remove.indexOf('method: "DELETE"');
  assert.ok(guardAt >= 0, 'the edge function must refuse a file outside the configured folder');
  assert.ok(deleteAt > guardAt, 'the folder check must come before the DELETE');
});

test('#2023 M6 an ACL finding alerts management at most once a day', () => {
  const acl = body('_term_custody_acl_result');
  assert.match(acl, /IF v_n > 0 AND NOT EXISTS \(\s*SELECT 1 FROM public\.admin_audit_log a\s*WHERE a\.action = 'certificate\.custody_acl_alerted' AND a\.created_at > now\(\) - interval '20 hours'\) THEN/,
    'the alert must need a finding and no alert in the last 20 hours');
  assert.match(acl, /public\.can_by_member\(m\.id, 'manage_platform'\)[\s\S]*PERFORM public\.create_notification\(/,
    'the alert goes to management');
});

// pg_net's signature: net.http_post(url, body, params, headers, timeout_milliseconds).
// 2023d passed timeout_millis: Postgres refused every call, so every cron run that
// reached it failed before sending anything. Each named argument must exist.
const HTTP_POST_ARGS = new Set(['url', 'body', 'params', 'headers', 'timeout_milliseconds']);
test('#2023 M9 every net.http_post in the dispatchers uses only argument names pg_net has', () => {
  for (const [fn, expected] of [['_term_custody_dispatch', 2], ['_term_custody_acl_dispatch', 1]]) {
    const calls = body(fn).split('net.http_post(').slice(1).map((c) => c.slice(0, c.indexOf(');')));
    assert.equal(calls.length, expected, `${fn} must make ${expected} net.http_post call(s)`);
    for (const call of calls) {
      const names = [...call.matchAll(/(\w+)\s*:=/g)].map((m) => m[1]);
      assert.ok(names.includes('timeout_milliseconds'), `${fn} must set timeout_milliseconds`);
      for (const n of names) assert.ok(HTTP_POST_ARGS.has(n), `${fn} passes ${n} := to net.http_post, which pg_net does not have`);
    }
  }
});

// CodeQL js/stack-trace-exposure (#1966 baseline): the catch-all logs the exception and answers a fixed reason.
test('#2023 M10 the catch-all never puts the exception in the response', () => {
  const i = EF.indexOf('} catch (e) {');
  assert.ok(i >= 0, 'the handler has a catch-all');
  const bloco = EF.slice(i, EF.indexOf('\n', EF.indexOf('return json(', i)));
  assert.match(bloco, /return json\(\{ ok: false, reason: "erro" \}, 500\);/, 'the catch-all must answer a fixed reason');
  assert.ok(!/return json\([^;]*\be\b/.test(bloco), 'the exception must not reach the response');
});

test('#2023 M7 nothing here is executable by anon or authenticated (file)', () => {
  const fns = [
    '_term_custody_set_folder(text)', '_term_custody_deposited(uuid)', '_term_custody_pending(integer)',
    '_term_custody_due_for_deletion(integer)', '_term_custody_delete_target(uuid)',
    '_term_custody_record_deleted(uuid, text, text)', '_term_custody_acl_result(text, integer, jsonb)',
    '_term_custody_dispatch()', '_term_custody_acl_dispatch()',
  ];
  for (const f of fns) {
    const esc = f.replace(/[()]/g, (c) => `\\${c}`);
    assert.match(MIGRATION, new RegExp(`^REVOKE ALL ON FUNCTION public\\.${esc} FROM PUBLIC, anon, authenticated;`, 'm'),
      `${f} must be revoked from anon and authenticated`);
  }
});

const ANON_KEY = process.env.SUPABASE_ANON_KEY || process.env.PUBLIC_SUPABASE_ANON_KEY;
test('#2023 M8 nothing here is executable by anon (live, as the anon role)', { skip: !(SUPABASE_URL && ANON_KEY) && 'needs SUPABASE_URL + SUPABASE_ANON_KEY' }, async () => {
  const anon = createClient(SUPABASE_URL, ANON_KEY, { auth: { persistSession: false } });
  for (const [fn, args] of [
    ['_term_custody_pending', { p_limit: 1 }],
    ['_term_custody_dispatch', {}],
    ['_term_custody_set_folder', { p_folder_id: 'guard-probe' }],
  ]) {
    const r = await anon.rpc(fn, args);
    assert.ok(r.error, `anon could call ${fn}`);
    assert.match(String(r.error.code ?? '') + ' ' + r.error.message, /42501|permission denied|Could not find/i,
      `${fn} failed for anon, but not by permission: ${r.error.message}`);
  }
});
