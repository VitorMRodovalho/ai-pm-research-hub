/**
 * Jornadas, fatia E1: um leitor de "concluída".
 *
 * Seis leitores mediam "concluída" cada um do seu jeito (por linha da candidatura sem olhar o papel; 'skipped'
 * contando ou não; linha ausente bloqueando ou não). Medido em 09/12: a barra do /admin/selection discordava da
 * régua do /workspace em 21 de 87 candidaturas, e o painel contava 61 membros concluídos onde a régua contava 66.
 *
 * O guard afirma:
 *   E0. a migration existe e é uma só;
 *   E1. _onboarding_member_steps é a régua: obrigatória, do papel da jornada, linha ausente = pendente, com a
 *       exceção do termo de quem não tem vínculo que o exija e nunca teve a linha; só lê; fechada a authenticated;
 *   E2. os cinco leitores derivam total, feitas e concluída dela, e nenhum volta a contar por conta própria;
 *       get_onboarding_status fica como está até o GP decidir o portão dela (V3 hoje; ADR-0011 barra recapturá-la);
 *   E3. a migration não escreve dado;
 *   E4. nenhuma captura vigente volta à forma antiga de "tudo feito" por linhas da candidatura;
 *   E5. emulação do #785 sobre a migration.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIG_DIR = resolve(ROOT, 'supabase/migrations');
const ALL = readdirSync(MIG_DIR).filter((f) => f.endsWith('.sql')).sort();
const migFiles = ALL.filter((f) => f.endsWith('_jornadas_e_um_leitor_de_concluida.sql'));
const RAW = migFiles.length === 1 ? readFileSync(join(MIG_DIR, migFiles[0]), 'utf8') : '';
const MIG = maskLineComments(RAW);
const cap = (n) => maskLineComments(latestFunctionCapture(ROOT, n).block);
const capFile = (n) => latestFunctionCapture(ROOT, n).file?.split('/').pop();
const H = 'public\\._onboarding_member_steps';
const LEITORES = ['get_my_onboarding', 'get_onboarding_dashboard', 'get_application_onboarding_pct',
  'update_pmi_onboarding_step', 'get_onboarding_blocked_cohort'];

test('E0. a migration existe e é uma só', () => {
  assert.equal(migFiles.length, 1, `uma migration *_jornadas_e_um_leitor_de_concluida.sql (achadas: ${migFiles.length})`);
});

test('E1. _onboarding_member_steps é a régua única e só lê', () => {
  assert.equal(capFile('_onboarding_member_steps'), migFiles[0]);
  const b = cap('_onboarding_member_steps');
  assert.match(b, /RETURNS TABLE\(step_key text, status text\)\s+LANGUAGE sql\s+STABLE\s+SECURITY DEFINER\s+SET search_path TO 'public', 'pg_temp'/);
  assert.match(b, /JOIN public\.onboarding_steps s\s+ON s\.is_required AND public\.onboarding_step_applies\(s\.applies_to_role, r\.journey_role\)/,
    'a etapa conta quando é obrigatória e se aplica ao papel da jornada');
  assert.match(b, /SELECT public\._onboarding_journey_role\(m\.id\) AS journey_role,/, 'o papel é o da jornada (#3152)');
  assert.match(b, /LEFT JOIN public\.onboarding_progress op ON op\.member_id = p_member_id AND op\.step_key = s\.id/,
    'linha ausente tem de aparecer (como pendente), não sumir');
  assert.match(b, /SELECT s\.id, COALESCE\(op\.status, 'pending'\)\s+FROM r/);
  assert.match(b, /WHERE NOT \(s\.id = 'volunteer_term' AND NOT r\.has_agreement AND op\.step_key IS NULL\);/,
    'a exceção do termo vale só para quem não tem vínculo que o exija E nunca teve a linha');
  assert.match(b, /WHERE e\.person_id = m\.person_id\s+AND e\.status = 'active'\s+AND ek\.requires_agreement = true\) AS has_agreement/);
  assert.doesNotMatch(b, /\b(INSERT|UPDATE|DELETE)\b/, 'a régua não escreve');
  assert.match(MIG, /^REVOKE ALL ON FUNCTION public\._onboarding_member_steps\(uuid\) FROM PUBLIC, anon, authenticated;$/m);
  assert.match(MIG, /^GRANT EXECUTE ON FUNCTION public\._onboarding_member_steps\(uuid\) TO service_role;$/m);
});

test('E2a. get_my_onboarding: total, feitas, concluída e a lista vêm da régua', () => {
  assert.equal(capFile('get_my_onboarding'), migFiles[0]);
  const b = cap('get_my_onboarding');
  const leitura = b.slice(b.indexOf('SELECT jsonb_build_object('));
  assert.ok(leitura.length > 100);
  assert.match(leitura, new RegExp(`'total_steps', \\(SELECT count\\(\\*\\) FROM ${H}\\(v_member_id\\)\\),`));
  assert.match(leitura, new RegExp(`'completed_steps', \\(SELECT count\\(\\*\\) FROM ${H}\\(v_member_id\\) h\\s+WHERE h\\.status IN \\('completed', 'skipped'\\)\\),`));
  assert.match(leitura, new RegExp(`'all_complete', \\(NOT EXISTS \\(SELECT 1 FROM ${H}\\(v_member_id\\) h\\s+WHERE h\\.status NOT IN \\('completed', 'skipped'\\)\\)\\),`));
  assert.match(leitura, new RegExp(`LEFT JOIN onboarding_progress op ON op\\.step_key = s\\.id AND op\\.member_id = v_member_id\\s+WHERE s\\.id IN \\(SELECT h\\.step_key FROM ${H}\\(v_member_id\\) h\\)\\s+ORDER BY s\\.step_order`));
  assert.doesNotMatch(leitura, /onboarding_step_applies/, 'a leitura voltou a recortar o papel por conta própria');
});

test('E2b. o painel mede cada membro pela régua', () => {
  assert.equal(capFile('get_onboarding_dashboard'), migFiles[0]);
  const b = cap('get_onboarding_dashboard');
  assert.match(b, new RegExp(`\\(SELECT count\\(\\*\\) FROM ${H}\\(m\\.id\\) h\\) AS total_steps,\\s+\\(SELECT count\\(\\*\\) FROM ${H}\\(m\\.id\\) h WHERE h\\.status IN \\('completed', 'skipped'\\)\\) AS completed_count,`));
  assert.match(b, /'fully_onboarded', \(SELECT count\(\*\) FROM pm WHERE pm\.completed_count = pm\.total_steps\),/);
  assert.match(b, /'not_started', \(SELECT count\(\*\) FROM pm WHERE pm\.total_steps > 0 AND pm\.completed_count = 0\)/);
  assert.match(b, /IF v_caller_id IS NULL OR NOT public\.can_by_member\(v_caller_id, 'manage_platform'::text\) THEN/, 'o portão continua');
  assert.doesNotMatch(b, /onboarding_step_applies|op\.status\s*(!=|<>)\s*'completed'|op\.status = 'completed'/, 'o painel voltou a contar por conta própria');
});

test('E2c. get_onboarding_status fica de fora da fatia, à espera da decisão sobre o portão', () => {
  // Recapturá-la exige levar o portão V3 (is_superadmin, designations) ao can(), pelo ADR-0011, e isso muda quem lê;
  // a alternativa é aposentá-la (1 chamada no MCP desde 02/09). As duas são decisão do GP, então ela não muda aqui.
  assert.doesNotMatch(MIG, /FUNCTION public\.get_onboarding_status\(/, 'a fatia recapturou get_onboarding_status sem a decisão');
  assert.notEqual(capFile('get_onboarding_status'), migFiles[0]);
});

test('E2d. a barra do /admin/selection é a régua do membro da candidatura', () => {
  assert.equal(capFile('get_application_onboarding_pct'), migFiles[0]);
  const b = cap('get_application_onboarding_pct');
  assert.match(b, /WHEN v\.member_id IS NULL THEN -1\s+WHEN count\(h\.step_key\) = 0 THEN 100\s+ELSE round\(100\.0 \* count\(\*\) FILTER \(WHERE h\.status IN \('completed', 'skipped'\)\) \/ count\(h\.step_key\)\)::int/);
  assert.match(b, new RegExp(`LEFT JOIN LATERAL ${H}\\(v\\.member_id\\) h ON true`));
  assert.match(b, /WHERE op\.application_id = p_application_id LIMIT 1\) AS member_id\) v/);
  assert.doesNotMatch(b, /FROM public\.onboarding_progress\s+WHERE application_id = p_application_id;/, 'a barra voltou a contar linhas da candidatura');
});

test('E2e. o portal do token responde all_done pela régua, depois da recusa da fatia B', () => {
  assert.equal(capFile('update_pmi_onboarding_step'), migFiles[0]);
  const b = cap('update_pmi_onboarding_step');
  assert.match(b, new RegExp(`INTO v_total, v_completed\\s+FROM ${H}\\(v_step\\.member_id\\) h;\\s+v_all_done := \\(v_completed = v_total\\);`));
  assert.ok(b.indexOf("closed_by = 'fact'") > 0 && b.indexOf("closed_by = 'fact'") < b.indexOf('UPDATE public.onboarding_progress'),
    'a recusa da fatia B continua antes da escrita');
  assert.doesNotMatch(b, /v_completed = v_total AND v_total > 0/);
});

test('E2f. a coorte bloqueada só conta etapas da régua', () => {
  assert.equal(capFile('get_onboarding_blocked_cohort'), migFiles[0]);
  const b = cap('get_onboarding_blocked_cohort');
  assert.match(b, new RegExp(`WHERE m\\.auth_id IS NULL\\s+AND op\\.step_key IN \\(SELECT h\\.step_key FROM ${H}\\(m\\.id\\) h\\)\\s+GROUP BY`));
  assert.match(b, /HAVING count\(\*\) FILTER \(WHERE op\.status NOT IN \('completed', 'skipped'\)\) > 0/);
});

test('E3. a migration não escreve dado', () => {
  assert.equal((MIG.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 1 + LEITORES.length);
  for (const n of LEITORES) assert.match(MIG, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${n}\\(`), `${n} ausente`);
  // Fora dos corpos de função, nada além de DDL de função, grants e o NOTIFY.
  const fora = MIG.replace(/AS (\$\w*\$)[\s\S]*?\1/g, '');
  assert.doesNotMatch(fora, /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b|\bDROP\b|ALTER\s+TABLE/i);
  assert.match(MIG, /NOTIFY pgrst, 'reload schema';\s*$/);
});

test('E4. nenhuma captura vigente volta ao "tudo feito" por linhas da candidatura', () => {
  const ANTIGA = /v_completed = v_total AND v_total > 0/;
  // Candidatas: toda função cujo corpo, em alguma captura da história, teve a forma antiga. A captura vigente decide.
  const nomes = new Set();
  const ultimoCreate = new Map();
  const ultimoDrop = new Map();
  ALL.forEach((f, i) => {
    const sql = maskLineComments(readFileSync(join(MIG_DIR, f), 'utf8'));
    for (const m of sql.matchAll(/DROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?(?:public\.)?(\w+)\s*\(/gi)) ultimoDrop.set(m[1], i);
    const heads = [...sql.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?(\w+)\s*\(/gi)];
    heads.forEach((m, k) => {
      ultimoCreate.set(m[1], i);
      const bloco = sql.slice(m.index, k + 1 < heads.length ? heads[k + 1].index : sql.length);
      const corpo = (bloco.match(/AS\s+(\$\w*\$)([\s\S]*?)\1/) || [])[2] || '';
      if (ANTIGA.test(corpo)) nomes.add(m[1]);
    });
  });
  // Controle: a forma antiga existe na história (é a que a fatia tirou), então o detector sabe dizer sim.
  assert.ok(['get_onboarding_status', 'update_pmi_onboarding_step'].every((n) => nomes.has(n)),
    `o detector não acha a forma antiga onde ela estava: ${[...nomes].join(', ')}`);
  // Exceção nomeada: update_onboarding_step não tem chamador (0 no pg_proc e 0 no repositório em 09/12) e é o alvo do
  // DROP da fatia A, que ainda não entrou. Quando o DROP entrar, ela sai sozinha pelo ramo de cima, e a exceção
  // passa a falhar abaixo, pedindo para ser retirada daqui.
  // get_onboarding_status espera a decisão do GP sobre o portão (E2c); quando for recapturada ou retirada, sai daqui.
  const PENDENTE_FATIA_A = new Set(['get_onboarding_status', 'update_onboarding_step']);
  const vivos = [];
  const excecoesUsadas = [];
  for (const n of [...nomes].sort()) {
    if ((ultimoDrop.get(n) ?? -1) > ultimoCreate.get(n)) continue; // removida depois da última captura
    if (!ANTIGA.test(cap(n))) continue;
    if (PENDENTE_FATIA_A.has(n)) { excecoesUsadas.push(n); continue; }
    vivos.push(n);
  }
  assert.deepEqual(excecoesUsadas, [...PENDENTE_FATIA_A], 'uma exceção nomeada não vale mais: retire-a da lista');
  assert.deepEqual(vivos, [], 'função vigente voltou a medir "tudo feito" por conta própria');
});

test('E5. emulação do #785: nenhuma SECDEF da migration seria acusada', () => {
  const fns = [...RAW.matchAll(/CREATE (?:OR REPLACE )?FUNCTION public\.(\w+)\(([^)]*)\)[\s\S]*?AS \$(\w*)\$([\s\S]*?)\$\3\$/g)];
  assert.equal(fns.length, 1 + LEITORES.length, `esperava ${1 + LEITORES.length} funções, achei ${fns.length}`);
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
