/**
 * #1356: editar os links da iniciativa atualiza também a tribo.
 *
 * WhatsApp, Drive e link de reunião moram em initiatives.metadata (o que o formulário grava) e em public.tribes (o que a
 * página da tribo, o painel e a herança do link nos eventos leem). A edição gravava só o primeiro e respondia "ok".
 *  (1) corpo: cada chave enviada é espelhada na coluna do mesmo nome, vazio limpa, chave ausente não mexe.
 *  (2) corpo: o link de reunião exige http(s), como os outros endereços.
 *  (3) banco: nas tribos ativas os dois lugares dizem o mesmo.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';

const URL_ = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const skip = URL_ && KEY ? false : 'Skipped: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY required';
const DIR = resolve(process.cwd(), 'supabase/migrations');
const CAMPOS = ['whatsapp_url', 'drive_url', 'meeting_link'];

function corpoAtual() {
  let corpo = null;
  for (const f of readdirSync(DIR).filter((n) => n.endsWith('.sql')).sort()) {
    const m = readFileSync(resolve(DIR, f), 'utf8')
      .match(/CREATE OR REPLACE FUNCTION public\.manage_initiative_metadata\([\s\S]*?AS (\$\w*\$)([\s\S]*?)\1/);
    if (m) corpo = m[2];
  }
  assert.ok(corpo, 'corpo de manage_initiative_metadata encontrado');
  return corpo.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');
}

test('#1356: a edição espelha na tribo da iniciativa só as chaves enviadas', () => {
  const corpo = corpoAtual();
  assert.ok(corpo.includes('WHERE id = p_initiative_id RETURNING legacy_tribe_id INTO v_tribe_id;'),
    'a tribo é a da iniciativa que acabou de ser gravada');
  const espelho = corpo.match(/IF v_tribe_id IS NOT NULL AND v_filtered \?\| ARRAY\[([^\]]*)\] THEN UPDATE public\.tribes SET (.*?) WHERE id = v_tribe_id; END IF;/);
  assert.ok(espelho, 'o espelho está sob a condição de haver tribo e chave enviada');
  assert.deepEqual(espelho[1].split(',').map((s) => s.trim().replace(/'/g, '')), CAMPOS);
  for (const c of CAMPOS) {
    assert.ok(espelho[2].includes(
      `${c} = CASE WHEN v_filtered ? '${c}' THEN NULLIF(btrim(v_filtered->>'${c}'), '') ELSE ${c} END`),
    `${c}: enviado grava, vazio limpa, ausente fica como está`);
  }
});

test('#1356: o link de reunião é recusado quando não é http(s)', () => {
  assert.match(corpoAtual(),
    /WHERE \(key LIKE '%\\_url' ESCAPE '\\' OR key = 'meeting_link'\) AND value IS NOT NULL AND value <> '' AND value !~\* '\^https\?:\/\/' LIMIT 1; IF v_bad IS NOT NULL THEN RETURN/);
});

test('#1356 banco: tribo e iniciativa ativas têm os mesmos links', { skip }, async () => {
  const sb = createClient(URL_, KEY, { auth: { persistSession: false } });
  const { data: inis, error: e1 } = await sb.from('initiatives')
    .select('legacy_tribe_id, metadata').eq('status', 'active').not('legacy_tribe_id', 'is', null);
  const { data: tribos, error: e2 } = await sb.from('tribes').select('id, whatsapp_url, drive_url, meeting_link');
  assert.ok(!e1 && !e2, `leitura sem erro: ${e1?.message ?? e2?.message}`);
  const porId = new Map(tribos.map((t) => [t.id, t]));
  const limpo = (v) => (v ?? '').trim();
  const diferem = [];
  const preenchidos = Object.fromEntries(CAMPOS.map((c) => [c, 0]));
  for (const i of inis) {
    for (const c of CAMPOS) {
      const naTribo = limpo(porId.get(i.legacy_tribe_id)?.[c]);
      if (naTribo) preenchidos[c]++;
      if (naTribo !== limpo(i.metadata?.[c])) diferem.push(`tribo ${i.legacy_tribe_id}: ${c}`);
    }
  }
  for (const c of CAMPOS) assert.ok(preenchidos[c] > 0, `controle: a leitura enxerga ${c} preenchido`);
  // o endereço não vai na mensagem: o log do CI é público
  assert.deepEqual(diferem, [], 'os dois lugares dizem o mesmo');
});
