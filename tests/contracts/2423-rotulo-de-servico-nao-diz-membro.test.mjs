// tests/contracts/2423-rotulo-de-servico-nao-diz-membro.test.mjs
// Registrar em "test:structural" + "test:contracts" (#1109). So le arquivo; nao toca o banco.
/**
 * Data de VOLUNTARIADO nao se rotula como FILIACAO.
 *
 * O CASO (#2423): `get_application_pmi_profile` devolve `member_since`/`member_until` calculados de
 * `service_first_start_date`/`service_latest_end_date` — datas de voluntariado. A tela rotulava
 * isso como "Membro desde / Ate", e o tooltip do selo dizia, literalmente,
 * `Membro PMI ativo (service_latest_end_date >= hoje)`.
 *
 * Medido em 22/09/2026 sobre 185 candidaturas: **32** apareciam como ex-membro ou desconhecido
 * tendo filiacao PMI vigente — e a filiacao real estava na MESMA linha, em `pmi_memberships`.
 *
 * A fatia 1 (26/12/2026) corrigiu a origem: `_filiacao_pmi` le `pmi_memberships`, e a ficha e o painel
 * usam a mesma funcao. As datas de servico passaram a se chamar `service_since`/`service_until`.
 *
 * ⚠️ A ASSERCAO AMARRA CONDICAO A RESULTADO, DENTRO DO BLOCO QUE RENDERIZA.
 * `PAGE.includes('Servico PMI')` ficaria verde com o rotulo de volta em "Membro desde", porque a
 * string sobrevive noutro lugar. Entao o guard RECORTA a linha que consome `identity.service_since`
 * e afirma sobre a chave que ELA usa.
 *
 * Cross-ref: #2423, #2134, `src/pages/admin/selection.astro`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';

const ROOT = process.cwd();
const PAGE = readFileSync(resolve(ROOT, 'src/pages/admin/selection.astro'), 'utf8');
const DICTS = ['pt-BR', 'en-US', 'es-LATAM'].map((l) => ({
  lang: l, corpo: readFileSync(resolve(ROOT, `src/i18n/${l}.ts`), 'utf8'),
}));

/**
 * Recorta a linha que RENDERIZA um campo — o bloco que decide o rotulo daquele valor.
 *
 * ⚠️ Recebe `page` por PARAMETRO. A primeira versao lia a constante do modulo, e por isso a
 * mutacao nao chegava ao avaliador: o teste de mutacao passava o corpo adulterado e a funcao
 * julgava o original, devolvendo lista vazia. Isso e exatamente "mutacao que nao passa pelo
 * avaliador e parafrase" — e foi o proprio teste de mutacao que achou, nao a leitura.
 */
function linhaQueRenderiza(page, campo) {
  return page.split('\n').filter((l) => l.includes(campo) && l.includes('T.modal.'));
}

export function violacoes({ page, dicts }) {
  const v = [];

  // 1. Quem exibe um campo de SERVICO nao pode rotula-lo com uma chave que diz "Member".
  for (const campo of ['identity.service_since', 'identity.service_until', 'pmiC.service_since', 'pmiC.service_until']) {
    const linhas = linhaQueRenderiza(page, campo);
    if (!linhas.length) { v.push(`nada renderiza ${campo}: o guard ficou sem objeto (#2423)`); continue; }
    for (const l of linhas) {
      const chave = (l.match(/T\.modal\.(\w+)/) || [])[1] || '(sem chave)';
      if (!/Service/i.test(chave)) {
        v.push(`${campo} e data de VOLUNTARIADO e esta rotulado por "${chave}", que nao diz servico (#2423)`);
      }
    }
  }

  // 1b. A tela nao le mais member_since: o PMI nao informa inicio de filiacao.
  if (/(identity|pmiC)\.member_since/.test(page)) v.push('a tela voltou a ler member_since, que nao tem fonte (#2423)');

  // 2. Nenhum tooltip pode afirmar data de servico como criterio de filiacao.
  for (const m of page.matchAll(/title="([^"]*service_latest_end_date[^"]*)"/g)) {
    const t = m[1];
    if (!/PROVISORIO|voluntariado|NAO significa/i.test(t)) {
      v.push(`tooltip afirma servico como filiacao sem ressalva: "${t.slice(0, 80)}" (#2423)`);
    }
  }
  if (/title="Membro PMI (ativo|passado) \(/.test(page)) {
    v.push('o tooltip voltou a afirmar "Membro PMI ativo/passado" a partir de servico (#2423)');
  }

  // 3. O fato disponivel no payload nao pode ser descartado no render.
  if (!/m\.expiryDate/.test(page)) {
    v.push('o render de capitulos descarta m.expiryDate — a filiacao real esta no payload e some na tela (#2423)');
  }

  // 4. Paridade i18n da chave nova, nos TRES dicionarios.
  for (const { lang, corpo } of dicts) {
    if (!corpo.includes('admin.selection.modal.pmiProfileMembershipUntil')) {
      v.push(`${lang}: falta a chave pmiProfileMembershipUntil (regra das 3 traducoes)`);
    }
    for (const k of ['pmiFiliacaoVigente', 'pmiFiliacaoNaoConfirmada', 'pmiFiliacaoVigenteDica', 'pmiFiliacaoNaoConfirmadaDica']) {
      if (!corpo.includes(`'admin.selection.modal.${k}': '`)) v.push(`${lang}: falta a chave ${k} (regra das 3 traducoes)`);
      if (!page.includes(`\${esc(T.modal.${k})}`)) v.push(`o selo de filiacao nao usa a chave ${k}: texto fixo num idioma so (#2423)`);
    }
    if (/admin\.selection\.modal\.(pmiProfileMemberSince|pmiProfileMemberUntil|phaseBMemberSince|phaseBMemberUntil)/.test(corpo)) {
      v.push(`${lang}: chave com nome "Member" voltou para um rotulo de servico (#2423)`);
    }
  }
  return v;
}

test('#2423 — a tela nao chama de filiacao o que e voluntariado', () => {
  // Controle positivo: a pagina precisa estar sendo lida de verdade.
  assert.ok(PAGE.length > 50_000, `controle positivo: selection.astro veio com ${PAGE.length} bytes`);
  assert.equal(DICTS.length, 3, 'os 3 dicionarios tem de ser lidos');
  assert.deepEqual(violacoes({ page: PAGE, dicts: DICTS }), []);
});

test('#2423 mutacao — o detector reprova cada defeito, pela MESMA funcao', () => {
  const dictsOk = DICTS.map((d) => ({ ...d }));

  // Mutacao 1 — o rotulo volta a dizer "Membro desde" para um campo de servico.
  const p1 = PAGE.replace(/T\.modal\.pmiProfileServiceSince/g, 'T.modal.pmiProfileMemberSince');
  assert.notEqual(p1, PAGE, 'a mutacao 1 precisa ter MUDADO o corpo');
  assert.match(violacoes({ page: p1, dicts: dictsOk }).join(' | '), /nao diz servico/,
    'mutacao 1: rotulo de membro sobre campo de servico tem de reprovar');

  // Mutacao 2 — o tooltip volta a afirmar filiacao a partir de servico.
  const p2 = PAGE.replace(/title="\$\{esc\(T\.modal\.pmiFiliacaoVigenteDica\)\}"/,
                          'title="Membro PMI ativo (service_latest_end_date >= hoje)"');
  assert.notEqual(p2, PAGE, 'a mutacao 2 precisa ter MUDADO o corpo');
  const v2 = violacoes({ page: p2, dicts: dictsOk }).join(' | ');
  assert.match(v2, /tooltip afirma servico como filiacao|voltou a afirmar/,
    'mutacao 2: o tooltip sem ressalva tem de reprovar');

  // Mutacao 3 — o fato volta a ser descartado no render.
  const p3 = PAGE.replace(/m\.expiryDate/g, 'm.nada');
  assert.match(violacoes({ page: p3, dicts: dictsOk }).join(' | '), /descarta m\.expiryDate/,
    'mutacao 3: descartar o vencimento no render tem de reprovar');

  // Mutacao 4 — um dicionario perde a chave nova (a regra das 3 traducoes).
  const d4 = DICTS.map((d, i) => i === 1 ? { ...d, corpo: d.corpo.replace(/admin\.selection\.modal\.pmiProfileMembershipUntil/g, 'x') } : d);
  assert.match(violacoes({ page: PAGE, dicts: d4 }).join(' | '), /falta a chave pmiProfileMembershipUntil/,
    'mutacao 4: paridade i18n quebrada tem de reprovar');

  // Mutacao 5: o texto do selo volta a ser fixo em portugues.
  const p5 = PAGE.replace('${esc(T.modal.pmiFiliacaoVigente)}', 'Filiação PMI vigente');
  assert.notEqual(p5, PAGE, 'a mutacao 5 precisa ter MUDADO o corpo');
  assert.match(violacoes({ page: p5, dicts: dictsOk }).join(' | '), /texto fixo num idioma so/);

  // Controle sem mutacao, no fim: o estado real continua limpo.
  assert.deepEqual(violacoes({ page: PAGE, dicts: DICTS }), [], 'controle final sem mutacao');
});

// ── Fatia 1: a origem do selo no banco ──────────────────────────────────────────────────────────────────────────
const MIG_DIR = resolve(ROOT, 'supabase/migrations');
const ARQUIVOS = readdirSync(MIG_DIR).filter((f) => f.endsWith('.sql')).sort();
/** Corpo mais recente da funcao, sem comentarios. */
function corpoAtual(fn) {
  const re = new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\b[\\s\\S]*?AS (\\$\\w*\\$)([\\s\\S]*?)\\1`);
  for (const f of [...ARQUIVOS].reverse()) {
    const m = readFileSync(resolve(MIG_DIR, f), 'utf8').match(re);
    if (m) return m[2].replace(/--[^\n]*/g, '');
  }
  return '';
}

test('#2423 fatia 1 — filiacao vem do PMI nos dois leitores, e servico tem o nome dele', () => {
  for (const [fn, a] of [['get_application_pmi_profile', 'v_app'], ['get_selection_dashboard', 'a']]) {
    const c = corpoAtual(fn);
    assert.ok(c.length > 1000, `controle positivo: corpo de ${fn}`);
    assert.match(c, new RegExp(
      `'member_status', public\\._filiacao_pmi\\(${a}\\.pmi_id, ${a}\\.pmi_memberships\\)->>'status',\\s+'member_since', NULL,\\s+`
      + `'member_until', public\\._filiacao_pmi\\(${a}\\.pmi_id, ${a}\\.pmi_memberships\\)->>'until',\\s+`
      + `'service_since', ${a}\\.service_first_start_date,\\s+'service_until', ${a}\\.service_latest_end_date,`), fn);
  }
  assert.match(corpoAtual('get_selection_dashboard'),
    /'with_pmi_member_active', \(SELECT count\(\*\) FROM public\.selection_applications WHERE cycle_id = v_cycle_id AND public\._filiacao_pmi\(pmi_id, pmi_memberships\)->>'status' = 'active'\)/);
  assert.match(corpoAtual('_filiacao_pmi'),
    /'status', CASE WHEN coalesce\(bool_or\(ate IS NULL OR ate >= CURRENT_DATE\), false\) THEN 'active' ELSE 'unknown' END,\s+'until', max\(ate\) FILTER \(WHERE ate >= CURRENT_DATE\)/);
});

const URL_ = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
test('#2423 viva — vencida, vazia e sem PMI ID dao unknown; vigente da active', { skip: !(URL_ && KEY) && 'sem credencial do banco' }, async () => {
  const sb = createClient(URL_, KEY, { auth: { persistSession: false } });
  const ler = async (id, m) => {
    const { data, error } = await sb.rpc('_filiacao_pmi', { p_pmi_id: id, p_memberships: m });
    assert.equal(error, null);
    return data;
  };
  const vigente = [{ chapterName: 'X', expiryDate: '31 Oct 2020' }, { chapterName: 'Y', expiryDate: '31 Dec 2099' }];
  assert.deepEqual(await ler('1', vigente), { status: 'active', until: '2099-12-31' }, 'controle positivo');
  for (const [id, m] of [['1', [vigente[0]]], ['1', []], ['1', null], ['', vigente]]) {
    assert.deepEqual(await ler(id, m), { status: 'unknown', until: null });
  }
});
