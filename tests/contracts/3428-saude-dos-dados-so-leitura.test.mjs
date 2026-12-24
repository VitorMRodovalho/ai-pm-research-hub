/**
 * A tela de saude dos dados so mostra (#3428). O detector antigo oferecia "correcao automatica" que devolveria a
 * tribo da ultima selecao a quem mudou depois dela; o relatorio usado pela tela nao pode escrever nada.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ler = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const TELA = ler('src/components/admin/DataHealthIsland.tsx');
const corpo = maskLineComments(latestFunctionCapture(process.cwd(), 'admin_get_anomaly_report').block);
const REGRAS = [...corpo.matchAll(/'rule', '(\w+)', 'severity', '(\w+)'/g)];

test('o relatorio nao escreve em tabela nenhuma', () => {
  assert.doesNotMatch(corpo, /\b(insert\s+into|update\s+(public\.)?\w+\s+set|delete\s+from|merge\s+into|truncate|execute)\b/i);
});
test('o relatorio so sai para manage_platform: a recusa vem antes da primeira contagem', () => {
  const recusa = corpo.search(/IF NOT public\.can_by_member\(v_caller_id, 'manage_platform'\) THEN\s+RETURN jsonb_build_object\('error', 'Unauthorized'\);/);
  assert.ok(recusa > 0 && recusa < corpo.search(/SELECT count\(/), 'portao antes da leitura');
});
test('nenhuma regra compara com ciclo ou ano fixo', () => {
  assert.doesNotMatch(corpo, /cycle\d-\d{4}|'\d{4}-\d{2}-\d{2}'/);
  assert.match(corpo, /INTO v_cycle_start FROM public\.cycles c WHERE c\.is_current/);
  assert.match(corpo, /e\.date >= v_cycle_start\s+AND e\.type NOT IN \('entrevista', '1on1'\) AND e\.status IS DISTINCT FROM 'cancelled'/);
});
test('linha informativa do registro (trilha de auditoria) nao aparece como pendencia', () => {
  assert.match(corpo, /FROM public\.data_anomaly_log d WHERE d\.auto_fixed = false AND d\.severity IS DISTINCT FROM 'info'/);
});
test('cada regra do relatorio tem texto nos tres idiomas', () => {
  assert.equal(REGRAS.length, 8);
  for (const l of ['pt-BR', 'en-US', 'es-LATAM']) {
    const dic = ler(`src/i18n/${l}.ts`);
    for (const [, regra, sev] of REGRAS) {
      assert.match(dic, new RegExp(`'comp\\.dataHealth\\.rule\\.${regra}': '.+'`), `${l} sem ${regra}`);
      assert.match(dic, new RegExp(`'comp\\.dataHealth\\.severity\\.${sev}': '.+'`), `${l} sem ${sev}`);
    }
  }
});
test('a tela le o relatorio, mostra o erro dele e so escreve pelas duas acoes manuais', () => {
  const rpcs = [...TELA.matchAll(/\.rpc\('(\w+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(rpcs, ['admin_get_anomaly_report', 'admin_resolve_anomaly', 'get_invariant_alerts', 'link_interview_event', 'list_orphan_interview_events']);
  assert.match(TELA, /const refused = anomalyRes\.error\?\.message \|\| rpcBodyError\(anomalyRes\.data\);\s+setLoadError\(refused \|\| null\);/);
  assert.match(TELA, /\{loadError && \(\s*<div role="alert"/);
  assert.match(TELA, /live\.map\(r => \{[\s\S]*?\{r\.count\}/);
});
test('o aviso de termo de abertura aprovado chama create_notification sem ambiguidade (7 argumentos)', () => {
  const f = maskLineComments(latestFunctionCapture(process.cwd(), 'notify_project_charter_chain_approved').block);
  const chamadas = [...f.matchAll(/create_notification\(([\s\S]*?)\);/g)].map((m) => m[1].split(',').length);
  assert.deepEqual(chamadas, [7, 7]);
});
