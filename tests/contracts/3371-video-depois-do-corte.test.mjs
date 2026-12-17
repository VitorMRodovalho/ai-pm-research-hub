/**
 * Contract: #3371 fase 1 — o vídeo da seleção chega só depois do corte objetivo, por convite, nas duas trilhas.
 *
 * Caso real (15/12/2026): na trilha geral, a candidata gravou os 5 vídeos na candidatura, antes da avaliação
 * objetiva, e ficou abaixo do corte. O vídeo foi gravado à toa.
 *
 * Camadas:
 *   C1  _convidado_ao_video: formato 'video' E video_due_at preenchido, sem olhar a trilha.
 *   C2  o trigger tira 'video_screening' de todo token de candidatura sem esse convite (nenhum ramo por trilha).
 *   C3  _convidar_para_video grava video_due_at ANTES de emitir o token do convite, senão o trigger tiraria o
 *       escopo do próprio link.
 *   C4  a migration tira o escopo dos links vivos de candidatura sem convite.
 *   C5  o helper é fechado aos clientes.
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
  return { file: cap.file, c: maskLineComments(cap.block).replace(/\s+/g, ' ') };
}

function migration() {
  const f = readdirSync(MIGRATIONS).filter((x) => /_3371_video_depois_do_corte\.sql$/.test(x)).sort().pop();
  assert.ok(f, 'a migration da #3371 fase 1 não existe');
  return maskLineComments(readFileSync(join(MIGRATIONS, f), 'utf8')).replace(/\s+/g, ' ');
}

test('#3371 C1: convidado ao vídeo é formato video E prazo do vídeo, em qualquer trilha', () => {
  const { c } = corpo('_convidado_ao_video');
  assert.match(c,
    /AS \$function\$ SELECT public\._formato_da_entrevista\(p_application_id\) = 'video' AND EXISTS \(SELECT 1 FROM public\.selection_applications sa WHERE sa\.id = p_application_id AND sa\.video_due_at IS NOT NULL\) \$function\$/,
    'a definição de convidado mudou');
  assert.doesNotMatch(c, /_na_avaliacao_geral/, 'o helper voltou a depender da trilha');
});

test('#3371 C2: o trigger tira o vídeo de todo token de candidatura sem convite, sem ramo por trilha', () => {
  const { c } = corpo('_token_de_candidatura_sem_video_no_piloto');
  assert.match(c,
    /IF NEW\.source_type = 'pmi_application' AND 'video_screening' = ANY \(NEW\.scopes\) AND NOT public\._convidado_ao_video\(NEW\.source_id\) THEN NEW\.scopes := array_remove\(NEW\.scopes, 'video_screening'\); END IF;/,
    'a condição do trigger ou o resultado mudou');
  assert.doesNotMatch(c, /_na_avaliacao_geral/, 'o trigger voltou a valer só para uma trilha');
});

test('#3371 C3: o convite da geral carimba o prazo antes de emitir o token', () => {
  const { c } = corpo('_convidar_para_video');
  const carimbo = 'UPDATE public.selection_applications SET video_due_at = v_due, cutoff_approved_email_sent_at = now(), updated_at = now() WHERE id = v_app.id;';
  const n = c.split(carimbo).length - 1;
  assert.equal(n, 1, `o carimbo aparece ${n} vezes`);
  const i = c.indexOf(carimbo);
  const token = c.indexOf('INSERT INTO public.onboarding_tokens');
  const prazo = c.indexOf('v_due := now() + v_prazo;');
  assert.ok(prazo > 0 && i > prazo, 'o carimbo usa o prazo já calculado');
  assert.ok(token > 0 && i < token, 'o carimbo vem depois do token: o trigger tiraria o vídeo do link do convite');
});

test('#3371 C4: a migration tira o vídeo dos links vivos de candidatura sem convite', () => {
  const m = migration();
  assert.match(m,
    /UPDATE public\.onboarding_tokens t SET scopes = t\.scopes WHERE t\.source_type = 'pmi_application' AND 'video_screening' = ANY \(t\.scopes\) AND t\.expires_at > now\(\) AND NOT public\._convidado_ao_video\(t\.source_id\) AND NOT EXISTS \(SELECT 1 FROM public\.selection_applications sa WHERE sa\.id = t\.source_id AND sa\.video_due_at IS NOT NULL\);/,
    'a limpeza dos links vivos sumiu ou mudou de alvo');
});

test('#3371 C5: o helper é fechado aos clientes', () => {
  const m = migration();
  assert.match(m, /REVOKE ALL ON FUNCTION public\._convidado_ao_video\(uuid\) FROM PUBLIC, anon, authenticated; GRANT EXECUTE ON FUNCTION public\._convidado_ao_video\(uuid\) TO service_role;/);
  assert.doesNotMatch(m, /GRANT[^;]*_convidado_ao_video[^;]*(anon|authenticated)/);
});
