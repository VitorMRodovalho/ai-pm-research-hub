// #3474: nas vagas de apoio a IA recebia a pergunta sobre filiacao sem a resposta e acusava omissao.
//   A. o modulo comum: campo enviado leva o nome do campo; campo sem coluna leva o aviso; a copia da carta cai;
//   B. as tres funcoes, com buildUserPrompt EXERCIDO: na vaga de apoio a resposta chega e a copia nao; na de
//      pesquisa o prompt e o mesmo de antes (sem filiacao, com a razao como esta no banco);
//   C. todo campo da lista do modulo chega de fato ao prompt das tres funcoes, e e lido no SELECT;
//   D. banco: campo perguntado por vaga de apoio fora da lista nao tem coluna (senao o aviso mentiria).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import {
  AVISO_NAO_IMPORTADA, CAMPOS_NO_PROMPT_DE_APOIO, linhaDaPergunta, razaoSemCopiaDaCarta,
} from '../../supabase/functions/_shared/vaga-apoio.ts';

const EFS = ['pmi-ai-analyze', 'pmi-ai-triage', 'pmi-ai-briefing'];
const fonte = (ef) => readFileSync(`supabase/functions/${ef}/index.ts`, 'utf8');

/** Recorta uma funcao de topo do arquivo (da assinatura ate a chave na coluna zero). */
function recorta(src, nome) {
  const m = src.match(new RegExp(`^function ${nome}\\([\\s\\S]*?^}`, 'm'));
  assert.ok(m, `${nome} nao encontrada`);
  return m[0];
}

function montador(ef) {
  const src = fonte(ef);
  const ts = `${recorta(src, 'blocoDaVaga')}\n${recorta(src, 'buildUserPrompt')}`;
  const js = stripTypeScriptTypes(ts);
  return new Function('linhaDaPergunta', 'razaoSemCopiaDaCarta', 'CV_TEXT_MAX_CHARS', `${js}\nreturn buildUserPrompt;`)(
    linhaDaPergunta, razaoSemCopiaDaCarta, 12000);
}

const vazio = Object.fromEntries(['linkedin_url', 'credly_url', 'cv_extracted_text', ...CAMPOS_NO_PROMPT_DE_APOIO].map((c) => [c, null]));
const APP = {
  ...vazio, applicant_name: 'Pessoa Teste', role_applied: 'researcher',
  motivation_letter: 'CARTA-X', reason_for_applying: 'CARTA-X ', chapter_affiliation: 'FILIACAO-X',
};
const VAGA = {
  title: 'Vaga de apoio', time_commitment: '6 horas', triage_profile: 'apoio',
  essay_mapping: {
    1: { field: 'chapter_affiliation', question: 'Filiado?' },
    2: { field: 'conflict_declaration', question: 'Conflito?' },
  },
};

test('#3474 A: o modulo comum', () => {
  assert.equal(linhaDaPergunta({ field: 'chapter_affiliation', question: 'Q' }), '- Q [chapter_affiliation]');
  assert.equal(linhaDaPergunta({ field: 'conflict_declaration', question: 'Q' }), `- Q [${AVISO_NAO_IMPORTADA}]`);
  assert.equal(linhaDaPergunta({ question: 'Q' }), `- Q [${AVISO_NAO_IMPORTADA}]`);
  assert.equal(razaoSemCopiaDaCarta('a ', 'a'), null);
  assert.equal(razaoSemCopiaDaCarta('b', 'a'), 'b');
  assert.equal(razaoSemCopiaDaCarta('b', null), 'b');
  assert.equal(razaoSemCopiaDaCarta(null, 'a'), null);
});

for (const ef of EFS) {
  test(`#3474 B: ${ef}, vaga de apoio: a resposta chega e a copia da carta nao`, () => {
    const p = montador(ef)(APP, VAGA);
    assert.match(p, /- Filiado\? \[chapter_affiliation\]/);
    assert.match(p, /## Filiação ao PMI e a capítulo \[chapter_affiliation\]\nFILIACAO-X/);
    assert.ok(p.includes(`- Conflito? [${AVISO_NAO_IMPORTADA}]`));
    assert.equal(p.split('CARTA-X').length - 1, 1, 'a carta foi duas vezes');
    assert.match(montador(ef)({ ...APP, reason_for_applying: 'RAZAO-X' }, VAGA), /## Razão da aplicação\nRAZAO-X/);
  });

  test(`#3474 B: ${ef}, vaga de pesquisa: prompt como antes`, () => {
    const p = montador(ef)(APP, null);
    assert.ok(!p.includes('FILIACAO-X'), 'a filiacao entrou no prompt de pesquisa');
    if (ef === 'pmi-ai-briefing') {
      const q = montador(ef)({ ...APP, availability_declared: 'DISP-X', non_pmi_experience: 'FORA-X' }, null);
      assert.doesNotMatch(q, /DISP-X|FORA-X/, 'o roteiro de pesquisa mudou');
    }
    assert.equal(p.split('CARTA-X').length - 1, 2, 'o prompt de pesquisa mudou');
    assert.match(p, /# Função aplicada: researcher/);
  });

  test(`#3474 C: ${ef}: cada campo da lista chega ao prompt e e lido no SELECT`, () => {
    const select = fonte(ef).match(/"(id, applicant_name, [^"]*vep_opportunity_id)"/);
    assert.ok(select, 'SELECT da candidatura nao encontrado');
    const colunas = select[1].split(', ');
    for (const campo of CAMPOS_NO_PROMPT_DE_APOIO) {
      const p = montador(ef)({ ...vazio, applicant_name: 'P', role_applied: 'r', [campo]: 'MARCA-Z' }, VAGA);
      assert.ok(p.includes('MARCA-Z'), `${campo} esta na lista e nao chega ao prompt`);
      assert.ok(colunas.includes(campo), `${campo} nao e lido do banco`);
    }
  });
}

const URL_BASE = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

test('#3474 D (banco): pergunta de vaga de apoio fora da lista nao tem coluna',
  { skip: URL_BASE && KEY ? false : 'sem credencial de banco' }, async () => {
    const headers = { apikey: KEY, Authorization: `Bearer ${KEY}` };
    const ler = (q) => fetch(`${URL_BASE}/rest/v1/${q}`, { headers });
    const r = await ler('vep_opportunities?select=opportunity_id,essay_mapping&triage_profile=eq.apoio');
    assert.equal(r.status, 200);
    const vagas = await r.json();
    assert.ok(vagas.length > 0, 'nenhuma vaga de apoio lida');
    const campos = new Set(vagas.flatMap((v) => Object.values(v.essay_mapping ?? {}).map((q) => q.field)).filter(Boolean));
    assert.ok(campos.has('chapter_affiliation'), 'controle: a leitura nao trouxe os campos');
    const controle = await ler('selection_applications?select=chapter_affiliation&limit=0');
    assert.equal(controle.status, 200, 'controle: coluna que existe');
    for (const c of campos) {
      if (CAMPOS_NO_PROMPT_DE_APOIO.includes(c)) continue;
      const x = await ler(`selection_applications?select=${encodeURIComponent(c)}&limit=0`);
      assert.equal(x.status, 400, `${c} tem coluna e a IA nao recebe a resposta`);
      assert.equal((await x.json()).code, '42703', `${c}: erro diferente de coluna inexistente`);
    }
  });
