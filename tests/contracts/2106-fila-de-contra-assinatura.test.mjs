/**
 * #2106: a diretoria acha a fila de contra-assinatura, inclusive de quem ja saiu.
 *
 * (A) o painel lista por INSTRUMENTO: o ramo do termo assinado e sem contra-assinatura nao depende de a pessoa estar
 *     ativa (antes, `m.is_active` envolvia os dois ramos e os termos de quem saiu so eram vistos por consulta);
 * (B) a linha diz se a pessoa esta ativa, para a tela marcar o caso;
 * (C) o denominador do resumo nao muda: continua sendo engajamento ativo de voluntario, nao a fila;
 * (D) o e-mail automatico da via (#2023) vai so a membro ativo: a contra-assinatura retroativa de quem saiu nao vira
 *     e-mail sem decisao do GP;
 * (E) a tela tem a fila "aguardando minha contra-assinatura", abre nela quando ha pendencia, e a fila, a contagem e a
 *     selecao em lote usam o mesmo predicado; quem saiu aparece marcado.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const corpo = (fn) => maskLineComments(latestFunctionCapture(ROOT, fn).block).replace(/\s+/g, ' ');
const PANEL = () => maskJsComments(readFileSync(`${ROOT}/src/components/admin/VolunteerAgreementPanel.tsx`, 'utf8')).replace(/\s+/g, ' ');

test('#2106 A: o termo pendente entra na lista mesmo de quem nao esta ativo', () => {
  const b = corpo('get_volunteer_agreement_status');
  const i = b.lastIndexOf("'can_counter_sign', (");
  const pop = b.slice(b.indexOf(') ORDER BY m.chapter, m.name), \'[]\'::jsonb) FROM public.members m WHERE', i));
  assert.match(pop,
    /FROM public\.members m WHERE \( \(m\.is_active AND EXISTS \( SELECT 1 FROM public\.auth_engagements ae WHERE ae\.person_id = m\.person_id AND ae\.kind = 'volunteer' AND ae\.status = 'active' \)\) OR EXISTS \( SELECT 1 FROM public\.certificates c WHERE c\.member_id = m\.id AND c\.type = 'volunteer_agreement' AND c\.status = 'issued' AND c\.counter_signed_at IS NULL \) \) AND \(v_is_manage_member OR v_is_vol_director OR m\.chapter = v_caller_chapter\)/,
    'a populacao da lista voltou a exigir pessoa ativa para o termo pendente');
});

test('#2106 B: a linha diz se a pessoa esta ativa e se tem engajamento', () => {
  const b = corpo('get_volunteer_agreement_status');
  assert.match(b, /'is_active', m\.is_active, 'has_volunteer_engagement', EXISTS \( SELECT 1 FROM public\.auth_engagements ae WHERE ae\.person_id = m\.person_id AND ae\.kind = 'volunteer' AND ae\.status = 'active' \),/);
});

test('#2106 C: o denominador do resumo continua sendo engajamento ativo de voluntario', () => {
  const b = corpo('get_volunteer_agreement_status');
  const resumo = b.slice(b.indexOf("'summary', ("), b.indexOf("'by_chapter', ("));
  assert.match(resumo, /FROM public\.members m WHERE m\.is_active AND EXISTS \( SELECT 1 FROM public\.auth_engagements ae WHERE ae\.person_id = m\.person_id AND ae\.kind = 'volunteer' AND ae\.status = 'active' \)/,
    'o resumo passaria a contar quem ja saiu');
  assert.doesNotMatch(resumo, /counter_signed_at IS NULL/);
});

test('#2106 D: o e-mail automatico da via vai so a membro ativo', () => {
  const b = corpo('_trg_term_delivery_on_pdf');
  const ativo = b.search(/IF NOT EXISTS \(SELECT 1 FROM public\.members m WHERE m\.id = NEW\.member_id AND m\.is_active\) THEN RETURN NULL; END IF;/);
  const chamada = b.search(/PERFORM public\._term_delivery_enqueue\(NEW\.id, false\);/);
  assert.ok(ativo >= 0, 'a condicao de membro ativo sumiu do gatilho');
  assert.ok(chamada > ativo, 'a condicao tem de vir antes do enfileiramento');
});

test('#2106 E: a tela tem a fila da diretoria, abre nela e marca quem saiu', () => {
  const src = PANEL();
  assert.match(src, /function awaitsCounterSign\(m: MemberRow, globalCanCounterSign: boolean\): boolean \{ return \(m\.can_counter_sign \?\? globalCanCounterSign\) && m\.signed && !m\.counter_signed && m\.agreement_status === 'issued' && !!m\.agreement_cert_id; \}/);
  assert.match(src, /if \(filter === 'awaiting' && !awaitsCounterSign\(m, canCounterSign\)\) return false;/, 'o filtro da fila sumiu');
  assert.match(src, /if \(\(d\.members \|\| \[\]\)\.some\(\(m: MemberRow\) => awaitsCounterSign\(m, d\.can_counter_sign \|\| false\)\)\) setFilter\('awaiting'\);/,
    'a tela deixou de abrir na fila quando ha pendencia');
  assert.match(src, /const canBulkSelect = \(m: MemberRow\): boolean => awaitsCounterSign\(m, canCounterSign\);/, 'lote e fila divergiriam');
  assert.match(src, /\{m\.is_active === false && \( <span title=\{t\.leftProgramTitle\}/, 'quem saiu deixou de ser marcado');
});
