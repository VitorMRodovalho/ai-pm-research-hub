/**
 * Contract: #3261 lacuna 1 — o dono da vaga configura sozinho, em /minhas-vagas, a própria agenda de
 * entrevistas e as perguntas da linha na rubrica de fit.
 *
 * O que decide, e cada peça pode sumir sozinha:
 *   1. set_my_interview_booking_url só grava para quem é dono da entrevista ou líder ativo de vaga
 *      line_pilot; os demais recebem Unauthorized ANTES de qualquer escrita;
 *   2. só aceita o link público do Google (calendar.app.google/<id>), recusando antes do UPDATE;
 *   3. grava só na linha de quem chama e deixa registro em admin_audit_log;
 *   4. get_my_opening_setup lista só as vagas line_pilot do dono ou do líder, com o portão da
 *      iniciativa confidencial (ADR-0105), e diz se a rubrica de fit está travada;
 *   5. a sonda passa a ler a agenda do dono de vaga, senão o link salvo nunca é verificado;
 *   6. a tela devolve os critérios comuns INTACTOS ao salvar (decisão do GP, 11/12/2026: são da gestão).
 *
 * Exercido ao vivo em 11/12/2026, transação descartada: o dono da 76080 leu 1 vaga com a rubrica v1
 * destravada; link da barra do navegador -> invalid_booking_url; link público -> changed=true e 1
 * registro de auditoria; repetir -> changed=false; controle, membro ativo sem vaga -> 0 vagas e
 * Unauthorized na escrita. Depois do ROLLBACK, 0 links e 0 registros restaram.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const corpo = (fn) => maskLineComments(latestFunctionCapture(ROOT, fn).body);
const ler = (p) => readFileSync(resolve(ROOT, p), 'utf8');

describe('#3261 set_my_interview_booking_url', () => {
  const sql = corpo('set_my_interview_booking_url');

  it('recusa quem não é dono nem líder de vaga line_pilot, antes de escrever', () => {
    const m = sql.match(
      /IF\s+NOT\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+public\.vep_opportunities\s+vo\s+WHERE\s+vo\.evaluation_track\s*=\s*'line_pilot'\s+AND\s*\(\s*vo\.interview_owner_member_id\s*=\s*v_caller\s+OR\s+EXISTS\s*\([^)]*e\.role\s*=\s*'leader'\s+AND\s+e\.status\s*=\s*'active'\s*\)\s*\)\s*\)\s*THEN\s+RETURN\s+jsonb_build_object\('error',\s*'Unauthorized'\)/,
    );
    assert.ok(m, 'a recusa de quem não é dono nem líder sumiu ou mudou');
    assert.ok(m.index < sql.search(/UPDATE\s+public\.members/), 'a recusa vem antes do UPDATE');
  });

  it('aceita só o link público calendar.app.google e recusa antes do UPDATE', () => {
    const m = sql.match(/IF\s+v_url\s+IS\s+NOT\s+NULL\s+AND\s+v_url\s+!~\s+'\^https:\/\/calendar\\\.app\\\.google\/\[A-Za-z0-9\]\+\/\?\$'\s+THEN\s+RETURN\s+jsonb_build_object\('error',\s*'invalid_booking_url'\)/);
    assert.ok(m, 'a validação do formato do link sumiu ou mudou');
    assert.ok(m.index < sql.search(/UPDATE\s+public\.members/), 'a validação vem antes do UPDATE');
  });

  it('grava só na linha de quem chama e audita a troca', () => {
    assert.match(sql, /UPDATE\s+public\.members\s+SET\s+interview_booking_url\s*=\s*v_url\s+WHERE\s+id\s*=\s*v_caller\s*;/);
    assert.match(sql, /INSERT\s+INTO\s+public\.admin_audit_log[\s\S]*?'member\.interview_booking_url_self_set'[\s\S]*?jsonb_build_array\(v_antigo,\s*v_url\)/);
  });
});

describe('#3261 get_my_opening_setup', () => {
  const sql = corpo('get_my_opening_setup');

  it('lista só as vagas line_pilot do dono ou do líder ativo, com o portão da iniciativa confidencial', () => {
    assert.match(
      sql,
      /WHERE\s+vo\.evaluation_track\s*=\s*'line_pilot'\s+AND\s*\(\s*vo\.interview_owner_member_id\s*=\s*v_caller\s+OR\s+EXISTS\s*\([^)]*e\.role\s*=\s*'leader'\s+AND\s+e\.status\s*=\s*'active'\s*\)\s*\)\s+AND\s+public\.rls_can_see_initiative\(vo\.initiative_id\)/,
    );
  });

  it('diz se a rubrica de fit vigente está travada, pela mesma função que a escrita consulta', () => {
    assert.match(sql, /'locked',\s*public\._rubrica_travada\(vo\.opportunity_id,\s*'fit'\)[\s\S]*?r\.part\s*=\s*'fit'\s+ORDER\s+BY\s+r\.version\s+DESC\s+LIMIT\s+1/);
  });
});

describe('#3261 a sonda verifica a agenda do dono da vaga', () => {
  const src = ler('src/pages/api/internal/agenda-availability-probe.ts');

  it('a agenda do membro entra quando ele é do comitê OU dono de vaga', () => {
    assert.match(src, /sb\.from\('vep_opportunities'\)\.select\('interview_owner_member_id'\)/);
    assert.match(src, /const\s+donosDeVaga\s*=\s*new\s+Set\(\(donos\.data[\s\S]*?interview_owner_member_id\)\)/);
    assert.match(src, /if\s*\(\(noComite\.has\(m\.id\)\s*\|\|\s*donosDeVaga\.has\(m\.id\)\)\s*&&\s*m\.interview_booking_url\)\s*urls\.add/);
  });
});

describe('#3261 a tela de /minhas-vagas', () => {
  const src = ler('src/pages/minhas-vagas.astro');

  it('devolve os critérios comuns intactos, da versão vigente, ao salvar a rubrica', () => {
    assert.match(src, /const\s+COMUNS\s*=\s*new\s+Set\(\['disponibilidade',\s*'agenda_e_fuso',\s*'idioma'\]\)/);
    assert.match(src, /const\s+comuns\s*=\s*\(vaga\?\.fit\?\.items\s*\|\|\s*\[\]\)\.filter\(\(it:\s*any\)\s*=>\s*COMUNS\.has\(String\(it\.key\)\)\)/);
    assert.match(src, /const\s+itens\s*=\s*\[\.\.\.comuns,\s*\.\.\.daLinha\];[\s\S]*?sb\.rpc\('save_selection_rubric',\s*\{\s*p_opportunity_id:\s*id,\s*p_part:\s*'fit',\s*p_items:\s*itens\s*\}\)/);
  });

  it('só os critérios da linha viram campo editável', () => {
    assert.match(src, /itens\.filter\(\(it\)\s*=>\s*!COMUNS\.has\(String\(it\.key\)\)\)\.map\(itemEditavel\)/);
    assert.match(src, /itens\.filter\(\(it\)\s*=>\s*COMUNS\.has\(String\(it\.key\)\)\)\.map\(itemLido\)/);
  });

  it('o link recusado vira a explicação de onde copiar, não um erro genérico', () => {
    assert.match(src, /sb\.rpc\('set_my_interview_booking_url',\s*\{\s*p_url:\s*valor\s*\}\);\s*if\s*\(data\?\.error\s*===\s*'invalid_booking_url'\)\s*\{\s*aviso\(msg,\s*S\.invalidUrl,\s*false\);\s*return;\s*\}/);
  });

  it('o cartão só aparece para quem a RPC devolve ao menos uma vaga', () => {
    assert.match(src, /if\s*\(error\s*\|\|\s*data\?\.error\s*\|\|\s*!Array\.isArray\(data\?\.openings\)\s*\|\|\s*data\.openings\.length\s*===\s*0\)\s*\{\s*\$\('mv-setup'\)\?\.classList\.add\('hidden'\);\s*return;\s*\}/);
  });
});
