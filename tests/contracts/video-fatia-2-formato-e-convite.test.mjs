/**
 * Vídeo no lugar da entrevista, fatia 2 (decisões do GP de 10/12/2026: D1 formato por vaga com exceção da gestão,
 * D2 ao vivo sem justificar, D4 prazo de 10 dias com a gestão decidindo no vencimento).
 *
 *   F1. formato na vaga e na entrevista com 'live' por padrão; nenhuma vaga liga o vídeo na migration;
 *   F2. o prazo é configuração (sla_policies 'selection_video_due'); sem ele o convite não sai;
 *   F3. formato efetivo = exceção da candidatura, senão a vaga, senão 'live';
 *   F4. o convite pós-corte desvia para o vídeo DEPOIS dos portões (piloto, idempotência, objetiva) e ANTES do
 *       link de agenda;
 *   F5. o convite do vídeo: vence os links vivos, emite um link que vale até o prazo, manda selection_video_invite,
 *       grava prazo, carimbo e auditoria;
 *   F6. a exceção da gestão: manage_member, motivo obrigatório, recusa piloto e recusa depois do convite;
 *   F7. entrevista por vídeo não vira evento de agenda;
 *   F8. o template tem pt, en e es, usa só as variáveis declaradas e diz que o ao vivo não precisa de justificativa;
 *   F9. os helpers internos não são executáveis por cliente.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIGRATIONS = resolve(ROOT, 'supabase/migrations');
const norm = (s) => maskLineComments(s).replace(/\s+/g, ' ');
const corpo = (n) => norm(latestFunctionCapture(ROOT, n).block);
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('_video_fatia_2_formato_e_convite.sql'));
const RAW = files.length === 1 ? readFileSync(join(MIGRATIONS, files[0]), 'utf8') : '';
const MIG = norm(RAW);

test('F1. formato com live por padrão, e nenhuma vaga liga o vídeo aqui', () => {
  assert.equal(files.length, 1);
  assert.match(MIG, /ALTER TABLE public\.vep_opportunities ADD COLUMN interview_format text NOT NULL DEFAULT 'live' CONSTRAINT vep_opportunities_interview_format_check CHECK \(interview_format IN \('live', 'video'\)\);/);
  assert.match(MIG, /ALTER TABLE public\.selection_interviews ADD COLUMN format text NOT NULL DEFAULT 'live' CONSTRAINT selection_interviews_format_check CHECK \(format IN \('live', 'video'\)\);/);
  assert.match(MIG, /ADD COLUMN interview_format_override text CONSTRAINT selection_applications_interview_format_override_check CHECK \(interview_format_override IN \('live', 'video'\)\), ADD COLUMN video_due_at timestamptz;/);
  assert.doesNotMatch(MIG, /\b(interview_format|interview_format_override)\s*=\s*'video'/, 'a migration liga o vídeo em alguma vaga ou candidatura');
  assert.doesNotMatch(MIG, /UPDATE public\.vep_opportunities/, 'a migration escreve em vagas');
});

test('F2. o prazo vem de sla_policies, e sem ele o convite não sai', () => {
  assert.match(MIG, /SELECT 'selection_video_due', interval '10 days', 'sla',/);
  const c = corpo('_convidar_para_video');
  assert.match(c, /SELECT value_interval INTO v_prazo FROM public\.sla_policies WHERE policy_key = 'selection_video_due'; IF v_prazo IS NULL THEN RAISE EXCEPTION/);
  assert.match(c, /v_due := now\(\) \+ v_prazo;/);
  assert.doesNotMatch(c, /interval '\d+ days?'/, 'prazo fixo no código');
});

test('F3. formato efetivo: exceção, senão vaga, senão live', () => {
  assert.match(corpo('_formato_da_entrevista'), /SELECT COALESCE\(sa\.interview_format_override, vo\.interview_format, 'live'\) FROM public\.selection_applications sa LEFT JOIN public\.vep_opportunities vo ON vo\.opportunity_id = sa\.vep_opportunity_id WHERE sa\.id = p_application_id/);
});

test('F4. o convite pós-corte desvia para o vídeo depois dos portões e antes do link de agenda', () => {
  const n = corpo('notify_selection_cutoff_approved');
  const ramo = n.indexOf("IF public._formato_da_entrevista(p_application_id) = 'video' THEN RETURN public._convidar_para_video( p_application_id, v_caller.id, CASE WHEN v_is_cron THEN 'cron' ELSE 'manual' END ); END IF;");
  assert.ok(ramo > 0, 'o ramo do vídeo não está na forma esperada');
  for (const antes of ["IF NOT public._na_avaliacao_geral(p_application_id) THEN", 'IF v_app.cutoff_approved_email_sent_at IS NOT NULL THEN', "USING ERRCODE = 'P0003';"]) {
    const i = n.indexOf(antes);
    assert.ok(i > 0 && i < ramo, `o ramo do vídeo vem antes de: ${antes}`);
  }
  assert.ok(ramo < n.indexOf('v_dispatch := public._dispatch_interview_booking_link('), 'o link de agenda sai antes do desvio');
});

test('F5. o convite do vídeo: um link vivo, até o prazo, template, carimbo e auditoria', () => {
  const c = corpo('_convidar_para_video');
  const vence = c.indexOf("UPDATE public.onboarding_tokens t SET expires_at = now() WHERE t.source_type = 'pmi_application' AND t.source_id = v_app.id AND t.scopes @> ARRAY['profile_completion']::text[] AND t.expires_at > now();");
  const emite = c.indexOf('INSERT INTO public.onboarding_tokens');
  assert.ok(vence > 0 && emite > vence, 'os links vivos vencem antes do novo');
  assert.match(c, /ARRAY\['profile_completion', 'video_screening', 'consent_giving'\], now\(\), v_due, p_actor_id, v_app\.organization_id/);
  assert.match(c, /p_template_slug := 'selection_video_invite'/);
  assert.match(c, /'role_label', public\._rotulo_da_vaga\(v_app\.opportunity_title, v_app\.role_applied\)/);
  assert.match(c, /UPDATE public\.selection_applications SET video_due_at = v_due, cutoff_approved_email_sent_at = now\(\), updated_at = now\(\) WHERE id = v_app\.id;/);
  assert.match(c, /'selection\.video_invite_dispatched'/);
});

test('F6. a exceção da gestão: manage_member, motivo, só antes do convite (geral e piloto)', () => {
  const s = corpo('set_application_interview_format');
  assert.match(s, /IF v_caller_id IS NULL OR NOT public\.can_by_member\(v_caller_id, 'manage_member'\) THEN RAISE EXCEPTION/);
  assert.match(s, /IF nullif\(btrim\(p_reason\), ''\) IS NULL THEN RAISE EXCEPTION/);
  // #3301: o piloto passou a aceitar a exceção; o convite do piloto é o video_due_at, o da geral o carimbo do corte.
  assert.doesNotMatch(s, /'reason', 'pilot_track'/, 'a exceção voltou a recusar o piloto');
  const upd = s.indexOf('UPDATE public.selection_applications');
  const conv = s.indexOf("IF public._na_avaliacao_geral(p_application_id) AND v_app.cutoff_approved_email_sent_at IS NOT NULL THEN RETURN jsonb_build_object('success', false, 'reason', 'already_invited',");
  const convPiloto = s.indexOf("IF NOT public._na_avaliacao_geral(p_application_id) AND v_app.video_due_at IS NOT NULL THEN RETURN jsonb_build_object('success', false, 'reason', 'already_invited',");
  assert.ok(conv > 0 && conv < upd, 'recusa depois do convite da geral, antes de gravar');
  assert.ok(convPiloto > 0 && convPiloto < upd, 'recusa depois do convite do piloto, antes de gravar');
  assert.match(s, /'selection\.interview_format_set'/);
  assert.match(MIG, /REVOKE ALL ON FUNCTION public\.set_application_interview_format\(uuid, text, text\) FROM PUBLIC, anon; GRANT EXECUTE ON FUNCTION public\.set_application_interview_format\(uuid, text, text\) TO authenticated;/);
});

test('F7. entrevista por vídeo não vira evento de agenda', () => {
  const s = corpo('_sync_interview_to_event');
  const corte = s.indexOf("IF v_interview.format = 'video' THEN RETURN NULL; END IF;");
  assert.ok(corte > 0 && corte < s.indexOf('INSERT INTO public.events'), 'o corte vem antes de criar o evento');
});

test('F8. o template: pt, en e es, só variáveis declaradas, ao vivo sem justificar', () => {
  const ins = RAW.slice(RAW.indexOf('INSERT INTO public.campaign_templates'), RAW.indexOf("WHERE NOT EXISTS (SELECT 1 FROM public.campaign_templates WHERE slug = 'selection_video_invite')"));
  assert.ok(ins.length > 100, 'insert do template achado');
  const declaradas = new Set(['first_name', 'role_label', 'onboarding_url', 'due_date']);
  for (const k of declaradas) assert.match(ins, new RegExp(`"${k}": \\{"type": "text", "required": true\\}`));
  const usadas = new Set([...ins.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]));
  assert.deepEqual([...usadas].sort(), [...declaradas].sort(), 'variável usada sem declarar, ou declarada sem uso');
  for (const lang of ['pt', 'en', 'es']) assert.equal((ins.match(new RegExp(`'${lang}', `, 'g')) || []).length, 3, `${lang} em assunto, html e texto`);
  // D2 no HTML e no texto de cada idioma
  for (const frase of ['Não precisa justificar.', 'No reason needed.', 'No necesita justificarlo.']) {
    assert.equal(ins.split(frase).length - 1, 2, `"${frase}" no HTML e no texto`);
  }
  assert.doesNotMatch(ins, /—/, 'travessão longo no texto ao candidato');
});

test('F9. os helpers internos não são executáveis por cliente', () => {
  assert.match(MIG, /REVOKE ALL ON FUNCTION public\._formato_da_entrevista\(uuid\) FROM PUBLIC, anon, authenticated;/);
  assert.match(MIG, /REVOKE ALL ON FUNCTION public\._convidar_para_video\(uuid, uuid, text\) FROM PUBLIC, anon, authenticated;/);
  assert.doesNotMatch(MIG, /GRANT[^;]*(_formato_da_entrevista|_convidar_para_video)/);
});
