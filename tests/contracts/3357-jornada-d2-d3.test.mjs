/**
 * #3357, decisões do GP de 16/12/2026 sobre a jornada de entrada.
 *
 * D2: "Conheça sua tribo" para quem não tem tribo fecha pela presença numa reunião da iniciativa em que a pessoa
 *     tem vínculo ativo. Sem tribo e sem iniciativa, fica aberta. Quem tem tribo continua fechando só pela tribo.
 * D3: "Monte o roadmap" e "Revise as pendências da tribo" fecham quando a tribo do líder já se reuniu DEPOIS que a
 *     etapa abriu. A comparação com a abertura é o que faz a etapa reaberta num ciclo novo esperar a reunião desse
 *     ciclo, em vez de fechar pela reunião do ciclo anterior.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DETECT = maskLineComments(latestFunctionCapture(ROOT, 'auto_detect_onboarding_completions').body);
const PRESENCE = maskLineComments(latestFunctionCapture(ROOT, '_trg_complete_meet_tribe_on_presence').body);

const D2 = /AND \(i\.legacy_tribe_id = m\.tribe_id\s+OR \(m\.tribe_id IS NULL AND EXISTS \(SELECT 1 FROM public\.persons p\s+JOIN public\.engagements g ON g\.person_id = p\.id AND g\.status = 'active'\s+WHERE p\.legacy_member_id = m\.id AND g\.initiative_id = e\.initiative_id\)\)\)/;

test('D2. lote e gatilho: sem tribo, a reunião da iniciativa com vínculo ativo fecha "Conheça sua tribo"', () => {
  const i = DETECT.indexOf("SELECT m.id, 'meet_tribe', 'completed'");
  assert.ok(i > 0, 'bloco meet_tribe ausente no lote');
  const bloco = DETECT.slice(i, DETECT.indexOf('ON CONFLICT', i));
  assert.match(bloco, D2, 'o lote não recorta pela tribo OU, sem tribo, pela iniciativa com vínculo');
  assert.match(PRESENCE, D2, 'o gatilho não recorta pela tribo OU, sem tribo, pela iniciativa com vínculo');
  // O fechamento conta de onde veio: quem não tem tribo fecha por outra via, e a tela de auditoria precisa ver.
  assert.match(bloco, /CASE WHEN m\.tribe_id IS NULL THEN 'd2_presenca_na_iniciativa' ELSE '2718_presenca_na_tribo' END/);
  assert.match(PRESENCE, /CASE WHEN \(SELECT m2\.tribe_id FROM public\.members m2 WHERE m2\.id = NEW\.member_id\) IS NULL\s+THEN 'd2_presenca_na_iniciativa' ELSE '2718_presenca_na_tribo' END/);
});

test('D3. o lote fecha as duas etapas do líder pela reunião da tribo depois da abertura da etapa', () => {
  assert.match(DETECT,
    /UPDATE onboarding_progress op\s+SET status = 'completed', completed_at = now\(\), updated_at = now\(\),\s+metadata = COALESCE\(op\.metadata, '\{\}'::jsonb\) \|\| jsonb_build_object\('completed_via', 'd3_tribo_ja_se_reuniu'\)\s+FROM members m, onboarding_steps s\s+WHERE op\.member_id = m\.id AND s\.id = op\.step_key\s+AND op\.step_key IN \('leader_roadmap', 'leader_review_tribe'\)\s+AND op\.status IN \('pending', 'overdue'\)\s+AND m\.is_active\s+AND public\.onboarding_step_applies\(s\.applies_to_role, public\._onboarding_journey_role\(m\.id\)\)\s+AND EXISTS \(SELECT 1 FROM events e JOIN initiatives i ON i\.id = e\.initiative_id\s+WHERE i\.legacy_tribe_id = m\.tribe_id\s+AND e\.date >= op\.created_at::date AND e\.date <= current_date\);/,
    'D3: só etapa aberta, só de quem ela vale, só pela tribo do líder e só reunião desde a abertura da etapa');
});

test('Leitor. a esteira do voluntário só conta etapa que vale para o papel da jornada da pessoa', () => {
  const PIPE = maskLineComments(latestFunctionCapture(ROOT, 'get_volunteer_pipeline').body);
  assert.match(PIPE,
    /LEFT JOIN \(public\.onboarding_progress op\s+JOIN public\.onboarding_steps os\s+ON os\.id = op\.step_key\s+AND public\.onboarding_step_applies\(os\.applies_to_role, public\._onboarding_journey_role\(op\.member_id\)\)\)\s+ON op\.member_id = b\.member_id\s+GROUP BY b\.member_id/,
    'etapa que não vale volta a contar em steps_total e prende a pessoa em onboarding');
  assert.match(PIPE, /count\(op\.id\) AS steps_total,\s+count\(op\.id\) FILTER \(WHERE op\.status = 'completed'\) AS steps_done,/);
});
