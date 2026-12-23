/**
 * Lembrete de consentimento diário (decisão do GP, 10/12/2026).
 *
 * `dispatch_consent_nudge` exigia uma pessoa logada e nunca rodou. O corpo passou para
 * `_dispatch_consent_nudge_core`, que o agendamento chama sem ator. O que este guard afirma, no estado final
 * das migrations:
 *   L1. a RPC pública só chega ao núcleo depois do portão manage_member, e passa o próprio chamador como ator;
 *   L2. o agendamento chama o núcleo sem ator, para valer (dry_run false), e o prazo do link sai da #2265 (guard 2265e);
 *   L3. o núcleo só escolhe quem está em 'submitted', sem consentimento e sem revogação, nunca abriu o portal e
 *       não recebeu lembrete nos últimos 7 dias, até 2 lembretes por candidatura (#2265, GP 23/12/2026). Quem abriu o portal e não consentiu fica de fora;
 *   L4. nenhum papel da API executa o núcleo nem a função do agendamento;
 *   L5. o job é achado pelo nome, agendado uma vez por dia, e a migration aborta se ele não ficou ativo.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIG_DIR = resolve(ROOT, 'supabase/migrations');
const n = (s) => maskLineComments(s).replace(/\s+/g, ' ');

function corpo(nome) {
  const cap = latestFunctionCapture(ROOT, nome);
  assert.ok(cap, `${nome}: nenhuma migration cria esta função`);
  return n(cap.block);
}

const files = readdirSync(MIG_DIR).filter((f) => f.endsWith('_lembrete_de_consentimento_diario.sql'));
const MIG = files.length === 1 ? n(readFileSync(join(MIG_DIR, files[0]), 'utf8')) : '';

test('L0. a migration é uma só', () => {
  assert.equal(files.length, 1, `uma migration *_lembrete_de_consentimento_diario.sql (achadas: ${files.length})`);
});

test('L1. a RPC pública passa pelo portão antes de chegar ao núcleo', () => {
  assert.match(corpo('dispatch_consent_nudge'),
    /IF v_caller IS NULL THEN RAISE EXCEPTION 'Unauthorized: member not found'; END IF; IF NOT public\.can_by_member\(v_caller\.id, 'manage_member'::text\) THEN RAISE EXCEPTION 'Unauthorized: requires manage_member'; END IF; RETURN public\._dispatch_consent_nudge_core\(v_caller\.id, p_dry_run, p_max_count, p_ttl_days, 'dispatch_consent_nudge'\);/,
    'o portão manage_member não precede a chamada ao núcleo, ou o ator não é o chamador');
});

test('L2. o agendamento chama o núcleo sem ator, para valer', () => {
  assert.match(corpo('_consent_nudge_cron'),
    /BEGIN RETURN public\._dispatch_consent_nudge_core\(NULL, false, NULL, 7, 'consent_nudge_cron'\); END;/);
});

test('L3. o núcleo só escolhe quem nunca abriu o portal e não recebeu lembrete em 7 dias', () => {
  assert.match(corpo('_dispatch_consent_nudge_core'),
    /WHERE a\.status = 'submitted' AND c\.status = 'open' AND a\.consent_ai_analysis_at IS NULL AND a\.consent_ai_analysis_revoked_at IS NULL AND EXISTS \( SELECT 1 FROM public\.onboarding_tokens t WHERE t\.source_id = a\.id AND t\.source_type = 'pmi_application' \) AND NOT EXISTS \( SELECT 1 FROM public\.onboarding_tokens t WHERE t\.source_id = a\.id AND t\.source_type = 'pmi_application' AND t\.last_accessed_at IS NOT NULL \) AND NOT EXISTS \( SELECT 1 FROM public\.admin_audit_log al WHERE al\.target_type = 'selection_application' AND al\.target_id = a\.id AND al\.action = 'selection\.consent_nudge_dispatched' AND al\.created_at > now\(\) - interval '7 days' \) AND \( SELECT count\(\*\) FROM public\.admin_audit_log al WHERE al\.target_type = 'selection_application' AND al\.target_id = a\.id AND al\.action = 'selection\.consent_nudge_dispatched' \) < 2 AND public\._application_active_member\(a\.id\) IS NULL ORDER BY/,
    'o critério de quem recebe o lembrete mudou');
});

test('L4. nenhum papel da API executa o núcleo nem o agendamento', () => {
  for (const assinatura of [
    String.raw`_dispatch_consent_nudge_core\(uuid, boolean, integer, integer, text\)`,
    String.raw`_consent_nudge_cron\(\)`,
  ]) {
    assert.match(MIG, new RegExp(`REVOKE ALL ON FUNCTION public\\.${assinatura} FROM PUBLIC, anon, authenticated, service_role;`), `${assinatura} sem REVOKE completo`);
    assert.doesNotMatch(MIG, new RegExp(`GRANT [A-Z, ]+ ON FUNCTION public\\.${assinatura}`), `${assinatura} recebe GRANT`);
  }
});

test('L5. o job é achado pelo nome, roda uma vez por dia e a migration aborta se ele não ficou ativo', () => {
  assert.match(MIG,
    /SELECT jobid INTO v_jobid FROM cron\.job WHERE jobname = 'consent-nudge-daily'; IF v_jobid IS NOT NULL THEN PERFORM cron\.unschedule\(v_jobid\); END IF; PERFORM cron\.schedule\('consent-nudge-daily', '0 13 \* \* \*', 'SELECT public\._consent_nudge_cron\(\)'\); IF NOT EXISTS \(SELECT 1 FROM cron\.job WHERE jobname = 'consent-nudge-daily' AND schedule = '0 13 \* \* \*' AND active\) THEN RAISE EXCEPTION/);
});
