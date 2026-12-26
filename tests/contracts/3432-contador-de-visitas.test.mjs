// #3432: contador de visitas por campanha. O que se protege: conta só link marcado, e não guarda quem visitou.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { campaignVisit, visitPath } from '../../src/lib/campaignVisit.ts';

const read = (p) => readFileSync(p, 'utf8');
const noComments = (s) => s.replace(/^\s*(\/\/|--).*$/gm, '');
const sql = noComments(read(`supabase/migrations/${readdirSync('supabase/migrations').find((f) => f.endsWith('_3432_contador_de_visitas_por_campanha.sql'))}`));

test('só conta com marca de campanha válida', () => {
  assert.deepEqual(campaignVisit('/', '?utm_source=email&utm_medium=email&utm_campaign=natal_2026'),
    { campaign: 'natal_2026', source: 'email', path: '/' });
  assert.equal(campaignVisit('/', ''), null);
  assert.equal(campaignVisit('/', '?utm_source=email'), null);
  assert.equal(campaignVisit('/', '?utm_campaign=a%40b.com'), null, 'rótulo com e-mail');
  assert.equal(campaignVisit('/', '?utm_campaign=x&utm_source=a%40b.com').source, 'outro');
});

test('a página perde idioma e identificador, e página com código pessoal não conta', () => {
  assert.equal(visitPath('/en/webinars/'), '/webinars');
  assert.equal(visitPath('/es'), '/');
  assert.equal(visitPath('/publications/ia-na-gestao'), '/publications/ia-na-gestao');
  assert.equal(visitPath('/initiative/0b7e1c52-1111-4222-8333-444455556666'), '/initiative/:id');
  assert.equal(visitPath('/tribe/7'), '/tribe/:id');
  assert.equal(visitPath('/x/AbCdEf0123456789AbCdEf01'), '/x/:id');
  assert.equal(visitPath('/x/a@b.com'), '/x/:id');
  for (const p of ['/unsubscribe', '/pmi-onboarding/T', '/en/interview-booking/T', '/verify/CERT-1', '/claim/T', '/admin/x', '/me/y', '/oauth/consent']) {
    assert.equal(visitPath(p), null, p);
  }
});

test('a tabela só tem total por dia, campanha, canal e página', () => {
  const body = sql.match(/CREATE TABLE public\.campaign_visit_daily \(([\s\S]*?)\n\);/)[1];
  const cols = [...body.matchAll(/^\s{2}([a-z_]+) (date|text|integer|uuid|inet|jsonb|timestamptz)/gm)].map((m) => m[1]);
  assert.deepEqual(cols, ['day', 'campaign', 'source', 'path', 'visits']);
  assert.match(sql, /ALTER TABLE public\.campaign_visit_daily ENABLE ROW LEVEL SECURITY;/);
  assert.match(sql, /REVOKE ALL ON public\.campaign_visit_daily FROM PUBLIC, anon, authenticated;/);
});

test('só o servidor do portal soma, e só para campanha que existe', () => {
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.record_campaign_visit\(text, text, text\) FROM PUBLIC, anon, authenticated;/);
  assert.doesNotMatch(sql, /GRANT [^;]*record_campaign_visit[^;]* TO [^;]*(anon|authenticated)/);
  assert.match(sql, /WHERE l\.label = p_campaign LIMIT 1;\s+v_campaign := COALESCE\(v_campaign, 'desconhecida'\);/);
  assert.match(sql, />= 20000 THEN\s+RETURN;/);
  assert.match(sql, />= 50 THEN\s+v_path := '\/:outras';/);
});

test('a rota e o script não tocam em IP, navegador, cookie ou membro', () => {
  const route = noComments(read('src/pages/api/campaign-visit.ts'));
  const layout = read('src/layouts/BaseLayout.astro');
  const script = layout.slice(layout.indexOf('<!-- #3432: visita por campanha'), layout.indexOf('<!-- Help Floating Button'));
  assert.doesNotMatch(route, /request\.headers|clientAddress|checkIpRateLimit|cookies|user-agent|connecting-ip/i);
  assert.doesNotMatch(script, /userAgent|cookie|localStorage|sessionStorage|navGetMember|location\.href|document\.referrer/);
  assert.match(script, /if \(!visit \|\| navigator\.webdriver\) return;/);
  assert.match(script, /fetch\('\/api\/campaign-visit', \{[\s\S]*?credentials: 'omit'[\s\S]*?\}, 2000\);/);
  assert.match(script, /pathname: visit\.path, search \}/, 'o endereço cru não sai da página');
});

test('a política declara a contagem nos três idiomas, a partir da v2.5', () => {
  assert.match(read('src/pages/privacy.astro'), /<li>\{t\('privacy\.s10track\.campaign', lang\)\}<\/li>/);
  for (const [lang, ip] of [['pt-BR', /não guardamos seu endereço IP/], ['en-US', /do not store your IP address/], ['es-LATAM', /no guardamos tu dirección IP/]]) {
    const dict = read(`src/i18n/${lang}.ts`);
    assert.match(dict.match(/'privacy\.s10track\.campaign': '([^']+)'/)[1], ip, lang);
    assert.match(dict, /'privacy\.version': 'v(2\.([5-9]|[1-9]\d+)|[3-9]\.\d+)'/, lang);
  }
});

test('a tela diz "não medido" quando a campanha é anterior à contagem e não tem visita', () => {
  const page = read('src/pages/admin/campaigns.astro');
  assert.match(page, /const measured = Boolean\(v\.campaign\) && \(!early \|\| Number\(v\.total\) > 0\);/);
  assert.match(page, /count: measured \? Number\(v\.total\) : _i18n\('ai18n-c-vnot'/);
});

test('o redirecionamento por idioma leva a marca e a âncora, e respeita a preferência já gravada', () => {
  const layout = read('src/layouts/BaseLayout.astro');
  const code = layout.match(/<!-- Browser language auto-detection \(W128\) -->\s*<script is:inline>([\s\S]*?)<\/script>/)[1];
  const visit = (url, language, saved = null) => {
    const u = new URL(url, 'https://nucleoia.org');
    const store = { preferred_language: saved };
    const location = { pathname: u.pathname, search: u.search, hash: u.hash, href: null };
    runInNewContext(code, {
      window: { location }, navigator: { language }, URLSearchParams,
      localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    });
    return [location.href, store.preferred_language];
  };
  const q = 'utm_source=email&utm_campaign=natal_2026';
  assert.deepEqual(visit(`/?${q}#vagas`, 'en-US'), [`/en/?${q}#vagas`, 'en']);
  assert.deepEqual(visit(`/webinars?${q}`, 'es-AR'), [`/es/webinars?${q}`, 'es']);
  assert.deepEqual(visit('/?lang=en&utm_campaign=x', 'pt-BR'), ['/en/?utm_campaign=x', 'en']);
  assert.deepEqual(visit('/?lang=es', 'pt-BR'), ['/es/', 'es']);
  assert.deepEqual(visit('/#vagas', 'pt-BR'), [null, 'pt']);
  assert.deepEqual(visit(`/?${q}`, 'en-US', 'pt'), [null, 'pt']);
});
