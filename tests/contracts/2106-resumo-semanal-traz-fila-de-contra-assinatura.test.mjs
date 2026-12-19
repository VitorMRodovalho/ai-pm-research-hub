// tests/contracts/2106-resumo-semanal-traz-fila-de-contra-assinatura.test.mjs
/**
 * #2106: a diretoria so ficava sabendo da contra-assinatura pelo aviso do dia da assinatura
 * (_volunteer_term_signed_digest_cron). Pendencia parada nao gerava lembrete nenhum. O resumo
 * semanal passa a trazer a FILA de Termos que esperam contra-assinatura.
 *
 * O QUE ESTE GUARD AFIRMA
 *   A. a RPC so preenche a secao para quem pode contra-assinar, e devolve vazio para os demais;
 *   B. a audiencia e a mesma do aviso diario (gestao da plataforma, ou diretoria de voluntariado
 *      do capitulo contratante);
 *   C. a fila usa o predicado do painel (issued, sem contra-assinatura) e tira o termo do proprio
 *      destinatario;
 *   D. o orquestrador conta a secao (quem so tem a fila ainda recebe o resumo);
 *   E. o e-mail desenha a secao quando ha item e a soma no total.
 *
 * A camada viva (md5 da captura contra o corpo em producao) e do guard da #2286, que ja compara
 * a captura mais nova das duas funcoes com o banco.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskJsComments, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const cap = (n) => maskLineComments(latestFunctionCapture(ROOT, n)?.block ?? '');
const RPC = cap('get_weekly_member_digest');
const CRON = cap('generate_weekly_member_digest_cron');
const EF = maskJsComments(readFileSync(resolve(ROOT, 'supabase/functions/send-notification-email/index.ts'), 'utf8'));

function secao() {
  const m = RPC.match(/'counter_signature_pending',\s*CASE WHEN COALESCE\(v_can_counter_sign, false\) THEN COALESCE\(\(([\s\S]*?)\), '\[\]'::jsonb\) ELSE '\[\]'::jsonb END/);
  return m ? m[1] : null;
}

test('A. a secao so tem conteudo para quem pode contra-assinar', () => {
  assert.ok(secao(), 'counter_signature_pending condicionada a v_can_counter_sign, com ELSE vazio');
});

test('B. a audiencia e a do aviso diario', () => {
  assert.match(RPC,
    /SELECT public\.can_by_member\(m\.id, 'manage_platform'\)\s+OR \('voluntariado_director' = ANY\(COALESCE\(m\.designations, ARRAY\[\]::text\[\]\)\)\s+AND m\.chapter = 'PMI-' \|\| v_contracting_code\)\s+INTO v_can_counter_sign\s+FROM public\.members m WHERE m\.id = p_member_id/,
    'v_can_counter_sign vem do mesmo predicado de _volunteer_term_signed_digest_cron, sobre o destinatario');
  assert.match(RPC, /WHERE cr\.is_contracting_chapter = true AND cr\.is_active = true/,
    'o capitulo contratante sai do registro, nao de literal');
});

test('C. a fila e a do painel, sem o termo do proprio destinatario', () => {
  const s = secao() ?? '';
  assert.match(s, /c\.type = 'volunteer_agreement'/);
  assert.match(s, /c\.status = 'issued'/);
  assert.match(s, /c\.counter_signed_by IS NULL/);
  assert.match(s, /c\.member_id <> p_member_id/, 'ninguem contra-assina o proprio termo (#2104 item 2)');
  assert.doesNotMatch(s, /m\.is_active\s*=\s*true/, 'quem saiu continua na fila: o instrumento e o sujeito');
});

test('D. o orquestrador conta a secao', () => {
  assert.match(CRON, /v_has_content :=[\s\S]*?OR jsonb_array_length\(v_digest->'sections'->'counter_signature_pending'\) > 0[\s\S]*?;/);
});

test('E. o e-mail desenha a secao e a soma no total', () => {
  assert.match(EF, /const counterSign = sections\.counter_signature_pending \|\| \[\]/);
  assert.match(EF, /\$\{counterSign\.length > 0 \? sectionBlock\('[^']*contra-assinatura', counterSign\.length, '#[0-9a-f]{6}', renderCounterSignList\(counterSign\)\) : ''\}/);
  assert.match(EF, /const totalItems = [^\n]*\bcounterSign\.length\b/);
  assert.match(EF, /\$\{COMMS_ORIGIN\}\/admin\/certificates/);
});
