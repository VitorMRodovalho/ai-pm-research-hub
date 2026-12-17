/**
 * Contract: #3250, decisão 2 do framework da jornada de seleção (GP, 04/12/2026) — a vaga piloto 76080 segue sem
 * vídeo neste ciclo, e nada na jornada promete um vídeo que não vai acontecer.
 *
 *   O dado que decide é vep_opportunities.video_invite_by: NULL = a vaga não tem etapa de vídeo.
 *   - a migration zera a data da 76080;
 *   - o worker só manda as boas-vindas do piloto (que prometem o vídeo) quando há data;
 *   - o lembrete do cadastro vale para toda vaga piloto e não fala mais do vídeo, nas 3 línguas;
 *   - o aviso aos candidatos usa só variáveis declaradas, nas 3 línguas, sem travessão.
 *   O portal (passo do vídeo, conversa e "quem avalia") é guardado em 2393l.
 * Camada S (estática): cada asserção casa a condição com o resultado no trecho que decide.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIGRATIONS = resolve(ROOT, 'supabase/migrations');
const todas = () => readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()
  .map((f) => ({ f, s: maskLineComments(readFileSync(join(MIGRATIONS, f), 'utf8')).replace(/\s+/g, ' ') }));
const MIG = todas().filter((x) => x.s.includes("INSERT INTO public.campaign_templates (name, slug, subject, body_html, body_text, target_audience, category, theme, variables) SELECT 'Piloto sem vídeo neste ciclo")).pop();

test('#3250: a 76080 deixa de declarar a data do convite do vídeo', () => {
  assert.ok(MIG, 'a migration do piloto sem vídeo sumiu');
  assert.match(MIG.s, /UPDATE public\.vep_opportunities SET video_invite_by = NULL WHERE opportunity_id = '76080' AND evaluation_track = 'line_pilot';/,
    'a data do convite da 76080 não é zerada');
});

test('#3250: o worker só promete o vídeo nas boas-vindas quando a vaga declara a data', () => {
  const w = maskJsComments(readFileSync(resolve(ROOT, 'cloudflare-workers/pmi-vep-sync/src/welcome.ts'), 'utf8')).replace(/\s+/g, ' ');
  assert.match(w, /const pilot = opts\.evaluation_track === 'line_pilot' && Boolean\(opts\.video_invite_by\); const templateSlug = opts\.active_member \? \(pilot \? 'pmi_application_member_received_pilot' : 'pmi_application_member_received'\) : \(pilot \? 'pmi_welcome_line_pilot' : 'pmi_welcome_with_token'\);/,
    'as boas-vindas do piloto (com a promessa do vídeo) deixaram de depender da data');
});

test('#3250: o lembrete do cadastro vale para toda vaga piloto e não passa a data do vídeo', () => {
  const cap = latestFunctionCapture(ROOT, '_lembrete_do_portal_do_piloto_cron');
  const c = maskLineComments(cap.block).replace(/\s+/g, ' ');
  assert.match(c, /JOIN public\.vep_opportunities vo ON vo\.opportunity_id = sa\.vep_opportunity_id AND vo\.evaluation_track = 'line_pilot' JOIN public\.onboarding_tokens t/,
    'o lembrete voltou a exigir algo além da trilha piloto');
  assert.doesNotMatch(c, /video_invite_by/, 'o lembrete voltou a ler ou passar a data do vídeo');
});

test('#3250: o texto do lembrete troca a promessa do vídeo nas 3 línguas, no HTML e no texto', () => {
  const ini = MIG.s.indexOf('UPDATE public.campaign_templates SET body_html =');
  const bloco = MIG.s.slice(ini, MIG.s.indexOf("WHERE slug = 'pmi_pilot_portal_reminder';", ini));
  assert.ok(ini >= 0 && bloco.length > 0, 'o lembrete não é reescrito');
  const velhas = [
    "'O próximo passo desta vaga é o convite para um vídeo curto, por e-mail, até {{video_invite_by}}.', 'Os próximos passos desta vaga chegam por e-mail.'",
    "'The next step for this opening is the invitation to a short video, by email, by {{video_invite_by}}.', 'The next steps for this opening will reach you by email.'",
    "'El próximo paso de esta vacante es la invitación a un video corto, por correo electrónico, hasta el {{video_invite_by}}.', 'Los próximos pasos de esta vacante le llegarán por correo electrónico.'",
  ];
  const html = bloco.slice(0, bloco.indexOf('body_text ='));
  const texto = bloco.slice(bloco.indexOf('body_text ='));
  for (const v of velhas) {
    assert.ok(html.includes(v), `o HTML do lembrete não troca: ${v.slice(1, 30)}`);
    assert.ok(texto.includes(v), `o texto do lembrete não troca: ${v.slice(1, 30)}`);
  }
  assert.match(bloco, /variables = variables - 'video_invite_by'/, 'o lembrete segue declarando a data do vídeo');
  // As frases trocadas são as que o template original cria: se o texto de origem mudar, a troca vira no-op.
  const orig = todas().filter((x) => x.s.includes("'Lembrete do cadastro, vaga piloto da linha', 'pmi_pilot_portal_reminder',")).pop();
  for (const v of velhas) assert.ok(orig.s.includes(v.slice(1, v.indexOf("', '"))), `a frase de origem mudou: ${v.slice(1, 30)}`);
});

test('#3250: o aviso aos candidatos do piloto usa só variáveis declaradas, nas 3 línguas, sem travessão', () => {
  const ini = MIG.s.indexOf("SELECT 'Piloto sem vídeo neste ciclo");
  const bloco = MIG.s.slice(ini, MIG.s.indexOf("WHERE NOT EXISTS (SELECT 1 FROM public.campaign_templates WHERE slug = 'pmi_pilot_sem_video_2026_12');", ini));
  const decl = JSON.parse(bloco.match(/'(\{"first_name":[^']+\})'::jsonb $/)[1]);
  const usadas = new Set([...bloco.matchAll(/\{\{([a-z_]+)\}\}/g)].map((x) => x[1]));
  for (const v of usadas) assert.ok(decl[v]?.required, `o texto usa {{${v}}}, que o template não declara`);
  for (const v of ['first_name', 'role_label', 'onboarding_url', 'result_by']) assert.ok(usadas.has(v), `o aviso não usa {{${v}}}`);
  for (const lang of ['pt', 'en', 'es']) assert.equal((bloco.match(new RegExp(`'${lang}', `, 'g')) || []).length, 3, `${lang}: falta no assunto, no HTML ou no texto`);
  assert.doesNotMatch(bloco, /—|–/, 'travessão no aviso');
});
