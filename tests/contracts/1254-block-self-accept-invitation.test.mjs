// #1254 (Wave 0) — respond_to_initiative_invitation NÃO pode deixar um pedido self-service
// (invitee == inviter, criado por request_tribe_assignment) ser auto-aceito: isso criaria o
// engagement pulando a revisão do líder (o núcleo do modelo híbrido). Ver
// docs/specs/SPEC_TRIBE_SWITCH_AND_LEADER_REVIEW.md §Wave 0.
// Lê a definição mais nova da função nas migrations (#1932); o gate de body-drift (Phase C) cobre
// divergência live-vs-migration em runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const DIR = resolve(process.cwd(), 'supabase/migrations');
const DEF = /CREATE OR REPLACE FUNCTION public\.respond_to_initiative_invitation\([\s\S]*?AS (\$\w*\$)[\s\S]*?\1/g;
const sql = readdirSync(DIR)
  .filter((n) => n.endsWith('.sql'))
  .sort()
  .flatMap((n) => [...readFileSync(resolve(DIR, n), 'utf8').matchAll(DEF)].map((m) => m[0]))
  .at(-1) ?? '';

test('#1254: migration redefine respond_to_initiative_invitation', () => {
  assert.match(
    sql,
    /CREATE OR REPLACE FUNCTION public\.respond_to_initiative_invitation\(/,
    'a migration deve redefinir respond_to_initiative_invitation',
  );
});

test('#1254: bloqueia accept quando invitee == inviter (self-request)', () => {
  assert.match(
    sql,
    /p_response = 'accept'\s+AND\s+v_invitation\.invitee_member_id = v_invitation\.inviter_member_id/,
    'o guard deve bloquear accept em pedido self-service (invitee == inviter)',
  );
  assert.match(
    sql,
    /Pedido self-service nao pode ser auto-aceito[\s\S]*?USING ERRCODE = 'insufficient_privilege'/,
    'o guard deve levantar insufficient_privilege com a mensagem de auto-aprovação',
  );
});

test('#1254: decline permanece permitido (guard só sobre accept)', () => {
  const guard = sql.match(/IF p_response = 'accept' AND[\s\S]*?END IF;/);
  assert.ok(guard, 'bloco do guard presente');
  assert.doesNotMatch(
    guard[0],
    /'decline'/,
    'o guard não deve mencionar decline — decline segue como caminho de cancelamento',
  );
});
