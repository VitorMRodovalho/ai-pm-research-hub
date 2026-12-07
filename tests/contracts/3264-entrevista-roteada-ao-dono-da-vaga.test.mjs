/**
 * Contract: #3264 — vaga com dono declarado roteia a entrevista SÓ para o dono.
 *
 * Medido em 07/12/2026: numa vaga de grupo de estudos, 2 de 3 despachos foram para a agenda de
 * quem não conduz a vaga, porque `resolve_interview_booking_url` só conhecia o rodízio do comitê do
 * ciclo inteiro. Uma entrevista chegou a ser agendada e teve de ser cancelada.
 *
 * O que decide, e cada peça pode sumir sozinha:
 *   1. a LEITURA do dono na vaga da candidatura;
 *   2. o RETORNO com o dono e o rótulo próprio, antes do rodízio;
 *   3. a RECUSA sem queda: dono sem agenda devolve NULL e sai, nunca cai no rodízio (o defeito);
 *   4. o vocabulário do log aceita o rótulo, senão o despacho falha no INSERT.
 *
 * Exercido ao vivo em 07/12/2026, transação descartada, na mesma candidatura:
 *   sem dono -> committee_override (rodízio) · dono sem agenda -> NULL ·
 *   dono diferente do que o rodízio escolheria -> opportunity_owner, o dono ·
 *   controle, vaga sem dono no mesmo instante -> committee_override.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATIONS = resolve(ROOT, 'supabase/migrations');

// O bloco que decide: do IF do dono até o IF do rodízio, que tem de vir DEPOIS dele.
function blocoDoDono(sql) {
  const inicio = sql.search(/IF\s+v_owner\s+IS\s+NOT\s+NULL\s+THEN/);
  assert.ok(inicio >= 0, 'o ramo do dono sumiu');
  const rodizio = sql.search(/IF\s+v_app\.role_applied\s*=\s*'researcher'\s+THEN/);
  assert.ok(rodizio > inicio, 'o rodízio tem de vir DEPOIS do ramo do dono, senão o dono nunca vence');
  return sql.slice(inicio, rodizio);
}

function afirmaCorpo(sql, origem) {
  assert.match(
    sql,
    /SELECT\s+vo\.interview_owner_member_id\s+INTO\s+v_owner\s+FROM\s+public\.vep_opportunities\s+vo\s+WHERE\s+vo\.opportunity_id\s*=\s*v_app\.vep_opportunity_id/,
    `${origem}: o dono não é lido da vaga DESTA candidatura`,
  );
  const bloco = blocoDoDono(sql);
  assert.match(
    bloco,
    /COALESCE\(sc\.interview_booking_url,\s*m\.interview_booking_url\)[\s\S]*?ON\s+sc\.member_id\s*=\s*m\.id\s+AND\s+sc\.cycle_id\s*=\s*v_cycle\.id[\s\S]*?WHERE\s+m\.id\s*=\s*v_owner/,
    `${origem}: a agenda tem de ser a DO DONO, do comitê do ciclo ou do perfil`,
  );
  assert.match(
    bloco,
    /IF\s+v_url\s+IS\s+NULL\s+OR\s+length\(trim\(v_url\)\)\s*=\s*0\s+THEN\s+RETURN\s+QUERY\s+SELECT\s+NULL::text,\s*NULL::text,\s*NULL::uuid;\s+RETURN;/,
    `${origem}: dono sem agenda tem de devolver NULL e SAIR; seguir adiante cai no rodízio, que é o defeito`,
  );
  assert.match(
    bloco,
    /RETURN\s+QUERY\s+SELECT\s+v_url,\s*'opportunity_owner'::text,\s*v_owner;\s+RETURN;/,
    `${origem}: o dono tem de sair com o rótulo próprio e como avaliador`,
  );
}

describe('#3264 A — a captura vigente do resolvedor', () => {
  it('lê o dono da vaga, devolve o dono e recusa sem cair no rodízio', () => {
    const { body, file } = latestFunctionCapture(ROOT, 'resolve_interview_booking_url');
    afirmaCorpo(maskLineComments(body), file);
  });
});

describe('#3264 B — o vocabulário do log de despacho', () => {
  it('a CHECK de resolution_path mais recente aceita opportunity_owner', () => {
    const arquivos = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
    let ultima = null;
    for (const f of arquivos) {
      const sql = maskLineComments(readFileSync(join(MIGRATIONS, f), 'utf8'));
      const m = sql.match(/CHECK\s*\(\s*resolution_path\s+IN\s*\(([^)]*)\)\s*\)/g);
      if (m) ultima = { f, check: m[m.length - 1] };
    }
    assert.ok(ultima, 'nenhuma CHECK de resolution_path encontrada');
    assert.match(ultima.check, /'opportunity_owner'/,
      `${ultima.f}: sem o rótulo na CHECK, o despacho do dono falha no INSERT do log`);
  });
});

const url = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
const dbGated = !!(url && key);
const skip = dbGated ? false : 'SUPABASE_URL e SERVICE_ROLE_KEY ausentes';

describe('#3264 D — o banco vivo', () => {
  it('o corpo vivo tem o mesmo ramo do dono', { skip }, async () => {
    const sb = createClient(url, key, { auth: { persistSession: false } });
    const { data, error } = await sb.rpc('_audit_function_source', { p_proname: 'resolve_interview_booking_url' });
    assert.ifError(error);
    assert.ok(data?.length > 0, 'resolve_interview_booking_url não existe no banco');
    afirmaCorpo(maskLineComments(data[0].prosrc), 'corpo vivo');
  });

  it('nenhum despacho feito depois da correção foi para quem não é o dono da vaga', { skip }, async () => {
    const sb = createClient(url, key, { auth: { persistSession: false } });
    const { data: vagas, error: e1 } = await sb
      .from('vep_opportunities')
      .select('opportunity_id, interview_owner_member_id')
      .not('interview_owner_member_id', 'is', null);
    assert.ifError(e1);
    if (!vagas.length) return; // sem dono declarado o invariante é vácuo, não imunidade
    const dono = new Map(vagas.map((v) => [v.opportunity_id, v.interview_owner_member_id]));
    const { data: apps, error: e2 } = await sb
      .from('selection_applications')
      .select('id, vep_opportunity_id')
      .in('vep_opportunity_id', [...dono.keys()]);
    assert.ifError(e2);
    if (!apps.length) return;
    const vagaDe = new Map(apps.map((a) => [a.id, a.vep_opportunity_id]));
    const { data: logs, error: e3 } = await sb
      .from('selection_dispatch_url_log')
      .select('application_id, resolution_path, resolved_evaluator_id, dispatched_at')
      .in('application_id', [...vagaDe.keys()])
      .gte('dispatched_at', '2026-12-07T18:51:17Z');
    assert.ifError(e3);
    const fora = logs.filter((l) => l.resolved_evaluator_id !== dono.get(vagaDe.get(l.application_id)));
    assert.deepEqual(fora, [], 'despacho para quem não é o dono da vaga depois da correção');
  });
});
