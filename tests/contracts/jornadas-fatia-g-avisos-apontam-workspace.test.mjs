/**
 * Jornadas, fatia G (item 1): os avisos de aprovação e de Termo pendente apontam para /workspace.
 *
 *   G0. a migration existe e é uma só;
 *   G1. em cada um dos dois corpos, a ÚNICA mudança é o literal do link: trocando '/workspace' de volta por
 *       '/onboarding', o corpo novo é o da captura anterior byte a byte;
 *   G2. a captura vigente de cada função cria o aviso do tipo certo com o link /workspace, no mesmo bloco;
 *   G3. nenhuma captura vigente volta a criar aviso com link /onboarding;
 *   G4. a migration não escreve dado nem mexe em grant além dos da aprovação (os da 3168, repetidos);
 *   G5. /onboarding continua redirecionando para /workspace (as notificações antigas dependem disso).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIG_DIR = resolve(ROOT, 'supabase/migrations');
const ALL = readdirSync(MIG_DIR).filter((f) => f.endsWith('.sql')).sort();
const migFiles = ALL.filter((f) => f.endsWith('_jornadas_g_avisos_apontam_workspace.sql'));
const RAW = migFiles.length === 1 ? readFileSync(join(MIG_DIR, migFiles[0]), 'utf8') : '';
const MIG = maskLineComments(RAW);
const cap = (n) => maskLineComments(latestFunctionCapture(ROOT, n).block);

function corpo(sql, nome) {
  const ini = sql.search(new RegExp(`CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${nome}\\(`));
  assert.ok(ini >= 0, `${nome} não está no arquivo`);
  const m = sql.slice(ini).match(/AS\s+(\$\w*\$)([\s\S]*?)\1/);
  assert.ok(m, `${nome}: corpo não encontrado`);
  return m[2];
}
// O corpo da função na última migration ANTERIOR à da fatia G que a captura.
function anterior(nome) {
  const iG = ALL.indexOf(migFiles[0]);
  const re = new RegExp(`CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${nome}\\(`);
  for (let i = iG - 1; i >= 0; i--) {
    const sql = readFileSync(join(MIG_DIR, ALL[i]), 'utf8');
    if (re.test(sql)) return { file: ALL[i], body: corpo(sql, nome) };
  }
  assert.fail(`${nome}: nenhuma captura anterior`);
}

const ALVOS = [
  { fn: 'approve_selection_application', tipo: 'selection_approved' },
  { fn: 'process_vep_acceptance_transition', tipo: 'selection_termo_due' },
];

test('G0. a migration existe e é uma só', () => {
  assert.equal(migFiles.length, 1, `uma migration *_jornadas_g_avisos_apontam_workspace.sql (achadas: ${migFiles.length})`);
});

test('G1. em cada corpo, só o literal do link muda', () => {
  for (const { fn } of ALVOS) {
    const novo = corpo(RAW, fn);
    const { file, body } = anterior(fn);
    assert.equal((novo.match(/'\/workspace'/g) || []).length - (body.match(/'\/workspace'/g) || []).length, 1,
      `${fn}: esperava exatamente um '/workspace' novo`);
    assert.equal(novo.replace("'/workspace'", "'/onboarding'"), body,
      `${fn}: a fatia G mudou mais do que o link (captura anterior: ${file})`);
  }
});

test('G2. a captura vigente cria o aviso do tipo certo com link /workspace', () => {
  for (const { fn, tipo } of ALVOS) {
    const b = cap(fn);
    const re = new RegExp(`PERFORM public\\.create_notification\\(\\s+v_member_id,\\s+'${tipo}',\\s+'[^']*',\\s+'[^']*',\\s+'/workspace',`);
    assert.match(b, re, `${fn}: o aviso ${tipo} não aponta para /workspace`);
  }
});

test('G3. nenhuma captura vigente cria aviso com link /onboarding', () => {
  for (const { fn } of ALVOS) {
    assert.doesNotMatch(cap(fn), /create_notification\([^;]*'\/onboarding'/, `${fn}: link /onboarding voltou`);
  }
});

test('G4. a migration não escreve dado e só repete os grants da aprovação', () => {
  assert.equal((MIG.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 2);
  const fora = MIG.replace(/AS (\$\w*\$)[\s\S]*?\1/g, '');
  assert.doesNotMatch(fora, /\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP)\b|ALTER\s+TABLE/i);
  assert.match(MIG, /^REVOKE ALL ON FUNCTION public\.approve_selection_application\(uuid, jsonb\) FROM PUBLIC, anon;$/m);
  assert.match(MIG, /^GRANT EXECUTE ON FUNCTION public\.approve_selection_application\(uuid, jsonb\) TO authenticated, service_role;$/m);
  assert.equal((fora.match(/\bGRANT\b/g) || []).length, 1, 'nenhum outro GRANT');
  assert.equal((fora.match(/\bREVOKE\b/g) || []).length, 1, 'nenhum outro REVOKE');
  assert.match(MIG, /NOTIFY pgrst, 'reload schema';\s*$/);
});

test('G5. /onboarding continua redirecionando para /workspace', () => {
  const page = readFileSync(resolve(ROOT, 'src/pages/onboarding.astro'), 'utf8');
  assert.match(page, /return Astro\.redirect\('\/workspace' \+ qs, 302\);/);
});
