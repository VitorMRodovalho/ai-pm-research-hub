// #3343 opção A1 (GP 20/12/2026): a candidatura de vaga de apoio sai de tudo que usa o corte de pesquisador.
//
// A importação do VEP grava role_applied = 'researcher' em toda vaga geral, então a vaga de apoio entrava na
// coorte do PERT, no ranking de pesquisador, na mediana do corte automático de status e nos dois convites
// automáticos (corte e vídeo cedo). A vaga de apoio decide pelo piso próprio, pela gestão. O critério de
// "vaga de apoio" é um só, lido na vaga: public._vaga_de_apoio (vep_opportunities.triage_profile = 'apoio').
//
// S = estático, sobre a migration mais recente de cada função (mascarando comentários). Cada asserção casa a
// exclusão DENTRO do bloco que decide, junto com o filtro vizinho, para não passar com a cláusula em outro lugar.
// L = vivo, com credencial: o helper diz sim na vaga de apoio e não na de pesquisa, e nenhuma candidatura de
// apoio de ciclo ativo carrega carimbo de corte, com a de pesquisa carimbada como controle positivo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';
import { dbFetch } from '../helpers/db-fetch.mjs';

const ROOT = process.cwd();
const MIGRATIONS = resolve(ROOT, 'supabase/migrations');
const URL_BASE = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const AP = 'AND NOT public\\._vaga_de_apoio';

function captura(nome) {
  const cap = latestFunctionCapture(ROOT, nome);
  assert.ok(cap, `${nome}: nenhuma migration cria esta função`);
  return maskLineComments(cap.block).replace(/\s+/g, ' ');
}

const conta = (s, re) => (s.match(re) || []).length;

function migration3343() {
  const f = readdirSync(MIGRATIONS).filter((n) => n.endsWith('_3343_apoio_fora_do_corte_de_pesquisador.sql'));
  assert.equal(f.length, 1, `esperava 1 migration _3343_apoio_fora_do_corte_de_pesquisador, achei ${f.length}`);
  return maskLineComments(readFileSync(join(MIGRATIONS, f[0]), 'utf8')).replace(/\s+/g, ' ');
}

test('#3343 S: o helper lê o perfil da vaga, e nenhum cliente o executa', () => {
  const corpo = captura('_vaga_de_apoio');
  assert.match(corpo,
    /SELECT EXISTS \( SELECT 1 FROM public\.selection_applications sa JOIN public\.vep_opportunities vo ON vo\.opportunity_id = sa\.vep_opportunity_id WHERE sa\.id = p_application_id AND vo\.triage_profile = 'apoio' \);/,
    'o helper não decide pela triage_profile da vaga da candidatura');
  assert.match(migration3343(), /REVOKE ALL ON FUNCTION public\._vaga_de_apoio\(uuid\) FROM PUBLIC, anon, authenticated;/,
    'o helper ficou executável por cliente');
});

test('#3343 S: o corte PERT tira a vaga de apoio da coorte e dos três carimbos', () => {
  const corpo = captura('_compute_pert_cutoff_core');
  assert.match(corpo,
    new RegExp(`AND sa\\.role_applied = p_role AND public\\._na_avaliacao_geral\\(sa\\.id\\) ${AP}\\(sa\\.id\\) AND \\(NOT p_filter_active_only`),
    'a coorte do corte inclui a vaga de apoio');
  assert.equal(conta(corpo, new RegExp(`WHERE cycle_id = p_cycle_id AND role_applied = p_role AND public\\._na_avaliacao_geral\\(id\\) ${AP}\\(id\\);`, 'g')), 3,
    'algum carimbo do corte cai na vaga de apoio');
});

test('#3343 S: o convite de corte automático não pega a vaga de apoio', () => {
  const corpo = captura('_selection_cutoff_pending_cron');
  assert.match(corpo,
    new RegExp(`AND c\\.status = 'open' AND public\\._na_avaliacao_geral\\(a\\.id\\) ${AP}\\(a\\.id\\) ORDER BY a\\.objective_score_avg DESC LIMIT 50 LOOP`),
    'a seleção do cron inclui a vaga de apoio');
});

test('#3343 S: o convite cedo para o vídeo recusa a vaga de apoio, antes do papel e do corte', () => {
  const corpo = captura('_motivo_sem_convite_cedo');
  const m = corpo.match(/WHEN NOT public\._na_avaliacao_geral\(p_application_id\) THEN 'NOT_GENERAL_TRACK' WHEN public\._vaga_de_apoio\(p_application_id\) THEN 'SUPPORT_POSTING' WHEN v_app\.role_applied IS DISTINCT FROM 'researcher' THEN 'NOT_RESEARCHER'/);
  assert.ok(m, 'a recusa da vaga de apoio sumiu ou saiu da ordem');
  assert.ok(m.index < corpo.indexOf("THEN 'BELOW_CUTOFF_PLUS_MARGIN'"), 'a recusa vem depois da comparação com o corte');
});

test('#3343 S: a mudança automática de status não move a vaga de apoio pela objetiva, e a mediana é sem apoio', () => {
  const corpo = captura('recompute_application_status');
  assert.match(corpo,
    new RegExp(`WHERE objective_score_avg IS NOT NULL AND role_applied = 'researcher' AND public\\._na_avaliacao_geral\\(id\\) ${AP}\\(id\\) GROUP BY cycle_id`),
    'a mediana do corte inclui a vaga de apoio');
  assert.match(corpo, /\(f\.id IS NOT NULL\) AS fully_scored, public\._vaga_de_apoio\(a\.id\) AS apoio FROM public\.selection_applications a/,
    'a base das transições não carrega o marcador de apoio');
  assert.match(corpo,
    /WHEN obj_n >= min_evaluators AND objective_score_avg IS NOT NULL AND NOT apoio THEN CASE WHEN cutoff > 0 AND objective_score_avg < cutoff THEN 'objective_cutoff' ELSE 'interview_pending' END/,
    'a vaga de apoio ainda sai da objetiva sozinha (corte ou entrevista)');
});

test('#3343 S: os rankings de pesquisador tiram a vaga de apoio', () => {
  const recalc = captura('recalculate_cycle_rankings');
  assert.match(recalc,
    new RegExp(`AND a\\.role_applied = 'researcher' AND a\\.research_score IS NOT NULL AND a\\.status NOT IN \\('withdrawn','rejected','cancelled'\\) AND public\\._na_avaliacao_geral\\(a\\.id\\) ${AP}\\(a\\.id\\) AND NOT EXISTS`),
    'recalculate_cycle_rankings: a trilha de pesquisador inclui a vaga de apoio');
  const live = captura('get_selection_rankings');
  assert.match(live,
    new RegExp(`AND a\\.role_applied = 'researcher' AND a\\.research_score IS NOT NULL AND a\\.status NOT IN \\('withdrawn','rejected','cancelled','merged'\\) AND public\\._na_avaliacao_geral\\(a\\.id\\) ${AP}\\(a\\.id\\) AND NOT EXISTS`),
    'get_selection_rankings: a trilha de pesquisador inclui a vaga de apoio');
  const calc = captura('calculate_rankings');
  assert.match(calc,
    new RegExp(`INTO v_p90 FROM public\\.selection_applications WHERE cycle_id = p_cycle_id AND objective_score_avg IS NOT NULL AND role_applied = 'researcher' AND status NOT IN \\('withdrawn', 'cancelled'\\) AND public\\._na_avaliacao_geral\\(id\\) ${AP}\\(id\\);`),
    'calculate_rankings: o p90 de pesquisador inclui a vaga de apoio');
  assert.match(calc, new RegExp(`'flag_convert_to_leader', CASE WHEN a\\.role_applied = 'researcher' ${AP}\\(a\\.id\\) AND a\\.objective_score_avg IS NOT NULL`),
    'calculate_rankings: a vaga de apoio pode ser marcada para virar líder');
});

test('#3343 S: a limpeza dos carimbos vale só para apoio de ciclo ativo', () => {
  const sql = migration3343();
  const m = sql.match(/UPDATE public\.selection_applications sa SET (.*?) FROM public\.selection_cycles c WHERE c\.id = sa\.cycle_id AND c\.phase IN \('evaluating', 'interviews', 'applications_open'\) AND public\._vaga_de_apoio\(sa\.id\);/);
  assert.ok(m, 'a limpeza não está presa a ciclo ativo e a vaga de apoio');
  for (const col of ['pert_target_score', 'pert_cutoff_method', 'final_score_pert_target', 'final_score_pert_cutoff_method']) {
    assert.match(m[1], new RegExp(`\\b${col} = NULL\\b`), `a limpeza não zera ${col}`);
  }
  assert.doesNotMatch(m[1], /\bstatus\s*=/i, 'a limpeza decide status de candidatura');
});

const sem = URL_BASE && KEY ? false : 'sem credencial de banco';
const H = { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } };

// selection_applications.vep_opportunity_id não tem chave estrangeira, então o PostgREST não embute a vaga:
// lê as vagas do perfil primeiro e filtra as candidaturas por elas.
async function vagas(perfil) {
  const r = await dbFetch(`${URL_BASE}/rest/v1/vep_opportunities?select=opportunity_id&triage_profile=eq.${perfil}&evaluation_track=eq.general`, H);
  assert.equal(r.status, 200, `a leitura das vagas devolveu ${r.status}`);
  const ids = (await r.json()).map((x) => x.opportunity_id);
  assert.ok(ids.length > 0, `nenhuma vaga ${perfil} na avaliação geral`);
  return `vep_opportunity_id=in.(${ids.join(',')})`;
}

async function umaCandidatura(perfil) {
  const r = await dbFetch(`${URL_BASE}/rest/v1/selection_applications?select=id&${await vagas(perfil)}&limit=1`, H);
  assert.equal(r.status, 200, `a leitura devolveu ${r.status}`);
  const rows = await r.json();
  assert.equal(rows.length, 1, `nenhuma candidatura de vaga ${perfil} para exercer o helper`);
  return rows[0].id;
}

async function helper(id) {
  const r = await dbFetch(`${URL_BASE}/rest/v1/rpc/_vaga_de_apoio`, {
    method: 'POST', headers: { ...H.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_application_id: id }),
  });
  assert.equal(r.status, 200, `o helper devolveu ${r.status}`);
  return r.json();
}

test('#3343 L: o helper diz sim na vaga de apoio e não na de pesquisa', { skip: sem }, async () => {
  assert.equal(await helper(await umaCandidatura('apoio')), true, 'o helper não reconhece a vaga de apoio');
  assert.equal(await helper(await umaCandidatura('research')), false, 'o helper marca vaga de pesquisa como apoio');
});

test('#3343 L: nenhuma candidatura de apoio de ciclo ativo tem carimbo de corte; a de pesquisa tem', { skip: sem }, async () => {
  const base = `${URL_BASE}/rest/v1/selection_applications?select=id,selection_cycles!inner(phase)`
    + '&selection_cycles.phase=in.(evaluating,interviews,applications_open)&role_applied=eq.researcher';
  const apoio = await dbFetch(`${base}&${await vagas('apoio')}&or=(pert_cutoff_method.not.is.null,final_score_pert_cutoff_method.not.is.null)`, H);
  assert.equal(apoio.status, 200, `a leitura devolveu ${apoio.status}`);
  const carimbadas = await apoio.json();
  assert.equal(carimbadas.length, 0, `candidaturas de apoio com carimbo de corte: ${JSON.stringify(carimbadas.map((x) => x.id))}`);
  // Controle positivo: a mesma consulta, na vaga de pesquisa, acha carimbo. Sem isto, um filtro quebrado
  // devolveria zero nos dois lados e o guard ficaria verde.
  const pesquisaVagas = await vagas('research');
  // Fora de ciclo ativo com nota objetiva de pesquisa (entre ciclos), o controle não tem o que achar.
  const comNota = await dbFetch(`${base}&${pesquisaVagas}&objective_score_avg=not.is.null&status=not.in.(rejected,withdrawn,cancelled,objective_cutoff,merged)&limit=1`, H);
  assert.equal(comNota.status, 200, `a leitura devolveu ${comNota.status}`);
  if ((await comNota.json()).length === 0) { console.log('[3343] sem ciclo ativo com nota de pesquisa: controle positivo não se aplica'); return; }
  const pesquisa = await dbFetch(`${base}&${pesquisaVagas}&pert_cutoff_method=not.is.null&limit=1`, H);
  assert.equal(pesquisa.status, 200, `a leitura devolveu ${pesquisa.status}`);
  assert.equal((await pesquisa.json()).length, 1, 'nenhuma candidatura de pesquisa carimbada: o controle não diz nada');
});
