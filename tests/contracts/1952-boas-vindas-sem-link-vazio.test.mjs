/**
 * Contract: #1952 — a boas-vindas do vínculo nunca leva a '/initiative/' sem id.
 *
 * Em 08/2026, 35% das boas-vindas foram com o link '/initiative/' vazio. Sem iniciativa resolvida, a mensagem aponta
 * para a jornada (/workspace). Com iniciativa, segue '/initiative/<id>', e a tribo segue no braço próprio (#2889).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const F = maskLineComments(latestFunctionCapture(process.cwd(), '_enqueue_engagement_welcome').body).replace(/\s+/g, ' ');

test('#1952: sem iniciativa o link é a jornada; com iniciativa, /initiative/<id>', () => {
  assert.match(F,
    /v_link := CASE WHEN v_eng\.initiative_id IS NULL THEN '\/workspace' ELSE '\/initiative\/' \|\| v_eng\.initiative_id::text END;/,
    'o link da boas-vindas voltou a poder sair sem id, ou deixou de ir para a jornada sem iniciativa');
  assert.doesNotMatch(F, /'\/initiative\/' \|\| COALESCE\(/, 'voltou a concatenação que gera /initiative/ vazio');
  const i = F.indexOf('v_link := CASE WHEN v_eng.initiative_id IS NULL');
  const ins = F.indexOf('INSERT INTO public.notifications');
  assert.ok(i >= 0 && ins > i, 'o link é decidido depois do INSERT');
});
