/**
 * Contract: #1950 — a liberação para participar é visível e datada (decisão do GP de 15/12/2026).
 *
 * O fluxo oficial de entrada na tribo é o pedido do próprio membro. A data em que o líder aceita o pedido é o ato de
 * liberação. Quem entrou por alocação da coordenação, sem pedido aceito, tem a data do vínculo ativo, com a origem dita.
 *
 * Camada S (estática, na captura vigente de get_my_tribe_request_context):
 *   R1 a data do líder é o aceite do pedido DO PRÓPRIO membro, NA tribo atual, aceito e revisado;
 *   R2 a alocação só entra quando não há aceite, e lê o vínculo ATIVO de voluntário na tribo atual;
 *   R3 a data sai em Brasília, como data (sem fuso que a empurre para o dia anterior);
 *   R4 aditiva: as chaves anteriores seguem no RETURN;
 *   T  a tela mostra a linha só com data e origem, no estado "já participa", com a data lida ao meio-dia UTC.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const norm = (s) => maskLineComments(s).replace(/\s+/g, ' ');
const F = norm(latestFunctionCapture(ROOT, 'get_my_tribe_request_context').block);
const UI = maskJsComments(readFileSync(resolve(ROOT, 'src/components/tribe/TribeRequestBlock.tsx'), 'utf8')).replace(/\s+/g, ' ');

test('R1. a data do líder é o aceite do pedido do próprio membro, na tribo atual', () => {
  assert.match(F,
    /SELECT \(ii\.reviewed_at AT TIME ZONE 'America\/Sao_Paulo'\)::date INTO v_released_on FROM public\.initiative_invitations ii WHERE ii\.invitee_member_id = v_member_id AND ii\.inviter_member_id = v_member_id AND ii\.initiative_id = v_current_tribe_initiative_id AND ii\.status = 'accepted' AND ii\.reviewed_at IS NOT NULL ORDER BY ii\.reviewed_at DESC LIMIT 1; IF v_released_on IS NOT NULL THEN v_released_via := 'leader_review';/,
    'a liberação pelo líder deixou de ser o aceite revisado do pedido do próprio membro na tribo atual');
});

test('R2. a alocação só sem aceite, pelo vínculo ativo de voluntário na tribo atual', () => {
  assert.match(F,
    /v_released_via := 'leader_review'; ELSE SELECT e\.start_date INTO v_released_on FROM public\.engagements e WHERE e\.initiative_id = v_current_tribe_initiative_id AND e\.person_id = v_person_id AND e\.kind = 'volunteer' AND e\.status = 'active' ORDER BY e\.start_date DESC, e\.created_at DESC LIMIT 1; IF v_released_on IS NOT NULL THEN v_released_via := 'allocation'; END IF; END IF;/,
    'a alocação deixou de ser o fallback do vínculo ativo de voluntário na tribo atual');
  const i = F.indexOf("IF v_reason = 'has_tribe' THEN");
  const j = F.indexOf('v_released_on', i);
  assert.ok(i >= 0 && j > i, 'a liberação passou a ser calculada fora do estado "já participa"');
});

test('R3 e R4. a data em Brasília, e as chaves anteriores seguem', () => {
  assert.match(F, /v_released_on date;/, 'a liberação deixou de ser data');
  assert.match(F, /'released_on', v_released_on, 'released_via', v_released_via \);/, 'o RETURN não devolve a liberação');
  for (const k of ['eligible', 'ineligible_reason', 'current_tribe_title', 'current_tribe_id', 'current_tribe_initiative_id',
    'can_self_leave', 'pending', 'expired', 'tribes', 'deadline']) {
    assert.ok(F.includes(`'${k}', v_`), `o RETURN perdeu ${k}`);
  }
});

test('T. a tela mostra a linha só com data e origem, no estado "já participa"', () => {
  const i = UI.indexOf("if (ctx.ineligible_reason === 'has_tribe') {");
  const fim = UI.indexOf('return (', UI.indexOf('return (', i) + 1);
  const bloco = UI.slice(i, fim);
  assert.match(bloco, /\{ctx\.released_on && ctx\.released_via && \( <p data-released [^>]*> ✅ \{copy\.releasedLine\(formatDay\(ctx\.released_on, lang\), ctx\.released_via\)\} <\/p> \)\}/,
    'a linha de liberação saiu do estado "já participa" ou aparece sem data ou sem origem');
  assert.match(UI, /return new Date\(`\$\{date\}T12:00:00Z`\)\.toLocaleDateString\(lang, \{ day: '2-digit', month: 'long', year: 'numeric', timeZone: 'UTC' \}\);/,
    'a data da liberação deixou de ser lida ao meio-dia UTC');
  assert.equal((UI.match(/releasedLine: \(date, via\) => `/g) || []).length, 3, 'a linha de liberação não está nos 3 idiomas');
});
