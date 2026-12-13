/**
 * #1573: o cron extract-cv-text-15min tentava sem fim o arquivo que não se deixa ler (1037 falhas de uma candidatura,
 * 04/12 a 13/12/2026). extract_cv_text_batch pula o arquivo com 3 falhas, contadas pelo prompt_hash, que é o sha256 da
 * origem como o extract-cv-text grava; get_extraction_health conta o backlog pelo mesmo critério e mostra o que
 * esgotou. Invariante CORRENTE: lê a captura mais nova (latestFunctionCapture, #1932).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const cap = (n) => {
  const c = latestFunctionCapture(ROOT, n);
  return { ...c, body: maskLineComments(c.body) };
};
const HASH = String.raw`encode\(extensions\.digest\(COALESCE\((a\.)?resume_storage_path, (a\.)?resume_url, ''\), 'sha256'\), 'hex'\)`;

test('#1573: o lote só dispara o arquivo com menos de 3 falhas pelo hash da origem', () => {
  const { file, body } = cap('extract_cv_text_batch');
  const loop = body.match(/FOR v_app IN\s+SELECT id\s+FROM public\.selection_applications\s+WHERE([\s\S]*?)ORDER BY created_at DESC/);
  assert.ok(loop, `${file}: consulta do lote encontrada`);
  assert.match(loop[1], new RegExp(
    String.raw`AND \(SELECT count\(\*\) FROM public\.ai_processing_log l\s+WHERE l\.application_id = selection_applications\.id\s+` +
    String.raw`AND l\.purpose = 'enrichment' AND l\.model_id LIKE 'unpdf@%' AND l\.status = 'failed'\s+` +
    String.raw`AND l\.prompt_hash = ${HASH}\) < 3\b`),
    `${file}: o filtro de 3 falhas está na consulta que escolhe o que disparar`);
});

test('#1573: o hash do SQL é o mesmo que o extract-cv-text grava', () => {
  const ef = readFileSync(resolve(ROOT, 'supabase/functions/extract-cv-text/index.ts'), 'utf8');
  assert.match(ef, /const sourceIdentifier = app\.resume_storage_path \?\? app\.resume_url \?\? "";\s+const promptHash = await sha256Hex\(sourceIdentifier\);/,
    'a origem do hash na EF é storage_path, depois url, depois vazio, como o COALESCE do SQL');
});

test('#1573: a saúde conta backlog e esgotados pelo mesmo critério do lote', () => {
  const { file, body } = cap('get_extraction_health');
  assert.match(body, new RegExp(
    String.raw`count\(\*\) FILTER \(WHERE f\.n < 3\b\),\s+count\(\*\) FILTER \(WHERE f\.n >= 3\b\)\s+INTO v_backlog, v_exhausted[\s\S]*?` +
    // o critério de consentimento é do guard 1573-extracao-sem-consentimento-de-ia; aqui, a contagem e a origem.
    String.raw`AND l\.prompt_hash = ${HASH}\s+\) f\s+WHERE [\s\S]*?` +
    String.raw`AND \(a\.resume_storage_path IS NOT NULL OR a\.resume_url IS NOT NULL\)`),
    `${file}: backlog (< 3) e esgotados (>= 3) saem da mesma contagem, com storage_path OU url`);
  assert.match(body, /'exhausted_after_3_failures', coalesce\(v_exhausted, 0\)/, `${file}: o esgotado aparece na resposta`);
});
