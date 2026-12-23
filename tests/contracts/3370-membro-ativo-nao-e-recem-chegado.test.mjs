/**
 * Contract: #3370 — membro ativo que se candidata a outra vaga deixa de ser tratado como recém-chegado.
 *
 * Decisão do GP (17/12/2026, opção a): o portal abre com "você já é membro", traz o perfil do cadastro recolhido e
 * mostra o consentimento de IA com uma nota curta. O consentimento NÃO é herdado: a política de privacidade (seções
 * 4 e 5) faz dele a base legal exclusiva da análise por IA, registrada por candidatura. O e-mail de boas-vindas e o
 * lembrete de consentimento deixam de ir para membro ativo; entra um texto curto com o próximo passo da vaga.
 *
 * Cada asserção amarra a condição (é membro ativo) ao resultado (o que muda), dentro do bloco que decide.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIG_DIR = resolve(ROOT, 'supabase/migrations');
const n = (s) => maskLineComments(s).replace(/\s+/g, ' ');
const js = (p) => maskJsComments(readFileSync(resolve(ROOT, p), 'utf8')).replace(/\s+/g, ' ');

function corpo(nome) {
  const cap = latestFunctionCapture(ROOT, nome);
  assert.ok(cap, `${nome}: nenhuma migration cria esta função`);
  return n(cap.block);
}

const files = readdirSync(MIG_DIR).filter((f) => f.endsWith('_3370_membro_ativo_nao_e_recem_chegado.sql'));
const MIG = files.length === 1 ? n(readFileSync(join(MIG_DIR, files[0]), 'utf8')) : '';

test('M0. a migration é uma só', () => {
  assert.equal(files.length, 1, `uma migration *_3370_membro_ativo_nao_e_recem_chegado.sql (achadas: ${files.length})`);
});

test('M1. membro ativo = o membro que o portal identifica, e só se is_active', () => {
  assert.match(corpo('_application_active_member'),
    /SELECT m\.id FROM public\.members m WHERE m\.id = public\._portal_member_for_application\(p_application_id\) AND m\.is_active IS TRUE;/,
    'a identificação deixou de ser a do portal, ou deixou de exigir membro ativo');
  assert.match(MIG, /REVOKE ALL ON FUNCTION public\._application_active_member\(uuid\) FROM PUBLIC, anon, authenticated;/);
  assert.match(MIG, /GRANT EXECUTE ON FUNCTION public\._application_active_member\(uuid\) TO service_role;/);
  assert.doesNotMatch(MIG, /GRANT [A-Z, ]+ ON FUNCTION public\._application_active_member\(uuid\) TO [^;]*(anon|authenticated|PUBLIC)/,
    'a função não pode ser chamada pela API pública');
});

test('M2. o portal recebe o contexto de membro só quando ele é ativo, e o consentimento anterior não conta revogado nem esta candidatura', () => {
  const c = corpo('consume_onboarding_token');
  assert.match(c, /v_active_member := public\._application_active_member\(v_app\.id\);/);
  assert.match(c,
    /'member_context', CASE WHEN v_active_member IS NULL THEN NULL ELSE \( SELECT jsonb_build_object\( 'is_active_member', true, 'prior_consent_at', \(SELECT max\(p\.consent_ai_analysis_at\) FROM public\.selection_applications p WHERE p\.id <> v_app\.id AND lower\(p\.email\) IN \(lower\(v_app\.email\), lower\(m\.email\)\) AND p\.consent_ai_analysis_at IS NOT NULL AND p\.consent_ai_analysis_revoked_at IS NULL\), 'profile', jsonb_build_object\('linkedin_url', m\.linkedin_url, 'phone', m\.phone, 'credly_url', m\.credly_url\)\) FROM public\.members m WHERE m\.id = v_active_member\) END,/,
    'o contexto de membro mudou de condição ou de conteúdo');
  // O consentimento desta candidatura continua sendo o DESTA candidatura: nada é herdado.
  assert.match(c, /'has_consent', v_app\.consent_ai_analysis_at IS NOT NULL AND v_app\.consent_ai_analysis_revoked_at IS NULL,/,
    'has_consent deixou de ser o da própria candidatura');
});

test('M3. o lembrete de consentimento deixa membro ativo de fora', () => {
  assert.match(corpo('_dispatch_consent_nudge_core'),
    /AND al\.created_at > now\(\) - interval '7 days' \) AND \( SELECT .*? \) < 2 AND public\._application_active_member\(a\.id\) IS NULL ORDER BY/,
    'membro ativo voltou a receber o lembrete de recém-chegado');
});

test('M4. o worker pergunta ao banco e manda o modelo de membro só para membro ativo', () => {
  const idx = js('cloudflare-workers/pmi-vep-sync/src/index.ts');
  assert.match(idx,
    /const \{ data: activeMemberId, error: activeMemberErr \} = await db\.rpc\('_application_active_member', \{ p_application_id: result\.id \}\);/,
    'o worker deixou de perguntar se a candidatura é de membro ativo');
  const call = idx.slice(idx.indexOf('await dispatchWelcome(db, env, {'), idx.indexOf('});', idx.indexOf('await dispatchWelcome(db, env, {')));
  assert.match(call, /active_member: !activeMemberErr && Boolean\(activeMemberId\),/, 'a resposta do banco não chega ao e-mail');
  const w = js('cloudflare-workers/pmi-vep-sync/src/welcome.ts');
  assert.match(w,
    /const templateSlug = opts\.active_member \? \(pilot \? 'pmi_application_member_received_pilot' : 'pmi_application_member_received'\) : \(pilot \? 'pmi_welcome_line_pilot' : 'pmi_welcome_with_token'\);/,
    'a escolha do modelo de membro mudou de condição ou de resultado');
});

test('M5. os modelos de membro existem nas 3 línguas, herdam as variáveis do modelo que substituem e não pedem cadastro', () => {
  for (const [slug, base] of [
    ['pmi_application_member_received', 'pmi_welcome_with_token'],
    ['pmi_application_member_received_pilot', 'pmi_welcome_line_pilot'],
  ]) {
    const i = MIG.indexOf(`'${slug}',`);
    assert.ok(i > 0, `${slug}: a migration não cria o modelo`);
    const bloco = MIG.slice(i, MIG.indexOf(';', MIG.indexOf(`WHERE slug = '${slug}'`)));
    assert.match(bloco, new RegExp(`t\\.target_audience, t\\.category, t\\.theme, t\\.variables FROM public\\.campaign_templates t WHERE t\\.slug = '${base}'`),
      `${slug} não herda variáveis e público de ${base}`);
    for (const l of ['pt', 'en', 'es']) assert.ok((bloco.match(new RegExp(`'${l}', E?'`, 'g')) ?? []).length === 3, `${slug}: falta a língua ${l}`);
    assert.doesNotMatch(bloco, /complete seu cadastro|complete your registration|complete su registro|boas-vindas/i,
      `${slug} voltou a tratar o membro como recém-chegado`);
    assert.match(bloco, /\{\{onboarding_url\}\}/, `${slug} sem o link do próximo passo`);
  }
});

test('M6. o portal: faixa de membro fora da aprovação, perfil recolhido, e o texto do consentimento segue inteiro', () => {
  const p = js('src/components/pmi-onboarding/PMIOnboardingPortal.tsx');
  assert.match(p, /const isActiveMember = Boolean\(memberContext\?\.is_active_member\);/);
  assert.match(p, /\{isActiveMember && !isApproved && \( <div data-testid="member-application-banner"/,
    'a faixa "você já é membro" mudou de condição');
  assert.match(p, /\{isActiveMember \? \( <details data-testid="member-profile"/, 'o perfil do membro deixou de vir recolhido');
  assert.match(p, /useState\(initialPayload\?\.application\?\.phone \?\? memberProfile\?\.phone \?\? ''\)/,
    'o telefone deixou de vir do cadastro do membro');
  // #1666: o hash de evidência prova o texto exibido. A nota de membro vem ANTES, e o texto completo continua fora de
  // qualquer condição, logo abaixo.
  assert.match(p,
    /\{isActiveMember && \( <p data-testid="member-consent-note"[^>]*> (?:\{ \} )?\{memberContext\?\.prior_consent_at \? T\('pmi\.onboarding\.memberConsentPrior'\)\.replace\('\{date\}', fmtData\(memberContext\.prior_consent_at\)\) : T\('pmi\.onboarding\.memberConsentNew'\)\} <\/p> \)\} <p className="text-gray-600 text-sm mb-4"> \{T\('pmi\.onboarding\.consentBody'\)\} <\/p>/,
    'o texto completo do consentimento deixou de aparecer para o membro, e o hash passaria a provar um texto não exibido');
  assert.match(p, /label_text_hash: await sha256Hex\(T\('pmi\.onboarding\.consentBody'\)\),/);
});

test('M7. as 4 chaves novas existem nas 3 línguas', () => {
  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const i = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8');
    for (const k of ['memberApplicationBanner', 'memberProfileSummary', 'memberConsentPrior', 'memberConsentNew']) {
      assert.ok(i.includes(`'pmi.onboarding.${k}': '`), `${lang}: falta pmi.onboarding.${k}`);
    }
    assert.ok(i.includes("'pmi.onboarding.memberConsentPrior': '") && /'pmi\.onboarding\.memberConsentPrior': '[^']*\{date\}/.test(i),
      `${lang}: memberConsentPrior sem a data`);
  }
});
