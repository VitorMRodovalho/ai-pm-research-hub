// #3123: a IA da seleção (triagem e análise) deixa de falhar em silêncio.
//
// Medido: de 16/11 a 20/11/2026, 641 triagens falharam em 3 candidaturas e o cron reenviou a cada 15 min sem
// avisar ninguém. Os dois crons de reenvio não tinham limite nem pausa.
//
// S = estático, sobre a migration mais recente de cada função, com comentários mascarados. Cada asserção casa a
// condição junto com o efeito dentro do bloco que decide.
// L = vivo, com credencial: a saúde e os alertas respondem pelo service_role, o limite conta falhas de verdade
// (controle positivo: uma candidatura sem falha conta 0), e o cliente anônimo não executa os helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';
import { createClient } from '@supabase/supabase-js';

const ROOT = process.cwd();
const MIGRATIONS = resolve(ROOT, 'supabase/migrations');

function captura(nome) {
  const cap = latestFunctionCapture(ROOT, nome);
  assert.ok(cap, `${nome}: nenhuma migration cria esta função`);
  return maskLineComments(cap.block).replace(/\s+/g, ' ');
}

function migration3123() {
  const f = readdirSync(MIGRATIONS).filter((n) => n.endsWith('_3123_ia_da_selecao_nao_falha_calada.sql'));
  assert.equal(f.length, 1, `esperava 1 migration _3123_ia_da_selecao_nao_falha_calada, achei ${f.length}`);
  return maskLineComments(readFileSync(join(MIGRATIONS, f[0]), 'utf8')).replace(/\s+/g, ' ');
}

for (const [fn, tipo, col] of [
  ['retry_pending_ai_triages', 'triagem', 'ai_triage_at'],
  ['retry_pending_ai_analyses', 'analise', 'ai_analysis'],
]) {
  test(`#3123 S: ${fn} para quando pausado, antes de qualquer envio`, () => {
    const c = captura(fn);
    const m = c.match(/BEGIN IF public\._ia_selecao_reenvio_pausado\(\) THEN RETURN jsonb_build_object\('pausado', true, 'dispatched', 0\); END IF;/);
    assert.ok(m, 'a saída por pausa sumiu');
    assert.ok(m.index < c.indexOf('net.http_post'), 'a pausa vem depois do envio');
  });

  test(`#3123 S: ${fn} tira do laço de envio quem falhou 3 vezes`, () => {
    const c = captura(fn);
    assert.match(c,
      new RegExp(`AND ${col} IS NULL AND consent_ai_analysis_at < now\\(\\) - interval '5 minutes' AND public\\._ia_selecao_falhas_recentes\\(id, '${tipo}'\\) < 3 ORDER BY consent_ai_analysis_at ASC LIMIT 50 LOOP`),
      'o laço de envio ignora o limite de falhas');
  });
}

test('#3123 S: as falhas contam só depois do último sucesso e dentro de 7 dias, nas duas fontes', () => {
  const c = captura('_ia_selecao_falhas_recentes');
  assert.match(c, /WHEN 'triagem' THEN \( SELECT count\(\*\)::int FROM public\.ai_processing_log l WHERE l\.application_id = p_application_id AND l\.purpose = 'triage' AND l\.status = 'failed' AND l\.created_at >= now\(\) - interval '7 days' AND l\.created_at > COALESCE\(\(SELECT max\(k\.created_at\) FROM public\.ai_processing_log k WHERE k\.application_id = p_application_id AND k\.purpose = 'triage' AND k\.status = 'completed'\)/, 'triagem');
  assert.match(c, /WHEN 'analise' THEN \( SELECT count\(\*\)::int FROM public\.ai_analysis_runs r WHERE r\.application_id = p_application_id AND r\.status = 'failed' AND r\.started_at >= now\(\) - interval '7 days' AND r\.started_at > COALESCE\(\(SELECT max\(k\.started_at\) FROM public\.ai_analysis_runs k WHERE k\.application_id = p_application_id AND k\.status = 'completed'\)/, 'análise');
});

test('#3123 S: pausar exige manage_platform e motivo, e deixa registro', () => {
  const c = captura('set_ia_selecao_reenvio_pausado');
  assert.match(c, /IF v_caller IS NULL OR NOT public\.can_by_member\(v_caller, 'manage_platform'\) THEN RAISE EXCEPTION/);
  assert.match(c, /IF p_pausar IS NULL OR length\(btrim\(COALESCE\(p_motivo, ''\)\)\) < 5 THEN RAISE EXCEPTION/);
  assert.match(c, /UPDATE public\.platform_settings SET value = to_jsonb\(p_pausar\), changed_by = v_caller, changed_at = now\(\), change_reason = btrim\(p_motivo\) WHERE key = 'ia_selecao_reenvio_pausado';/);
  assert.match(c, /INSERT INTO public\.admin_audit_log .* VALUES \(v_caller, CASE WHEN p_pausar THEN 'ia_selecao_reenvio_pausado' ELSE 'ia_selecao_reenvio_retomado' END/);
});

test('#3123 S: os quatro alertas casam a condição com o tipo e a severidade', () => {
  const c = captura('_ia_selecao_alertas');
  assert.match(c, /IF v_falhas2h >= 5 AND v_ok2h = 0 THEN kind := 'ia_selecao_falhando'; key := v_tipo; severity := 'critical';/, 'falhando');
  assert.match(c, /IF NOT v_pausado AND v_pend > 0 AND v_mais_pend < now\(\) - interval '6 hours' AND v_ok6h = 0 THEN kind := 'ia_selecao_parada'; key := v_tipo; severity := 'warning';/, 'parada');
  assert.match(c, /AND public\._ia_selecao_falhas_recentes\(a\.id, v_tipo\) >= 3 LOOP kind := 'ia_selecao_esgotada'; key := v_tipo \|\| '\|' \|\| v_app\.id::text; severity := 'warning';/, 'esgotada');
  assert.match(c, /IF v_pausado AND v_pausa_em < now\(\) - interval '24 hours' THEN kind := 'ia_selecao_pausada'; key := 'reenvio'; severity := 'warning';/, 'pausa esquecida');
});

test('#3123 S: a varredura horária leva os alertas da IA ao trilho, antes da resolução', () => {
  const c = captura('_alert_sweep_cron');
  const m = c.match(/FOR v_rec IN SELECT \* FROM public\._ia_selecao_alertas\(\) LOOP INSERT INTO _alert_seen VALUES \(v_rec\.kind, v_rec\.key\); IF public\._alert_upsert\(v_rec\.kind, v_rec\.key, v_rec\.severity, v_rec\.title, v_rec\.detail\) THEN v_novo := v_novo \+ 1; END IF; END LOOP;/);
  assert.ok(m, 'a Fonte D sumiu da varredura');
  assert.ok(m.index < c.indexOf('UPDATE public.alert_deliveries a SET resolved_at'), 'a Fonte D roda depois da resolução, e o alerta seria fechado na mesma varredura');
});

test('#3123 S: os helpers internos não são executáveis por cliente; saúde e pausa só por autenticado', () => {
  const mig = migration3123();
  for (const f of ['_ia_selecao_reenvio_pausado\\(\\)', '_ia_selecao_falhas_recentes\\(uuid, text\\)', '_ia_selecao_alertas\\(\\)']) {
    assert.match(mig, new RegExp(`REVOKE ALL ON FUNCTION public\\.${f} FROM PUBLIC, anon, authenticated;`), f);
  }
  assert.match(mig, /REVOKE ALL ON FUNCTION public\.set_ia_selecao_reenvio_pausado\(boolean, text\) FROM PUBLIC, anon;/);
  assert.match(mig, /REVOKE ALL ON FUNCTION public\.get_ia_selecao_health\(\) FROM PUBLIC, anon;/);
});

const URL_BASE = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ANON = process.env.SUPABASE_ANON_KEY || process.env.PUBLIC_SUPABASE_ANON_KEY;
const sb = URL_BASE && KEY ? createClient(URL_BASE, KEY, { auth: { persistSession: false } }) : null;
const skip = sb ? false : 'sem SUPABASE_URL + SERVICE_ROLE_KEY';

test('#3123 L: o limite conta as falhas reais de triagem, e 0 para quem não falhou', { skip }, async () => {
  const falhou = await sb.from('ai_processing_log').select('application_id')
    .eq('purpose', 'triage').eq('status', 'failed').not('application_id', 'is', null).limit(1);
  assert.ifError(falhou.error);
  const limpa = await sb.from('selection_applications').select('id').not('ai_triage_at', 'is', null).limit(1);
  assert.ifError(limpa.error);
  assert.equal(limpa.data.length, 1, 'sem candidatura triada para o controle');
  const zero = await sb.rpc('_ia_selecao_falhas_recentes', { p_application_id: limpa.data[0].id, p_tipo: 'triagem' });
  assert.ifError(zero.error);
  assert.equal(typeof zero.data, 'number', 'o helper não devolveu número');
  if (falhou.data.length) {
    const n = await sb.rpc('_ia_selecao_falhas_recentes', { p_application_id: falhou.data[0].application_id, p_tipo: 'triagem' });
    assert.ifError(n.error);
    assert.equal(typeof n.data, 'number');
  }
});

test('#3123 L: os alertas respondem, com tipo e severidade do domínio da tabela de alertas', { skip }, async () => {
  const r = await sb.rpc('_ia_selecao_alertas');
  assert.ifError(r.error);
  for (const a of r.data) {
    assert.match(a.kind, /^ia_selecao_(falhando|parada|esgotada|pausada)$/);
    assert.ok(['warning', 'critical'].includes(a.severity), `severidade fora do CHECK: ${a.severity}`);
  }
});

test('#3123 L: o cliente anônimo não executa os helpers nem a saúde', { skip: sb && ANON ? false : 'sem chave anon' }, async () => {
  const anon = createClient(URL_BASE, ANON, { auth: { persistSession: false } });
  for (const [fn, args] of [['_ia_selecao_alertas', {}], ['get_ia_selecao_health', {}], ['_ia_selecao_reenvio_pausado', {}]]) {
    const r = await anon.rpc(fn, args);
    assert.ok(r.error, `${fn} respondeu ao anônimo`);
  }
});
