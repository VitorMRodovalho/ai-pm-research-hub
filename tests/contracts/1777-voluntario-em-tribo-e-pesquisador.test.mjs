/**
 * #1777: voluntário incluído à mão em tribo de pesquisa entra como pesquisador.
 *
 * volunteer/participant não tem write_board: a pessoa entra na tribo e não escreve nos próprios cards. A tela da
 * iniciativa e o MCP mandam 'participant' por padrão, então quem converte é manage_initiative_engagement.
 *  (1) corpo: incluir e trocar papel gravam 'researcher' sob as três condições, e a troca responde o papel gravado.
 *  (2) banco: nenhum vínculo ativo volunteer/participant em research_tribe, por porta nenhuma.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';

const URL_ = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const skip = URL_ && KEY ? false : 'Skipped: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY required';
const DIR = resolve(process.cwd(), 'supabase/migrations');

function corpoAtual() {
  let corpo = null;
  for (const f of readdirSync(DIR).filter((n) => n.endsWith('.sql')).sort()) {
    const m = readFileSync(resolve(DIR, f), 'utf8')
      .match(/CREATE OR REPLACE FUNCTION public\.manage_initiative_engagement\([\s\S]*?AS (\$\w*\$)([\s\S]*?)\1/);
    if (m) corpo = m[2];
  }
  assert.ok(corpo, 'corpo de manage_initiative_engagement encontrado');
  return corpo.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');
}

const conversao = (kind) =>
  `CASE WHEN ${kind} = 'volunteer' AND p_role = 'participant' AND v_initiative.kind = 'research_tribe' THEN 'researcher' ELSE p_role END`;

test('#1777: incluir voluntário em tribo como participante grava pesquisador', () => {
  assert.ok(corpoAtual().includes(
    `IF p_action = 'add' THEN`) && corpoAtual().includes(
    `VALUES (p_person_id, p_initiative_id, p_kind, ${conversao('p_kind')}, 'active',`),
  'o papel inserido passa pela conversão');
});

test('#1777: trocar o papel para participante grava pesquisador e responde o papel gravado', () => {
  const ramo = corpoAtual().match(/ELSIF p_action = 'update_role' THEN (.*?) ELSE RETURN/);
  assert.ok(ramo, 'ramo update_role encontrado');
  assert.ok(ramo[1].startsWith(`UPDATE engagements SET role = ${conversao('kind')}, updated_at = now() WHERE`),
    'a troca passa pela conversão, pelo vínculo da linha e não pelo parâmetro');
  assert.match(ramo[1], /'new_role', v_engagement\.role\)/, 'a resposta é o papel gravado');
});

test('#1777 banco: nenhum voluntário ativo em tribo de pesquisa com papel sem escrita no quadro', { skip }, async () => {
  const sb = createClient(URL_, KEY, { auth: { persistSession: false } });
  const ler = async (papel) => {
    const { count, error } = await sb.from('engagements')
      .select('id, initiatives!inner(kind)', { count: 'exact', head: true })
      .eq('kind', 'volunteer').eq('status', 'active').eq('role', papel).eq('initiatives.kind', 'research_tribe');
    assert.ok(!error, `leitura sem erro: ${error?.message}`);
    return count;
  };
  assert.ok(await ler('researcher') > 0, 'controle: a mesma leitura enxerga os pesquisadores');
  assert.equal(await ler('participant'), 0, 'volunteer/participant em tribo não escreve nos próprios cards');
});
