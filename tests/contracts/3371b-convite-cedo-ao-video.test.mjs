/**
 * Contract: #3371 fase 1b — o convite do vídeo pode sair depois da 1ª objetiva, quando ela passa do corte com folga
 * (decisão do GP em 17/12/2026).
 *
 * As 4 regras do GP:
 *   R1  folga sobre o corte da candidatura, lida da configuração no momento do convite;
 *   R2  o e-mail diz que a candidatura ainda depende da 2ª avaliação (template próprio, 3 idiomas);
 *   R3  o convite cedo NÃO carimba o corte: a confirmação vem pela 2ª objetiva, em _convidar_para_video, sem
 *       reenviar o convite;
 *   R4  o caminho do ao vivo não muda: o convite cedo é só de vídeo, e só da trilha geral.
 * Mais: K a chave nasce desligada; C a volta diária respeita a chave; A nada é executável por cliente.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIGRATIONS = resolve(ROOT, 'supabase/migrations');

function corpo(nome) {
  const cap = latestFunctionCapture(ROOT, nome);
  assert.ok(cap, `${nome}: nenhuma migration cria esta função`);
  return maskLineComments(cap.block).replace(/\s+/g, ' ');
}

function migration() {
  const f = readdirSync(MIGRATIONS).filter((x) => /_3371b_convite_cedo_ao_video\.sql$/.test(x)).sort().pop();
  assert.ok(f, 'a migration da #3371 fase 1b não existe');
  const raw = readFileSync(join(MIGRATIONS, f), 'utf8');
  return { raw, m: maskLineComments(raw).replace(/\s+/g, ' ') };
}

test('#3371b R1: a folga vem da configuração e compara a 1ª objetiva com o corte da candidatura', () => {
  const c = corpo('_motivo_sem_convite_cedo');
  assert.match(c, /SELECT c\.value INTO v_cfg FROM public\.site_config c WHERE c\.key = 'selection_early_video_invite'; v_margem := \(v_cfg->>'margin'\)::numeric;/);
  assert.match(c, /\(array_agg\(e\.weighted_subtotal ORDER BY e\.submitted_at\)\)\[1\] INTO v_objetivas, v_primeira/, 'a 1ª objetiva deixou de ser a mais antiga');
  assert.match(c, /WHEN v_primeira IS NULL OR v_primeira < v_app\.pert_target_score \+ v_margem THEN 'BELOW_CUTOFF_PLUS_MARGIN'/, 'a folga sumiu da comparação');
  assert.match(c, /WHEN v_objetivas <> 1 THEN 'NOT_ONE_OBJECTIVE'/);
  assert.match(c, /WHEN v_app\.objective_score_avg IS NOT NULL THEN 'OBJECTIVE_COMPLETE'/);
  assert.match(c, /WHEN NOT COALESCE\(\(v_cfg->>'enabled'\)::boolean, false\) THEN 'EARLY_INVITE_OFF'/, 'o portão ignora a chave');
  assert.match(c, /ELSE NULL END;/);
});

test('#3371b R2: o template cedo diz, nos 3 idiomas, que a candidatura depende da 2ª avaliação', () => {
  const { raw } = migration();
  const ini = raw.indexOf("'selection_video_invite_early'");
  const fim = raw.indexOf("WHERE NOT EXISTS (SELECT 1 FROM public.campaign_templates WHERE slug = 'selection_video_invite_early')");
  assert.ok(ini > 0 && fim > ini, 'insert do template achado');
  const t = raw.slice(ini, fim);
  for (const frase of ['ainda depende da segunda avaliação', 'still depends on the second review', 'Todavía depende de la segunda evaluación']) {
    assert.equal(t.split(frase).length - 1, 2, `"${frase}" deve aparecer no html e no texto`);
  }
  for (const k of ['first_name', 'role_label', 'onboarding_url', 'due_date']) {
    assert.match(t, new RegExp(`"${k}": \\{"type": "text", "required": true\\}`));
  }
  const c = corpo('_convidar_cedo_para_video');
  assert.match(c, /p_template_slug := 'selection_video_invite_early'/);
});

test('#3371b R3: o convite cedo grava só o prazo do vídeo, e o portão vem antes de tudo', () => {
  const c = corpo('_convidar_cedo_para_video');
  assert.doesNotMatch(c, /cutoff_approved_email_sent_at/, 'o convite cedo carimbou o corte');
  const portao = c.indexOf('v_codigo := public._motivo_sem_convite_cedo(v_app.id); IF v_codigo IS NOT NULL THEN');
  const prazo = c.indexOf('UPDATE public.selection_applications SET video_due_at = v_due, updated_at = now() WHERE id = v_app.id;');
  const token = c.indexOf('INSERT INTO public.onboarding_tokens');
  const envio = c.indexOf('PERFORM public.campaign_send_one_off(');
  assert.ok(portao > 0 && prazo > portao && token > prazo && envio > token, 'a ordem portão, prazo, token, envio mudou');
  const recusa = c.slice(portao, c.indexOf('END IF;', portao));
  assert.doesNotMatch(recusa, /RAISE/, 'um RAISE desfaria o registro em gate_attempts');
  assert.match(recusa, /INSERT INTO public\.gate_attempts/);
});

test('#3371b R3: na 2ª objetiva, a convidada cedo só ganha o carimbo do corte, sem novo convite', () => {
  const c = corpo('_convidar_para_video');
  const recusa = c.indexOf("IF COALESCE((v_portao->>'success')::boolean, false) IS NOT TRUE THEN");
  const ramo = c.indexOf('IF v_app.video_due_at IS NOT NULL THEN');
  const token = c.indexOf('INSERT INTO public.onboarding_tokens');
  assert.ok(recusa > 0 && ramo > recusa && token > ramo, 'o ramo da confirmação fica entre o portão e a emissão');
  const bloco = c.slice(ramo, c.indexOf('END IF;', ramo));
  assert.match(bloco, /UPDATE public\.selection_applications SET cutoff_approved_email_sent_at = now\(\), updated_at = now\(\) WHERE id = v_app\.id;/);
  assert.match(bloco, /RETURN jsonb_build_object\('success', true, 'application_id', v_app\.id, 'email_sent', false, 'reason', 'early_invite_confirmed'/);
  assert.doesNotMatch(bloco, /campaign_send_one_off|onboarding_tokens/, 'a confirmação reenvia ou troca o link');
});

test('#3371b R4: só trilha geral, só pesquisador, só formato vídeo', () => {
  const c = corpo('_motivo_sem_convite_cedo');
  assert.match(c, /WHEN NOT public\._na_avaliacao_geral\(p_application_id\) THEN 'NOT_GENERAL_TRACK'/);
  assert.match(c, /WHEN v_app\.role_applied IS DISTINCT FROM 'researcher' THEN 'NOT_RESEARCHER'/);
  assert.match(c, /WHEN public\._formato_da_entrevista\(p_application_id\) <> 'video' THEN 'NOT_VIDEO_FORMAT'/);
});

test('#3371b K: a chave nasce desligada, com a folga da decisão', () => {
  const { m } = migration();
  assert.match(m, /SELECT 'selection_early_video_invite', '\{"enabled": false, "margin": 12\}'::jsonb WHERE NOT EXISTS/);
});

test('#3371b C: a volta diária respeita a chave e passa pelo portão de cada candidatura', () => {
  const c = corpo('_convidar_cedo_para_video_cron');
  const chave = c.indexOf("IF NOT COALESCE((SELECT (c.value->>'enabled')::boolean FROM public.site_config c WHERE c.key = 'selection_early_video_invite'), false) THEN RETURN");
  const laco = c.indexOf('FOR v_app IN');
  assert.ok(chave > 0 && laco > chave, 'a volta roda antes de ler a chave');
  assert.match(c, /AND public\._motivo_sem_convite_cedo\(a\.id\) IS NULL/);
  assert.match(c, /v_result := public\._convidar_cedo_para_video\(v_app\.id, NULL, 'cron'\);/);
  const { m } = migration();
  assert.match(m, /SELECT cron\.schedule\('selection-early-video-daily', '5 14 \* \* \*', 'SELECT public\._convidar_cedo_para_video_cron\(\)'\);/);
});

test('#3371b A: nenhuma das funções novas é executável por cliente', () => {
  const { m } = migration();
  for (const assinatura of ['_motivo_sem_convite_cedo\\(uuid\\)', '_convidar_cedo_para_video\\(uuid, uuid, text\\)', '_convidar_cedo_para_video_cron\\(\\)']) {
    assert.match(m, new RegExp(`REVOKE ALL ON FUNCTION public\\.${assinatura} FROM PUBLIC, anon, authenticated;`));
  }
  assert.doesNotMatch(m, /GRANT[^;]*(_motivo_sem_convite_cedo|_convidar_cedo_para_video)[^;]*(anon|authenticated)/);
});
