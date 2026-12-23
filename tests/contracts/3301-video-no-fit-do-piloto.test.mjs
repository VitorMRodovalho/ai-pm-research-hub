/**
 * #3301 fatia 1: vídeo no lugar da conversa de fit nas vagas de linha (piloto), camada de banco.
 *
 * Desenho aprovado pelo GP em 11/12/2026 (D1 a D5) com o ajuste de D2: o vídeo responde só às perguntas da linha
 * (os critérios comuns vêm da gestão), um vídeo por pergunta; a conversa ao vivo usa a agenda do dono da vaga.
 *
 * Cada teste amarra a condição ao resultado dentro do bloco que decide: o portão vem antes do efeito (UPDATE,
 * INSERT, e-mail), e a recusa sai por retorno.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIGRATIONS = join(ROOT, 'supabase/migrations');
const norm = (s) => maskLineComments(s).replace(/\s+/g, ' ');
const corpo = (n) => {
  const cap = latestFunctionCapture(ROOT, n);
  assert.ok(cap, `${n}: nenhuma migration cria esta função`);
  return norm(cap.block);
};
const arquivo = () => {
  const f = readdirSync(MIGRATIONS).filter((x) => /_3301_video_no_fit_do_piloto\.sql$/.test(x));
  assert.equal(f.length, 1, 'a migration da fatia 1 da #3301 tem de existir uma vez');
  return readFileSync(join(MIGRATIONS, f[0]), 'utf8');
};
const antes = (s, a, b, msg) => {
  const i = s.indexOf(a);
  const j = s.indexOf(b);
  assert.ok(i >= 0, `${msg}: trecho ausente: ${a.slice(0, 80)}`);
  assert.ok(j > i, `${msg}: "${a.slice(0, 50)}" tem de vir antes de "${b.slice(0, 50)}"`);
};

test('#3301 A: as perguntas do vídeo são as da linha, com pergunta escrita, da versão mais recente da rubrica', () => {
  const c = corpo('_perguntas_do_fit_em_video');
  assert.match(c, /ON sor\.opportunity_id = sa\.vep_opportunity_id AND sor\.part = 'fit' WHERE sa\.id = p_application_id ORDER BY sor\.version DESC LIMIT 1/,
    'a rubrica lida tem de ser a de fit da vaga da candidatura, na versão mais recente');
  assert.match(c, /WHERE NOT \(\(e\.item->>'key'\) = ANY \(public\._criterios_comuns_do_fit\(\)\)\) AND nullif\(btrim\(e\.item->>'question'\), ''\) IS NOT NULL/,
    'ficam fora os critérios comuns e os itens sem pergunta');
  assert.match(corpo('_criterios_comuns_do_fit'), /SELECT ARRAY\['disponibilidade', 'agenda_e_fuso', 'idioma'\]::text\[\]/,
    'os critérios comuns são os três que a gestão avalia (D2 de 11/12)');
});

test('#3301 A: os critérios comuns do banco são os mesmos que /minhas-vagas trava', () => {
  const tela = readFileSync(join(ROOT, 'src/pages/minhas-vagas.astro'), 'utf8');
  const m = tela.match(/COMUNS\s*=\s*new Set\(\[([^\]]*)\]\)/);
  assert.ok(m, '/minhas-vagas deixou de declarar os critérios comuns');
  const daTela = [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort();
  assert.deepEqual(daTela, ['agenda_e_fuso', 'disponibilidade', 'idioma'],
    'a tela e o banco divergem sobre quais critérios do fit são da gestão');
});

test('#3301 B: o piloto mantém o escopo de vídeo só quando convidado (formato video E video_due_at)', () => {
  const c = corpo('_piloto_convidado_ao_video_do_fit');
  assert.match(c, /SELECT NOT public\._na_avaliacao_geral\(p_application_id\) AND public\._formato_da_entrevista\(p_application_id\) = 'video' AND EXISTS \(SELECT 1 FROM public\.selection_applications sa WHERE sa\.id = p_application_id AND sa\.video_due_at IS NOT NULL\)/,
    'as duas metades do convite (formato e carimbo) têm de estar juntas');
});

test('#3301 C: o convite recusa por retorno antes de qualquer carimbo, link ou e-mail', () => {
  const c = corpo('_convidar_piloto_para_video_do_fit');
  for (const g of ["WHEN public._na_avaliacao_geral(v_app.id) THEN 'NOT_PILOT'",
    "WHEN public._formato_da_entrevista(v_app.id) <> 'video' THEN 'NOT_VIDEO_FORMAT'",
    "WHEN v_app.video_due_at IS NOT NULL THEN 'ALREADY_INVITED'",
    "WHEN NOT public._fit_aberto(v_app.id) THEN 'FIT_NOT_OPEN'",
    "sea.part = 'fit' AND sea.withdrawn_at IS NULL) THEN 'NO_FIT_ASSIGNMENT'",
    "WHEN jsonb_array_length(v_perguntas) = 0 THEN 'NO_FIT_QUESTIONS'"]) {
    antes(c, g, 'IF v_codigo IS NOT NULL THEN', 'portão do convite');
  }
  const recusa = c.indexOf("IF v_codigo IS NOT NULL THEN INSERT INTO public.gate_attempts");
  const volta = c.indexOf("'reason', 'gate_refused'", recusa);
  assert.ok(recusa > 0 && volta > recusa, 'a recusa grava em gate_attempts e volta por retorno');
  for (const efeito of ['SET video_due_at = v_due', 'INSERT INTO public.onboarding_tokens', 'campaign_send_one_off(']) {
    assert.ok(c.indexOf(efeito) > volta, `o efeito "${efeito}" tem de vir depois da recusa`);
  }
});

test('#3301 C: o carimbo vem antes do token, senão o gatilho tira o escopo de vídeo', () => {
  const c = corpo('_convidar_piloto_para_video_do_fit');
  antes(c, 'UPDATE public.selection_applications SET video_due_at = v_due', 'INSERT INTO public.onboarding_tokens',
    'carimbo e token');
  assert.match(c, /ARRAY\['profile_completion', 'video_screening', 'consent_giving'\]/);
  assert.match(c, /p_template_slug := 'selection_fit_video_invite'/);
  assert.match(c, /'selection\.fit_video_invite_dispatched'/);
});

test('#3301 D: o disparo manual exige gestão ou o dono/líder ativo da vaga antes de convidar', () => {
  const c = corpo('invite_application_to_fit_video');
  const portao = c.indexOf("IF NOT public.can_by_member(v_caller, 'manage_member') AND NOT (v_vaga.opportunity_id IS NOT NULL AND ( v_vaga.interview_owner_member_id = v_caller OR EXISTS (SELECT 1 FROM public.engagements e WHERE e.person_id = v_person AND e.initiative_id = v_vaga.initiative_id AND e.role = 'leader' AND e.status = 'active'))) THEN RAISE EXCEPTION 'Unauthorized'");
  const chama = c.indexOf("RETURN public._convidar_piloto_para_video_do_fit(p_application_id, v_caller, 'manual');");
  assert.ok(portao > 0, 'o portão do disparo manual mudou ou sumiu');
  assert.ok(chama > portao, 'o convite tem de vir depois do portão');
});

test('#3301 E: no piloto, o registro só aceita pergunta da linha e grava o texto da rubrica', () => {
  const c = corpo('register_video_screening');
  const piloto = c.indexOf("IF NOT public._na_avaliacao_geral(v_application_id) THEN v_perguntas := public._perguntas_do_fit_em_video(v_application_id); IF p_pillar IS DISTINCT FROM 'fit' OR p_question_index IS NULL OR p_question_index < 1 OR p_question_index > jsonb_array_length(v_perguntas) THEN RAISE EXCEPTION 'PILOT_FIT_QUESTION_INVALID");
  const texto = c.indexOf("v_question_text := v_perguntas -> (p_question_index - 1) ->> 'question';");
  const fora = c.indexOf("ELSIF p_pillar = 'fit' THEN RAISE EXCEPTION 'FIT_PILLAR_ONLY_IN_PILOT");
  const ins = c.indexOf('INSERT INTO pmi_video_screenings');
  assert.ok(piloto > 0 && texto > piloto && fora > texto && ins > fora,
    'a validação do piloto, o texto da rubrica e a recusa do fit fora do piloto vêm antes de gravar');
  assert.match(c, /v_application_id, p_pillar, p_question_index, v_question_text,/, 'o texto gravado é o resolvido, não o do cliente');
});

test("#3301 E: o CHECK do pilar aceita 'fit'", () => {
  const s = norm(arquivo());
  assert.match(s, /ADD CONSTRAINT pmi_video_screenings_pillar_check CHECK \(pillar = ANY \(ARRAY\['background', 'communication', 'proactivity', 'teamwork', 'culture_alignment', 'fit'\]::text\[\]\)\);/);
});

test('#3301 F: no piloto, a entrega exige um vídeo por pergunta da linha', () => {
  const c = corpo('submit_video_answers_via_token');
  assert.match(c, /ELSE v_requeridos := jsonb_array_length\(public\._perguntas_do_fit_em_video\(v_app\.id\)\); SELECT count\(DISTINCT vs\.question_index\)::int INTO v_enviados FROM public\.pmi_video_screenings vs WHERE vs\.application_id = v_app\.id AND vs\.pillar = 'fit' AND vs\.question_index BETWEEN 1 AND v_requeridos/,
    'o piloto conta perguntas distintas do fit, dentro do número de perguntas da rubrica');
  antes(c, "IF v_requeridos = 0 OR v_enviados < v_requeridos THEN RETURN", 'INSERT INTO public.selection_interviews',
    'a falta de vídeo recusa antes de criar a entrega');
});

test('#3301 G: no piloto, o ao vivo usa só a agenda do dono da vaga e volta antes do despacho geral', () => {
  const c = corpo('choose_live_interview_via_token');
  const ramo = c.indexOf('IF NOT public._na_avaliacao_geral(v_app.id) THEN SELECT r.url, r.path, r.evaluator_id INTO v_url, v_path, v_dono FROM public.resolve_interview_booking_url(v_app.id)');
  const semAgenda = c.indexOf("IF v_url IS NULL OR v_path IS DISTINCT FROM 'opportunity_owner' THEN RETURN jsonb_build_object('success', false, 'failure_code', 'NO_BOOKING_URL');");
  const troca = c.indexOf("SET interview_format_override = 'live'", semAgenda);
  const volta = c.indexOf("'format', 'live'); END IF;", troca);
  const geral = c.indexOf('v_dispatch := public._dispatch_interview_booking_link(');
  assert.ok(ramo > 0 && semAgenda > ramo && troca > semAgenda, 'sem agenda do dono, nada muda e a troca não acontece');
  assert.ok(volta > troca && geral > volta, 'o ramo do piloto termina antes do despacho do link de agenda geral');
  assert.match(c, /p_template_slug := 'selection_fit_live_chosen'/);
});

test('#3301 H: o cron diário convida só piloto em vídeo sem convite, e está agendado', () => {
  const c = corpo('_piloto_convida_video_do_fit_cron');
  assert.match(c, /WHERE vo\.evaluation_track = 'line_pilot' AND sa\.video_due_at IS NULL/);
  assert.match(c, /AND public\._formato_da_entrevista\(sa\.id\) = 'video' AND public\._fit_aberto\(sa\.id\)/);
  assert.match(c, /v_res := public\._convidar_piloto_para_video_do_fit\(r\.id, NULL, 'cron'\);/);
  assert.match(norm(arquivo()), /SELECT cron\.schedule\('pilot-fit-video-invite-daily', '30 14 \* \* \*', 'SELECT public\._piloto_convida_video_do_fit_cron\(\)'\);/);
});

test('#3301 I: as funções internas não são executáveis por cliente; o disparo manual é de authenticated', () => {
  const s = norm(arquivo());
  for (const f of ['_criterios_comuns_do_fit\\(\\)', '_perguntas_do_fit_em_video\\(uuid\\)', '_piloto_convidado_ao_video_do_fit\\(uuid\\)',
    '_convidar_piloto_para_video_do_fit\\(uuid, uuid, text\\)', '_piloto_convida_video_do_fit_cron\\(\\)',
    '_token_de_candidatura_sem_video_no_piloto\\(\\)']) {
    assert.match(s, new RegExp(`REVOKE ALL ON FUNCTION public\\.${f} FROM PUBLIC, anon, authenticated;`), `${f} executável por cliente`);
  }
  assert.match(s, /REVOKE ALL ON FUNCTION public\.invite_application_to_fit_video\(uuid\) FROM PUBLIC, anon; GRANT EXECUTE ON FUNCTION public\.invite_application_to_fit_video\(uuid\) TO authenticated;/);
});

test('#3301 J: os dois templates têm pt, en e es e só usam variáveis declaradas', () => {
  const raw = arquivo();
  const ins = raw.slice(raw.indexOf('INSERT INTO public.campaign_templates'), raw.indexOf('ON CONFLICT (slug) DO NOTHING'));
  assert.ok(ins.length > 500, 'insert dos templates achado');
  const blocos = ins.split(/\n\(\n/).slice(1);
  assert.equal(blocos.length, 2, 'dois templates');
  for (const b of blocos) {
    const slug = b.match(/'(selection_fit_[a-z_]+)'/)[1];
    const decl = JSON.parse(b.match(/'(\{"first_name"[^']*\})'::jsonb,\s*'selecao'/)[1]);
    const usadas = new Set([...b.matchAll(/\{\{([a-z_]+)\}\}/g)].map((m) => m[1]));
    for (const u of usadas) assert.ok(u in decl, `${slug}: variável ${u} usada sem declarar`);
    for (const lang of ['pt', 'en', 'es']) {
      assert.equal((b.match(new RegExp(`'${lang}', `, 'g')) || []).length, 3, `${slug}: ${lang} tem de estar no assunto, no HTML e no texto`);
    }
  }
});
