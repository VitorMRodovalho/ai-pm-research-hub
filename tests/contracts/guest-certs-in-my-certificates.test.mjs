// Quem recebeu certificado de evento como convidado e também é membro não o via em /certificates:
// get_my_certificates lia só `certificates`. Agora junta event_guest_certificates da mesma pessoa,
// e a página baixa esses pela rota da #3200 em vez de montar o PDF no navegador.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const DIR = 'supabase/migrations';
const migFile = readdirSync(DIR).filter((f) => f.endsWith('_guest_certs_in_my_certificates.sql')).sort().pop();
const MIG = migFile ? readFileSync(`${DIR}/${migFile}`, 'utf8') : '';
const page = readFileSync('src/pages/certificates.astro', 'utf8');

test('A: migration existe e recria get_my_certificates', () => {
  assert.ok(migFile, 'migration *_guest_certs_in_my_certificates.sql ausente');
  assert.match(MIG, /CREATE OR REPLACE FUNCTION public\.get_my_certificates\(p_include_volunteer_agreements boolean DEFAULT false\)/);
});

test('B: as linhas de convidado são da MESMA pessoa e só as emitidas, marcadas como event_guest', () => {
  const guest = MIG.match(/IF v_person_id IS NOT NULL THEN([\s\S]*?)END IF;/);
  assert.ok(guest, 'bloco de convidado ausente');
  assert.match(guest[1], /'audience', 'event_guest'/);
  assert.match(guest[1], /FROM event_guest_certificates g\s+WHERE g\.person_id = v_person_id\s+AND g\.status = 'issued';/);
  assert.match(guest[1], /result := result \|\| v_guest;/);
  assert.match(MIG, /SELECT id, person_id INTO v_member_id, v_person_id FROM members WHERE auth_id = auth\.uid\(\);/);
});

test('C: o bloco de certificados de membro mantém os filtros', () => {
  assert.match(MIG, /WHERE c\.member_id = v_member_id\s+AND COALESCE\(c\.status, 'issued'\) NOT IN \('revoked', 'superseded'\)/);
});

test('D: na página, certificado de convidado baixa pela rota da #3200 e nunca pelo botão do PDF de membro', () => {
  assert.match(page, /const isGuest = c\.audience === 'event_guest';/);
  const branch = page.match(/\$\{isGuest \? \(c\.has_pdf \? `([\s\S]*?)` : ''\) : isRejected \? '' : `<button type="button" data-action="download-cert"/);
  assert.ok(branch, 'ramo de convidado antes do botão de download de membro ausente');
  assert.match(branch[1], /href="\/api\/certificates\/guest-pdf\/\$\{encodeURIComponent\(c\.verification_code \|\| ''\)\}"/);
  assert.doesNotMatch(branch[1], /download-cert/);
});
