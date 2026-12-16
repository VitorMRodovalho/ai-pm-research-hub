/**
 * #2028: cancelar um evento guarda QUEM estava marcado antes de apagar a presenca.
 *
 * O gatilho de cancelamento apaga attendance do evento. Em 27/08 isso levou 14 registros sem rastro,
 * e a pergunta "quem marcou na duplicata e nao na certa" so tinha resposta em backup. Agora:
 *   - o gatilho copia as linhas para attendance_cancelled_archive DEPOIS do repoint do credito (#2292)
 *     e ANTES do DELETE, e aborta se arquivou um numero diferente do que apagou;
 *   - preview_event_cancel_attendance mostra quantas e de quem, com o portao de cancel_event_occurrence
 *     (manage_event + escopo do lider de tribo) e o de iniciativa confidencial (#785);
 *   - a tela de presenca chama a previa ANTES do prompt de cancelamento.
 * O guard le a ULTIMA migration que define cada funcao, com comentarios SQL mascarados.
 *
 * Exercicio vivo (16/12/2026, transacao desfeita, com a sessao de um gestor): antes do apply,
 * 1 presenca -> 0 e nenhum arquivo; depois, 1 -> 0 e 1 linha arquivada com a pessoa e quem cancelou,
 * previa = 1. Controle negativo: um pesquisador sem manage_event recebe "Insufficient permissions".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { maskLineComments as mask } from '../helpers/guard-pin-staleness.mjs';

const DIR = resolve(process.cwd(), 'supabase/migrations');
const FILES = readdirSync(DIR).filter((f) => /^\d{14}_.*\.sql$/.test(f)).sort();

function latest(name) {
  const head = `CREATE OR REPLACE FUNCTION public.${name}(`;
  const hits = FILES.filter((f) => mask(readFileSync(resolve(DIR, f), 'utf8')).includes(head));
  assert.ok(hits.length > 0, `alguma migration define ${name}`);
  const file = hits.at(-1);
  const sql = mask(readFileSync(resolve(DIR, file), 'utf8'));
  const start = sql.indexOf(head);
  const end = sql.indexOf('$function$;', start);
  assert.ok(end > start, `${file}: fim do corpo de ${name}`);
  return { file, body: sql.slice(start, end) };
}

test('#2028: o gatilho de cancelamento arquiva as presencas entre o repoint e o DELETE', () => {
  const { file, body } = latest('_cleanup_cancelled_event_attendance');
  const iRepoint = body.search(/UPDATE public\.gamification_points gp\s+SET ref_id = NEW\.id/);
  const arch = body.match(
    /INSERT INTO public\.attendance_cancelled_archive \([\s\S]*?member_id[\s\S]*?cancelled_by[\s\S]*?\)\s+SELECT[\s\S]*?NEW\.cancelled_by[\s\S]*?FROM public\.attendance a\s+WHERE a\.event_id = NEW\.id;\s+GET DIAGNOSTICS v_archived = ROW_COUNT;/,
  );
  const del = body.match(/DELETE FROM public\.attendance WHERE event_id = NEW\.id;\s+GET DIAGNOSTICS v_deleted = ROW_COUNT;/);
  assert.ok(iRepoint >= 0, `${file}: o credito continua repontado para o evento (#2292)`);
  assert.ok(arch, `${file}: as linhas do evento vao para o arquivo, com a pessoa e quem cancelou`);
  assert.ok(del, `${file}: o DELETE do evento cancelado, com a contagem`);
  assert.ok(iRepoint < arch.index && arch.index < del.index,
    `${file}: ordem repoint -> arquivo -> DELETE; depois do DELETE nao ha o que arquivar`);
  // Arquivar menos do que apagou e perder presenca em silencio, que e o defeito.
  assert.match(body.slice(del.index),
    /IF v_deleted IS DISTINCT FROM v_archived THEN\s+RAISE EXCEPTION/,
    `${file}: contagem divergente entre arquivo e DELETE aborta o cancelamento`);
  // Tudo dentro do ramo de transicao para cancelled.
  const iIf = body.search(/IF NEW\.status = 'cancelled' AND \(OLD\.status IS DISTINCT FROM 'cancelled'\) THEN/);
  assert.ok(iIf >= 0 && iIf < iRepoint, `${file}: so na transicao para cancelled`);
});

test('#2028: a previa usa o portao de cancel_event_occurrence e o de iniciativa confidencial', () => {
  const { file, body } = latest('preview_event_cancel_attendance');
  assert.match(body, /SECURITY DEFINER/, `${file}: SECURITY DEFINER`);
  assert.match(body,
    /IF NOT public\.can_by_member\(v_caller_id, 'manage_event'\) THEN\s+RETURN jsonb_build_object\('success', false/,
    `${file}: sem manage_event, recusa`);
  assert.match(body,
    /IF v_caller_role = 'tribe_leader'\s+AND v_event\.legacy_tribe_id IS NOT NULL\s+AND v_event\.legacy_tribe_id IS DISTINCT FROM v_caller_tribe THEN\s+RETURN jsonb_build_object\('success', false/,
    `${file}: lider de tribo so ve a propria tribo`);
  assert.match(body,
    /IF NOT public\.rls_can_see_initiative\(v_event\.initiative_id\) THEN\s+RETURN jsonb_build_object\('success', false/,
    `${file}: iniciativa confidencial fica fora (#785)`);
  // Os portoes vem antes da leitura dos nomes.
  const iRead = body.search(/FROM public\.attendance a\s+JOIN public\.members m/);
  const iGate = body.search(/rls_can_see_initiative\(v_event\.initiative_id\)/);
  assert.ok(iGate >= 0 && iRead > iGate, `${file}: le os nomes so depois dos portoes`);
});

test('#2028: a tela de presenca mostra a previa ANTES do prompt de cancelamento', () => {
  const page = readFileSync(resolve(process.cwd(), 'src/pages/attendance.astro'), 'utf8');
  const iPrev = page.search(/sb\.rpc\('preview_event_cancel_attendance', \{ p_event_id: eventId \}\)/);
  const iPrompt = page.search(/const reason = prompt\(\s*`\$\{I18N\.cancelConfirm[^`]*\$\{affected\}/);
  const iCancel = page.search(/sb\.rpc\('cancel_event_occurrence'/);
  assert.ok(iPrev >= 0, 'a tela chama a previa');
  assert.ok(iPrompt > iPrev, 'o prompt mostra a lista que a previa trouxe');
  assert.ok(iCancel > iPrompt, 'o cancelamento so roda depois do prompt');
  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const dict = readFileSync(resolve(process.cwd(), `src/i18n/${lang}.ts`), 'utf8');
    assert.match(dict, /'attendance\.cancelAffected': '[^']*\{count\}[^']*\{names\}/, `${lang}: chave da previa`);
    assert.match(dict, /'attendance\.cancelAffectedMore': '[^']*\{count\}/, `${lang}: chave do excedente`);
  }
});
