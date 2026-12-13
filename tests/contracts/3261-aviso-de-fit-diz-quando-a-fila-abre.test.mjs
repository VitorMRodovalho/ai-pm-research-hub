// #3261 lacuna 4: o aviso de atribuição de fit diz quando a candidatura aparece na fila.
//
// A fila do fit só mostra a candidatura quando _fit_aberto fecha a parte anterior: sem vídeo na vaga
// (video_invite_by nulo), as objetivas todas enviadas; com vídeo, a primeira nota do vídeo. Cada asserção amarra a
// condição (parte fit e video_invite_by da vaga) ao texto, nas duas funções que atribuem.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const corpo = (fn) => maskLineComments(latestFunctionCapture(ROOT, fn).block).replace(/\s+/g, ' ');

test('#3261 lacuna 4 A: atribuição automática, só no fit, condição pela vaga sem vídeo', () => {
  const b = corpo('_atribui_equipe_da_vaga');
  assert.match(b,
    /\|\| CASE WHEN v_part = 'fit' THEN '\. Cada candidatura aparece na lista quando ' \|\| CASE WHEN \(SELECT vo\.video_invite_by IS NULL FROM public\.vep_opportunities vo WHERE vo\.opportunity_id = p_opportunity_id\) THEN 'as notas objetivas dela estiverem todas enviadas' ELSE 'a primeira nota do vídeo dela for enviada' END ELSE '' END \|\| '\. A lista está em Minhas avaliações\.'/);
});

test('#3261 lacuna 4 B: atribuição manual, só no fit, condição pela vaga sem vídeo', () => {
  const b = corpo('assign_selection_evaluators');
  assert.match(b,
    /\|\| CASE WHEN p_part = 'fit' THEN '\. Cada candidatura aparece na lista quando ' \|\| CASE WHEN v_vo\.video_invite_by IS NULL THEN 'as notas objetivas dela estiverem todas enviadas' ELSE 'a primeira nota do vídeo dela for enviada' END ELSE '' END \|\| '\. A lista está em Minhas avaliações\.'/);
});

test('#3261 lacuna 4 C: a atribuição manual lê video_invite_by da vaga que ela mesma carrega', () => {
  const b = corpo('assign_selection_evaluators');
  assert.match(b, /SELECT vo\.opportunity_id, vo\.title, vo\.initiative_id, vo\.organization_id, vo\.video_invite_by INTO v_vo FROM public\.vep_opportunities vo/);
});
