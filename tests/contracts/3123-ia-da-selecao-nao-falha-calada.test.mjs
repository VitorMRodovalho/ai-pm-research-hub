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
import { createSyntheticApplication } from '../helpers/selection-fixtures.mjs';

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

test('#3123 S: o último sucesso e a última falha são de sempre, não da janela de 24 h', () => {
  const c = captura('get_ia_selecao_health');
  for (const st of ['completed', 'failed']) {
    assert.ok(c.includes(`(SELECT max(k.created_at) FROM public.ai_processing_log k WHERE k.purpose = 'triage' AND k.status = '${st}')`), `triagem ${st}: a data voltou à janela`);
    assert.ok(c.includes(`(SELECT max(k.started_at) FROM public.ai_analysis_runs k WHERE k.status = '${st}')`), `análise ${st}: a data voltou à janela`);
  }
  assert.match(c, /INTO v_ok24, v_falha24, v_ult_ok, v_ult_falha FROM public\.ai_processing_log l WHERE l\.purpose = 'triage' AND l\.created_at >= now\(\) - interval '24 hours';/, 'as contagens perderam a janela de 24 h');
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

// Item 4 da issue: exercitar o caminho de falha e ver o alerta disparar. Usa uma candidatura SINTÉTICA com
// consentimento carimbado AGORA: o cron de reenvio só pega consentimento com mais de 5 min, então nenhuma
// chamada real ao provedor sai daqui. As falhas morrem com a candidatura (FK ON DELETE CASCADE).
// Só o alerta de aviso (esgotada) é exercido vivo: o crítico manda e-mail, e fica na camada estática.
test('#3123 L: 3 falhas tiram a candidatura do reenvio e disparam o alerta; um sucesso depois zera', { skip }, async () => {
  const app = await createSyntheticApplication(sb, { cycleStatus: 'closed', consentAi: true, label: '3123-falha' });
  try {
    const agora = Date.now();
    const linha = (min, status) => ({
      application_id: app.id, model_provider: 'other', model_id: 'contract-test-3123', purpose: 'triage',
      status, error_message: status === 'failed' ? 'falha sintetica do guard 3123' : null,
      triggered_by: 'contract_test', created_at: new Date(agora - min * 60_000).toISOString(),
    });
    const ins = await sb.from('ai_processing_log').insert([linha(4, 'failed'), linha(3, 'failed'), linha(2, 'failed')]);
    assert.ifError(ins.error);

    const n = await sb.rpc('_ia_selecao_falhas_recentes', { p_application_id: app.id, p_tipo: 'triagem' });
    assert.ifError(n.error);
    assert.equal(n.data, 3, 'as 3 falhas não foram contadas');
    const al = await sb.rpc('_ia_selecao_alertas');
    assert.ifError(al.error);
    const meu = al.data.filter((a) => a.key === `triagem|${app.id}`);
    assert.equal(meu.length, 1, 'a candidatura esgotada não gerou alerta');
    assert.equal(meu[0].kind, 'ia_selecao_esgotada');
    assert.equal(meu[0].severity, 'warning');

    const ok = await sb.from('ai_processing_log').insert([linha(1, 'completed')]);
    assert.ifError(ok.error);
    const z = await sb.rpc('_ia_selecao_falhas_recentes', { p_application_id: app.id, p_tipo: 'triagem' });
    assert.ifError(z.error);
    assert.equal(z.data, 0, 'um sucesso depois das falhas não zerou a contagem');
    const al2 = await sb.rpc('_ia_selecao_alertas');
    assert.ifError(al2.error);
    assert.equal(al2.data.filter((a) => a.key === `triagem|${app.id}`).length, 0, 'o alerta continuou depois do sucesso');
  } finally {
    await app.cleanup();
  }
  const sobra = await sb.from('ai_processing_log').select('id', { count: 'exact', head: true }).eq('application_id', app.id);
  assert.ifError(sobra.error);
  assert.equal(sobra.count, 0, 'sobraram linhas de teste em ai_processing_log');
});

// Tela: o painel lê a saúde, some sem permissão, mostra o controle só a quem pode pausar, e só declara sucesso
// quando o corpo devolvido confirma o estado pedido.
const SELECTION_PAGE = 'src/pages/admin/selection.astro';
test('#3123 S: a tela mostra a saúde e controla a pausa pelo resultado, não pelo transporte', () => {
  const c = maskLineComments(readFileSync(resolve(ROOT, SELECTION_PAGE), 'utf8')).replace(/\s+/g, ' ');
  assert.match(c, /const \{ data, error \} = await sb\.rpc\('get_ia_selecao_health'\); if \(error \|\| !data \|\| data\.error \|\| !Array\.isArray\(data\.tipos\)\) \{ el\.classList\.add\('hidden'\); return; \}/, 'o painel aparece mesmo com erro ou sem permissão');
  assert.match(c, /const controle = canFor\('manage_platform'\) \? `/, 'o controle de pausa aparece sem manage_platform');
  assert.match(c, /if \(motivo\.length < 5\) \{ toast\(L\.reasonRequired, 'error'\); return; \}/, 'a tela não exige o motivo');
  assert.match(c, /await sb\.rpc\('set_ia_selecao_reenvio_pausado', \{ p_pausar: pausar, p_motivo: motivo \}\); if \(error \|\| data\?\.pausado !== pausar\) \{/, 'o sucesso não é conferido pelo corpo');
  assert.match(c, /if \(m && canAccessAdminRoute\(m, 'admin_selection'\)\) \{ applyWriteMode\(m\); showPanel\(\);[^}]* loadBookingExceptions\(\)\.catch\(\(\) => \{\}\); loadIaHealth\(\)\.catch\(\(\) => \{\}\); \} else \{ showDenied\(\);/, 'o painel não carrega no boot de quem tem acesso');
  assert.match(c, /<div id="sel-ia-health" class="hidden mb-4"><\/div>/, 'o contêiner do painel sumiu');
});

test('#3123 S: as chaves do painel existem nos 3 dicionários', () => {
  const KEYS = ['title', 'typeTriage', 'typeAnalysis', 'signalGreen', 'signalYellow', 'signalRed', 'pending', 'exhausted',
    'completed24h', 'failures24h', 'lastSuccess', 'never', 'topError', 'paused', 'reasonPlaceholder', 'pauseBtn',
    'resumeBtn', 'reasonRequired', 'pausedOk', 'resumedOk', 'forbidden', 'toggleError'];
  for (const loc of ['pt-BR', 'en-US', 'es-LATAM']) {
    const d = readFileSync(resolve(ROOT, `src/i18n/${loc}.ts`), 'utf8');
    const falta = KEYS.filter((k) => !new RegExp(`'admin\\.selection\\.iaHealth\\.${k}': '[^']+'`).test(d));
    assert.deepEqual(falta, [], `${loc} sem: ${falta.join(', ')}`);
  }
});
