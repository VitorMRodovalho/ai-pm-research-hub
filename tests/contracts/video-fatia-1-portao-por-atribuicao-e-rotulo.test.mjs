/**
 * Vídeo no lugar da entrevista, fatia 1 (opção A, GP 09/12/2026).
 *
 *   P1. o portão do vídeo separa as trilhas: o assento lead/evaluator só vale com `_na_avaliacao_geral`; no piloto,
 *       só a atribuição ativa daquela candidatura que passa em `_avaliador_do_piloto`; manage_platform nas duas;
 *   P2. a INVERSA: nenhum ramo do piloto aceita assento no comitê, e o ramo do comitê não existe sem a trilha geral;
 *   P3. o conflito de interesse continua recusando DEPOIS do portão, no helper e na leitura do vídeo;
 *   R1. a reemissão usa o rótulo da vaga (`_rotulo_da_vaga`, lendo o título por LEFT JOIN) e o dry-run devolve esse rótulo;
 *   R2. `_rotulo_da_vaga` é espelho de `openingLabel` do worker: mesmo corte em " - Núcleo" e mesmo mapa por papel;
 *   R3. nada é reemitido na migration, e nenhum cliente executa `_rotulo_da_vaga`.
 * Quem passa e quem é recusado, por persona, é a verificação do pacote (exercida como cada pessoa).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIGRATIONS = resolve(ROOT, 'supabase/migrations');
const norm = (s) => maskLineComments(s).replace(/\s+/g, ' ');
const corpo = (n) => norm(latestFunctionCapture(ROOT, n).block);
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('_video_portao_por_atribuicao_e_rotulo_da_reemissao.sql'));
const MIG = files.length === 1 ? norm(readFileSync(join(MIGRATIONS, files[0]), 'utf8')) : '';
const JS = readFileSync(resolve(ROOT, 'cloudflare-workers/pmi-vep-sync/src/opening-label.ts'), 'utf8');

// o bloco que decide, do IF NOT ( até o THEN que recusa
function portao(c) {
  const m = c.match(/IF NOT \( (public\.can_by_member\(v_caller_id, 'manage_platform'\) OR .*?) \) THEN RETURN /);
  assert.ok(m, 'portão não achado');
  return m[1];
}

for (const nome of ['_passa_no_portao_do_video', 'get_application_video_screenings']) {
  test(`P1. ${nome}: assento na geral, atribuição no piloto, gestão nas duas`, () => {
    const p = portao(corpo(nome));
    assert.match(p, /^public\.can_by_member\(v_caller_id, 'manage_platform'\) OR \(/, 'manage_platform é o primeiro ramo, sozinho');
    assert.match(p, /OR \( public\._na_avaliacao_geral\(p_application_id\) AND EXISTS \( SELECT 1 FROM public\.selection_committee sc WHERE sc\.cycle_id = v_cycle_id AND sc\.member_id = v_caller_id AND sc\.role IN \('lead', 'evaluator'\) \) \)/);
    assert.match(p, /OR \( NOT public\._na_avaliacao_geral\(p_application_id\) AND EXISTS \( SELECT 1 FROM public\.selection_evaluation_assignments a WHERE a\.application_id = p_application_id AND a\.evaluator_member_id = v_caller_id AND a\.withdrawn_at IS NULL AND public\._avaliador_do_piloto\(v_caller_id, p_application_id, a\.part\) \) \)$/);
  });

  test(`P2. ${nome} (INVERSA): o comitê não abre o piloto, e não há ramo solto`, () => {
    const p = portao(corpo(nome));
    assert.equal((p.match(/selection_committee/g) || []).length, 1, 'um só ramo de comitê');
    const ramos = p.split(/ OR (?=\( |public\.)/);
    assert.equal(ramos.length, 3, `três ramos (achados: ${ramos.length})`);
    const doComite = ramos.find((r) => r.includes('selection_committee'));
    assert.match(doComite, /^\( public\._na_avaliacao_geral\(p_application_id\) AND /, 'o ramo do comitê exige a trilha geral');
    assert.doesNotMatch(p, /'observer'|view_internal_analytics/);
  });
}

test('P3. o conflito de interesse recusa depois do portão, nas duas', () => {
  const h = corpo('_passa_no_portao_do_video');
  assert.ok(h.indexOf('RETURN NOT public.selection_coi_recused(v_caller_id, v_cycle_id); END;') > h.indexOf('_avaliador_do_piloto'));
  const v = corpo('get_application_video_screenings');
  const coi = v.indexOf("IF public.selection_coi_recused(v_caller_id, v_cycle_id) THEN RETURN jsonb_build_object('error', 'recused_conflict_of_interest'");
  assert.ok(coi > v.indexOf('_avaliador_do_piloto') && coi < v.indexOf('PERFORM public._log_opening_application_access('));
});

test('R1. a reemissão usa o rótulo da vaga, e o dry-run devolve esse rótulo', () => {
  const r = corpo('reissue_onboarding_link');
  assert.match(r, /a\.organization_id, a\.status, vo\.title AS opportunity_title INTO v_app FROM public\.selection_applications a LEFT JOIN public\.vep_opportunities vo ON vo\.opportunity_id = a\.vep_opportunity_id WHERE a\.id = p_application_id;/);
  assert.match(r, /v_role_label := public\._rotulo_da_vaga\(v_app\.opportunity_title, v_app\.role_applied\);/);
  assert.doesNotMatch(r, /v_role_labels/, 'o mapa antigo voltou a decidir o rótulo');
  const dry = r.slice(r.indexOf('IF p_dry_run THEN RETURN'), r.indexOf("v_token := translate("));
  assert.match(dry, /'role_label', v_role_label,/, 'o dry-run devolve o rótulo que vai sair');
  assert.match(r, /'role_label', v_role_label, 'chapter',/, 'o e-mail leva o mesmo rótulo');
});

test('R2. _rotulo_da_vaga espelha openingLabel do worker', () => {
  const f = corpo('_rotulo_da_vaga');
  assert.match(f, /RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS/);
  assert.match(JS, /const cut = t\.search\(\/\\s\+-\\s\+Núcleo\\b\/\);/, 'o corte do worker mudou: revise o espelho SQL');
  assert.match(f, /COALESCE\( nullif\(btrim\(\(regexp_match\(btrim\(p_title\), '\^\(\.\*\?\)\\s\+-\\s\+Núcleo\\M'\)\)\[1\]\), ''\), btrim\(p_title\)\)/);
  assert.match(f, /WHEN nullif\(btrim\(p_title\), ''\) IS NULL THEN/);
  // mesmo mapa por papel, par a par
  const js = Object.fromEntries([...JS.slice(JS.indexOf('ROLE_LABEL'), JS.indexOf('};')).matchAll(/(\w+): '([^']+)'/g)].map((m) => [m[1], m[2]]));
  const sql = Object.fromEntries([...f.slice(f.indexOf('jsonb_build_object('), f.indexOf('->> p_role_applied')).matchAll(/'(\w+)', '([^']+)'/g)].map((m) => [m[1], m[2]]));
  assert.ok(Object.keys(js).length >= 4, 'mapa do worker lido');
  assert.deepEqual(sql, js, 'o mapa por papel divergiu do worker');
});

test('R3. a migration não reemite nada, e nenhum cliente executa o rótulo', () => {
  assert.equal(files.length, 1);
  assert.doesNotMatch(MIG, /(PERFORM|SELECT)\s+public\.reissue_onboarding_link\(/, 'a migration dispara reemissão');
  assert.doesNotMatch(MIG, /\bDO \$\$/, 'bloco DO na migration');
  assert.match(MIG, /REVOKE ALL ON FUNCTION public\._rotulo_da_vaga\(text, text\) FROM PUBLIC, anon, authenticated;/);
  assert.doesNotMatch(MIG, /GRANT[^;]*_rotulo_da_vaga/);
});
