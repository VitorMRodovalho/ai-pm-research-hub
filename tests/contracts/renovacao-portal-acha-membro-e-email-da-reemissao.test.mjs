// Renovacao 2027 (item interno 66). Um membro que renovava recebeu, pela reemissao em candidatura APROVADA,
// o e-mail "Recebemos sua candidatura"; o portal nao achou o membro (e-mail diferente, sem engagement) e
// mostrou "Criar meu acesso", "em avaliacao" ao lado de "Aprovada", o titulo da pasta interna e a triagem por
// video. Este guard amarra cada correcao ao seu resultado.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const norm = (s) => maskLineComments(s).replace(/\s+/g, ' ');
const corpo = (n) => norm(latestFunctionCapture(ROOT, n).block);
const PORTAL = maskJsComments(readFileSync(join(ROOT, 'src/components/pmi-onboarding/PMIOnboardingPortal.tsx'), 'utf8'))
  .replace(/\s+/g, ' ');

test('o portal acha o membro pelo pmi_id, so quando ele aponta um membro, depois do engagement e do e-mail', () => {
  const b = corpo('_portal_member_for_application');
  const iEng = b.indexOf('e.selection_application_id = p_application_id');
  const iMail = b.indexOf('lower(m.email) = lower(sa.email)');
  const iPmi = b.indexOf('m.pmi_id::text = sa.pmi_id::text');
  assert.ok(iEng > 0 && iMail > iEng && iPmi > iMail, 'a ordem e engagement, e-mail, pmi_id');
  assert.match(b,
    /SELECT min\(m\.id::text\)::uuid INTO v_member_id FROM public\.selection_applications sa JOIN public\.members m ON m\.pmi_id IS NOT NULL AND m\.pmi_id::text = sa\.pmi_id::text WHERE sa\.id = p_application_id HAVING count\(\*\) = 1;/,
    'o ramo do pmi_id so devolve membro quando ha exatamente um');
});

test('a reemissao em candidatura aprovada usa o modelo proprio, nunca o de boas-vindas', () => {
  const b = corpo('reissue_onboarding_link');
  assert.match(b,
    /p_template_slug := CASE WHEN v_app\.status = 'approved' THEN 'pmi_portal_link_approved' ELSE 'pmi_portal_new_link' END,/);
  // #2265: a validade dita no ensaio, no e-mail e na auditoria é a que o trigger do link garante.
  assert.match(b, /v_dias := greatest\(p_ttl_days, extract\(day FROM public\._prazo_do_resultado_do_piloto\(\)\)::int\); v_expires := now\(\) \+ make_interval\(days => v_dias\);/);
  assert.equal(b.split("'expires_in_days', v_dias").length - 1, 2, 'o e-mail ou a auditoria voltou a dizer o prazo pedido');
  assert.equal((b.match(/campaign_send_one_off/g) || []).length, 1, 'um envio so');
});

test('o modelo pmi_portal_link_approved existe nos 3 idiomas, sem "Recebemos sua candidatura"', () => {
  // O modelo nasce na migration da renovacao; a funcao pode ser redefinida depois (#3341) sem recriar o modelo.
  const file = '20261215032409_renovacao_portal_acha_membro_e_email_da_reemissao.sql';
  const sql = readFileSync(join(ROOT, 'supabase/migrations', file), 'utf8');
  const m = sql.match(/INSERT INTO public\.campaign_templates[\s\S]*?'pmi_portal_link_approved',([\s\S]*?)FROM public\.campaign_templates t/);
  assert.ok(m, 'a migration da reemissao cria o modelo pmi_portal_link_approved');
  for (const lang of ["'pt'", "'en'", "'es'"]) assert.ok(m[1].split(lang).length - 1 >= 3, `faltam campos em ${lang}`);
  assert.ok(m[1].includes('{{onboarding_url}}'), 'o modelo leva o link');
  assert.doesNotMatch(m[1], /Recebemos sua candidatura|We received your application|Recibimos su candidatura/);
});

test('o topo do portal segue o status e mostra a vaga com periodo, nao a pasta interna', () => {
  assert.match(PORTAL, /const hasOpeningPeriod = Boolean\(opening\?\.start_date && opening\?\.end_date\);/);
  assert.match(PORTAL,
    /\{\(isApprovedApp \? \(hasOpeningPeriod \? T\('pmi\.onboarding\.introApprovedOpening'\) : T\('pmi\.onboarding\.introApproved'\)\) : \(hasOpeningPeriod \? T\('pmi\.onboarding\.introPilot'\) : T\('pmi\.onboarding\.intro'\)\)\)/,
    'aprovada nunca usa o texto de "em avaliacao"; com periodo, o texto e o da vaga');
  assert.match(PORTAL, /\{hasOpeningPeriod \? \( <span[^>]*> \{T\('pmi\.onboarding\.periodLabel'\)\}/, 'o selo mostra o periodo da vaga');
});

test('candidatura aprovada nao ve a triagem por video; renovacao nao ve "criar acesso" no titulo', () => {
  assert.match(PORTAL, /\{hasVideoScope && !isApprovedApp && \( <section className="bg-white/, 'video fora da aprovada');
  assert.match(PORTAL, /\{hasVideoScope && \(!isApprovedApp \|\| videosUploadedCount > 0\) && \( <section data-testid="voice-biometric-consent-section"/,
    'consentimento de voz so para quem gravou, depois de aprovada');
  assert.match(PORTAL, /const isRenewal = isApproved && Boolean\(accountState\?\.member_exists && accountState\?\.has_account\);/);
  assert.match(PORTAL, /T\(isRenewal \? 'pmi\.onboarding\.approvedRenewalTitle' : 'pmi\.onboarding\.approvedTitle'\)/);
  assert.match(PORTAL, /T\(isRenewal \? 'pmi\.onboarding\.approvedRenewalBody' : 'pmi\.onboarding\.approvedBody'\)/);
});

test('os textos novos existem nos 3 idiomas', () => {
  for (const f of ['pt-BR.ts', 'en-US.ts', 'es-LATAM.ts']) {
    const src = readFileSync(join(ROOT, 'src/i18n', f), 'utf8');
    for (const k of ['introApproved', 'introApprovedOpening', 'approvedRenewalTitle', 'approvedRenewalBody']) {
      assert.match(src, new RegExp(`'pmi\\.onboarding\\.${k}': '[^']+'`), `${f}: falta ${k}`);
    }
  }
});
