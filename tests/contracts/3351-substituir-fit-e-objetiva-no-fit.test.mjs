/**
 * #3351: GP decisions of 15/12/2026 for the line pilot.
 *   (1) A submitted fit score can be SUPERSEDED by management, never edited. The old score goes, whole, into an
 *       append-only history; the live row returns to draft; the evaluator submits again. submit_evaluation keeps
 *       its re-submission lock (guarded elsewhere).
 *   (2) On the pilot fit form, the evaluator sees the scores and comments of every SUBMITTED objective evaluation,
 *       including the other evaluator's (option C). Drafts never leave; the general track gets no block.
 *   (3) The LGPD erasure (_erase_application_pii) reaches the new history.
 * Invariant CURRENT: reads the newest capture (latestFunctionCapture, #1932).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const PAGE = readFileSync(resolve(ROOT, 'src/pages/minhas-avaliacoes.astro'), 'utf8');
const MIG_DIR = resolve(ROOT, 'supabase/migrations');
const TABLE_FILE = readdirSync(MIG_DIR).filter((f) => f.endsWith('.sql')).sort()
  .filter((f) => readFileSync(resolve(MIG_DIR, f), 'utf8')
    .includes('CREATE TABLE IF NOT EXISTS public.selection_evaluation_supersessions')).pop();
const TABLE_SQL = TABLE_FILE ? readFileSync(resolve(MIG_DIR, TABLE_FILE), 'utf8') : '';

test('#3351: the history table exists, is closed to clients and is append-only', () => {
  assert.ok(TABLE_FILE, 'no migration creates selection_evaluation_supersessions');
  assert.match(TABLE_SQL, /ALTER TABLE public\.selection_evaluation_supersessions ENABLE ROW LEVEL SECURITY;/);
  assert.match(TABLE_SQL, /REVOKE ALL ON public\.selection_evaluation_supersessions FROM PUBLIC, anon, authenticated;/);
  assert.match(TABLE_SQL,
    /CREATE OR REPLACE TRIGGER trg_supersession_append_only\s+BEFORE UPDATE OR DELETE ON public\.selection_evaluation_supersessions/);
  const { file, body } = latestFunctionCapture(ROOT, '_trg_supersession_append_only');
  const b = maskLineComments(body);
  // The only DELETE let through is the cascade from the application (trigger depth > 1).
  assert.match(b, /IF TG_OP = 'DELETE' AND pg_trigger_depth\(\) > 1 THEN\s+RETURN OLD;\s+END IF;/,
    `${file}: a direct DELETE must not pass`);
  // The only UPDATE let through is the exact LGPD scrub, every other column unchanged.
  assert.match(b,
    /IF TG_OP = 'UPDATE'\s+AND NEW\.snapshot = \(OLD\.snapshot - 'notes' - 'criterion_notes'\)\s+AND NEW\.supersede_reason = '\[removido pela LGPD\]'[\s\S]*?AND NEW\.superseded_by = OLD\.superseded_by AND NEW\.superseded_at = OLD\.superseded_at[\s\S]*?THEN\s+RETURN NEW;\s+END IF;\s+RAISE EXCEPTION/,
    `${file}: an UPDATE other than the LGPD scrub must raise`);
});

test('#3351: supersede_fit_evaluation is management-only, pilot-only, open applications only, with a reason', () => {
  const { file, body } = latestFunctionCapture(ROOT, 'supersede_fit_evaluation');
  const b = maskLineComments(body);
  assert.match(b,
    /IF v_caller_id IS NULL OR NOT public\.can_by_member\(v_caller_id, 'manage_platform'\) THEN\s+RETURN jsonb_build_object\('ok', false, 'reason', 'not_authorized'\);/,
    `${file}: gate is manage_platform`);
  assert.match(b, /IF length\(btrim\(COALESCE\(p_reason, ''\)\)\) < 10 THEN\s+RETURN jsonb_build_object\('ok', false, 'reason', 'reason_required'\);/);
  assert.match(b, /IF public\._na_avaliacao_geral\(p_application_id\) THEN\s+RETURN jsonb_build_object\('ok', false, 'reason', 'not_pilot'\);/);
  assert.match(b,
    /IF v_app\.status IN \('approved', 'rejected', 'converted', 'withdrawn', 'cancelled', 'waitlist'\) THEN\s+RETURN jsonb_build_object\('ok', false, 'reason', 'application_closed'/);
});

test('#3351: superseding snapshots the WHOLE row before reopening it, and only the fit, only submitted', () => {
  const { file, body } = latestFunctionCapture(ROOT, 'supersede_fit_evaluation');
  const b = maskLineComments(body);
  assert.match(b,
    /WHERE application_id = p_application_id AND evaluation_type = 'fit' AND submitted_at IS NOT NULL\s+FOR UPDATE\s+LOOP\s+INSERT INTO public\.selection_evaluation_supersessions \([\s\S]*?to_jsonb\(v_eval\),[\s\S]*?UPDATE public\.selection_evaluations SET submitted_at = NULL WHERE id = v_eval\.id;/,
    `${file}: history first (whole row), then the reopen of that same row`);
  assert.match(b, /INSERT INTO public\.admin_audit_log \(actor_id, action, target_type, target_id, changes, metadata\)\s+VALUES \(v_caller_id, 'selection\.fit_superseded'/);
  assert.match(TABLE_SQL, /GRANT EXECUTE ON FUNCTION public\.supersede_fit_evaluation\(uuid, text\) TO authenticated, service_role;/);
  assert.match(TABLE_SQL, /REVOKE ALL ON FUNCTION public\.supersede_fit_evaluation\(uuid, text\) FROM PUBLIC, anon;/);
});

test('#3351: the LGPD erasure scrubs the history free text by application', () => {
  const { file, body } = latestFunctionCapture(ROOT, '_erase_application_pii');
  assert.match(maskLineComments(body),
    /UPDATE public\.selection_evaluation_supersessions\s+SET snapshot = snapshot - 'notes' - 'criterion_notes', supersede_reason = '\[removido pela LGPD\]'\s+WHERE application_id = p_application_id;/,
    `${file}: erasure must reach the superseded copy`);
});

test('#3351: the fit form carries the SUBMITTED objective evaluations, on the pilot only', () => {
  const { file, body } = latestFunctionCapture(ROOT, 'get_evaluation_form');
  const b = maskLineComments(body);
  assert.match(b,
    /IF p_evaluation_type = 'fit' AND NOT public\._na_avaliacao_geral\(p_application_id\) THEN\s+SELECT jsonb_build_object\([\s\S]*?INTO v_objetiva_no_fit\s+FROM public\.selection_evaluations e\s+WHERE e\.application_id = p_application_id\s+AND e\.evaluation_type = 'objective'\s+AND e\.submitted_at IS NOT NULL;\s+END IF;/,
    `${file}: only fit, only pilot, only submitted objective rows`);
  assert.match(b, /'objective_evaluations', v_objetiva_no_fit\s+\);/);
});

test('#3351: the page shows the objective block only on the fit, and escapes every free text', () => {
  assert.match(PAGE, /\$\{part === 'fit' && data\?\.objective_evaluations \? fitObjectiveSection\(data\.objective_evaluations\) : ''\}/);
  assert.match(PAGE, /\$\{nt \? `<p class="mt-1 text-xs text-\[var\(--text-secondary\)\] whitespace-pre-wrap">\$\{esc\(nt\)\}<\/p>` : ''\}/);
  assert.match(PAGE, /<p class="text-sm text-\[var\(--text-primary\)\] whitespace-pre-wrap">\$\{esc\(general\)\}<\/p>/);
});

test('#3351: the history declares every Data API role and a domain for evaluation_type (#2854, #1822)', () => {
  const all = readdirSync(MIG_DIR).filter((f) => f.endsWith('.sql')).sort()
    .map((f) => readFileSync(resolve(MIG_DIR, f), 'utf8')).join('\n');
  assert.match(all, /GRANT SELECT, INSERT, UPDATE, DELETE ON public\.selection_evaluation_supersessions TO service_role;/);
  assert.match(all, /ADD CONSTRAINT selection_evaluation_supersessions_type_check\s+CHECK \(evaluation_type = ANY \(ARRAY\['objective'::text, 'interview'::text, 'leader_extra'::text, 'video'::text, 'fit'::text\]\)\);/);
  assert.match(all, /ALTER TABLE public\.selection_evaluation_supersessions RENAME COLUMN reason TO supersede_reason;/);
});

test('#3351: the texts exist in the three languages', () => {
  for (const f of ['pt-BR', 'en-US', 'es-LATAM']) {
    const s = readFileSync(resolve(ROOT, `src/i18n/${f}.ts`), 'utf8');
    for (const k of ['heading', 'hint', 'you', 'other', 'subtotal', 'general', 'none']) {
      assert.ok(s.includes(`'myEvals.fitObjective.${k}':`), `${f}: missing myEvals.fitObjective.${k}`);
    }
  }
});
