/**
 * #3301 fatia 3: o avaliador do fit vê as respostas em vídeo, a gestão vê a pergunta de cada vídeo, e a proposta
 * de decisão do piloto diz em que formato o fit foi feito.
 *   - /minhas-avaliacoes, na parte fit, lê os vídeos pela mesma função da gestão (get_application_video_screenings,
 *     que já admite o avaliador atribuído ao piloto e registra o acesso) e mostra só os do pilar fit;
 *   - o modal da gestão acrescenta o texto da pergunta ao rótulo do vídeo de fit;
 *   - get_pilot_decision_proposal devolve fit_format: 'video' quando a entrega em vídeo está registrada.
 * Invariante CORRENTE: lê a captura mais nova (latestFunctionCapture, #1932).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const PAGE = readFileSync(resolve(ROOT, 'src/pages/minhas-avaliacoes.astro'), 'utf8');
const ADMIN = readFileSync(resolve(ROOT, 'src/pages/admin/selection.astro'), 'utf8');

test('#3301 f3: a proposta de decisão informa o formato do fit pela entrega registrada', () => {
  const { file, body } = latestFunctionCapture(ROOT, '_pilot_decision_proposal');
  assert.match(maskLineComments(body),
    /'fit_format', CASE WHEN EXISTS \(SELECT 1 FROM public\.selection_interviews si\s+WHERE si\.application_id = p\.application_id AND si\.format = 'video'\)\s+THEN 'video' ELSE 'live' END,/,
    `${file}: vídeo só com a entrega em vídeo daquela candidatura`);
});

test('#3301 f3: o avaliador lê os vídeos só na parte fit, pela leitura que tem portão e registro de acesso', () => {
  assert.match(PAGE, /const fitVideos: any\[\] = part === 'fit' \? await loadFitVideos\(applicationId\) : \[\];/);
  assert.match(PAGE, /sb\.rpc\('get_application_video_screenings', \{ p_application_id: applicationId \}\);\s+if \(error \|\| data\?\.error\) return \[\];/,
    'recusa da leitura = sem seção, nunca erro na tela');
  assert.match(PAGE, /return rows\.filter\(\(v: any\) => v\.pillar === 'fit' && v\.status !== 'opted_out'\)/,
    'só os vídeos do fit, nunca os pilares gerais');
  assert.match(PAGE, /\$\{fitVideos\.length \? fitVideoSection\(fitVideos, applicationId\) : ''\}/, 'sem vídeo (ao vivo), sem seção');
});

test('#3301 f3: o vídeo toca na tela (#3371), sem link do Drive, e a transcrição vai escapada', () => {
  assert.match(PAGE, /const open = v\.drive_file_id \? videoPlayButton\(v\.id, applicationId, I\.videoTexts\) : '';/);
  assert.doesNotMatch(PAGE, /drive\.google\.com/, 'o arquivo só abre para a conta do Núcleo: o link dá acesso negado');
  assert.match(PAGE, /whitespace-pre-wrap max-h-72 overflow-y-auto">\$\{esc\(transcript\)\}<\/p>/);
});

test('#3301 f3: a gestão vê a pergunta do vídeo de fit', () => {
  assert.match(ADMIN, /\+ \(v\.pillar === 'fit' && v\.question_text \? ` · \$\{esc\(v\.question_text\)\}` : ''\);/);
});

test('#3301 f3: os textos existem nos três idiomas', () => {
  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const src = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8');
    for (const k of ['heading', 'hint', 'question', 'transcript', 'noTranscript'])
      assert.match(src, new RegExp(`'myEvals\\.fitVideo\\.${k}': '[^']+'`), `${lang}: ${k}`);
  }
});
