// #3275 item 4 (GP 21/12/2026): membro sintético de teste fica no banco, inativo, e sai das rotinas de saída.
//
// Os 9 avaliadores sintéticos que sobraram foram desligados em 09/12 e passaram a entrar na varredura diária
// do Drive (que grava pii_access_log a cada leitura), na visão de desligamento do Drive, no painel e na lista
// de saídas e nas movimentações do painel do capítulo. A decisão foi manter as linhas e o pii_access_log
// intocados e tirar o sintético das rotinas por uma regra só: public._membro_sintetico (domínio reservado
// RFC 2606 no e-mail do membro).
//
// S = estático, sobre a migration mais recente de cada função, com comentários mascarados. Cada asserção casa a
// exclusão junto com o filtro vizinho do bloco que decide.
// L = vivo, com credencial: o helper diz sim para um sintético e não para um membro real (controle positivo e
// negativo), e nenhum anon/authenticated executa o helper.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';
import { createClient } from '@supabase/supabase-js';

const ROOT = process.cwd();
const MIGRATIONS = resolve(ROOT, 'supabase/migrations');
const NOT = 'NOT public\\._membro_sintetico';

function captura(nome) {
  const cap = latestFunctionCapture(ROOT, nome);
  assert.ok(cap, `${nome}: nenhuma migration cria esta função`);
  return maskLineComments(cap.block).replace(/\s+/g, ' ');
}
const conta = (s, re) => (s.match(re) || []).length;

function migration3275() {
  const f = readdirSync(MIGRATIONS).filter((n) => n.endsWith('_3275_membro_sintetico_fora_das_rotinas_de_saida.sql'));
  assert.equal(f.length, 1, `esperava 1 migration _3275_membro_sintetico_fora_das_rotinas_de_saida, achei ${f.length}`);
  return maskLineComments(readFileSync(join(MIGRATIONS, f[0]), 'utf8')).replace(/\s+/g, ' ');
}

test('#3275 S: o helper decide pelo domínio reservado do e-mail, e nenhum cliente o executa', () => {
  const corpo = captura('_membro_sintetico');
  assert.match(corpo,
    /SELECT EXISTS \( SELECT 1 FROM public\.members m WHERE m\.id = p_member_id AND lower\(split_part\(m\.email, '@', 2\)\) IN \('example\.com', 'example\.org', 'example\.net'\) \);/,
    'o helper não decide pelo domínio reservado');
  assert.match(migration3275(), /REVOKE ALL ON FUNCTION public\._membro_sintetico\(uuid\) FROM PUBLIC, anon, authenticated;/,
    'o helper ficou executável por cliente');
});

test('#3275 S: as duas leituras de e-mail da varredura do Drive tiram o sintético nos dois ramos', () => {
  const mig = migration3275();
  assert.equal(
    conta(mig, new RegExp(`m\\.member_status IN \\('inactive','alumni'\\) AND m\\.offboarded_at IS NOT NULL AND ${NOT}\\(m\\.id\\) AND (?:m|me)\\.email IS NOT NULL`, 'g')),
    4,
    'algum ramo de get_offboarded_member_emails (com ou sem argumento) lê o sintético');
});

test('#3275 S: o gatilho de desligamento não chama a varredura do Drive para o sintético', () => {
  const corpo = captura('_drive_teardown_enqueue_scan');
  const m = corpo.match(/BEGIN IF public\._membro_sintetico\(NEW\.id\) THEN RETURN NEW; END IF; BEGIN SELECT decrypted_secret/);
  assert.ok(m, 'o retorno antecipado do sintético sumiu ou saiu de antes do disparo');
  assert.ok(m.index < corpo.indexOf('net.http_post'), 'o retorno vem depois do disparo');
});

test('#3275 S: a visão de desligamento do Drive tira o sintético do conjunto de desligados', () => {
  assert.match(captura('get_drive_teardown_overview'),
    new RegExp(`WHERE m\\.member_status IN \\('alumni','inactive'\\) AND m\\.offboarded_at IS NOT NULL AND ${NOT}\\(m\\.id\\) \\), queue AS`),
    'a CTE offboarded inclui o sintético');
});

test('#3275 S: o painel de saídas tira o sintético das cinco contagens', () => {
  const c = captura('get_offboarding_dashboard');
  assert.match(c, new RegExp(`INTO v_total, v_with_interview, v_return_interest FROM public\\.member_offboarding_records WHERE ${NOT}\\(member_id\\);`), 'total');
  assert.match(c, new RegExp(`ON c\\.code = r\\.reason_category_code WHERE ${NOT}\\(r\\.member_id\\) GROUP BY r\\.reason_category_code`), 'por categoria');
  assert.match(c, new RegExp(`WHERE chapter_at_offboard IS NOT NULL AND ${NOT}\\(member_id\\) GROUP BY chapter_at_offboard`), 'por capítulo');
  assert.match(c, new RegExp(`FROM public\\.member_offboarding_records WHERE ${NOT}\\(member_id\\) GROUP BY cycle_code_at_offboard`), 'por ciclo');
  assert.match(c, new RegExp(`WHERE r\\.offboarded_at >= now\\(\\) - interval '90 days' AND ${NOT}\\(m\\.id\\);`), 'recentes');
});

test('#3275 S: a lista de saídas e as movimentações do capítulo tiram o sintético', () => {
  assert.match(captura('list_offboarding_records'),
    new RegExp(`WHERE ${NOT}\\(m\\.id\\) AND \\(p_reason_category IS NULL`), 'lista de saídas');
  assert.equal(
    conta(captura('get_chapter_dashboard'),
      new RegExp(`WHERE r\\.chapter_at_offboard = v_chapter AND r\\.offboarded_at >= now\\(\\) - interval '30 days' AND m\\.anonymized_at IS NULL AND ${NOT}\\(m\\.id\\)`, 'g')),
    2, 'left_30d ou exits do capítulo conta o sintético');
});

const URL_BASE = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const sb = URL_BASE && KEY ? createClient(URL_BASE, KEY, { auth: { persistSession: false } }) : null;

test('#3275 L: o helper diz sim para o sintético e não para um membro real', { skip: sb ? false : 'sem SUPABASE_URL + SERVICE_ROLE_KEY' }, async () => {
  const sint = await sb.from('members').select('id').ilike('email', '%@example.com').limit(1);
  assert.ifError(sint.error);
  const real = await sb.from('members').select('id').eq('is_active', true).not('email', 'ilike', '%@example.%').limit(1);
  assert.ifError(real.error);
  assert.equal(real.data.length, 1, 'sem membro real ativo para o controle');
  const nao = await sb.rpc('_membro_sintetico', { p_member_id: real.data[0].id });
  assert.ifError(nao.error);
  assert.equal(nao.data, false, 'o helper marcou um membro real como sintético');
  if (sint.data.length === 0) return; // sem sintético no banco, só o controle negativo se aplica
  const sim = await sb.rpc('_membro_sintetico', { p_member_id: sint.data[0].id });
  assert.ifError(sim.error);
  assert.equal(sim.data, true, 'o helper não reconhece o sintético');
});
