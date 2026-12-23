/**
 * Tribo de pesquisa nasce inteira: tribo, iniciativa e quadro na mesma funcao. A criacao manual esqueceu o quadro duas
 * vezes (#1219).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { latestFunctionCapture } from '../helpers/guard-pin-staleness.mjs';

const R = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const TELA = R('../../src/pages/admin/initiatives.astro');
const URL_ = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

test('a funcao recusa sem manage_platform antes de escrever, e escreve as tres partes e a auditoria', () => {
  const b = latestFunctionCapture(process.cwd(), 'admin_create_research_tribe').body;
  const recusa = b.search(/IF v_actor_id IS NULL OR NOT public\.can_by_member\(v_actor_id, 'manage_platform'\) THEN\s+RAISE EXCEPTION[^;]*ERRCODE = '42501';/);
  assert.ok(recusa > 0);
  const partes = ['tribes', 'initiatives', 'project_boards', 'admin_audit_log'].map((t) => b.indexOf(`INSERT INTO public.${t} `));
  assert.ok(partes.every((p, i) => p > (i ? partes[i - 1] : recusa)), `ordem das escritas: ${partes}`);
  assert.match(b, /VALUES \('research_tribe', v_name, [^;]*'active', v_tribe_id, v_org,/, 'a iniciativa aponta para a tribo criada');
  assert.match(b, /v_initiative_id, 'manual', 'tribe', 'research_delivery',/, 'o quadro aponta para a iniciativa criada');
  assert.ok(b.indexOf('pg_advisory_xact_lock') < b.indexOf('max(id)'), 'a trava vem antes de escolher o numero');
});

test('create_initiative recusa tribo de pesquisa e aponta para a funcao que existe', () => {
  const b = latestFunctionCapture(process.cwd(), 'create_initiative').body;
  assert.match(b, /IF p_kind = 'research_tribe' THEN\s+RAISE EXCEPTION 'research_tribe deve ser criada por admin_create_research_tribe/);
  assert.doesNotMatch(b, /admin_upsert_legacy_tribe/);
});

test('a tela cria tribo pela funcao propria, so em criacao, e exige o quadrante', () => {
  assert.match(TELA, /const novaTribo = !editingId && kind === TRIBE_KIND;/);
  assert.match(TELA, /if \(novaTribo && !quadrant\) \{[^}]*T\.quadrantRequired[^}]*return; \}/);
  assert.match(TELA, /\} else if \(novaTribo\) \{\s+const \{ error \} = await sb\.rpc\('admin_create_research_tribe', \{\s+p_name: title, p_quadrant: quadrant, p_description: description,\s+\}\);\s+if \(error\) throw error;/);
});

test('ao vivo: toda tribo ativa tem iniciativa e quadro ativo', { skip: URL_ && KEY ? false : 'precisa do banco' }, async () => {
  const ler = async (q) => {
    const r = await fetch(`${URL_}/rest/v1/${q}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
    assert.equal(r.status, 200);
    return r.json();
  };
  const tribos = await ler('tribes?select=id&is_active=eq.true');
  const inis = await ler('initiatives?select=legacy_tribe_id,project_boards(is_active)&legacy_tribe_id=not.is.null');
  assert.ok(tribos.length > 0, 'controle: ha tribo ativa');
  const comQuadro = new Set(inis.filter((i) => i.project_boards.some((b) => b.is_active)).map((i) => i.legacy_tribe_id));
  assert.deepEqual(tribos.map((t) => t.id).filter((id) => !comQuadro.has(id)), []);
});
