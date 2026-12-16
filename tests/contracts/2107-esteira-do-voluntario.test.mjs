/**
 * #2107: a esteira do voluntário (get_volunteer_pipeline) e a aba dela em /admin/certificates.
 *   - Portão e recorte iguais aos de get_volunteer_agreement_status: gestão (manage_member), diretoria do capítulo por
 *     engajamento chapter_board, ou voluntariado_director; fora da gestão e da diretoria de voluntariado, só o próprio
 *     capítulo. Sem nenhum dos três, a leitura devolve Unauthorized e nada mais.
 *   - O denominador é a aprovação e o engajamento, não a tabela do Termo (nota de método da issue); quem saiu com Termo
 *     sem contra-assinatura entra, quem saiu com tudo fechado só conta.
 *   - A etapa é derivada; a saída com Termo aberto é decidida antes de "saiu".
 * O nome interno da etapa é etapa_da_esteira, e não stage: o ratchet #1805 lê literal pelo nome da coluna (#2107b).
 * Camada S: cada asserção casa a condição com o resultado no trecho que decide. Camada L: chamada viva sem membro.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const corpo = () => {
  const { body } = latestFunctionCapture(ROOT, 'get_volunteer_pipeline');
  return maskLineComments(body).replace(/\s+/g, ' ');
};

test('#2107: sem gestão, diretoria do capítulo ou diretoria de voluntariado, a leitura devolve só Unauthorized', () => {
  const c = corpo();
  assert.match(c, /IF v_caller_id IS NULL THEN RETURN jsonb_build_object\('error', 'Unauthorized'\); END IF;/);
  assert.match(c, /v_is_manage_member := public\.can_by_member\(v_caller_id, 'manage_member'\);/);
  assert.match(c, /v_is_chapter_board := EXISTS \( SELECT 1 FROM public\.auth_engagements ae WHERE ae\.person_id = v_caller_person_id AND ae\.kind = 'chapter_board' AND ae\.status = 'active'\);/);
  assert.match(c, /v_is_vol_director := EXISTS \( SELECT 1 FROM public\.members m WHERE m\.id = v_caller_id AND 'voluntariado_director' = ANY\(m\.designations\)\);/);
  assert.match(c, /IF NOT v_is_manage_member AND NOT v_is_chapter_board AND NOT v_is_vol_director THEN RETURN jsonb_build_object\('error', 'Unauthorized'\); END IF;/,
    'o portão deixou de recusar quem não tem nenhuma das três autoridades');
});

test('#2107: fora da gestão e da diretoria de voluntariado, só o próprio capítulo', () => {
  const c = corpo();
  const base = c.match(/base AS \((.*?)\), passos AS/);
  assert.ok(base, 'o bloco que escolhe as pessoas sumiu');
  assert.match(base[1], /AND \(v_is_manage_member OR v_is_vol_director OR m\.chapter = v_caller_chapter\) $/,
    'o recorte por capítulo saiu do bloco que escolhe as pessoas');
});

test('#2107: o denominador é a aprovação e o engajamento, e a saída com Termo aberto entra', () => {
  const c = corpo();
  assert.match(c, /public\._portal_member_for_application\(sa\.id\) AS member_id/, 'a aprovação deixou de ir ao membro pelo resolvedor do portal');
  assert.match(c, /FROM public\.selection_applications sa WHERE sa\.status = 'approved'/);
  assert.match(c,
    /WHERE \(pm\.member_id IS NOT NULL OR \(m\.is_active AND EXISTS \(SELECT 1 FROM public\.auth_engagements ae WHERE ae\.person_id = m\.person_id AND ae\.kind = 'volunteer' AND ae\.status = 'active'\)\) OR \(t\.issued_at IS NOT NULL AND t\.counter_signed_at IS NULL\)\)/,
    'a população perdeu a aprovação, o engajamento ativo ou a saída com Termo aberto');
});

test('#2107: a saída com Termo aberto é decidida antes de "saiu", e "saiu" com tudo fechado só conta', () => {
  const c = corpo();
  assert.match(c,
    /CASE WHEN NOT b\.is_active AND b\.signed_at IS NOT NULL AND b\.counter_signed_at IS NULL THEN 'left_open' WHEN NOT b\.is_active THEN 'left' WHEN NOT b\.volunteer_active THEN 'awaiting_engagement' WHEN b\.signed_at IS NULL THEN 'awaiting_term' WHEN b\.counter_signed_at IS NULL THEN 'awaiting_countersign' WHEN p\.steps_total > p\.steps_done THEN 'onboarding' ELSE 'complete' END AS etapa_da_esteira/,
    'a ordem das etapas mudou: a saída com Termo aberto precisa vir antes de "saiu"');
  assert.match(c, /FROM etapa e WHERE e\.etapa_da_esteira <> 'left'\)/, 'quem saiu com tudo fechado voltou às linhas');
});

test('#2107: a função nasce fechada ao anon', () => {
  const sql = readFileSync(resolve(ROOT, 'supabase/migrations/20261216021549_2107_esteira_do_voluntario.sql'), 'utf8');
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.get_volunteer_pipeline\(\) FROM PUBLIC, anon;/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.get_volunteer_pipeline\(\) TO authenticated, service_role;/);
});

test('#2107: a aba existe e o painel não mostra nada quando a leitura recusa', () => {
  const page = readFileSync(resolve(ROOT, 'src/pages/admin/certificates.astro'), 'utf8');
  assert.match(page, /<section data-cert-panel="esteira" class="space-y-6 hidden">\s*<VolunteerPipelinePanel client:load lang=\{lang\} \/>/);
  assert.match(page, /data-cert-tab="esteira"/);
  const panel = readFileSync(resolve(ROOT, 'src/components/admin/VolunteerPipelinePanel.tsx'), 'utf8');
  assert.match(panel, /const \{ data, error \} = await sb\.rpc\('get_volunteer_pipeline'\);/);
  assert.match(panel, /if \(error \|\| !data \|\| data\.error\) \{ setAuthorized\(false\); setRows\(\[\]\); return; \}/,
    'o painel deixou de tratar a recusa da leitura');
  assert.match(panel, /if \(!authorized\) return null;/);
  for (const lang of ['pt-BR', 'en-US', 'es-LATAM']) {
    const src = readFileSync(resolve(ROOT, `src/i18n/${lang}.ts`), 'utf8');
    assert.match(src, /'admin\.certificates\.tabPipeline': '[^']+'/, `${lang}: rótulo da aba`);
  }
});

const URL_BASE = process.env.PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

test('#2107 L: sem membro na sessão, a leitura viva devolve Unauthorized e nenhuma linha', { skip: URL_BASE && KEY ? false : 'requires SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY' }, async () => {
  const sb = createClient(URL_BASE, KEY, { auth: { persistSession: false } });
  const { data, error } = await sb.rpc('get_volunteer_pipeline');
  assert.ifError(error);
  assert.deepEqual(data, { error: 'Unauthorized' }, 'sem auth.uid(), a função não pode devolver linha nenhuma');
});
