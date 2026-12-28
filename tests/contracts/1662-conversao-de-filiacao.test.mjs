// tests/contracts/1662-conversao-de-filiacao.test.mjs
/**
 * #1662: quem entra no processo sem filiação e se filia depois passa a ser medido, e a tela não mostra zero sem fonte.
 *   A. o gatilho grava só mudança, não lê perfil privado nem candidatura anonimizada, e nunca derruba a importação;
 *   B. a conta é de pessoas, pela primeira leitura: renovar não conta como filiar-se;
 *   C. a tabela não abre para o navegador, e a RPC exige a permissão interna, não a do auditor externo;
 *   D. o KPI sem leitura mostra "sem dados", e a tela não volta a ter fonte nula;
 *   E. o guia público não abre com "Sim" a pergunta da filiação;
 *   F. o selo da Seleção vem da leitura do VEP, não da coluna membership_status;
 *   G. (banco) a contagem fecha com o que a tabela guarda, e anon não lê nem executa.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const DIR = resolve(ROOT, 'supabase/migrations');
const files = readdirSync(DIR).filter((f) => /_1662_conversao_de_filiacao\.sql$/.test(f));
const SQL = files.length === 1 ? maskLineComments(readFileSync(join(DIR, files[0]), 'utf8')) : '';
const cap = (n) => maskLineComments(latestFunctionCapture(ROOT, n).block);
const src = (p) => maskJsComments(readFileSync(resolve(ROOT, p), 'utf8'));

test('a migration existe', () => assert.equal(files.length, 1));

test('A. grava só mudança, ignora o que não é leitura e não derruba a importação', () => {
  const b = cap('_trg_observa_filiacao_da_candidatura');
  assert.match(b, /IF NEW\.anonymized_at IS NOT NULL OR NEW\.pmi_data_fetched_at IS NULL THEN\s+RETURN NULL;/);
  assert.match(b, /IF v_bucket NOT IN \('resolved', 'ambiguous', 'not_affiliated'\) THEN\s+RETURN NULL;/);
  assert.match(b, /v_agora := v_bucket <> 'not_affiliated';/);
  assert.match(b, /IF v_antes IS DISTINCT FROM v_agora THEN\s+INSERT INTO public\.selection_affiliation_observations \(application_id, affiliated, observed_at\)\s+VALUES \(NEW\.id, v_agora, NEW\.pmi_data_fetched_at\);\s+END IF;/);
  assert.match(b, /EXCEPTION WHEN OTHERS THEN\s+RAISE WARNING[^;]+;\s+RETURN NULL;/);
  assert.match(SQL, /CREATE TRIGGER trg_observa_filiacao_da_candidatura\s+AFTER INSERT OR UPDATE OF pmi_memberships, pmi_data_fetched_at, community_profile_private\s+ON public\.selection_applications\s+FOR EACH ROW EXECUTE FUNCTION public\._trg_observa_filiacao_da_candidatura\(\);/);
});

test('B. conta pessoas pela primeira leitura', () => {
  const b = cap('get_affiliation_conversion');
  assert.match(b, /COALESCE\(NULLIF\(btrim\(a\.pmi_id\), ''\), lower\(a\.email\)\) AS pessoa/);
  assert.match(b, /min\(l\.observed_at\) FILTER \(WHERE NOT l\.affiliated\) AS sem_em,\s+min\(l\.observed_at\) FILTER \(WHERE l\.affiliated\) AS com_em\s+FROM leituras l\s+GROUP BY l\.pessoa\s+\)/);
  assert.match(b, /'entered_unaffiliated', count\(\*\) FILTER \(WHERE p\.sem_em IS NOT NULL AND \(p\.com_em IS NULL OR p\.com_em > p\.sem_em\)\)/);
  assert.match(b, /'became_affiliated', count\(\*\) FILTER \(WHERE p\.com_em > p\.sem_em\)/);
});

test('C. tabela fechada e RPC só com a permissão interna', () => {
  assert.match(SQL, /ALTER TABLE public\.selection_affiliation_observations ENABLE ROW LEVEL SECURITY;/);
  assert.match(SQL, /REVOKE ALL ON TABLE public\.selection_affiliation_observations FROM PUBLIC, anon, authenticated;/);
  assert.match(SQL, /application_id uuid NOT NULL REFERENCES public\.selection_applications\(id\) ON DELETE CASCADE/);
  const rpc = cap('get_affiliation_conversion');
  assert.match(rpc, /BEGIN\s+IF public\.can_read_internal_analytics\(\) IS NOT TRUE THEN\s+RAISE EXCEPTION/);
  // a permissão do auditor externo só alcança a lista revisada da ADR-0111
  assert.doesNotMatch(rpc, /view_aggregate_analytics/);
  assert.match(SQL, /REVOKE ALL ON FUNCTION public\.get_affiliation_conversion\(\) FROM PUBLIC, anon;/);
});

test('D. sem leitura não há zero, e nenhuma fonte nula volta à tela', () => {
  const p = src('src/pages/admin/analytics.astro');
  assert.match(p, /if \(typeof conversion\?\.became_affiliated !== 'number' \|\| !conversion\.measuring_since\) \{\s+return \{ value: '-', meta: L\.conversionNoData/);
  assert.match(p, /setText\('kpi-leadership', summary \? formatNumber\(summary\.promoted_members\) : '-'\);/);
  assert.match(p, /safeRpc\('get_affiliation_conversion', \{\}\)/);
  assert.doesNotMatch(p, /Promise\.resolve\(null\)/);
  assert.deepEqual([...p.matchAll(/id="(kpi-[a-z-]+)"/g)].map((m) => m[1]).filter((id) => !id.endsWith('-meta')), ['kpi-conversion', 'kpi-leadership']);
});

test('E. o guia diz que a filiação é para o termo, não para participar', () => {
  const g = src('src/data/pre-onboarding-guide.ts');
  assert.match(g, /q: 'Preciso ser membro do PMI e filiado a um capítulo\?',\s+a: 'Para participar do processo seletivo, não\. Para assinar o Termo de Voluntariado, sim:/);
  const filiacao = g.indexOf("title: 'Garanta sua filiação PMI ativa'");
  const depois = g.slice(filiacao + 10).match(/title: '([^']+)'/);
  assert.ok(filiacao > 0);
  assert.equal(depois?.[1], 'Assine o Termo de Voluntariado', 'a filiação fica logo antes do termo');
});

test('F. o selo da Seleção vem da leitura do VEP', () => {
  const s = src('src/pages/admin/selection.astro');
  assert.match(s, /const noMembership = !!r\.pmi_canonical\?\.phase_b_fetched_at && r\.pmi_canonical\.member_status !== 'active';/);
  assert.match(s, /const membershipBadge = row\.pmi_canonical\?\.member_status === 'active'/);
  assert.doesNotMatch(s, /(?:row|app)\.membership_status/);
});

const URL = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ANON = process.env.PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
const h = (key) => ({ apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' });
const TABELA = `${URL}/rest/v1/selection_affiliation_observations?select=application_id,affiliated&order=id&limit=1000`;

test('G. (banco) só há mudança gravada, e anon não lê nem executa', { skip: URL && SERVICE ? false : 'SUPABASE_URL + service role required' }, async () => {
  const r = await fetch(TABELA, { headers: h(SERVICE) });
  assert.equal(r.status, 200);
  const linhas = await r.json();
  assert.ok(linhas.length > 0, 'sem linha de base a medição não começou');
  const ultimo = new Map();
  for (const l of linhas) {
    assert.notEqual(ultimo.get(l.application_id), l.affiliated, 'duas linhas seguidas com a mesma situação');
    ultimo.set(l.application_id, l.affiliated);
  }
  if (ANON) {
    assert.notEqual((await fetch(TABELA, { headers: h(ANON) })).status, 200);
    assert.notEqual((await fetch(`${URL}/rest/v1/rpc/get_affiliation_conversion`, { method: 'POST', headers: h(ANON), body: '{}' })).status, 200);
  }
});
