/**
 * Sair do programa passa pelo desligamento. Mudar so members.is_active nao tem efeito (o gatilho devolve o valor pelo
 * member_status), e duas acoes respondiam sucesso assim mesmo.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { latestFunctionCapture } from '../helpers/guard-pin-staleness.mjs';

const R = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const LISTA = R('../../src/components/admin/members/MemberListIsland.tsx');
const PAGINA = R('../../src/pages/admin/member/[id].astro');

for (const f of ['admin_bulk_set_status', 'admin_inactivate_member']) {
  test(`${f} recusa depois do portao e nao escreve nada`, () => {
    const b = latestFunctionCapture(process.cwd(), f).body;
    assert.doesNotMatch(b, /\b(INSERT|UPDATE|DELETE)\b/i);
    assert.doesNotMatch(b, /\bRETURN\b/i);
    const portao = b.indexOf("can_by_member(v_actor_id, 'manage_member')");
    const recusa = b.indexOf("USING ERRCODE = 'feature_not_supported'");
    assert.ok(portao > 0 && recusa > portao);
  });
}

test('nenhuma tela chama as duas funcoes', () => {
  for (const s of [LISTA, PAGINA]) assert.doesNotMatch(s, /admin_bulk_set_status|admin_inactivate_member/);
});

test('a pagina individual leva ao desligamento, e a lista abre a janela so para quem esta ativo', () => {
  assert.match(PAGINA, /offboardMember\(offBtn\.getAttribute\('data-member-id'\) \|\| ''\);/);
  assert.match(PAGINA, /location\.href = '\/admin\/members\?' \+ new URLSearchParams\(\{ \.\.\.\(idioma \? \{ lang: idioma \} : \{\}\), desligar: id \}\);/, 'o idioma vai junto: /en e /es perdem o parametro');
  assert.match(LISTA, /searchParams\.get\('desligar'\);\s*const m = id \? allMembers\.find\(x => x\.id === id && x\.is_active\) : null;\s*if \(!m\) return;\s*openOffboard\(m\);\s*url\.searchParams\.delete\('desligar'\);/);
});
