/**
 * #3292 — `selection_decide action='approve'` nunca pode transformar "recusar" em aprovação.
 *
 * `approve_selection_application` não lê `p_decision`: qualquer payload aprova e cria membro,
 * pessoa e vínculo. Medido em 10/12/2026 pela prévia: `decision: {outcome: 'rejected'}` com
 * `confirm: true` teria aprovado. A trava fica no MCP, ANTES da prévia (ADR-0018) e antes da RPC.
 *
 * Este guard amarra a CONDIÇÃO ao RESULTADO dentro do handler de selection_decide:
 *   - o bloco só vale para action === "approve";
 *   - lê outcome/status/decision do payload;
 *   - qualquer valor diferente de approved/approve retorna `invalid(...)` (nada é gravado);
 *   - o bloco vem antes do confirm-gate e antes do `case "approve":` que chama a RPC.
 *
 * Estático: lê o fonte do EF, não precisa de banco.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SRC = readFileSync(resolve(process.cwd(), 'supabase/functions/nucleo-mcp/index.ts'), 'utf8');

function handler() {
  const ini = SRC.indexOf('W4 · selection_decide');
  assert.ok(ini > 0, 'handler de selection_decide não encontrado');
  const fim = SRC.indexOf('case "notify_cutoff":', ini);
  assert.ok(fim > ini, 'fim do trecho de approve não encontrado');
  return SRC.slice(ini, fim);
}

const norm = (s) => s.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ');

test('#3292: a trava recusa todo desfecho que não seja aprovado e devolve invalid()', () => {
  const h = norm(handler());
  assert.match(
    h,
    /if \(params\.action === "approve"\) \{ const pedido = params\.decision \?\? \{\}; const desfechos = \["outcome", "status", "decision"\]\s?\.map\(\(k\) => pedido\[k\]\)\s?\.filter\(\(v\) => v !== undefined && v !== null\)\s?\.map\(\(v\) => String\(v\)\.trim\(\)\.toLowerCase\(\)\); const naoAprova = desfechos\.find\(\(v\) => v !== "approved" && v !== "approve"\); if \(naoAprova !== undefined\) \{ await logUsage\([^;]*\); return invalid\(/,
    'a trava não está na forma que amarra "desfecho diferente de aprovado" a "return invalid"',
  );
});

test('#3292: a trava vem antes da prévia (confirm-gate) e antes da chamada à RPC', () => {
  const h = norm(handler());
  const trava = h.indexOf('const naoAprova = desfechos.find');
  const previa = h.indexOf('params.confirm !== true');
  const rpc = h.indexOf('rpc = "approve_selection_application"');
  assert.ok(trava > 0, 'trava ausente');
  assert.ok(previa > 0 && rpc > 0, 'prévia ou chamada à RPC não encontradas');
  assert.ok(trava < previa, 'a trava vem depois da prévia: a prévia mostraria uma aprovação para um pedido de recusa');
  assert.ok(trava < rpc, 'a trava vem depois da chamada à RPC');
});

test('#3292: a descrição do parâmetro não sugere mais {outcome}', () => {
  const h = handler();
  assert.doesNotMatch(h, /decision payload \(e\.g\. \{outcome, notes\}\)/, 'a descrição ainda sugere outcome');
  assert.match(h, /approve ONLY approves/, 'a descrição não avisa que approve só aprova');
});
