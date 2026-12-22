/**
 * Contract: #3399 — a recusa do vídeo feita na inscrição não esconde a gravação de quem foi convidado depois.
 *
 * O portal trata 5 pilares 'opted_out' como "entrevista selecionada" e tira a gravação da tela. Na vaga em vídeo com
 * convite, essa recusa é anterior ao convite e não conta. A regra é exercida: a expressão da tela é extraída e avaliada
 * com os três casos.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const PORTAL = maskJsComments(readFileSync(resolve(process.cwd(), 'src/components/pmi-onboarding/PMIOnboardingPortal.tsx'), 'utf8'));

function modoEntrevista(app, status) {
  const trecho = PORTAL.match(/const isVideoFormat = [^;]+;\s*const videoScreenings = [\s\S]+?;\s*const isInterviewMode = [^;]+;/);
  assert.ok(trecho, 'as três linhas saíram do lugar: a recusa precisa ser filtrada antes de decidir o modo');
  const payload = { video_screenings: status.map((s, i) => ({ status: s, question_index: i + 1 })) };
  return new Function('app', 'payload', `${trecho[0]} return { isInterviewMode, n: videoScreenings.length };`)(app, payload);
}
const RECUSOU = Array(5).fill('opted_out');

test('#3399: convidado ao vídeo que recusou na inscrição vê a gravação', () => {
  const r = modoEntrevista({ interview_format: 'video', video_due_at: '2026-12-28T14:05:00Z' }, RECUSOU);
  assert.deepEqual(r, { isInterviewMode: false, n: 0 });
});

test('#3399: o vídeo já enviado depois do convite continua contando', () => {
  const r = modoEntrevista({ interview_format: 'video', video_due_at: '2026-12-28T14:05:00Z' },
    ['uploaded', 'opted_out', 'opted_out', 'opted_out', 'opted_out']);
  assert.deepEqual(r, { isInterviewMode: false, n: 1 });
});

test('#3399: controle — sem convite, ou na vaga ao vivo, a recusa segue valendo como entrevista', () => {
  assert.equal(modoEntrevista({ interview_format: 'video', video_due_at: null }, RECUSOU).isInterviewMode, true);
  assert.equal(modoEntrevista({ interview_format: 'live', video_due_at: null }, RECUSOU).isInterviewMode, true);
});
