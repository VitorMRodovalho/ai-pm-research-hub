/**
 * #3250 (GP 04/12/2026): a ficha e o envio da avaliação.
 * Ensaio ao vivo em 04/12: enviar sem tocar em nada gravou 5 em todo critério, com parecer vazio e sem confirmação.
 * Cada asserção amarra a regra ao ponto que decide: o servidor recusa sem parecer ANTES de gravar; a tela não
 * pré-marca nota, recusa critério sem nota e pede confirmação antes do rpc; as respostas vêm pela pergunta da vaga.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const PAGE = maskJsComments(readFileSync(resolve(ROOT, 'src/pages/minhas-avaliacoes.astro'), 'utf8')).replace(/\s+/g, ' ');

test('#3250: o servidor recusa parecer curto antes de calcular e gravar a nota', () => {
  const cap = latestFunctionCapture(ROOT, 'submit_evaluation');
  assert.ok(cap, 'submit_evaluation: nenhuma migration cria esta função');
  const c = maskLineComments(cap.block).replace(/\s+/g, ' ');
  assert.match(c,
    // #3352: a declaração de relação do avaliador pode vir entre o "já enviada" e o parecer; o parecer continua
    // antes do cálculo (v_criteria) e da gravação.
    /RAISE EXCEPTION 'Evaluation already submitted and locked'; END IF;(?: IF NOT EXISTS \(SELECT 1 FROM public\.selection_relationship_declarations [\s\S]*?RAISE EXCEPTION 'Antes da nota[^']*' USING ERRCODE = 'check_violation'; END IF;)? IF length\(btrim\(coalesce\(p_notes, ''\)\)\) < 30 THEN RAISE EXCEPTION '[^']+' USING ERRCODE = 'check_violation'; END IF; v_criteria := CASE p_evaluation_type/,
    'o parecer obrigatório saiu de antes do cálculo e da gravação');
});

test('#3250: a tela confere o mesmo mínimo do servidor', () => {
  assert.match(PAGE, /const NOTES_MIN = 30;/, 'o mínimo da tela divergiu do servidor (30)');
  assert.match(PAGE, /if \(notes\.trim\(\)\.length < NOTES_MIN\) \{ toast\(/, 'a tela deixou de recusar parecer curto');
});

test('#3250: nenhuma nota vem pré-marcada, e critério sem nota não é enviado', () => {
  assert.doesNotMatch(PAGE, /Math\.ceil\(Number\(c\.max/, 'a nota voltou a começar no meio da escala');
  assert.match(PAGE, /const scored = c\.your_score != null; const cur = scored \? c\.your_score : 0;/);
  assert.match(PAGE,
    /if \(s\.dataset\.scored !== '1'\) \{ unscored\.push\(s\.getAttribute\('aria-label'\) \|\| s\.dataset\.evalKey\); return; \} scores\[s\.dataset\.evalKey\] = parseInt\(s\.value, 10\);/,
    'critério não tocado voltou a ir com o valor do controle');
  assert.match(PAGE, /if \(unscored\.length\) \{ toast\([^;]*; return; \}/, 'faltando nota, o envio deixou de parar');
});

test('#3250: a confirmação vem antes do rpc, e recusar não envia', () => {
  assert.match(PAGE,
    /const ok = await confirmSubmit\(body, criteria, scores\); if \(!ok\) return; [^]*?await sb\.rpc\('submit_evaluation'/,
    'o envio deixou de esperar a confirmação');
  assert.match(PAGE, /resolve\(b\.dataset\.meConfirm === 'yes'\)/);
});

test('#3250: as respostas vêm pela pergunta da vaga, todas, e a falta aparece', () => {
  assert.match(PAGE, /const mapping = vaga\?\.essay_mapping && typeof vaga\.essay_mapping === 'object' \? vaga\.essay_mapping : null;/);
  assert.match(PAGE, /\$\{i \+ 1\}\. \$\{esc\(m\.question \|\| m\.field\)\}/, 'a resposta deixou de levar a pergunta como título');
  assert.match(PAGE, /esc\(has \? \(I\.noAnswer[^)]*\) : \(I\.answerUnavailable[^)]*\)\)/,
    'pergunta sem resposta (ou campo não recebido) voltou a sumir calada');
});

test('#3250: a fila mostra prazo e agrupa por vaga; o cabeçalho conta o que falta', () => {
  assert.match(PAGE, /const key = p\.vaga\?\.opportunity_id \? String\(p\.vaga\.opportunity_id\) : '__cycle';/);
  assert.match(PAGE, /data-me-due>/, 'o prazo saiu da fila');
  assert.doesNotMatch(PAGE, /\$\{done\}\/\$\{total\} \(\$\{pct\}%\)/, 'o percentual do ciclo voltou ao cabeçalho');
});

test('#3250 (revisão): o rascunho é do formulário aberto, com um ouvinte só', () => {
  // Um ouvinte por abertura deixava os antigos vivos e gravava a nota de B no rascunho de A.
  assert.doesNotMatch(PAGE, /body\.addEventListener\('input'/, 'voltou o ouvinte por abertura do formulário');
  assert.match(PAGE, /const onEdit = \(\) => \{ if \(currentForm && formBody\) \{ saveDraft\(currentForm\.app, currentForm\.part, formBody\);/);
  assert.match(PAGE, /currentForm = locked \? null : \{ app: applicationId, part \};/);
});

test('#3250 (revisão): Tab não dá nota; só as teclas que mudam o valor', () => {
  assert.match(PAGE, /slider\.addEventListener\('keydown', \(e\) => \{ if \(ARROW_KEYS\.has\(e\.key\)\) markScored\(slider\); \}\);/);
  assert.doesNotMatch(PAGE, /\['input', 'change', 'pointerdown', 'keydown'\]/, 'keydown de qualquer tecla voltou a marcar nota');
});
