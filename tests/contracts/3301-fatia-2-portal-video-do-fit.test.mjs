/**
 * #3301 fatia 2: o portal do candidato grava o vídeo do fit da vaga de linha. A fatia 1 (#3310) deixou o banco
 * pronto (pilar 'fit', um vídeo por pergunta da rubrica, register_video_screening valida o índice). Aqui:
 *   - consume_onboarding_token entrega fit_questions só ao piloto convidado ao vídeo do fit;
 *   - a Edge Function de upload aceita o pilar 'fit';
 *   - o portal monta as vagas de vídeo a partir dessas perguntas (pilar 'fit', question_index = índice), guarda o
 *     estado por vaga, e libera a entrega com todas gravadas. Fora do piloto, os 5 pilares de sempre.
 * Invariante CORRENTE: lê a captura mais nova (latestFunctionCapture, #1932).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const PORTAL = readFileSync(resolve(ROOT, 'src/components/pmi-onboarding/PMIOnboardingPortal.tsx'), 'utf8');
const EF = readFileSync(resolve(ROOT, 'supabase/functions/pmi-video-init-upload/index.ts'), 'utf8');

test('#3301 f2: o portal recebe as perguntas do fit só quando o piloto foi convidado ao vídeo', () => {
  const { file, body } = latestFunctionCapture(ROOT, 'consume_onboarding_token');
  assert.match(maskLineComments(body),
    /'fit_questions', CASE WHEN public\._piloto_convidado_ao_video_do_fit\(v_app\.id\)\s+THEN public\._perguntas_do_fit_em_video\(v_app\.id\)\s+ELSE '\[\]'::jsonb END,/,
    `${file}: perguntas só com convite; senão lista vazia`);
});

test('#3301 f2: a Edge Function de upload aceita o pilar fit', () => {
  assert.match(EF, /const PILLAR_KEYS = \["background", "communication", "proactivity", "teamwork", "culture_alignment", "fit"\];/);
  assert.match(EF, /if \(!PILLAR_KEYS\.includes\(pillar\)\) return json\(\{ error: "invalid pillar" \}, 400\);/, 'a lista continua sendo a porta');
});

test('#3301 f2: as vagas de vídeo saem das perguntas do fit no piloto, e dos 5 pilares fora dele', () => {
  assert.match(PORTAL, /const isFitVideo = isLinePilot && fitQuestions\.length > 0;/);
  assert.match(PORTAL,
    /const videoItems: VideoItem\[\] = isFitVideo\s+\? fitQuestions\.map\(q => \(\{ key: `fit:\$\{q\.index\}`, pillar: 'fit', questionIndex: q\.index, label: q\.label \|\| q\.key, question: q\.question \}\)\)\s+: PILLARS\.map\(/,
    'no piloto, uma vaga por pergunta, no pilar fit, com o índice da rubrica');
  assert.match(PORTAL, /const isSlot = \(v: VideoScreening, pillar: string, questionIndex: number\) =>\s+v\.pillar === pillar && \(pillar !== 'fit' \|\| v\.question_index === questionIndex\);/,
    'no fit a vaga é pilar + pergunta; nos gerais, o pilar');
});

test('#3301 f2: upload, troca e entrega trabalham por vaga', () => {
  assert.match(PORTAL, /const handleVideoUpload = async \(key: string, pillar: string, questionIndex: number, questionText: string, file: File\) => \{/);
  assert.match(PORTAL, /video_screenings: \[\.\.\.videoScreenings\.filter\(v => !isSlot\(v, pillar, questionIndex\)\), newScreening\]/,
    'o vídeo novo substitui só a própria vaga, não as outras perguntas do fit');
  assert.match(PORTAL, /question_text: questionText,/, 'o texto da pergunta vai com o vídeo');
  assert.match(PORTAL, /if \(f\) handleVideoUpload\(p\.key, p\.pillar, p\.questionIndex, p\.question, f\);/);
  assert.match(PORTAL, /video_screenings: item \? videoScreenings\.filter\(v => !isSlot\(v, item\.pillar, item\.questionIndex\)\) : videoScreenings,/);
  assert.match(PORTAL, /disabled=\{videosDone < videosRequired\}/, 'a entrega exige todas as vagas da lista');
  assert.doesNotMatch(PORTAL, /videosUploadedCount < 5/, 'o total fixo de 5 não volta');
});

test('#3301 f2: os textos do fit existem nos três idiomas', () => {
  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const src = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8');
    assert.match(src, /'pmi\.onboarding\.fitVideoIntro': '[^']*\{total\}[^']*'/, `${lang}: fitVideoIntro`);
    assert.match(src, /'pmi\.onboarding\.fitVideoSubmitNeedAll': '[^']*\{count\}[^']*\{total\}[^']*'/, `${lang}: fitVideoSubmitNeedAll`);
  }
});
