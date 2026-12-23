/**
 * Contract: #3277 — o dono da vaga vê o andamento por parte, abre o currículo e chega à avaliação que cabe a ele.
 *
 *   P  portão da leitura por vaga (ADR-0134 §6), só vaga piloto e candidatura em andamento, registro por candidatura;
 *   N  saem contagem, prazo e a situação de quem lê; nunca nota nem quem avaliou;
 *   A  o atalho só existe para a parte aberta e pendente de quem lê, e a outra tela só abre o que está na fila;
 *   C  o currículo tem um caminho só, com a recusa de permissão separada da falha.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskJsComments, maskLineComments } from '../helpers/guard-pin-staleness.mjs';
import { dbFetch } from '../helpers/db-fetch.mjs';

const ROOT = process.cwd();
const ler = (p) => maskJsComments(readFileSync(resolve(ROOT, p), 'utf8')).replace(/\s+/g, ' ');
const F = maskLineComments(latestFunctionCapture(ROOT, 'get_opening_progress').block).replace(/\s+/g, ' ');
const VAGAS = ler('src/pages/minhas-vagas.astro');
const AVAL = ler('src/pages/minhas-avaliacoes.astro');
const CV = ler('src/lib/selection-resume.ts');

test('#3277 P: portão, recorte e registro antes da linha', () => {
  assert.match(F, /IF v_caller_id IS NULL OR v_org IS NULL THEN RETURN jsonb_build_object\('error', 'Unauthorized'\);/);
  assert.match(F, /WHERE vo\.initiative_id IS NOT NULL AND vo\.evaluation_track = 'line_pilot' AND vo\.organization_id = v_org AND sa\.organization_id = v_org AND sa\.anonymized_at IS NULL AND sa\.status NOT IN \('approved', 'rejected', 'converted', 'withdrawn', 'cancelled'\) AND \(p_opportunity_id IS NULL OR vo\.opportunity_id = p_opportunity_id\) AND public\.can_by_member\(v_caller_id, 'view_opening_applications', 'initiative', vo\.initiative_id\) AND public\.rls_can_see_initiative\(vo\.initiative_id\) AND NOT public\.selection_coi_recused\(v_caller_id, sa\.cycle_id\) LOOP PERFORM public\._log_opening_application_access\( v_app\.id, v_caller_id,/);
});

test('#3277 N: saem só contagem, prazo e a situação de quem lê', () => {
  const chaves = [...F.slice(F.indexOf('v_rows := v_rows ||')).matchAll(/'([a-z_]+)', (?=[a-zCp(])/g)].map((m) => m[1]);
  assert.deepEqual(chaves, ['video_due_at', 'video_submitted_at', 'live', 'live_scheduled_at', 'parts', 'assigned', 'submitted', 'open', 'due_at', 'mine', 'progress']);
  assert.doesNotMatch(F, /score|subtotal|notes|applicant_name|m\.name|ai_/, 'a leitura cita nota, comentário, nome ou IA');
  assert.match(F, /'mine', CASE WHEN p\.minha_enviada THEN 'done' WHEN p\.minha AND p\.aberta THEN 'pending' WHEN p\.minha THEN 'waiting' END/);
  assert.match(F, /bool_or\(a\.evaluator_member_id = v_caller_id AND public\._avaliador_do_piloto\(v_caller_id, v_app\.id, a\.part\)\) AS minha,/);
  assert.match(F, /\(a\.part <> 'fit' OR public\._fit_aberto\(v_app\.id\)\) AS aberta/);
});

test('#3277 A: atalho só para o que está pendente, e a fila decide o que abre', () => {
  assert.match(VAGAS, /\['objective', 'fit'\]\.filter\(\(parte\) => andamento\[id\]\?\.parts\?\.\[parte\]\?\.mine === 'pending'\)\.map\(\(parte\) => ` <a href="\/minhas-avaliacoes\?app=\$\{encodeURIComponent\(id\)\}&part=\$\{parte\}/);
  assert.equal(VAGAS.split('data-mv-progress="${').length - 1, 3, 'o andamento sai no cartão, na tabela e no detalhe');
  assert.match(AVAL, /await loadPending\(\); openRequested\(\);/);
  assert.match(AVAL, /'#me-pending button\[data-eval-app\]'\)\] \.find\(\(b\) => b\.dataset\.evalApp === app && b\.dataset\.evalPart === part\)\?\.click\(\);/);
});

test('#3277 C: um caminho só para o currículo, e a recusa não vira "tente de novo"', () => {
  for (const [n, s] of [['minhas-vagas', VAGAS], ['minhas-avaliacoes', AVAL]]) {
    assert.match(s, /const r = await openSelectionResume\(sb, applicationId\);/, n);
    assert.doesNotMatch(s, /get_application_resume_path|selection-resumes/, `${n} abriu um segundo caminho`);
  }
  assert.match(CV, /if \(error && \(error\.code === '42501' \|\| \/Unauthorized\/i\.test\(error\.message \|\| ''\)\)\) \{ win\?\.close\(\); return 'denied'; \}/);
  assert.match(VAGAS, /msg\.textContent = r === 'denied' \? I\.cv\?\.denied : I\.cv\?\.failed;/);
});

test('#3277 textos: toda chave do andamento existe nos 3 idiomas', () => {
  const ks = [...VAGAS.match(/const PROGRESS_KEYS = \[([^\]]+)\]/)[1].matchAll(/'(\w+)'/g)].map((m) => m[1]);
  assert.ok(ks.length >= 10);
  for (const l of ['pt-BR', 'en-US', 'es-LATAM']) {
    const d = readFileSync(resolve(ROOT, `src/i18n/${l}.ts`), 'utf8');
    for (const k of ks) assert.match(d, new RegExp(`'myOpenings\\.progress\\.${k}': '[^']+'`), `${l} ${k}`);
  }
});

const URL_ = process.env.SUPABASE_URL;
const ANON = process.env.PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
test('#3277 L: anon recebe 42501', { skip: URL_ && ANON ? false : 'requer SUPABASE_URL e a chave anon' }, async () => {
  const r = await dbFetch(`${URL_}/rest/v1/rpc/get_opening_progress`, {
    method: 'POST', headers: { apikey: ANON, Authorization: `Bearer ${ANON}`, 'Content-Type': 'application/json' }, body: '{}' });
  assert.match(await r.text(), /"code":"42501"/);
});
