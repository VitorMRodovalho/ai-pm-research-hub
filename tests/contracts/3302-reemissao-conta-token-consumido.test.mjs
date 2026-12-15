/**
 * #3302: `reissue_onboarding_link` conta como ATIVO o token que o portal aceita.
 *
 * O portal (`consume_onboarding_token`, `update_pmi_onboarding_step`) aceita o token ate
 * `expires_at`, com ou sem `consumed_at`. A reemissao contava so o token nao consumido, entao a
 * trava contra link duplicado nao valia para quem ja tinha aberto o portal.
 *
 * As duas metades: (A) a contagem nao exige `consumed_at IS NULL` e exige `expires_at > now()`;
 * (B) com contagem > 0 e fora do dry-run, a funcao recusa com `link_ativo_existente` ANTES de
 * inserir token e mandar e-mail. (C) o portal continua aceitando por `expires_at`, que e a regra
 * que a contagem espelha: se o portal passar a recusar token consumido, esta contagem tem de mudar
 * junto.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const corpo = (n) => maskLineComments(latestFunctionCapture(ROOT, n).block);

const blocoDaContagem = () => {
  const b = corpo('reissue_onboarding_link');
  const m = b.match(/SELECT\s+count\(\*\)(?:\s*,\s*max\(t\.expires_at\))?\s+INTO\s+v_ativos[\s\S]*?;/i);
  assert.ok(m, 'a contagem de links ativos (SELECT count(*) INTO v_ativos ...;) sumiu da funcao');
  return m[0];
};

test('#3302 A: a contagem de links ativos nao exclui token consumido', () => {
  const c = blocoDaContagem();
  assert.doesNotMatch(c, /consumed_at\s+IS\s+NULL/i,
    'a contagem voltou a exigir consumed_at IS NULL: token aberto e ainda valido deixaria reemitir por cima');
});

test('#3302 A: a contagem exige token ainda valido (expires_at > now())', () => {
  const c = blocoDaContagem();
  assert.match(c, /source_id\s*=\s*v_app\.id[\s\S]*expires_at\s*>\s*now\(\)/i,
    'a contagem tem de olhar os tokens desta candidatura que ainda nao venceram');
});

test('#3302 B: contagem > 0 recusa com link_ativo_existente antes de emitir token e e-mail', () => {
  const b = corpo('reissue_onboarding_link');
  // #3341: a recusa deixou de depender de `NOT p_dry_run` (vale no ensaio tambem); o guard 3341 amarra isso.
  const recusa = b.search(/IF\s+v_ativos\s*>\s*0\s+THEN\s+RETURN\s+jsonb_build_object\([\s\S]{0,120}'link_ativo_existente'/i);
  const insert = b.search(/INSERT\s+INTO\s+public\.onboarding_tokens/i);
  const email = b.search(/campaign_send_one_off\(/i);
  assert.ok(recusa >= 0, 'a recusa com link_ativo_existente sumiu ou deixou de depender de v_ativos > 0');
  assert.ok(insert > recusa && email > recusa,
    'a recusa tem de vir antes do INSERT do token e do envio do e-mail');
});

test('#3302 C: o portal aceita por expires_at, sem exigir token nao consumido', () => {
  for (const nome of ['consume_onboarding_token', 'update_pmi_onboarding_step']) {
    const b = corpo(nome);
    assert.match(b, /expires_at\s*>\s*now\(\)/i, `${nome} deixou de filtrar por expires_at`);
  }
});
