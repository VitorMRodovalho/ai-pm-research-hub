/**
 * #3464: aceitar convite e aprovar pedido de iniciativa criam o vínculo.
 *
 * engagements.granted_by referencia persons(id). As duas funções gravavam o id do MEMBRO e o INSERT falhava sempre.
 * O guard lê a definição mais recente de cada uma e casa a coluna com o valor inserido, pela posição.
 * O papel segue a #1777: voluntário em tribo de pesquisa entra como researcher.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const DIR = resolve(process.cwd(), 'supabase/migrations');

function corpoAtual(fn) {
  let corpo = null;
  const re = new RegExp(`CREATE OR REPLACE FUNCTION (?:public\\.)?${fn}\\([\\s\\S]*?AS (\\$\\w*\\$)([\\s\\S]*?)\\1`, 'g');
  for (const f of readdirSync(DIR).filter((n) => n.endsWith('.sql')).sort()) {
    for (const m of readFileSync(resolve(DIR, f), 'utf8').matchAll(re)) corpo = m[2];
  }
  assert.ok(corpo, `corpo de ${fn} encontrado`);
  return corpo.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');
}

// Separa por vírgula só no nível de fora dos parênteses.
function partes(txt) {
  const out = [];
  let nivel = 0;
  let atual = '';
  for (const c of txt) {
    if (c === '(') nivel += 1;
    if (c === ')') nivel -= 1;
    if (c === ',' && nivel === 0) { out.push(atual.trim()); atual = ''; } else atual += c;
  }
  return [...out, atual.trim()];
}

function inserido(fn) {
  const m = corpoAtual(fn).match(/INSERT INTO public\.engagements \(([^)]*)\) VALUES \((.*?)\) RETURNING id INTO v_engagement_id/);
  assert.ok(m, `INSERT do vínculo encontrado em ${fn}`);
  const colunas = partes(m[1]);
  const valores = partes(m[2]);
  assert.equal(valores.length, colunas.length, 'cada coluna tem um valor');
  return Object.fromEntries(colunas.map((c, i) => [c, valores[i]]));
}

const PAPEL = "CASE WHEN v_invitation.kind_scope = 'volunteer' AND EXISTS (SELECT 1 FROM public.initiatives i "
  + "WHERE i.id = v_invitation.initiative_id AND i.kind = 'research_tribe') THEN 'researcher' ELSE 'participant' END";

test('#3464: aceitar convite grava a pessoa de quem convidou e o papel da #1777', () => {
  const v = inserido('respond_to_initiative_invitation');
  assert.equal(v.granted_by, '(SELECT m.person_id FROM public.members m WHERE m.id = v_invitation.inviter_member_id)');
  assert.equal(v.role, PAPEL);
});

test('#3464: aprovar pedido grava a pessoa de quem aprovou e o papel da #1777', () => {
  const v = inserido('review_initiative_request');
  assert.equal(v.granted_by, 'v_caller_person_id');
  assert.equal(v.role, PAPEL);
  assert.match(corpoAtual('review_initiative_request'),
    /SELECT m\.id, m\.person_id INTO v_caller_member_id, v_caller_person_id FROM public\.members m WHERE m\.auth_id = auth\.uid\(\)/,
    'v_caller_person_id é a pessoa de quem chama');
});

test('#3464: a trava da #1254 contra o autoaceite continua no corpo atual, antes do vínculo', () => {
  const c = corpoAtual('respond_to_initiative_invitation');
  const trava = c.search(/IF p_response = 'accept' AND v_invitation\.invitee_member_id = v_invitation\.inviter_member_id THEN RAISE EXCEPTION/);
  assert.ok(trava > 0, 'trava presente');
  assert.ok(trava < c.indexOf('INSERT INTO public.engagements'), 'a trava vem antes do INSERT');
});
