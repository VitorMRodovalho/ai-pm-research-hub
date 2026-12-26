// #3257: a tela de certificados contra-assina os selecionados de uma vez.
// Afirma o que decide: só os marcados vão, com confirmação que diz quantos; o que falhou continua na lista e marcado,
// com o motivo; e o link ?aba= abre a aba pedida.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const PAGE = readFileSync('src/pages/admin/certificates.astro', 'utf8');
const corte = (ini, fim) => {
  const i = PAGE.indexOf(ini);
  const j = PAGE.indexOf(fim, i);
  assert.ok(i >= 0 && j > i, `bloco ${ini}`);
  return PAGE.slice(i, j).replace(/\s+/g, ' ');
};
const LOTE = corte('const bulkCounterSignPending = async', "pendingEl.addEventListener('change'");

test('A: vão só os selecionados, depois da confirmação com a contagem', () => {
  assert.match(LOTE, /const ids = \[\.\.\.selectedPending\]; if \(ids\.length === 0 \|\| bulkSigning\) return; if \(!confirm\(t\('admin\.certificates\.bulkCounterSignConfirm', lang\)\.replace\('\{n\}', String\(ids\.length\)\)\)\) return;/);
  assert.match(LOTE, /sb\.rpc\('bulk_counter_sign_certificates', \{ p_certificate_ids: ids, p_signed_user_agent: ua \}\)/);
  assert.match(PAGE, /let selectedPending = new Set<string>\(\);/, 'nada vem marcado');
});

test('B: só sai da lista o que o banco confirmou; o resto fica marcado, com o motivo', () => {
  assert.match(LOTE, /const signed = new Set\(results\.filter\(\(r\) => r\?\.result\?\.success === true\)\.map\(\(r\) => String\(r\.id\)\)\);/);
  assert.match(LOTE, /pendingCerts = pendingCerts\.filter\(\(c\) => !signed\.has\(String\(c\.id\)\)\); selectedPending = new Set\(ids\.filter\(\(id\) => !signed\.has\(id\)\)\);/);
  assert.match(LOTE, /failed > 0 \? `\$\{summary\} \$\{t\('admin\.certificates\.bulkCounterSignFailed', lang\)\.replace\('\{reasons\}'/);
});

test('B2: a lista de baixo passa a mostrar como assinado o que o lote assinou', () => {
  assert.match(LOTE, /if \(signed\.has\(String\(c\.id\)\)\) c\.counter_signed_at = signedAt; refreshSigned\(\);/);
  assert.match(PAGE, /const renderSigned = \(\) => \{\s+refreshSigned = renderSigned;/);
});

test('C: o botão fica travado sem seleção e durante o envio', () => {
  assert.match(PAGE, /<button id="pending-bulk-countersign" \$\{n === 0 \|\| bulkSigning \? 'disabled' : ''\}/);
  assert.match(LOTE, /finally \{ bulkSigning = false; renderPending\(\); \}/);
});

test('D: ?aba= abre a aba pedida', () => {
  assert.match(PAGE, /const aba = new URLSearchParams\(location\.search\)\.get\('aba'\);\s+\[\.\.\.btns\]\.find\(\(b\) => b\.getAttribute\('data-cert-tab'\) === aba\)\?\.click\(\);/);
});

test('E: textos nos 3 idiomas, com os marcadores que a tela troca', () => {
  for (const l of ['pt-BR', 'en-US', 'es-LATAM']) {
    const d = readFileSync(`src/i18n/${l}.ts`, 'utf8');
    for (const [k, m] of [['selectAll', ''], ['bulkCounterSign', '{n}'], ['bulkCounterSignConfirm', '{n}'], ['bulkCounterSignResult', '{ok}'],
      ['bulkCounterSignResult', '{failed}'], ['bulkCounterSignFailed', '{reasons}'], ['selectOne', '{name}']]) {
      const v = d.match(new RegExp(`'admin\\.certificates\\.${k}': '([^']+)'`))?.[1];
      assert.ok(v && v.includes(m), `${l} ${k} ${m}`);
    }
  }
});
