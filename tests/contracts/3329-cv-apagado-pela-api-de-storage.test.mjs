/**
 * #3329: a Supabase barra DELETE direto em storage.objects (storage.protect_delete), e apagar só a linha deixaria o
 * arquivo órfão no armazenamento. Em ensaio com o limiar em 0, o DELETE do helper barrou 6 de 58 membros e 58 de 62
 * candidaturas, engolido pelo EXCEPTION por pessoa dos crons. O CV agora entra numa fila, e a Edge Function
 * storage-deletion-drain apaga pela API de Storage.
 *
 * Invariante CORRENTE: lê a captura mais nova de cada função (latestFunctionCapture, #1932), sem comentários.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const cap = (fn) => {
  const c = latestFunctionCapture(ROOT, fn);
  return { ...c, body: maskLineComments(c.body) };
};
const EF = readFileSync('supabase/functions/storage-deletion-drain/index.ts', 'utf8');

test('#3329: _erase_application_pii enfileira o CV e não apaga em storage.objects', () => {
  const { file, body } = cap('_erase_application_pii');
  assert.doesNotMatch(body, /DELETE\s+FROM\s+storage\.objects/i, `${file}: DELETE direto em storage.objects é barrado pela Supabase`);
  assert.match(body,
    /IF v_resume_path IS NOT NULL THEN\s+INSERT INTO public\.storage_deletion_queue \(bucket_id, object_name, source\)\s+VALUES \('selection-resumes', v_resume_path, 'erase_application_pii'\)\s+ON CONFLICT \(bucket_id, object_name\) DO NOTHING;\s+GET DIAGNOSTICS v_resume_queued = ROW_COUNT;\s+END IF;/,
    `${file}: o caminho do CV entra na fila quando existe`);
  assert.match(body, /'resume_objects_queued', v_resume_queued,/, `${file}: o retorno informa quantos arquivos entraram na fila`);
});

test('#3329: nenhuma função vigente apaga direto em storage.objects', () => {
  // Uma passada só pelas migrations, em ordem de versão: a definição mais nova de cada função vence. (Chamar
  // latestFunctionCapture para cada uma das ~1.500 funções custa ~100 s.) O trecho de uma definição vai do seu
  // CREATE OR REPLACE FUNCTION até o próximo, ou até o fim do arquivo.
  const dir = 'supabase/migrations';
  const header = /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+(?:public\.)?"?([a-z_][a-z0-9_]*)"?\s*\(/gi;
  const latest = new Map();
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    const src = maskLineComments(readFileSync(`${dir}/${f}`, 'utf8'));
    const hits = [...src.matchAll(header)];
    hits.forEach((m, k) => {
      const end = k + 1 < hits.length ? hits[k + 1].index : src.length;
      latest.set(m[1].toLowerCase(), { file: f, apaga: /DELETE\s+FROM\s+storage\.objects/i.test(src.slice(m.index, end)) });
    });
  }
  assert.ok(latest.size > 1000, `catálogo de funções lido (${latest.size})`);
  assert.ok(latest.has('_erase_application_pii'), 'o helper está no catálogo');
  const culpadas = [...latest].filter(([, v]) => v.apaga).map(([fn, v]) => `${fn} (${v.file})`);
  assert.deepEqual(culpadas, [], 'apague pela fila storage_deletion_queue, nunca por DELETE em storage.objects');
});

test('#3329: _storage_deletion_mark só marca apagado quando o objeto sumiu de storage.objects', () => {
  const { file, body } = cap('_storage_deletion_mark');
  assert.match(body,
    /IF p_error IS NULL AND NOT EXISTS \(\s*SELECT 1 FROM storage\.objects o WHERE o\.bucket_id = v_row\.bucket_id AND o\.name = v_row\.object_name\) THEN\s+UPDATE public\.storage_deletion_queue SET deleted_at = now\(\)[^;]*WHERE id = p_id;\s+RETURN true;\s+ELSE\s+UPDATE public\.storage_deletion_queue\s+SET claimed_at = NULL,\s+last_error = [^;]*WHERE id = p_id;\s+RETURN false;/,
    `${file}: deleted_at só com o objeto ausente do storage; caso contrário registra o erro e devolve false`);
});

test('#3329: _storage_deletion_claim pega lote limitado, com lease e teto de tentativas', () => {
  const { file, body } = cap('_storage_deletion_claim');
  assert.match(body,
    /WHERE q2\.deleted_at IS NULL\s+AND q2\.attempts < 5\s+AND \(q2\.claimed_at IS NULL OR q2\.claimed_at < now\(\) - interval '10 minutes'\)[\s\S]*?LIMIT LEAST\(GREATEST\(COALESCE\(p_limit, 50\), 1\), 200\)\s+FOR UPDATE SKIP LOCKED/,
    `${file}: só pendentes, até 5 tentativas, lease de 10 min, lote entre 1 e 200, sem disputa entre chamadas`);
});

test('#3329: a Edge Function só atende service-role, antes de tocar a fila, e conta apagado pelo banco', () => {
  const gate = EF.indexOf('if (!(await isServiceRoleToken(SUPABASE_URL, bearerFrom(req))))');
  const claim = EF.indexOf('sb.rpc("_storage_deletion_claim"');
  assert.ok(gate > EF.indexOf('Deno.serve') && gate !== -1, 'gate de service-role dentro do handler');
  assert.ok(claim > gate, 'o gate vem antes de pegar o lote');
  assert.match(EF.slice(gate, gate + 200), /status|401/, 'sem service-role devolve 401');
  assert.match(EF, /const ALLOWED_BUCKETS = new Set\(\["selection-resumes"\]\);/, 'lista de buckets igual ao CHECK da tabela');
  assert.match(EF, /if \(!ALLOWED_BUCKETS\.has\(it\.bucket_id\)\) \{\s+err = /, 'bucket fora da lista não é apagado');
  assert.match(EF, /if \(!markErr && gone === true\) deleted\+\+; else failed\+\+;/, 'só conta apagado quando o banco confirma');
  assert.doesNotMatch(EF, /object_name[^\n]*jsonResponse|jsonResponse\([^)]*object_name/, 'a resposta não devolve caminhos de arquivo');
});
