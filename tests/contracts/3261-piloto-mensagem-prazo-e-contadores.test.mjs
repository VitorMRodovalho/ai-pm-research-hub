/**
 * #3261 (piloto de linha, ADR-0134): lacunas 3, 5 e 6 do avaliador do piloto.
 *
 *   3. Mensagem do fit fechado: no formulário e no envio, a recusa segue a MESMA regra que abre o fit. A regra mora
 *      em _fit_abre_pela_objetiva, lida por _fit_aberto (que decide) e pelo ramo da mensagem (que explica). Na vaga
 *      sem vídeo, a mensagem fala das notas objetivas; nas demais, da 1ª nota de vídeo.
 *   5. Prazo do fit: as duas funções que criam atribuição de fit (_atribui_equipe_da_vaga e
 *      assign_selection_evaluators) gravam due_at = _prazo_do_fit(candidatura), e _prazo_do_fit conta o prazo do
 *      resultado (_prazo_do_resultado_do_piloto) da emissão do link do portal, a mesma conta do result_by.
 *   6. Contadores da fila: o piloto entra em completed_count, total_count e progress_pct pelo MESMO conjunto que
 *      alimenta pending (um SELECT só; a fila é o recorte "não enviado" dele), nos três RETURNs.
 *
 * Camada S (estática, na captura vigente, comentários mascarados): cada asserção casa a condição com o resultado
 * dentro do bloco que decide. A camada viva (impersonação, antes e depois) é a verificação do pacote.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const cap = (nome) => {
  const c = latestFunctionCapture(ROOT, nome);
  assert.ok(c, `${nome}: nenhuma migration cria esta função`);
  return maskLineComments(c.block).replace(/\s+/g, ' ');
};
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ─── Lacuna 3 ─────────────────────────────────────────────────────────────────────────

const MSG_OBJ = "O fit abre quando todas as notas objetivas atribuídas a esta candidatura forem enviadas (vaga sem vídeo, ADR-0134 §3)";
const MSG_VID = "O fit abre depois da primeira nota de vídeo enviada desta candidatura (ADR-0134 §3)";
const RAMO_FIT = new RegExp(
  `IF p_evaluation_type = 'fit' AND NOT public\\._fit_aberto\\(p_application_id\\) THEN ` +
  `IF public\\._fit_abre_pela_objetiva\\(p_application_id\\) THEN RAISE EXCEPTION '${esc(MSG_OBJ)}' USING ERRCODE = 'check_violation'; END IF; ` +
  `RAISE EXCEPTION '${esc(MSG_VID)}' USING ERRCODE = 'check_violation'; END IF;`);

test('#3261 L3: _fit_aberto decide pela mesma regra que a mensagem lê', () => {
  assert.match(cap('_fit_aberto'),
    /SELECT CASE WHEN public\._fit_abre_pela_objetiva\(p_application_id\) THEN public\._objetiva_completa\(p_application_id\) ELSE EXISTS \(SELECT 1 FROM public\.selection_evaluations e WHERE e\.application_id = p_application_id AND e\.evaluation_type = 'video' AND e\.submitted_at IS NOT NULL\) END;/,
    'o fit deixou de abrir pela objetiva completa quando _fit_abre_pela_objetiva é verdadeiro');
  assert.match(cap('_fit_abre_pela_objetiva'),
    /SELECT EXISTS \(SELECT 1 FROM public\.selection_applications sa JOIN public\.vep_opportunities vo ON vo\.opportunity_id = sa\.vep_opportunity_id WHERE sa\.id = p_application_id AND vo\.evaluation_track = 'line_pilot' AND vo\.video_invite_by IS NULL\);/,
    'a regra "vaga sem vídeo" deixou de ser line_pilot com video_invite_by nulo');
});

for (const fn of ['get_evaluation_form', 'submit_evaluation']) {
  test(`#3261 L3: ${fn} explica o fit fechado pela regra de abertura (objetivas na vaga sem vídeo; vídeo nas demais)`, () => {
    const c = cap(fn);
    assert.match(c, RAMO_FIT, 'a mensagem do fit fechado não segue _fit_abre_pela_objetiva dentro do ramo que recusa');
    // A mensagem das objetivas existe só dentro desse ramo; a do vídeo não sai antes do teste da regra.
    assert.equal(c.split(MSG_OBJ).length - 1, 1, 'a mensagem das objetivas aparece fora do ramo do fit');
    assert.equal(c.split(MSG_VID).length - 1, 1, 'a mensagem do vídeo aparece fora do ramo do fit');
  });
}

// ─── Lacuna 5 ─────────────────────────────────────────────────────────────────────────

test('#3261 L5: _prazo_do_fit = 23:59 de Brasília do dia do resultado, contado da emissão do link do portal', () => {
  const c = cap('_prazo_do_fit');
  assert.match(c,
    /SELECT \(\(\(coalesce\(\(SELECT min\(t\.issued_at\) FROM public\.onboarding_tokens t WHERE t\.source_type = 'pmi_application' AND t\.source_id = sa\.id AND t\.scopes && ARRAY\['profile_completion', 'consent_giving'\]::text\[\]\), sa\.created_at\) \+ public\._prazo_do_resultado_do_piloto\(\)\)::date \+ 1\)::timestamp AT TIME ZONE 'America\/Sao_Paulo'\) - interval '1 minute' FROM public\.selection_applications sa WHERE sa\.id = p_application_id;/,
    'o prazo do fit deixou de ser o fim do dia do resultado prometido à candidatura');
  assert.doesNotMatch(c, /interval '\d+ days'/, 'o prazo do fit voltou a ter número de dias próprio, fora de _prazo_do_resultado_do_piloto');
});

test('#3261 L5: a atribuição automática da equipe grava o prazo do fit na linha do fit', () => {
  const c = cap('_atribui_equipe_da_vaga');
  assert.match(c,
    /v_prazo := CASE WHEN v_part = 'objective' THEN now\(\) \+ interval '7 days' WHEN v_part = 'fit' THEN public\._prazo_do_fit\(v_app\.id\) END; INSERT INTO public\.selection_evaluation_assignments \(organization_id, application_id, part, evaluator_member_id, assigned_by, due_at\) VALUES \(v_vo\.organization_id, v_app\.id, v_part, v_cand\.member_id, p_actor, v_prazo\) ON CONFLICT \(application_id, part, evaluator_member_id\) DO UPDATE SET [^;]*due_at = EXCLUDED\.due_at;/,
    'a atribuição automática de fit voltou a nascer sem prazo');
});

test('#3261 L5: a atribuição manual grava, por candidatura, o prazo do fit', () => {
  const c = cap('assign_selection_evaluators');
  assert.match(c,
    /INSERT INTO public\.selection_evaluation_assignments \(organization_id, application_id, part, evaluator_member_id, assigned_by, due_at\) SELECT v_vo\.organization_id, u\.id, p_part, p_member_id, v_caller, CASE WHEN p_part = 'fit' THEN public\._prazo_do_fit\(u\.id\) ELSE v_prazo END FROM unnest\(p_application_ids\) AS u\(id\) ON CONFLICT \(application_id, part, evaluator_member_id\) DO UPDATE SET [^;]*due_at = EXCLUDED\.due_at;/,
    'a atribuição manual de fit voltou a nascer sem prazo');
});

// ─── Lacuna 6 ─────────────────────────────────────────────────────────────────────────

const VALIDO = "WHERE a.evaluator_member_id = v_caller_member_id AND a.withdrawn_at IS NULL AND (a.part = 'objective' OR (a.part IN ('video', 'fit') AND public._rubrica_vigente_id(sa.id, a.part) IS NOT NULL AND (a.part <> 'fit' OR public._fit_aberto(sa.id)))) AND sa.status <> ALL (v_terminal) AND public._avaliador_do_piloto(v_caller_member_id, sa.id, a.part);";

test('#3261 L6: fila, concluídas e total do piloto saem do MESMO SELECT, sobre o mesmo conjunto válido', () => {
  const c = cap('get_my_pending_evaluations');
  const i = c.indexOf('INTO v_piloto, v_piloto_concluidas, v_piloto_total');
  assert.ok(i > 0, 'a fila e os contadores do piloto deixaram de ser lidos no mesmo SELECT');
  assert.match(c.slice(0, i), /\) ORDER BY a\.due_at NULLS LAST, sa\.created_at\) FILTER \(WHERE NOT env\.enviada\), count\(\*\) FILTER \(WHERE env\.enviada\), count\(\*\) $/,
    'a fila deixou de ser o recorte "não enviado" ou os contadores deixaram de contar enviados e todos');
  const resto = c.slice(i, c.indexOf(';', c.indexOf('public._avaliador_do_piloto(v_caller_member_id, sa.id, a.part)', i)) + 1);
  assert.match(resto,
    /CROSS JOIN LATERAL \( SELECT EXISTS \( SELECT 1 FROM public\.selection_evaluations se WHERE se\.application_id = sa\.id AND se\.evaluator_id = v_caller_member_id AND se\.evaluation_type = a\.part AND se\.submitted_at IS NOT NULL \) AS enviada \) env WHERE/,
    '"enviada" deixou de ser a nota ENVIADA de quem chama, na parte da atribuição');
  assert.ok(resto.endsWith(VALIDO), 'o conjunto do piloto mudou de critério (ativa, parte aberta, não terminal, avaliador válido)');
  assert.doesNotMatch(resto.slice(resto.indexOf(' env WHERE ')), /submitted_at/,
    'o WHERE do conjunto voltou a tirar os enviados, e concluídas fica sempre 0');
  assert.equal(c.split('INTO v_piloto').length - 1, 1, 'há outro SELECT escrevendo a fila ou os contadores do piloto');
  assert.doesNotMatch(c, /v_piloto_(concluidas|total) :=/, 'os contadores do piloto são reescritos fora do SELECT do conjunto');
});

test('#3261 L6: os três RETURNs somam o piloto aos três contadores', () => {
  const c = cap('get_my_pending_evaluations');
  const PCT_P = "'progress_pct', CASE WHEN v_piloto_total > 0 THEN round((v_piloto_concluidas::numeric / v_piloto_total) * 100, 1) ELSE 0 END);";
  // sem ciclo em avaliação
  assert.ok(c.includes("IF v_cycle.id IS NULL THEN RETURN jsonb_build_object('cycle', null, 'pending', COALESCE(v_piloto, '[]'::jsonb), 'pending_count', COALESCE(jsonb_array_length(v_piloto), 0), 'completed_count', v_piloto_concluidas, 'total_count', v_piloto_total, " + PCT_P),
    'sem ciclo em avaliação, os contadores não contam o piloto');
  // fora do comitê
  assert.ok(c.includes("'pending', v_piloto, 'pending_count', jsonb_array_length(v_piloto), 'completed_count', v_piloto_concluidas, 'total_count', v_piloto_total, " + PCT_P),
    'fora do comitê, os contadores não contam o piloto');
  // comitê: geral + piloto
  assert.ok(c.includes("'pending', COALESCE(v_pending, '[]'::jsonb) || COALESCE(v_piloto, '[]'::jsonb), 'pending_count', COALESCE(jsonb_array_length(v_pending), 0) + COALESCE(jsonb_array_length(v_piloto), 0), 'completed_count', v_completed_count + v_piloto_concluidas, 'total_count', v_total_count + v_piloto_total, 'progress_pct', CASE WHEN v_total_count + v_piloto_total > 0 THEN round(((v_completed_count + v_piloto_concluidas)::numeric / (v_total_count + v_piloto_total)) * 100, 1) ELSE 0 END );"),
    'no comitê, concluídas, total e percentual não somam o piloto');
});

// ─── #3250 item 5: o aviso de candidatura nova na vaga piloto leva a Minhas avaliações ─────────────

test('#3250 item 5: o ramo line_pilot leva a /minhas-avaliacoes; o outro ramo, a /minhas-vagas da vaga', () => {
  const c = cap('_selection_opening_new_applications_cron');
  assert.match(c,
    /IF v_grupo\.evaluation_track = 'line_pilot' THEN v_corpo := 'Vaga ' \|\| v_grupo\.opportunity_id \|\| ': ' \|\| COALESCE\(v_grupo\.title, ''\) \|\| '\. A avaliação está em Minhas avaliações\.'; v_link := '\/minhas-avaliacoes'; ELSE v_corpo := 'Vaga ' \|\| v_grupo\.opportunity_id \|\| ': ' \|\| COALESCE\(v_grupo\.title, ''\) \|\| '\. A lista está em Minhas vagas\.'; v_link := '\/minhas-vagas\?vaga=' \|\| v_grupo\.opportunity_id; END IF;/,
    'o link e o texto do aviso deixaram de seguir a trilha da vaga');
  assert.match(c, /SELECT vo\.id AS vaga_id, vo\.opportunity_id, vo\.title, vo\.initiative_id, vo\.cycle_id, vo\.evaluation_track, count\(\*\)::int AS n FROM/,
    'a trilha da vaga não chega ao laço do aviso');
  assert.match(c, /PERFORM public\.create_notification\( v_dest\.id, 'selection_opening_new_applications', v_titulo, v_corpo, v_link, 'vep_opportunity', v_grupo\.vaga_id \);/,
    'o aviso não usa o link decidido pela trilha');
  assert.equal((c.match(/v_link :=/g) || []).length, 2, 'o link é atribuído fora dos dois ramos');
});
