/**
 * #1876: o convite de agendamento é idempotente de propósito (o cron não martela), e o único reenvio que funcionava
 * na tela era a remarcação, que grava needs_reschedule para quem nunca marcou. A porta deliberada já existia no banco
 * (selection_rescue_unbooked_invite, #1586: autoridade, ciclo aberto, interview_pending, teto manual 3, recusa de gate
 * sem queimar o teto), mas só pelo MCP. Este guard prende o botão do modal a ela.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = process.cwd();
const page = readFileSync(resolve(ROOT, 'src/pages/admin/selection.astro'), 'utf8');

test('#1876: com convite já enviado e candidatura em interview_pending, o modal oferece o reenvio', () => {
  assert.match(page,
    /data-testid="cutoff-invite-sent-badge">[^`]*`;\s+(?:\/\/[^\n]*\n\s+)*if \(row\.status === 'interview_pending'\) \{\s+html \+= `<div[^`]*data-testid="resend-invite-control">[\s\S]*?<button id="resend-invite-btn"/,
    'o botão nasce no ramo do convite já enviado, só para interview_pending');
});

test('#1876: o botão chama a porta governada e trata a recusa de gate como falha', () => {
  const h = page.match(/querySelector\('#resend-invite-btn'\)\?\.addEventListener\('click', async \(ev\) => \{([\s\S]*?)\n        \}\);/);
  assert.ok(h, 'handler do botão encontrado');
  assert.match(h[1], /if \(!confirm\(/, 'pede confirmação');
  assert.match(h[1], /sb\.rpc\('selection_rescue_unbooked_invite', \{ p_application_id: row\.id \}\)/, 'usa a porta de reenvio, não a remarcação');
  assert.doesNotMatch(h[1], /request_interview_reschedule|notify_selection_cutoff_approved/, 'não reenvia por porta que muda status ou é idempotente');
  assert.match(h[1], /if \(data\?\.success === false\) throw new Error/, 'recusa de gate não vira "reenviado"');
});

test('#1876: os textos existem nos três idiomas', () => {
  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const src = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8');
    for (const k of ['resendInviteBtn', 'resendInviteHint', 'resendInviteConfirm', 'resendInviteToast', 'resendInviteError']) {
      assert.match(src, new RegExp(`'admin\\.selection\\.modal\\.${k}': '[^']{5,}'`), `${lang}: ${k}`);
    }
  }
});
