/**
 * #2023, opcao C: a via dos termos contra-assinados ANTES de ligar a entrega automatica.
 *
 * _term_delivery_enqueue escolhe o modelo pela data. Contra-assinado antes de site_config.term_delivery_email.since
 * recebe 'volunteer_term_copy_backfill' (assinado ha meses, nao pede tribo); depois do corte, o modelo da
 * contra-assinatura recem-feita. A escolha vem antes do ensaio, que a devolve, para o teste de 1 ver o modelo.
 * O texto do modelo foi aprovado pelo GP em 16/12/2026: o guard trava que ele nao manda pedir tribo.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const corpo = (fn) => maskLineComments(latestFunctionCapture(ROOT, fn).block).replace(/\s+/g, ' ');
const DIR = `${ROOT}/supabase/migrations`;
const MIG = readdirSync(DIR).filter((f) => /^\d{14}_2023c_via_dos_termos_antigos\.sql$/.test(f));

test('#2023 C: o modelo dos termos antigos sai da data de contra-assinatura contra o corte da chave', () => {
  const b = corpo('_term_delivery_enqueue');
  assert.match(b, /SELECT \(sc\.value->>'since'\)::timestamptz INTO v_since FROM public\.site_config sc WHERE sc\.key = 'term_delivery_email';/,
    'o corte vem da chave term_delivery_email');
  assert.match(b,
    /v_template := CASE WHEN v_since IS NOT NULL AND v_cert\.counter_signed_at < v_since THEN 'volunteer_term_copy_backfill' ELSE 'volunteer_term_countersigned' END;/,
    'antes do corte, o modelo dos termos antigos; depois, o da contra-assinatura');
  const escolha = b.search(/v_template := CASE/);
  const ensaio = b.search(/IF p_dry_run THEN RETURN/);
  const envio = b.search(/p_template_slug := v_template,/);
  assert.ok(escolha >= 0 && ensaio > escolha && envio > ensaio, 'escolha, depois ensaio, depois envio com o modelo escolhido');
  assert.match(b, /'chapter', v_chapter, 'template', v_template\);/, 'o ensaio devolve o modelo');
});

test('#2023 C: o modelo dos termos antigos existe nas tres linguas e nao manda pedir tribo', () => {
  assert.equal(MIG.length, 1, 'uma migration 2023c');
  const sql = readFileSync(`${DIR}/${MIG[0]}`, 'utf8');
  const ins = sql.match(/INSERT INTO public\.campaign_templates[\s\S]*?'volunteer_term_copy_backfill'\);/);
  assert.ok(ins, 'o INSERT do modelo, idempotente pelo slug');
  for (const l of ["'pt'", "'en'", "'es'"]) assert.ok(ins[0].split(l).length - 1 >= 2, `assunto e corpo em ${l}`);
  assert.doesNotMatch(ins[0], /tribo|tribe|tribu|workspace_url/i, 'termo antigo nao manda pedir tribo');
  assert.match(ins[0], /Você não precisa fazer nada\./, 'o texto aprovado diz que nao ha nada a fazer');
});
