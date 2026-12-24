/**
 * Funcao PL/pgSQL que cita coluna, tabela ou assinatura inexistente so falha quando alguem a chama (#3428). A rotina
 * diaria (invariants-check) pergunta ao banco vivo, com plpgsql_check, se alguma esta assim, gatilhos incluidos.
 *
 * E invariante de DADO (estado do banco, nao do diff): roda fora do portao required, como a deriva de migration.
 * Para ver a lista na hora: select public._audit_plpgsql_errors();
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dbFetch } from '../helpers/db-fetch.mjs';
import { skipDataInvariant } from '../helpers/data-invariant-gate.mjs';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const URL_ = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const skip = skipDataInvariant(!!(URL_ && KEY), 'SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY ausentes');

// Cada entrada aceita SO o erro descrito; outro erro na mesma funcao reprova. Entrada que deixou de ser acusada tambem.
const CONHECIDOS = {
  _alert_sweep_cron: { erro: /_alert_seen|record "v_rec" is not assigned yet/, motivo: 'falso positivo: tabela temporaria criada pela propria funcao' },
  _purge_cron_job_run_details: { erro: /pg_temp\._cron_keep/, motivo: 'falso positivo: tabela temporaria criada pela propria funcao' },
  admin_run_portfolio_data_sanity: { erro: /portfolio_data_sanity_runs/, motivo: 'quebrada, #2863' },
  create_external_signer_invite: { erro: /"consent_status"|"auth_engagements"/, motivo: 'quebrada, #3428: as ADRs 0016 e 0131 contam com ela' },
  get_cpmai_leaderboard: { erro: /cpmai_courses|cpmai_enrollments/, motivo: 'quebrada, #3428: sai junto com a ferramenta do MCP' },
};

test('nenhuma funcao PL/pgSQL nova cita o que nao existe', { skip }, async () => {
  const res = await dbFetch(`${URL_}/rest/v1/rpc/_audit_plpgsql_errors`, {
    method: 'POST', headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(res.status, 200, await res.clone().text());
  const { vistas, achados } = await res.json();
  assert.ok(vistas > 1000, `a varredura viu so ${vistas} funcoes: o zero dela nao provaria nada`);
  const novos = achados.filter((a) => !CONHECIDOS[a.funcao]?.erro.test(a.erro));
  assert.deepEqual(novos, [], `funcao que falha ao ser chamada:\n${novos.map((a) => `${a.funcao}${a.tabela ? ` em ${a.tabela}` : ''}, linha ${a.linha}: ${a.erro}`).join('\n')}`);
  // Serve de controle positivo: o verificador tem de continuar acusando o que se sabe quebrado.
  const acusadas = new Set(achados.map((a) => a.funcao));
  const podres = Object.keys(CONHECIDOS).filter((f) => !acusadas.has(f));
  assert.deepEqual(podres, [], `ja nao sao acusadas, tire de CONHECIDOS: ${podres.join(', ')}`);
});

const bloco = maskLineComments(latestFunctionCapture(process.cwd(), '_audit_plpgsql_errors').block);
test('a varredura inclui gatilho com a tabela dele e nao engole a falha de uma funcao', () => {
  assert.match(bloco, /p\.prorettype <> 'trigger'::regtype OR t\.tgrelid IS NOT NULL/);
  assert.match(bloco, /plpgsql_check_function_tb\(f\.oid::regprocedure, f\.relid::regclass, fatal_errors := false/);
  assert.match(bloco, /EXCEPTION WHEN OTHERS THEN\s+v_achados := v_achados \|\| jsonb_build_object\([\s\S]*?'NAO MEDIDA: '/);
});
test('a rotina diaria roda este arquivo', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.match(pkg.scripts['test:contracts:db'], /tests\/contracts\/3428-plpgsql-check-diario\.test\.mjs/);
  const wf = readFileSync(new URL('../../.github/workflows/invariants-check.yml', import.meta.url), 'utf8');
  assert.match(wf, /cron: '0 7 \* \* \*'/);
  assert.match(wf, /DATA_INVARIANT_GATE: '1'[\s\S]*npm run test:contracts:db/);
});
