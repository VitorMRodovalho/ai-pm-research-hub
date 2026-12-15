/**
 * #3341: o ensaio de `reissue_onboarding_link` devolve o mesmo veredito da emissao, e o MCP diz o motivo.
 *
 * Medido em 15/12/2026: com link ainda valido, o ensaio devolvia `success: true` e a emissao recusava com
 * `link_ativo_existente`; pelo MCP a recusa chegava como `refused`, sem motivo.
 *
 * (A) a recusa por link vivo depende so de `v_ativos > 0` (nunca de `p_dry_run`) e vem ANTES do retorno de
 *     sucesso do ensaio; (B) a recusa diz ate quando o link vigente vale; (C) o MCP monta a mensagem de erro
 *     com `reason` e `detail` da RPC.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const corpo = () => maskLineComments(latestFunctionCapture(ROOT, 'reissue_onboarding_link').block).replace(/\s+/g, ' ');

test('#3341 A: link vivo recusa no ensaio e na emissao, antes do sucesso do ensaio', () => {
  const b = corpo();
  const recusa = b.search(/IF v_ativos > 0 THEN RETURN jsonb_build_object\( 'success', false, 'reason', 'link_ativo_existente'/);
  const ensaioOk = b.search(/IF p_dry_run THEN RETURN jsonb_build_object\( 'success', true, 'dry_run', true/);
  assert.ok(recusa >= 0, 'a recusa por link vivo sumiu, ou voltou a depender de outra condicao alem de v_ativos > 0');
  assert.ok(ensaioOk > recusa, 'o sucesso do ensaio tem de vir depois da recusa por link vivo');
  assert.doesNotMatch(b, /v_ativos > 0 AND NOT p_dry_run/, 'a recusa voltou a valer so fora do ensaio');
});

test('#3341 B: a recusa diz ate quando o link vigente vale', () => {
  const b = corpo();
  assert.match(b, /SELECT count\(\*\), max\(t\.expires_at\) INTO v_ativos, v_vigente_ate/);
  assert.match(b, /'vigente_ate', v_vigente_ate/);
});

test('#3341 C: o MCP repassa reason e detail da recusa por retorno', () => {
  const src = maskJsComments(readFileSync(`${ROOT}/supabase/functions/nucleo-mcp/index.ts`, 'utf8'));
  // A linha do selection_decide que trata `success === false` (recusa por retorno da RPC).
  const linha = src.split('\n').find((l) => l.includes('?.success === false)') && l.includes('"selection_decide", false, em, start)'));
  assert.ok(linha, 'o ramo de recusa por retorno do selection_decide sumiu');
  assert.match(linha, /const em = String\(d\.message \|\| d\.gate_failed_reason \|\| \[d\.reason, d\.detail\]\.filter\(Boolean\)\.join\(": "\) \|\| "refused"\)/,
    'a recusa por retorno do selection_decide voltou a esconder reason/detail');
});
