/**
 * #2010: aviso `digest_weekly` de pessoa ativa não fica represado.
 *
 * O resumo semanal decidia o envio sem olhar os avisos pendentes: numa semana quieta, o aviso não saía.
 * A #2286 pôs os avisos no conteúdo. Este guard confere as duas pontas:
 *  (1) corpo: toda seção que recebe aviso pendente conta para a decisão de enviar;
 *  (2) banco: nenhum aviso com mais de 15 dias (dois resumos de segunda-feira) sem entrega, entre quem recebe o resumo.
 * Pessoa inativa fica de fora: o resumo não vai para ela.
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

function corpoAtual(fn) {
  const re = new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\([\\s\\S]*?AS (\\$\\w*\\$)([\\s\\S]*?)\\1`, 'g');
  let corpo = null;
  for (const f of readdirSync(DIR).filter((n) => n.endsWith('.sql')).sort()) {
    for (const m of readFileSync(resolve(DIR, f), 'utf8').matchAll(re)) corpo = m[2];
  }
  assert.ok(corpo, `corpo de ${fn} encontrado`);
  return corpo.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');
}

test('#2010: aviso pendente sozinho basta para o resumo sair', () => {
  const decide = corpoAtual('generate_weekly_member_digest_cron').match(/v_has_content := (.*?);/);
  assert.ok(decide, 'decisão de envio encontrada');
  assert.ok(decide[1].includes("OR jsonb_array_length(v_digest->'sections'->'other_notifications') > 0"),
    'other_notifications, o destino de todo tipo sem seção própria, entra na decisão');
});

test('#2010 banco: nenhum aviso represado entre quem recebe o resumo', { skip }, async () => {
  const sb = createClient(URL_, KEY, { auth: { persistSession: false } });
  const corte = new Date(Date.now() - 15 * 864e5).toISOString();
  const base = () => sb.from('notifications')
    .select('id, members!notifications_recipient_id_fkey!inner(is_active)', { count: 'exact', head: true })
    .eq('delivery_mode', 'digest_weekly')
    .eq('members.is_active', true)
    .eq('members.notify_weekly_digest', true)
    .in('members.notify_delivery_mode_pref', ['weekly_digest', 'custom_per_type']);
  const entregues = await base().not('digest_delivered_at', 'is', null).lt('created_at', corte);
  assert.ok(!entregues.error, `leitura sem erro: ${entregues.error?.message}`);
  assert.ok(entregues.count > 0, 'controle: a mesma leitura enxerga avisos já entregues');
  const parados = await base().is('digest_delivered_at', null).lt('created_at', corte);
  assert.ok(!parados.error, `leitura sem erro: ${parados.error?.message}`);
  assert.equal(parados.count, 0, 'aviso com mais de 15 dias sem entrar em nenhum resumo semanal');
});
