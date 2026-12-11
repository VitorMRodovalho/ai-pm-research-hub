/**
 * Jornadas, fatia E2: o fim do segundo seed, a aposentadoria de get_onboarding_status e a barra da renovação.
 *
 * O guard afirma:
 *   F0. a migration existe e é uma só;
 *   F1. approve_selection_application perdeu SÓ o INSERT que semeava pelo JSONB do ciclo: tirando a nota da E2 e o
 *       seed da captura 3168, os corpos são idênticos (o portão de filiação incluso), e a captura vigente não semeia
 *       pelo JSONB;
 *   F2. a barra do /admin/selection acha o membro da candidatura aprovada sem linha própria pelo resolvedor do portal;
 *   F3. get_onboarding_status saiu do banco, do MCP, do manifesto, da matriz e dos tipos, e nada volta a criá-la;
 *   F4. a migration não escreve dado;
 *   F5. emulação do #785.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIG_DIR = resolve(ROOT, 'supabase/migrations');
const ALL = readdirSync(MIG_DIR).filter((f) => f.endsWith('.sql')).sort();
const migFiles = ALL.filter((f) => f.endsWith('_jornadas_e2_seed_status_renovacao.sql'));
const RAW = migFiles.length === 1 ? readFileSync(join(MIG_DIR, migFiles[0]), 'utf8') : '';
const MIG = maskLineComments(RAW);
const cap = (n) => maskLineComments(latestFunctionCapture(ROOT, n).block);

// Corpo (entre as tags de dólar) do bloco de uma função num arquivo específico.
function corpoNoArquivo(sql, nome) {
  const ini = sql.search(new RegExp(`CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${nome}\\(`));
  assert.ok(ini >= 0, `${nome} não está no arquivo`);
  const m = sql.slice(ini).match(/AS\s+(\$\w*\$)([\s\S]*?)\1/);
  assert.ok(m, `${nome}: corpo não encontrado`);
  return m[2];
}

const SEED = `  INSERT INTO public.onboarding_progress (application_id, member_id, step_key, status, sla_deadline)
  SELECT p_application_id, v_member_id, (step->>'key'), 'pending',
         now() + ((step->>'sla_days')::int || ' days')::interval
  FROM public.selection_cycles sc, jsonb_array_elements(sc.onboarding_steps) AS step
  WHERE sc.id = v_app.cycle_id
    AND NOT EXISTS (
      SELECT 1 FROM public.onboarding_progress
      WHERE member_id = v_member_id AND step_key = (step->>'key')
    );

`;
const NOTA_INI = '  -- Jornadas fatia E2: saiu daqui o segundo seed';

test('F0. a migration existe e é uma só', () => {
  assert.equal(migFiles.length, 1, `uma migration *_jornadas_e2_seed_status_renovacao.sql (achadas: ${migFiles.length})`);
});

test('F1. a aprovação perdeu só o seed por JSONB; o resto, portão de filiação incluso, é o da 3168', () => {
  const f3168 = ALL.filter((f) => /^\d{14}_3168_aviso_de_filiacao_na_aprovacao\.sql$/.test(f));
  assert.equal(f3168.length, 1);
  const antes = corpoNoArquivo(readFileSync(join(MIG_DIR, f3168[0]), 'utf8'), 'approve_selection_application');
  const depois = corpoNoArquivo(RAW, 'approve_selection_application');
  assert.equal(antes.split(SEED).length - 1, 1, 'o seed não está na 3168 como esperado: o recorte do guard errou o alvo');
  const ini = depois.indexOf(NOTA_INI);
  assert.ok(ini > 0, 'a nota da E2 sumiu do corpo');
  const fim = depois.indexOf('\n\n', ini) + 2;
  assert.equal(depois.slice(0, ini) + depois.slice(fim), antes.replace(SEED, ''),
    'a E2 mudou mais do que o seed: o resto do corpo tem de ser a captura 3168 byte a byte');
  assert.match(depois, /v_affiliation_gate := public\.affiliation_gate_first_term\(v_member_id\);/, 'o portão de filiação continua');
  assert.match(depois, /INSERT INTO public\.onboarding_progress \(application_id, member_id, step_key, status, metadata\)\s+SELECT p_application_id, v_member_id, s\.id, 'pending', '\{\}'::jsonb\s+FROM public\.onboarding_steps s/,
    'o seed do catálogo continua');
  // A captura vigente (esta ou uma posterior) não volta a semear pelo JSONB do ciclo.
  const vig = cap('approve_selection_application');
  assert.doesNotMatch(vig, /jsonb_array_elements\([^)]*onboarding_steps\)/, 'o seed pelo JSONB do ciclo voltou');
  assert.doesNotMatch(vig, /FROM public\.selection_cycles sc,/);
});

test('F2. a barra acha o membro da candidatura aprovada sem linha própria', () => {
  // Desde a F1 a regra mora em _application_journey_member, que a barra e o portal chamam.
  const b = cap('get_application_onboarding_pct');
  assert.match(b, /FROM \(SELECT public\._application_journey_member\(p_application_id\) AS member_id\) v/);
  const h = cap('_application_journey_member');
  assert.match(h, /SELECT COALESCE\(\s+\(SELECT op\.member_id FROM public\.onboarding_progress op\s+WHERE op\.application_id = p_application_id LIMIT 1\),\s+\(SELECT public\._portal_member_for_application\(sa\.id\) FROM public\.selection_applications sa\s+WHERE sa\.id = p_application_id AND sa\.status = 'approved'\)\s+\);/,
    'linhas da candidatura primeiro; sem elas, o resolvedor do portal, só para candidatura aprovada');
  assert.match(b, /LEFT JOIN LATERAL public\._onboarding_member_steps\(v\.member_id\) h ON true/, 'a régua da E1 continua');
  assert.match(b, /WHEN v\.member_id IS NULL THEN -1/, 'sem membro, continua -1');
  assert.match(b, /can_by_member\(v_caller_id, 'manage_platform'\)/, 'o portão da #1838 continua');
});

test('F3. get_onboarding_status saiu de todo lugar, e nada volta a criá-la', () => {
  assert.match(MIG, /^DROP FUNCTION public\.get_onboarding_status\(uuid\);$/m);
  assert.doesNotMatch(MIG, /IF EXISTS/i, 'sem IF EXISTS: se a função não estiver lá, o pacote está errado e deve falhar');
  const iE2 = ALL.indexOf(migFiles[0]);
  const recria = ALL.slice(iE2 + 1).filter((f) => /FUNCTION\s+(public\.)?get_onboarding_status\s*\(/.test(readFileSync(join(MIG_DIR, f), 'utf8')));
  assert.deepEqual(recria, [], 'get_onboarding_status foi recriada depois da E2');
  // Superfícies: o servidor do MCP, o manifesto, a matriz e os tipos. Controle: a vizinha que fica está em todas.
  const SUP = ['supabase/functions/nucleo-mcp/index.ts', 'src/lib/mcp-manifest.json', 'docs/reference/MCP_TOOL_MATRIX.md',
    'docs/reference/mcp-tool-matrix.json', 'src/lib/database.gen.ts'];
  for (const f of SUP) {
    const txt = readFileSync(resolve(ROOT, f), 'utf8');
    assert.ok(txt.includes('get_application_onboarding_pct'), `${f}: o controle (a vizinha que fica) sumiu; a varredura não está olhando o arquivo certo`);
    assert.ok(!/\bget_onboarding_status\b/.test(f.endsWith('.ts') && !f.endsWith('.gen.ts') ? maskJsComments(txt) : txt), `${f} ainda cita get_onboarding_status`);
  }
});

test('F4. a migration não escreve dado', () => {
  assert.equal((MIG.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 2);
  const fora = MIG.replace(/AS (\$\w*\$)[\s\S]*?\1/g, '');
  assert.doesNotMatch(fora, /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b|ALTER\s+TABLE|DROP\s+(TABLE|COLUMN)/i);
  assert.equal((fora.match(/\bDROP\b/g) || []).length, 1, 'o único DROP é o da get_onboarding_status');
  // Os grants da aprovação são os da 3168, repetidos (o guard 3100 D lê a migration vigente): ninguém ganha acesso.
  assert.match(MIG, /^REVOKE ALL ON FUNCTION public\.approve_selection_application\(uuid, jsonb\) FROM PUBLIC, anon;$/m);
  assert.match(MIG, /^GRANT EXECUTE ON FUNCTION public\.approve_selection_application\(uuid, jsonb\) TO authenticated, service_role;$/m);
  assert.equal((fora.match(/\bGRANT\b/g) || []).length, 1, 'nenhum outro GRANT');
  assert.match(MIG, /NOTIFY pgrst, 'reload schema';\s*$/);
});

test('F5. emulação do #785: nenhuma SECDEF da migration seria acusada', () => {
  const fns = [...RAW.matchAll(/CREATE (?:OR REPLACE )?FUNCTION public\.(\w+)\(([^)]*)\)[\s\S]*?AS \$(\w*)\$([\s\S]*?)\$\3\$/g)];
  assert.equal(fns.length, 2, `esperava 2 funções, achei ${fns.length}`);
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
