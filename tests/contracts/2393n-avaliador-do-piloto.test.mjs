/**
 * Contract: #2393, M2 (ADR-0134 §4) — o avaliador mínimo do piloto da linha e o lembrete único do portal.
 *
 *   Autoridade (procedimento V4): o kind selection_evaluator não é atado a espécie de iniciativa (etapa 0), não
 *     exige termo no alfa (D21) e tem data de fim; a ação evaluate_assigned_application tem um par só, em
 *     organização.
 *   Regra única: _avaliador_do_piloto decide quem avalia (atribuição ativa, ação, calibragem, sem conflito e sem
 *     impedimento na linha). Fila, formulário e envio a usam; a atribuição recusa pelas mesmas razões.
 *   M2b (emenda de 06/11/2026 à §4): _impedimento_na_linha. No vídeo, todo vínculo na iniciativa da vaga impede. Na
 *     objetiva, entra o líder ativo da vaga, e só se nenhum outro avaliador ativo da candidatura for de dentro.
 *   Revisão cega (ADR-0059): o formulário só lê a avaliação de quem chama, e as notas do piloto só a gestão lê.
 *   Emenda de 15/12/2026 à ADR-0059 (#3351, decisão do GP): a única exceção é o fit do piloto, que recebe as
 *   objetivas ENVIADAS da candidatura (fase já fechada para ela: o fit só abre com a objetiva completa).
 *   Corte: a candidatura piloto não entra no corte do ciclo, nem como candidata nem na mediana.
 *   D23: o avaliador de fora não recebe nome, e-mail nem LinkedIn, nem a triagem por IA antes da nota.
 *   (Revista pelo GP em 04/12/2026, #3250: LinkedIn e telefone passam a sair ao avaliador atribuído.)
 *   C9: o lembrete do portal sai uma vez, na janela de 4 a 6 dias, só para quem não abriu nenhum link.
 * Camada S (estática): cada asserção casa a condição com o resultado no trecho que decide.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIGRATIONS = resolve(ROOT, 'supabase/migrations');
const todas = () => readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()
  .map((f) => ({ f, s: maskLineComments(readFileSync(join(MIGRATIONS, f), 'utf8')).replace(/\s+/g, ' ') }));
function captura(nome) {
  const cap = latestFunctionCapture(ROOT, nome);
  assert.ok(cap, `${nome}: nenhuma migration cria esta função`);
  return maskLineComments(cap.block).replace(/\s+/g, ' ');
}
const ATRIBUIDO = /v_piloto_atribuido := NOT public\._na_avaliacao_geral\(p_application_id\) AND public\._avaliador_do_piloto\(v_caller\.id, p_application_id, p_evaluation_type\);/;

test('#2393n V4: o kind não é atado a espécie (etapa 0), não exige termo no alfa e tem data de fim', () => {
  const m = todas().filter((x) => /INSERT INTO public\.engagement_kinds \([^)]*\) VALUES \( 'selection_evaluator',/.test(x.s)).pop();
  assert.ok(m, 'o kind selection_evaluator não é criado');
  const v = m.s.slice(m.s.indexOf("VALUES ( 'selection_evaluator',"));
  assert.match(v, /^VALUES \( 'selection_evaluator', '[^']+', '[^']+', 'legitimate_interest', false, NULL, 120, 730, false, false, false, 180, 'anonymize', true, 'notify_only', 14, ARRAY\['manager','deputy_manager'\], ARRAY\['manager','deputy_manager'\], ARRAY\[\]::text\[\],/,
    'mudou o escopo de iniciativa, a exigência de termo ou as espécies admitidas do kind');
  assert.match(m.s, /ADD CONSTRAINT engagements_selection_evaluator_end_date_check CHECK \(kind <> 'selection_evaluator' OR end_date IS NOT NULL\);/,
    'o vínculo de avaliador deixou de exigir data de fim');
});

test('#2393n V4: a ação evaluate_assigned_application tem um par só, avaliador em organização', () => {
  const pares = [];
  for (const { s } of todas()) for (const x of s.matchAll(/\('([a-z_]+)', '([a-z_]+)', 'evaluate_assigned_application', '([a-z_]+)'/g)) pares.push(x.slice(1).join('×'));
  assert.deepEqual(pares, ['selection_evaluator×evaluator×organization'], 'a ação ganhou outro par ou mudou de escopo');
});

test('#2393n: a regra única exige atribuição, ação, calibragem, ausência de conflito e de impedimento na linha', () => {
  const c = captura('_avaliador_do_piloto');
  assert.match(c,
    /WHERE a\.application_id = p_application_id AND a\.part = p_part AND a\.evaluator_member_id = p_member_id AND a\.withdrawn_at IS NULL AND public\.can_by_member\(p_member_id, 'evaluate_assigned_application'\) AND EXISTS \(SELECT 1 FROM public\.selection_evaluator_calibrations c WHERE c\.member_id = p_member_id AND c\.opportunity_id = vo\.opportunity_id AND c\.part = p_part\) AND NOT public\.selection_coi_recused\(p_member_id, sa\.cycle_id\) AND public\._impedimento_na_linha\(p_member_id, p_application_id, p_part\) IS NULL \);/,
    'a regra de quem avalia perdeu uma condição');
  assert.match(c, /JOIN public\.vep_opportunities vo ON vo\.opportunity_id = sa\.vep_opportunity_id AND vo\.evaluation_track = 'line_pilot' JOIN public\.members m ON m\.id = a\.evaluator_member_id AND m\.is_active/,
    'a regra deixou de valer só para o piloto ou para membro ativo');
});

test('#2393n: a atribuição recusa, tudo ou nada, antes de gravar e de avisar', () => {
  const c = captura('assign_selection_evaluators');
  for (const [cond, motivo] of [
    [/IF NOT public\.can_by_member\(p_member_id, 'evaluate_assigned_application'\) THEN v_motivos := v_motivos \|\| 'sem o vínculo de avaliador'::text;/, 'sem vínculo'],
    [/IF NOT EXISTS \(SELECT 1 FROM public\.selection_evaluator_calibrations c WHERE c\.member_id = p_member_id AND c\.opportunity_id = p_opportunity_id AND c\.part = p_part\) THEN v_motivos := v_motivos \|\| 'sem calibragem desta vaga e parte'::text;/, 'calibragem'],
    [/LOOP v_impedimento := public\._impedimento_na_linha\(p_member_id, v_app\.id, p_part\); IF v_app\.id IS NULL /, 'a regra da linha, por candidatura e por parte'],
    [/ELSIF v_impedimento IS NOT NULL THEN v_motivos := v_motivos \|\| \(left\(v_app\.id::text, 8\) \|\| ': ' \|\| v_impedimento\); END IF; END LOOP;/, 'impedimento na linha'],
    [/ELSIF public\.selection_coi_recused\(p_member_id, v_app\.cycle_id\) THEN v_motivos := v_motivos \|\| \(left\(v_app\.id::text, 8\) \|\| ': conflito de interesse'\);/, 'conflito'],
    [/AND a\.evaluator_member_id <> p_member_id\) >= 2 THEN v_motivos := v_motivos \|\| \(left\(v_app\.id::text, 8\) \|\| ': já tem 2 avaliadores nesta parte'\);/, 'dois por parte'],
  ]) assert.match(c, cond, `a atribuição deixou de recusar: ${motivo}`);
  const recusa = c.indexOf('IF cardinality(v_motivos) > 0 THEN RETURN jsonb_build_object(');
  assert.ok(recusa > 0 && recusa < c.indexOf('INSERT INTO public.selection_evaluation_assignments'), 'a recusa não vem antes de gravar');
  assert.ok(c.indexOf('INSERT INTO public.selection_evaluation_assignments') < c.indexOf("PERFORM public.create_notification( p_member_id, 'selection_evaluator_assigned',"),
    'o aviso deixou de vir depois de gravar, ou de ir ao avaliador');
});

test('#2393n M2b (ADR-0134 §4, emenda de 06/11/2026): na objetiva, o líder da vaga com 1 de fora; no vídeo, só de fora', () => {
  const c = captura('_impedimento_na_linha');
  assert.match(c, /^CREATE OR REPLACE FUNCTION public\._impedimento_na_linha\(p_member_id uuid, p_application_id uuid, p_part text\) RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS /,
    'a regra mudou de assinatura, de segurança ou de search_path');
  assert.match(c, /SELECT m\.person_id, vo\.initiative_id INTO v_pessoa, v_iniciativa FROM public\.selection_applications sa JOIN public\.vep_opportunities vo ON vo\.opportunity_id = sa\.vep_opportunity_id AND vo\.evaluation_track = 'line_pilot' JOIN public\.members m ON m\.id = p_member_id WHERE sa\.id = p_application_id;/,
    'a regra deixou de valer só para a candidatura piloto, ou de ler a pessoa do avaliador');
  // Cada passo casa a condição com o que ela devolve, e a ordem importa: a falha fechada vem antes do "não impede".
  const passos = [
    [/IF NOT FOUND THEN RETURN 'candidatura de vaga piloto ou membro inexistente'; END IF;/, 'falha fechada sem candidatura piloto ou membro'],
    [/IF NOT EXISTS \(SELECT 1 FROM public\.engagements e WHERE e\.person_id = v_pessoa AND e\.initiative_id = v_iniciativa AND e\.status IN \('active', 'suspended'\)\) THEN RETURN NULL; END IF;/, 'sem vínculo na linha, não impede'],
    [/IF p_part IS DISTINCT FROM 'objective' THEN RETURN 'tem vínculo na iniciativa da vaga /, 'no vídeo, todo vínculo impede'],
    [/IF NOT EXISTS \(SELECT 1 FROM public\.engagements e WHERE e\.person_id = v_pessoa AND e\.initiative_id = v_iniciativa AND e\.role = 'leader' AND e\.status = 'active'\) THEN RETURN 'tem vínculo na iniciativa da vaga e não é o líder dela /, 'na objetiva, só o líder ativo'],
    [/IF EXISTS \(SELECT 1 FROM public\.selection_evaluation_assignments a JOIN public\.members m2 ON m2\.id = a\.evaluator_member_id WHERE a\.application_id = p_application_id AND a\.part = 'objective' AND a\.withdrawn_at IS NULL AND a\.evaluator_member_id <> p_member_id AND EXISTS \(SELECT 1 FROM public\.engagements e WHERE e\.person_id = m2\.person_id AND e\.initiative_id = v_iniciativa AND e\.status IN \('active', 'suspended'\)\)\) THEN RETURN 'a objetiva desta candidatura já tem um avaliador de dentro da linha /, 'no máximo 1 de dentro por candidatura'],
    [/RETURN NULL; END;/, 'o fim que libera'],
  ];
  let antes = -1;
  for (const [re, rotulo] of passos) {
    const m = c.match(re);
    assert.ok(m, `a regra perdeu: ${rotulo}`);
    assert.ok(m.index > antes, `fora de ordem: ${rotulo}`);
    antes = m.index;
  }
  const mig = todas().filter((x) => x.s.includes('CREATE OR REPLACE FUNCTION public._impedimento_na_linha(')).pop();
  assert.match(mig.s, /REVOKE ALL ON FUNCTION public\._impedimento_na_linha\(uuid, uuid, text\) FROM PUBLIC, anon, authenticated;/,
    'a regra ficou exposta ao cliente');
  assert.doesNotMatch(mig.s, /GRANT [^;]* ON FUNCTION public\._impedimento_na_linha/, 'a regra ganhou GRANT');
});

test('#2393n: a recusa com motivo literal junta texto ao array, e não um literal de array (22P02)', () => {
  // Em PL/pgSQL, text[] || 'literal' resolve o literal como text[], e um texto comum vira 22P02 (malformed array
  // literal): a recusa estourava em vez de devolver os motivos. Toda variável de array da função só recebe
  // literal com cast.
  const c = captura('assign_selection_evaluators');
  const declare = c.slice(c.indexOf('AS $function$ DECLARE '), c.indexOf(' BEGIN '));
  const arrays = [...declare.matchAll(/ (\w+) [\w.]+\[\](?: :=| DEFAULT|;)/g)].map((m) => m[1]);
  assert.ok(arrays.includes('v_motivos'), 'v_motivos deixou de ser o array dos motivos; revise esta asserção');
  for (const v of arrays) {
    const semCast = [...c.matchAll(new RegExp(`\\b${v} \\|\\| '(?:[^']|'')*'(?!::)`, 'g'))].map((m) => m[0]);
    assert.deepEqual(semCast, [], `${v} recebe literal sem cast, e o literal vira array (22P02)`);
  }
  // Eram 4; a M2b levou a recusa por vínculo na linha para dentro do laço, como texto calculado.
  assert.equal([...c.matchAll(/\bv_motivos := v_motivos \|\| '(?:[^']|'')*'::text;/g)].length, 3,
    'as 3 recusas com motivo literal deixaram de existir ou de ter o cast');
});

test('#2393n: o formulário abre ao avaliador atribuído, esconde o contato e só lê a avaliação de quem chama', () => {
  const c = captura('get_evaluation_form');
  assert.match(c, ATRIBUIDO, 'a exceção deixou de vir da regra única');
  assert.match(c,
    // D23 revista pelo GP em 04/12/2026 (#3250): nome e e-mail seguem fora; LinkedIn e telefone saem ao avaliador.
    /IF v_piloto_atribuido THEN v_app_core := v_app_core \|\| jsonb_build_object\('applicant_name', 'Candidatura ' \|\| left\(v_app\.id::text, 8\), 'email', NULL\); v_app_ai := '\{\}'::jsonb; END IF; RETURN jsonb_build_object\(/,
    'o avaliador do piloto voltou a receber nome ou e-mail, ou a triagem por IA antes da nota');
  assert.match(c, /'linkedin_url', v_app\.linkedin_url, 'phone', v_app\.phone,/, 'o formulário deixou de entregar LinkedIn e telefone (#3250)');
  assert.match(c, /CASE WHEN v_piloto_atribuido THEN ARRAY\['linkedin_url','phone'\] ELSE ARRAY\['email','applicant_name','linkedin_url','phone'\] END \|\| ARRAY\[/,
    'o registro de acesso não lista o contato que o avaliador recebe');
  const leituras = [...c.matchAll(/FROM public\.selection_evaluations\b[^;]*;/g)].map((m) => m[0]);
  assert.ok(leituras.length >= 1, 'o formulário não lê o rascunho');
  // Emenda de 15/12/2026 à ADR-0059 (#3351): fora a leitura de quem chama, só UMA leitura de outra pessoa existe, a
  // objetiva ENVIADA, e só dentro do ramo do fit do piloto. Rascunho, outra parte ou trilha geral quebram a cega.
  const alheias = leituras.filter((l) => !/evaluator_id = v_caller\.id/.test(l));
  assert.ok(alheias.length <= 1, 'o formulário lê avaliação de outra pessoa: a revisão cega quebrou');
  for (const l of alheias) {
    assert.equal(l, "FROM public.selection_evaluations e WHERE e.application_id = p_application_id AND e.evaluation_type = 'objective' AND e.submitted_at IS NOT NULL;",
      'o formulário lê avaliação de outra pessoa além da objetiva enviada: a revisão cega quebrou');
    assert.match(c, /IF p_evaluation_type = 'fit' AND NOT public\._na_avaliacao_geral\(p_application_id\) THEN SELECT jsonb_build_object\([^;]*INTO v_objetiva_no_fit FROM public\.selection_evaluations e WHERE e\.application_id = p_application_id AND e\.evaluation_type = 'objective' AND e\.submitted_at IS NOT NULL; END IF;/,
      'a leitura da objetiva saiu do ramo do fit do piloto (emenda da ADR-0059)');
  }
});

test('#2393n: o envio abre ao avaliador atribuído e tira o piloto do corte do ciclo e da mediana', () => {
  const c = captura('submit_evaluation');
  assert.match(c, ATRIBUIDO, 'a exceção deixou de vir da regra única');
  assert.match(c, /IF v_committee\.role = 'observer' AND NOT public\.can_by_member\(v_caller\.id, 'manage_platform'::text\) AND NOT v_piloto_atribuido THEN/,
    'o observador do comitê que avalia o piloto voltou a ser barrado');
  assert.match(c,
    /UPDATE public\.selection_applications SET objective_score_avg = v_pert_score, updated_at = now\(\) WHERE id = p_application_id; IF public\._na_avaliacao_geral\(p_application_id\) THEN SELECT PERCENTILE_CONT\(0\.5\) WITHIN GROUP \(ORDER BY objective_score_avg\) INTO v_median FROM public\.selection_applications WHERE cycle_id = v_app\.cycle_id AND objective_score_avg IS NOT NULL AND public\._na_avaliacao_geral\(id\); .*? UPDATE public\.selection_applications SET status = v_new_status, updated_at = now\(\) WHERE id = p_application_id AND status IN \('submitted', 'screening', 'objective_eval'\); END IF;/,
    'o piloto voltou ao corte do ciclo ou à mediana');
});

test('#2393n: a fila mostra ao avaliador só o que a regra única libera, sem nome e com prazo', () => {
  const c = captura('get_my_pending_evaluations');
  assert.match(c, /'applicant_name', 'Candidatura ' \|\| left\(sa\.id::text, 8\),/, 'a fila do piloto voltou a mostrar o nome');
  // #3120: vídeo e fit entram na fila quando a vaga tem rubrica da parte (o fit, depois da 1ª nota de vídeo); a regra
  // única continua decidindo quem vê.
  assert.match(c, /WHERE a\.evaluator_member_id = v_caller_member_id AND a\.withdrawn_at IS NULL AND \(a\.part = 'objective' OR \(a\.part IN \('video', 'fit'\) AND public\._rubrica_vigente_id\(sa\.id, a\.part\) IS NOT NULL AND \(a\.part <> 'fit' OR public\._fit_aberto\(sa\.id\)\)\)\) AND sa\.status <> ALL \(v_terminal\) AND public\._avaliador_do_piloto\(v_caller_member_id, sa\.id, a\.part\)/,
    'a fila do piloto deixou de passar pela regra única');
  // #3130: com atribuição ativa e nada aberto agora, a fila volta vazia; a recusa fica para quem não tem atribuição.
  assert.match(c, /IF v_piloto IS NULL AND NOT EXISTS \( SELECT 1 FROM public\.selection_evaluation_assignments a WHERE a\.evaluator_member_id = v_caller_member_id AND a\.withdrawn_at IS NULL\) THEN RAISE EXCEPTION 'Unauthorized: caller is not on this cycle committee' USING ERRCODE = 'insufficient_privilege'; END IF; v_piloto := COALESCE\(v_piloto, '\[\]'::jsonb\); RETURN jsonb_build_object\( 'cycle_code', v_cycle\.cycle_code, 'cycle_phase', v_cycle\.phase, 'pending', v_piloto,/,
    'fora do comitê, a fila deixou de mostrar só o piloto, ou deixou de recusar quem não tem atribuição');
});

test('#2393n: as notas do piloto só a gestão lê (revisão cega para quem também tem assento)', () => {
  const c = captura('get_evaluation_results');
  const trava = "IF NOT public._na_avaliacao_geral(p_application_id) AND NOT public.can_by_member(v_caller.id, 'manage_platform'::text) THEN RAISE EXCEPTION";
  assert.ok(c.includes(trava), 'as notas do piloto voltaram a abrir para o comitê');
  assert.ok(c.indexOf(trava) < c.indexOf('FROM public.selection_evaluations'), 'a trava vem depois da leitura das notas');
});

test('#2393n: o aviso de atribuição é imediato, na função e no catálogo', () => {
  assert.match(captura('_delivery_mode_for'), /WHEN 'selection_evaluator_assigned' THEN 'transactional_immediate'/, 'o modo de entrega do aviso mudou');
  const cat = JSON.parse(readFileSync(resolve(ROOT, 'docs/adr/ADR-0022-notification-types-catalog.json'), 'utf8'));
  assert.equal(cat.types.selection_evaluator_assigned?.delivery_mode, 'transactional_immediate', 'o catálogo diverge da função');
});

test('#2393n C9: o lembrete sai uma vez, de 4 a 6 dias, a quem não abriu nenhum link, e marca o envio', () => {
  const c = captura('_lembrete_do_portal_do_piloto_cron');
  assert.match(c,
    /WHERE sa\.status = 'submitted' AND sa\.pilot_portal_reminder_at IS NULL AND sa\.email IS NOT NULL AND t\.issued_at <= now\(\) - interval '4 days' AND t\.issued_at > now\(\) - interval '6 days' AND NOT EXISTS \(SELECT 1 FROM public\.onboarding_tokens t2 WHERE t2\.source_type = 'pmi_application' AND t2\.source_id = sa\.id AND t2\.access_count > 0\)/,
    'a condição do lembrete mudou');
  assert.match(c, /PERFORM public\.campaign_send_one_off\( 'pmi_pilot_portal_reminder', r\.email, .*?\); UPDATE public\.selection_applications SET pilot_portal_reminder_at = now\(\) WHERE id = r\.application_id;/,
    'o lembrete deixou de marcar o envio logo depois de mandar');
  const m = todas().filter((x) => x.s.includes("cron.schedule( 'selection-pilot-portal-reminder-daily',")).pop();
  assert.ok(m, 'o lembrete não está agendado');
  assert.match(m.s, /cron\.schedule\( 'selection-pilot-portal-reminder-daily', '11 13 \* \* \*', \$cron\$ SELECT public\._lembrete_do_portal_do_piloto_cron\(\) \$cron\$ \);/, 'o agendamento mudou');
});

test('#2393n C9: o texto do lembrete só usa variável que o cron passa, nas 3 línguas, sem travessão', () => {
  const m = todas().filter((x) => x.s.includes("'Lembrete do cadastro, vaga piloto da linha', 'pmi_pilot_portal_reminder',")).pop();
  assert.ok(m, 'o template do lembrete não é criado');
  const ini = m.s.indexOf("'pmi_pilot_portal_reminder', jsonb_build_object(");
  const bloco = m.s.slice(ini, m.s.indexOf("WHERE NOT EXISTS (SELECT 1 FROM public.campaign_templates WHERE slug = 'pmi_pilot_portal_reminder');", ini));
  const usadas = new Set([...bloco.matchAll(/\{\{([a-z_]+)\}\}/g)].map((x) => x[1]));
  const cron = captura('_lembrete_do_portal_do_piloto_cron');
  // #3250: uma migration posterior pode tirar uma variável do lembrete (variables - 'x'); o guard 3250 prova que o
  // texto que a usava foi trocado nas 3 línguas.
  const retiradas = new Set(todas().filter((x) => x.s.includes("WHERE slug = 'pmi_pilot_portal_reminder';"))
    .flatMap((x) => [...x.s.matchAll(/variables = variables - '([a-z_]+)'/g)].map((y) => y[1])));
  for (const v of usadas) {
    if (retiradas.has(v)) continue;
    assert.match(cron, new RegExp(`'${v}', `), `o texto usa {{${v}}}, que o cron não passa`);
  }
  assert.doesNotMatch(bloco, /—|–/, 'travessão no texto do lembrete');
  for (const lang of ['pt', 'en', 'es']) assert.ok((bloco.match(new RegExp(`'${lang}', '`, 'g')) || []).length >= 3, `falta ${lang} no assunto ou no corpo`);
});

test('#2393n (opção A do GP): o avaliador do piloto não vê a triagem por IA, nem antes nem depois da nota; quem já via segue vendo', () => {
  const c = captura('get_evaluation_form');
  assert.match(c, /v_app_ai := jsonb_build_object\( 'consent_ai_analysis_at', v_app\.consent_ai_analysis_at, 'ai_analysis', v_app\.ai_analysis, 'ai_triage_score', v_app\.ai_triage_score, 'ai_triage_reasoning', v_app\.ai_triage_reasoning, 'ai_triage_confidence', v_app\.ai_triage_confidence,/,
    'a triagem deixou de ser montada: a gestão e o comitê geral também a perderiam');
  const ini = c.indexOf('IF v_piloto_atribuido THEN v_app_core := v_app_core');
  const bloco = c.slice(ini, c.indexOf('END IF;', ini));
  assert.match(bloco, / v_app_ai := '\{\}'::jsonb; $/, 'o avaliador do piloto voltou a ver a triagem por IA');
  assert.doesNotMatch(bloco, /submitted_at|v_draft/, 'a triagem passou a depender da nota enviada (opção B), e o GP decidiu a A');
  assert.equal([...c.matchAll(/v_app_ai := '\{\}'::jsonb;/g)].length, 1, 'a triagem é esvaziada fora do caso do avaliador do piloto');
});
