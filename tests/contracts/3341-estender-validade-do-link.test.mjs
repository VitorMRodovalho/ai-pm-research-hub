/**
 * #3341 fatia 2: `extend_onboarding_link` estende o link do portal AINDA VALIDO, sem e-mail novo.
 *
 * Ate 15/12/2026 isso so se fazia por UPDATE direto em onboarding_tokens. Cada regra amarrada ao resultado:
 * (A) sem link vivo, recusa com `sem_link_vivo` antes de qualquer escrita (link vencido e caso de reemissao);
 * (B) o novo vencimento conta do vencimento atual, com teto de 90 dias a partir de agora, e o UPDATE so alcanca
 *     token vivo e mais curto que o novo (nunca encurta);
 * (C) o ensaio retorna antes do UPDATE; (D) a gravacao deixa auditoria com de-quando-para-quando;
 * (E) nao manda e-mail; (F) o MCP chama a RPC com p_dry_run = confirm !== true.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const corpo = () => maskLineComments(latestFunctionCapture(ROOT, 'extend_onboarding_link').block).replace(/\s+/g, ' ');

test('#3341 E-A: sem link vivo recusa com sem_link_vivo antes de qualquer escrita', () => {
  const b = corpo();
  const recusa = b.search(/IF v_ativos = 0 THEN RETURN jsonb_build_object\( 'success', false, 'reason', 'sem_link_vivo'/);
  const update = b.search(/UPDATE public\.onboarding_tokens/);
  assert.ok(recusa >= 0, 'a recusa sem link vivo sumiu');
  assert.ok(update > recusa, 'a recusa tem de vir antes do UPDATE');
});

test('#3341 E-B: conta do vencimento atual, teto de 90 dias, nunca encurta', () => {
  const b = corpo();
  assert.match(b, /v_novo := LEAST\(v_vigente_ate \+ make_interval\(days => p_days\), now\(\) \+ interval '90 days'\);/);
  assert.match(b, /IF v_novo <= v_vigente_ate THEN RETURN jsonb_build_object\( 'success', false, 'reason', 'teto_de_90_dias'/);
  const upd = b.match(/UPDATE public\.onboarding_tokens t SET expires_at = v_novo WHERE ([^;]*);/);
  assert.ok(upd, 'o UPDATE do vencimento sumiu ou mudou de forma');
  assert.match(upd[1], /t\.expires_at > now\(\)/, 'o UPDATE alcancaria link vencido');
  assert.match(upd[1], /t\.expires_at < v_novo/, 'o UPDATE poderia encurtar um link');
});

test('#3341 E-C: o ensaio retorna antes do UPDATE', () => {
  const b = corpo();
  const ensaio = b.search(/IF p_dry_run THEN RETURN jsonb_build_object\( 'success', true, 'dry_run', true/);
  assert.ok(ensaio >= 0 && ensaio < b.search(/UPDATE public\.onboarding_tokens/));
});

test('#3341 E-D/E: grava auditoria de-para e nao manda e-mail', () => {
  const b = corpo();
  assert.match(b, /'selection\.onboarding_link_extended'[\s\S]*jsonb_build_object\('de', v_vigente_ate, 'para', v_novo, 'tokens', v_alterados\)/);
  assert.doesNotMatch(b, /campaign_send_one_off|send_notification|net\.http_post/, 'estender nao pode mandar e-mail');
});

test('#3341 E-F: o MCP so grava com confirm=true', () => {
  const src = maskJsComments(readFileSync(`${ROOT}/supabase/functions/nucleo-mcp/index.ts`, 'utf8'));
  const i = src.indexOf('case "extend_onboarding":');
  assert.ok(i >= 0, 'a acao extend_onboarding sumiu do selection_decide');
  const bloco = src.slice(i, src.indexOf('break;', i));
  assert.match(bloco, /rpc = "extend_onboarding_link";/);
  assert.match(bloco, /p_dry_run: params\.confirm !== true/);
  assert.match(src, /extend_onboarding: "manage_member"/, 'o portao do MCP para extend_onboarding sumiu');
});
