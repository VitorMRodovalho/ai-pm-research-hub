/**
 * Jornadas de onboarding, fatia A: o que foi retirado não volta por descuido.
 *
 * 1. A EF send-global-onboarding saiu do repositório e nada em src/, supabase/functions/,
 *    scripts/ ou cloudflare-workers/ a invoca.
 * 2. update_onboarding_step é derrubada por migration, com a assinatura exata, e nenhuma
 *    migration POSTERIOR a recria; nenhuma superfície a chama por .rpc().
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';

const ROOT = process.cwd();
const MIG_DIR = resolve(ROOT, 'supabase/migrations');
const stripLineComments = (s) => s.replace(/--[^\n]*/g, '');
const stripJsComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir)) {
    if (e === 'node_modules' || e === '.git' || e === 'dist') continue;
    const p = join(dir, e);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js|mjs|astro|sh|py|sql|toml|json)$/.test(e) && !p.endsWith('database.gen.ts')) out.push(p);
  }
  return out;
}

const SURFACES = ['src', 'supabase/functions', 'scripts', 'cloudflare-workers'].map((d) => resolve(ROOT, d));
const surfaceFiles = SURFACES.flatMap((d) => walk(d));

test('A1. a EF send-global-onboarding não existe mais', () => {
  assert.equal(existsSync(resolve(ROOT, 'supabase/functions/send-global-onboarding')), false,
    'supabase/functions/send-global-onboarding voltou');
});

test('A1. nenhuma superfície invoca send-global-onboarding', () => {
  const hits = surfaceFiles.filter((f) => stripJsComments(readFileSync(f, 'utf8')).includes('send-global-onboarding'));
  assert.deepEqual(hits.map((f) => f.slice(ROOT.length + 1)), []);
});

const migs = readdirSync(MIG_DIR).filter((f) => f.endsWith('.sql')).sort();
const dropRe = /DROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?public\.update_onboarding_step\s*\(\s*uuid\s*,\s*text\s*,\s*text\s*,\s*text\s*\)\s*;/i;
const createRe = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?update_onboarding_step\s*\(/i;

test('A2. uma migration derruba update_onboarding_step(uuid, text, text, text)', () => {
  const drops = migs.filter((f) => dropRe.test(stripLineComments(readFileSync(join(MIG_DIR, f), 'utf8'))));
  assert.equal(drops.length, 1, `esperava 1 migration com o DROP, achei ${drops.length}`);
});

test('A2. nenhuma migration posterior ao DROP recria a função', () => {
  const idx = migs.findIndex((f) => dropRe.test(stripLineComments(readFileSync(join(MIG_DIR, f), 'utf8'))));
  assert.ok(idx >= 0, 'sem a migration do DROP');
  const later = migs.slice(idx + 1).filter((f) => createRe.test(stripLineComments(readFileSync(join(MIG_DIR, f), 'utf8'))));
  assert.deepEqual(later, [], 'update_onboarding_step recriada depois da retirada');
});

test('A2. nenhuma superfície chama update_onboarding_step', () => {
  const re = /['"`]update_onboarding_step['"`]/;
  const hits = surfaceFiles.filter((f) => !f.endsWith('.sql') && re.test(stripJsComments(readFileSync(f, 'utf8'))));
  assert.deepEqual(hits.map((f) => f.slice(ROOT.length + 1)), []);
});

test('A2. os tipos gerados não expõem mais a função', () => {
  const gen = readFileSync(resolve(ROOT, 'src/lib/database.gen.ts'), 'utf8');
  assert.doesNotMatch(gen, /^\s+update_onboarding_step: \{/m);
});
