/**
 * Contract: #3399 fatia B — o vídeo que chega depois da nota de fit não passa calado.
 *
 *   A  nota_antes = piloto E fit enviado ANTES da entrega; é ele que escolhe o texto e o link do aviso.
 *   L  cada destinatário recebe o link da tela em que o vídeo abre para ele.
 *   V  o alerta de prazo só se cala, com a nota já dada, se quem avalia o fit abriu as respostas DEPOIS da entrega.
 *   M  a proposta marca fit_before_video pela mesma comparação, e a tela do dono mostra a marca.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const ler = (p) => readFileSync(resolve(ROOT, p), 'utf8');
const corpo = (n) => maskLineComments(latestFunctionCapture(ROOT, n).block).replace(/\s+/g, ' ');
const CRON = corpo('_avisar_video_pronto_cron');

test('#3399 A: nota_antes é o fit do piloto enviado antes da entrega, e decide o texto', () => {
  assert.match(CRON, /\(NOT public\._na_avaliacao_geral\(a\.id\) AND EXISTS \( SELECT 1 FROM public\.selection_evaluations e WHERE e\.application_id = a\.id AND e\.evaluation_type = 'fit' AND e\.submitted_at < si\.created_at\)\) AS nota_antes/);
  assert.match(CRON, /CASE WHEN v_si\.nota_antes THEN 'Vídeo recebido depois da nota: candidatura ' ELSE 'Vídeo pronto para avaliar: candidatura ' END/);
});

test('#3399 L: o link é o da tela em que o vídeo abre para quem recebe', () => {
  assert.match(CRON, /CASE WHEN v_dest\.gestao OR v_si\.geral THEN '\/admin\/selection' WHEN v_si\.nota_antes THEN '\/minhas-vagas' ELSE '\/minhas-avaliacoes' END, 'selection_interview', v_si\.interview_id\);/);
  assert.match(CRON, /SELECT a\.member_id, false AS gestao FROM ativo a UNION SELECT m\.id, true FROM public\.members m/);
});

test('#3399 V: só a abertura por quem avalia o fit, depois da entrega, cala o alerta de prazo', () => {
  assert.match(CRON, /v_visto := v_si\.nota_antes AND EXISTS \( SELECT 1 FROM public\.pii_access_log p JOIN public\.selection_evaluation_assignments sea ON sea\.application_id = p\.target_application_id AND sea\.evaluator_member_id = p\.accessor_id AND sea\.part = 'fit' AND sea\.withdrawn_at IS NULL WHERE p\.target_application_id = v_si\.app_id AND p\.context = 'get_application_video_screenings' AND p\.accessed_at >= v_si\.entregue_em\);/);
  // O contexto lido ali é o que a leitura dos vídeos grava: se um mudar sem o outro, o alerta nunca se cala.
  assert.match(corpo('get_application_video_screenings'), /ARRAY\['video_drive_file', 'video_youtube_url', 'video_transcription'\], 'get_application_video_screenings' \);/);
});

test('#3399 M: a proposta marca a nota anterior ao vídeo, e o dono da vaga vê a marca', () => {
  assert.match(corpo('_pilot_decision_proposal'), /'fit_before_video', EXISTS \( SELECT 1 FROM public\.selection_interviews si JOIN public\.selection_evaluations e ON e\.application_id = si\.application_id WHERE si\.application_id = p\.application_id AND si\.format = 'video' AND e\.evaluation_type = 'fit' AND e\.submitted_at < si\.created_at\),/);
  assert.match(corpo('get_opening_interview_panel'), /'reasons', v_p -> 'reasons', 'fit_before_video', v_p -> 'fit_before_video'\)\);/);
  const tela = ler('src/pages/minhas-vagas.astro');
  assert.match(tela, /const notaAntesDoVideo = \(a: any\) => \(a\?\.fit_before_video === true\s+\? /);
  assert.equal(tela.split('${notaAntesDoVideo(a)}').length - 1, 2, 'a marca sai na tabela e no cartão');
  for (const l of ['pt-BR', 'en-US', 'es-LATAM']) assert.match(ler(`src/i18n/${l}.ts`), /'myOpenings\.panel\.fitBeforeVideo': '[^']+'/, l);
});
