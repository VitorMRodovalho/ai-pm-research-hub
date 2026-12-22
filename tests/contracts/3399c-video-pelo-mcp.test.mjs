/**
 * Contract: #3399 fatia C — o MCP lê o estado do vídeo e o funil por vaga, sem abrir caminho novo ao conteúdo.
 *
 *   G  as duas RPCs recusam antes de ler; o cálculo é interno.
 *   E  o estado não leva conteúdo (arquivo, transcrição) nem nome; "avaliado" exige nota posterior à entrega.
 *   M  o MCP só pede as respostas depois do estado, fora da trava do corte, e não devolve arquivo nem pasta do Drive.
 *   L  viva: anon recebe 42501.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskJsComments, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const cap = (n) => latestFunctionCapture(ROOT, n);
const corpo = (n) => maskLineComments(cap(n).block).replace(/\s+/g, ' ');
const MIG = maskLineComments(readFileSync(resolve(ROOT, 'supabase/migrations', cap('_estado_do_video').file), 'utf8')).replace(/\s+/g, ' ');
const EF = maskJsComments(readFileSync(resolve(ROOT, 'supabase/functions/nucleo-mcp/index.ts'), 'utf8')).replace(/\s+/g, ' ');

test('#3399c G: o portão vem antes da leitura, nas duas RPCs', () => {
  assert.match(corpo('get_application_video_status'),
    /BEGIN IF NOT public\._passa_no_portao_do_video\(p_application_id\) THEN RETURN jsonb_build_object\('error', 'Unauthorized'\); END IF; RETURN jsonb_build_object\('application_id', p_application_id\) \|\| public\._estado_do_video\(p_application_id\);/);
  const f = corpo('get_selection_video_funnel');
  const gate = f.search(/IF v_caller IS NULL OR NOT \( public\.can_by_member\(v_caller, 'manage_platform'\) OR EXISTS \(SELECT 1 FROM public\.selection_committee sc WHERE sc\.cycle_id = p_cycle_id AND sc\.member_id = v_caller AND sc\.role IN \('lead', 'evaluator'\)\) \) THEN RETURN jsonb_build_object\('error', 'Unauthorized'\); END IF;/);
  const coi = f.indexOf("IF public.selection_coi_recused(v_caller, p_cycle_id) THEN RETURN jsonb_build_object('error', 'recused_conflict_of_interest'); END IF;");
  const le = f.indexOf('FROM public.selection_applications sa');
  assert.ok(gate > 0 && coi > gate && le > coi, 'portão, conflito e leitura fora de ordem');
  assert.match(f, /AND public\._passa_no_portao_do_video\(sa\.id\) \), g AS \(/, 'o comitê leria o piloto da linha');
  assert.match(f, /WHERE sa\.cycle_id = p_cycle_id AND sa\.organization_id = public\.auth_org\(\) AND sa\.anonymized_at IS NULL/);
});

test('#3399c G: o cálculo é interno e as RPCs são fechadas a anon', () => {
  assert.ok(MIG.includes('REVOKE ALL ON FUNCTION public._estado_do_video(uuid) FROM PUBLIC, anon, authenticated;'));
  for (const n of ['get_application_video_status', 'get_selection_video_funnel']) {
    assert.ok(MIG.includes(`REVOKE ALL ON FUNCTION public.${n}(uuid) FROM PUBLIC, anon;`), n);
    assert.ok(MIG.includes(`GRANT EXECUTE ON FUNCTION public.${n}(uuid) TO authenticated, service_role;`), n);
  }
});

test('#3399c E: o estado não leva conteúdo nem nome, e a nota anterior não conta como avaliação', () => {
  for (const n of ['_estado_do_video', 'get_selection_video_funnel']) {
    assert.doesNotMatch(corpo(n), /drive_file|drive_folder|youtube|applicant_name|first_name|\.email|v\.transcription\s*(,|AS)/, `${n} leva conteúdo ou nome`);
  }
  assert.match(corpo('_estado_do_video'),
    /EXISTS \(SELECT 1 FROM public\.selection_evaluations e WHERE e\.application_id = b\.id AND e\.submitted_at >= b\.entregue_em AND e\.evaluation_type = CASE WHEN b\.geral THEN 'interview' ELSE 'fit' END\) AS avaliado/);
});

test('#3399c M: as respostas só depois do estado e fora da trava, sem arquivo do Drive', () => {
  const caso = EF.match(/case "video": \{ source = "get_application_video_status";(.*?)break; \}/)?.[1];
  assert.ok(caso, 'o escopo video não está em application_get');
  const trava = caso.indexOf('if (status.locked_until_cut) {');
  const le = caso.indexOf('} else if ((status.videos_received ?? 0) > 0) { const rows = await sb.rpc("get_application_video_screenings"');
  assert.ok(trava > 0 && le > trava, 'as respostas são lidas antes da trava');
  assert.doesNotMatch(caso, /drive_file_id|drive_folder_id|\.\.\.v\b/, 'o arquivo do Drive sai pelo MCP');
  assert.match(EF, /case "video": if \(!isUUID\(params\.cycle_id\)\) return invalid\(.*?\); \(\{ data, error \} = await sb\.rpc\("get_selection_video_funnel", \{ p_cycle_id: params\.cycle_id \}\)\);/);
  for (const e of ['"onboarding", "cv", "video"])', '"funnel", "dispatch", "video"])']) assert.ok(EF.includes(e), `schema sem ${e}`);
});

const URL_ = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const ANON = process.env.PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
test('#3399c L: anon recebe 42501', { skip: URL_ && ANON ? false : 'sem SUPABASE_URL e chave anon' }, async () => {
  const { createClient } = await import('@supabase/supabase-js');
  const anon = createClient(URL_, ANON, { auth: { persistSession: false } });
  const zero = '00000000-0000-0000-0000-000000000000';
  for (const [n, a] of [['get_application_video_status', { p_application_id: zero }], ['get_selection_video_funnel', { p_cycle_id: zero }]]) {
    const r = await anon.rpc(n, a);
    assert.equal(r.error?.code, '42501', `${n}: ${JSON.stringify(r.error ?? r.data)}`);
  }
});
