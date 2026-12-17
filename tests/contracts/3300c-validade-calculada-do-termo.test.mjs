/**
 * Contract: #3300 fatia 3 (GP 17/12/2026) — validade do termo calculada, não lembrada.
 *
 * O período impresso no termo veio, em boa parte, da candidatura de janeiro. Um voluntário leu o fim impresso no PDF e
 * concluiu que teria de se candidatar de novo. A vigência real é a do vínculo de voluntário.
 *   U  valid_until é o maior fim entre os vínculos de voluntário ATIVOS, nunca o período do certificado;
 *   E  o estado segue a ordem sem_vinculo > ausente > inconsistente > versao_anterior > valido;
 *   H  cabeçalho desatualizado = função guest ou fim impresso antes do fim do vínculo;
 *   V  'valid' é ter termo emitido e não revogado (decisão T2: o erro está no cabeçalho, não no documento);
 *   A  a função interna não é chamável por ninguém de fora;
 *   R  quem assinou recebe a vigência e o aviso pelo check_my_tcv_readiness; o painel da gestão, por linha;
 *   T  perfil, certificados e painel mostram a vigência do vínculo, e o aviso só quando o cabeçalho ficou para trás.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIGRATIONS = resolve(ROOT, 'supabase/migrations');

function corpo(nome) {
  const cap = latestFunctionCapture(ROOT, nome);
  assert.ok(cap, `${nome}: nenhuma migration cria esta função`);
  return maskLineComments(cap.block).replace(/\s+/g, ' ');
}

function migration() {
  const f = readdirSync(MIGRATIONS).filter((x) => /_3300c_validade_calculada_do_termo\.sql$/.test(x)).sort().pop();
  assert.ok(f, 'a migration da fatia 3 da #3300 não existe');
  return maskLineComments(readFileSync(join(MIGRATIONS, f), 'utf8')).replace(/\s+/g, ' ');
}

const tela = (p) => maskJsComments(readFileSync(resolve(ROOT, p), 'utf8')).replace(/\s+/g, ' ');

test('#3300c U: a vigência vem dos vínculos de voluntário ativos, não do certificado', () => {
  const c = corpo('_volunteer_term_validity');
  assert.match(c, /SELECT max\(e\.end_date\), count\(\*\)::int INTO v_ate, v_vinculos FROM public\.engagements e JOIN public\.persons p ON p\.id = e\.person_id WHERE p\.legacy_member_id = p_member_id AND e\.kind = 'volunteer' AND e\.status = 'active';/);
  assert.match(c, /'valid_until', v_ate,/, 'valid_until deixou de ser o fim do vínculo');
  assert.doesNotMatch(c, /v_ate\s*:=|INTO v_ate[^;]*certificates|period_end[^;]*INTO v_ate/, 'a vigência passou a vir de outro lugar');
});

test('#3300c E: a ordem dos estados', () => {
  const c = corpo('_volunteer_term_validity');
  assert.match(c, /v_estado := CASE WHEN v_vinculos = 0 THEN 'sem_vinculo' WHEN v_termo\.id IS NULL THEN 'ausente' WHEN v_cabecalho_desatualizado THEN 'inconsistente' WHEN v_versao_anterior THEN 'versao_anterior' ELSE 'valido' END;/);
});

test('#3300c H: cabeçalho desatualizado é guest ou fim impresso antes do vínculo; versão anterior só com modelo ativo', () => {
  const c = corpo('_volunteer_term_validity');
  assert.match(c, /WHERE c\.member_id = p_member_id AND c\.type = 'volunteer_agreement' AND c\.status = 'issued' AND c\.revoked_at IS NULL ORDER BY c\.issued_at DESC LIMIT 1;/);
  assert.match(c, /v_cabecalho_desatualizado := v_termo\.function_role = 'guest' OR \(v_ate IS NOT NULL AND \(v_fim_cabecalho IS NULL OR v_fim_cabecalho < v_ate\)\);/);
  assert.match(c, /v_versao_anterior := v_versao_atual IS NOT NULL AND v_termo\.body_version_id IS DISTINCT FROM v_versao_atual;/);
  assert.match(c, /WHERE gd\.doc_type = 'volunteer_term_template' AND gd\.status = 'active'/);
});

test('#3300c V: o termo vale enquanto emitido e não revogado (T2), seja qual for o cabeçalho', () => {
  const c = corpo('_volunteer_term_validity');
  assert.match(c, /'valid', v_termo\.id IS NOT NULL,/);
});

test('#3300c A: a função interna fica fechada', () => {
  assert.match(migration(), /REVOKE ALL ON FUNCTION public\._volunteer_term_validity\(uuid\) FROM PUBLIC, anon, authenticated;/);
});

test('#3300c R: quem assinou recebe vigência e aviso; o painel recebe a validade por linha', () => {
  const r = corpo('check_my_tcv_readiness');
  assert.match(r, /IF v_has_signed THEN v_validade := public\._volunteer_term_validity\(v_member\.id\); RETURN jsonb_build_object\('applicable', true, 'signed', true, 'missing_fields', '\[\]'::jsonb, 'term_state', v_validade ->> 'state', 'valid_until', v_validade -> 'valid_until', 'header_outdated', COALESCE\(\(v_validade ->> 'header_outdated'\)::boolean, false\), 'certificate_id', v_validade -> 'certificate_id'\);/);
  const g = corpo('get_volunteer_agreement_status');
  assert.match(g, /'term_validity', public\._volunteer_term_validity\(m\.id\),/);
});

test('#3300c T: perfil, certificados e painel mostram a vigência do vínculo e o aviso só com cabeçalho desatualizado', () => {
  const p = tela('src/pages/profile.astro');
  assert.match(p, /if \(readiness\?\.applicable && readiness\.signed && readiness\.valid_until\) \{/);
  assert.match(p, /if \(headerEl && readiness\.header_outdated === true\) \{ headerEl\.textContent = PROFILE_I18N\.vaHeaderOutdated/);
  const c = tela('src/pages/certificates.astro');
  assert.match(c, /const isCurrentTerm = c\.type === 'volunteer_agreement' && !isRejected && termo\?\.signed === true && termo\?\.valid_until && termo\?\.certificate_id === c\.id;/);
  assert.match(c, /\$\{termo\.header_outdated === true \? `<div class="mt-1">\$\{esc\(t\('certificates\.termHeaderOutdated', lang\)\)\}<\/div>` : ''\}/);
  const v = tela('src/components/admin/VolunteerAgreementPanel.tsx');
  assert.match(v, /\{m\.term_validity\.valid_until && \( <span className="text-\[var\(--text-secondary\)\]">\{t\.validUntilLabel\} \{fmtDate\(m\.term_validity\.valid_until\)\}<\/span> \)\}/);
  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const i = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8');
    for (const k of ['profile.volunteerValid.title', 'profile.volunteerValid.until', 'profile.volunteerValid.headerOutdated',
      'certificates.termValidUntil', 'certificates.termHeaderOutdated']) {
      assert.match(i, new RegExp(`'${k.replace(/\./g, '\\.')}': '`), `${lang}: falta ${k}`);
    }
    assert.match(i, /'profile\.volunteerValid\.until': '[^']*\{date\}/, `${lang}: a vigência sem a data`);
    // o banner de pendência não fala mais em "deste ano" (#3300: o termo não vence com o ano)
    assert.doesNotMatch(i, /'profile\.volunteerBanner\.(description|rejectedDescription)': '[^']*(deste ano|this year|de este año)/, `${lang}: o banner ainda fala no ano`);
  }
});
