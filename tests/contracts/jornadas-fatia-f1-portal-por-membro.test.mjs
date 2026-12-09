/**
 * Jornadas, fatia F1: o portal por token trabalha pelo membro da jornada, não pela candidatura.
 *
 *   P0. a migration existe e é uma só;
 *   P1. _application_journey_member: linhas da candidatura primeiro; sem elas, o resolvedor do portal, só para
 *       candidatura aprovada; SECURITY DEFINER, STABLE, fechado a PUBLIC/anon/authenticated;
 *   P2. os três leitores chamam o resolvedor, e nenhum deles volta a buscar a jornada por application_id:
 *       a barra, a lista do portal e a marcação do portal;
 *   P3. a marcação continua recusando etapa que fecha por fato (fatia B) e status fora da lista, antes de achar a
 *       etapa, e marca a linha pelo id que achou;
 *   P4. a migration não escreve dado e só concede o resolvedor ao service_role;
 *   P5. emulação do #785.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIG_DIR = resolve(ROOT, 'supabase/migrations');
const ALL = readdirSync(MIG_DIR).filter((f) => f.endsWith('.sql')).sort();
const migFiles = ALL.filter((f) => f.endsWith('_jornadas_f1_portal_por_membro.sql'));
const RAW = migFiles.length === 1 ? readFileSync(join(MIG_DIR, migFiles[0]), 'utf8') : '';
const MIG = maskLineComments(RAW);
const cap = (n) => maskLineComments(latestFunctionCapture(ROOT, n).block);
const H = 'public._application_journey_member';

test('P0. a migration existe e é uma só', () => {
  assert.equal(migFiles.length, 1, `uma migration *_jornadas_f1_portal_por_membro.sql (achadas: ${migFiles.length})`);
});

test('P1. o resolvedor: linhas da candidatura, depois o do portal só para aprovada', () => {
  const h = cap('_application_journey_member');
  assert.match(h, /RETURNS uuid\s+LANGUAGE sql\s+STABLE\s+SECURITY DEFINER\s+SET search_path TO 'public', 'pg_temp'/);
  assert.match(h, /SELECT COALESCE\(\s+\(SELECT op\.member_id FROM public\.onboarding_progress op\s+WHERE op\.application_id = p_application_id LIMIT 1\),\s+\(SELECT public\._portal_member_for_application\(sa\.id\) FROM public\.selection_applications sa\s+WHERE sa\.id = p_application_id AND sa\.status = 'approved'\)\s+\);/,
    'a ordem e o filtro de aprovada');
  assert.match(MIG, /^REVOKE ALL ON FUNCTION public\._application_journey_member\(uuid\) FROM PUBLIC, anon, authenticated;$/m);
  assert.match(MIG, /^GRANT EXECUTE ON FUNCTION public\._application_journey_member\(uuid\) TO service_role;$/m);
});

test('P2. a barra, a lista e a marcação do portal chamam o resolvedor', () => {
  const pct = cap('get_application_onboarding_pct');
  assert.match(pct, /FROM \(SELECT public\._application_journey_member\(p_application_id\) AS member_id\) v\s+LEFT JOIN LATERAL public\._onboarding_member_steps\(v\.member_id\) h ON true/);
  assert.doesNotMatch(pct, /onboarding_progress/, 'a barra voltou a ler as linhas por conta própria');

  const c = cap('consume_onboarding_token');
  assert.match(c, /v_journey_member := public\._application_journey_member\(v_app\.id\);[\s\S]*?INTO v_progress\s+FROM onboarding_progress op\s+WHERE op\.member_id = v_journey_member;/,
    'a lista do portal é a do membro da jornada');
  assert.doesNotMatch(c, /op\.application_id/, 'a lista voltou a buscar por candidatura');

  const u = cap('update_pmi_onboarding_step');
  assert.match(u, /v_journey_member := public\._application_journey_member\(v_application_id\);\s+SELECT \* INTO v_step\s+FROM public\.onboarding_progress\s+WHERE member_id = v_journey_member AND step_key = p_step_key;\s+IF v_step IS NULL THEN\s+RAISE EXCEPTION 'Onboarding step not found for application';/,
    'a marcação acha a etapa do membro da jornada');
  assert.doesNotMatch(u, /WHERE application_id = v_application_id/, 'a marcação voltou a buscar por candidatura');
  assert.ok(RAW.includes(`${H}(`));
});

test('P3. a marcação recusa antes de achar, e marca a linha que achou', () => {
  const u = cap('update_pmi_onboarding_step');
  const iFato = u.indexOf("s.closed_by = 'fact'");
  const iStatus = u.indexOf("IF p_status NOT IN ('completed', 'skipped', 'in_progress') THEN");
  const iAcha = u.indexOf('v_journey_member := public._application_journey_member(v_application_id);');
  assert.ok(iFato > 0 && iStatus > 0 && iAcha > iFato && iAcha > iStatus, 'as recusas vêm antes de achar a etapa');
  assert.match(u, /UPDATE public\.onboarding_progress\s+SET status = p_status,[\s\S]*?WHERE id = v_step\.id;/, 'marca pela linha achada');
  assert.match(u, /'profile_completion' = ANY\(scopes\)/, 'o escopo do token continua exigido');
});

test('P4. a migration não escreve dado e só concede o resolvedor', () => {
  assert.equal((MIG.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 4);
  const fora = MIG.replace(/AS (\$\w*\$)[\s\S]*?\1/g, '');
  assert.doesNotMatch(fora, /\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP)\b|ALTER\s+TABLE/i);
  assert.equal((fora.match(/\bGRANT\b/g) || []).length, 1, 'nenhum outro GRANT');
  assert.equal((fora.match(/\bREVOKE\b/g) || []).length, 1, 'nenhum outro REVOKE');
  assert.match(MIG, /NOTIFY pgrst, 'reload schema';\s*$/);
});

test('P5. emulação do #785: nenhuma SECDEF da migration seria acusada', () => {
  const fns = [...RAW.matchAll(/CREATE (?:OR REPLACE )?FUNCTION public\.(\w+)\(([^)]*)\)[\s\S]*?AS \$(\w*)\$([\s\S]*?)\$\3\$/g)];
  assert.equal(fns.length, 4, `esperava 4 funções, achei ${fns.length}`);
  for (const [hdr, name, , , body] of fns) {
    const secdef = /SECURITY DEFINER/.test(hdr);
    const reads = /(board_items|project_boards|board_members|board_lifecycle_events|board_item_|board_drive_links|meeting_action_items)/.test(body)
      || /\bevents\b/.test(body) || /\binitiatives\b/.test(body);
    const writer = /(INSERT |UPDATE |DELETE )/.test(body.toUpperCase());
    const revokedAuth = new RegExp(`REVOKE[^;]*FUNCTION public\\.${name}\\([^;]*FROM[^;]*authenticated`).test(RAW);
    const gated = /rls_can_see_(initiative|board|item)|confidential/.test(body);
    if (secdef && reads && !writer && !revokedAuth) assert.ok(gated, `${name} seria acusada pelo #785`);
  }
});
