// tests/contracts/1867-filiacao-no-resumo-da-gestao.test.mjs
/**
 * #1867: toda segunda a gestão recebe a situação da filiação, no sino e no resumo diário das 08h.
 *   A. o total é de quem está sob o termo, com a mesma fonte do portão e do radar: quem nunca foi verificado conta
 *      como sem confirmação, em vez de sumir da conta;
 *   B. só sai com exceção, uma vez por semana, para quem administra a plataforma, e sem nome de pessoa;
 *   C. nasce no tipo e no modo que o resumo diário recolhe, com link para a tela;
 *   D. agenda antes do resumo das 08h, e só service_role executa;
 *   E. (banco) as contagens fecham e anon não executa.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const DIR = resolve(ROOT, 'supabase/migrations');
const files = readdirSync(DIR).filter((f) => /_1867_filiacao_no_resumo_da_gestao\.sql$/.test(f));
const SQL = files.length === 1 ? maskLineComments(readFileSync(join(DIR, files[0]), 'utf8')) : '';
const cap = (n) => maskLineComments(latestFunctionCapture(ROOT, n).block);

test('a migration existe', () => assert.equal(files.length, 1));

test('A. o total é de quem está sob o termo, e a confirmação vem do portão', () => {
  const b = cap('_filiacao_situacao');
  assert.match(b, /COALESCE\(\(public\.affiliation_gate\(m\.id\) ->> 'open'\)::boolean, false\) AS confirmada/);
  assert.match(b, /\(public\.affiliation_effective_expiry\(m\.id\) ->> 'expires_on'\)::date AS vence/);
  assert.match(b, /FROM public\.members m\s+WHERE m\.is_active IS TRUE\s+AND EXISTS \(SELECT 1 FROM public\.engagements e\s+JOIN public\.engagement_kinds ek ON ek\.slug = e\.kind AND ek\.requires_agreement IS TRUE\s+WHERE e\.person_id = m\.person_id AND e\.status = 'active'\)/);
  assert.match(b, /SELECT count\(\*\)::int,\s+count\(\*\) FILTER \(WHERE p\.confirmada\)::int,\s+count\(\*\) FILTER \(WHERE NOT p\.confirmada\)::int,\s+count\(\*\) FILTER \(WHERE NOT p\.confirmada AND p\.vence < CURRENT_DATE\)::int,\s+count\(\*\) FILTER \(WHERE p\.confirmada AND p\.vence BETWEEN CURRENT_DATE AND CURRENT_DATE \+ 30\)::int/);
  assert.doesNotMatch(b, /member_affiliation_verifications/, 'contar por verificação gravada esconde quem nunca foi verificado');
});

test('B. só com exceção, uma vez por semana, para a gestão e sem nome', () => {
  const b = cap('_filiacao_aviso_semanal_cron');
  assert.match(b, /IF s\.sem_confirmacao > 0 OR s\.vencem_30d > 0 THEN\s+INSERT INTO public\.notifications/);
  assert.match(b, /WHERE m\.is_active IS TRUE\s+AND public\.can_by_member\(m\.id, 'manage_platform'\)\s+AND NOT EXISTS \(SELECT 1 FROM public\.notifications n\s+WHERE n\.recipient_id = m\.id AND n\.source_type = 'affiliation_weekly'\s+AND n\.created_at > now\(\) - interval '6 days'\)/);
  assert.match(b, /format\('Filiação ao PMI: %s de %s confirmadas', s\.confirmadas, s\.total\)/);
  assert.match(b, /s\.sem_confirmacao, s\.vencidas, s\.vencem_30d, COALESCE\(to_char\(s\.leitura_mais_antiga/);
  assert.doesNotMatch(b, /\bm\.(name|email)\b/);
});

test('C. nasce no tipo e no modo que o resumo diário recolhe', () => {
  const b = cap('_filiacao_aviso_semanal_cron');
  assert.match(b, /SELECT m\.id,\s+'system_alert',[\s\S]*?'\/admin\/filiacao',\s+'affiliation_weekly',\s+false,\s+'suppress'\s+FROM public\.members m/);
  assert.match(cap('_management_daily_digest_cron'), /ARRAY\['system_alert',/);
});

test('D. agenda antes do resumo das 08h, e só service_role', () => {
  assert.match(SQL, /SELECT cron\.schedule\('affiliation-weekly-notice', '45 10 \* \* 1', 'SELECT public\._filiacao_aviso_semanal_cron\(\)'\);/);
  for (const fn of ['_filiacao_situacao', '_filiacao_aviso_semanal_cron']) {
    assert.ok(SQL.includes(`REVOKE ALL ON FUNCTION public.${fn}() FROM PUBLIC, anon, authenticated;`), fn);
    assert.ok(SQL.includes(`GRANT EXECUTE ON FUNCTION public.${fn}() TO service_role;`), fn);
  }
});

const URL = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ANON = process.env.PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
const chama = (key) => fetch(`${URL}/rest/v1/rpc/_filiacao_situacao`, {
  method: 'POST', headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: '{}',
});

test('E. (banco) as contagens fecham e anon não executa', { skip: URL && SERVICE ? false : 'SUPABASE_URL + service role required' }, async () => {
  const r = await chama(SERVICE);
  assert.equal(r.status, 200);
  const [s] = await r.json();
  assert.ok(s.total > 0, 'sem ninguém sob o termo a conta não prova nada');
  assert.equal(s.confirmadas + s.sem_confirmacao, s.total);
  assert.ok(s.vencidas <= s.sem_confirmacao && s.vencem_30d <= s.confirmadas);
  if (ANON) assert.notEqual((await chama(ANON)).status, 200);
});
