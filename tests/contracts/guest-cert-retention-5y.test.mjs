// Guarda do certificado de convidado: 5 anos a contar do evento (decisão do GP de 28/11/2026).
// O guard da #1098 lê a migration ORIGINAL (1 ano) e continua verdadeiro como história; este lê a
// migration MAIS RECENTE que recria a função, que é a que está valendo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const DIR = 'supabase/migrations';
const files = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
const defining = files.filter((f) =>
  /CREATE OR REPLACE FUNCTION public\.issue_event_guest_certificate\(p_data jsonb\)/.test(readFileSync(`${DIR}/${f}`, 'utf8')));
const latest = defining.at(-1);
const BODY = latest ? readFileSync(`${DIR}/${latest}`, 'utf8') : '';
const ropa = readFileSync('docs/audit/LGPD_ROPA_PUBLIC_SURFACES.md', 'utf8');

test('A: a emissão vigente calcula evento + 5 anos e é isso que grava em retention_until', () => {
  assert.ok(latest, 'nenhuma migration define issue_event_guest_certificate');
  assert.match(BODY, /v_retention := \(v_event\.date \+ interval '5 years'\)::date;/);
  assert.doesNotMatch(BODY, /v_retention := \(v_event\.date \+ interval '1 year'\)::date;/);
  assert.match(BODY, /content_snapshot, retention_until\s+\)\s+VALUES \([\s\S]*?\),\s+v_retention\s+\)\s+RETURNING id INTO v_cert_id;/);
});

// B lê a migration que faz o recálculo único das linhas emitidas, não a última que recria a função:
// uma migration posterior (#3203) recria a função sem repetir um UPDATE que só devia rodar uma vez.
const recalc = files.filter((f) => /UPDATE public\.event_guest_certificates g\s+SET retention_until/.test(readFileSync(`${DIR}/${f}`, 'utf8'))).at(-1);
const RECALC = recalc ? readFileSync(`${DIR}/${recalc}`, 'utf8') : '';

test('B: as linhas já emitidas são recalculadas pela mesma regra, sem nunca encurtar', () => {
  const upd = RECALC.match(/UPDATE public\.event_guest_certificates g\s+SET retention_until = ([^\n]+)\s+FROM public\.events e\s+WHERE e\.id = g\.event_id;/);
  assert.ok(upd, 'UPDATE das linhas emitidas ausente na migration vigente');
  assert.equal(upd[1], "GREATEST(g.retention_until, (e.date + interval '5 years')::date)");
});

test('C: o ROPA diz 5 anos e a data de varredura acompanha', () => {
  const g1 = ropa.match(/### G\.1 Inscrição de convidados externos[\s\S]*?\n\| \*\*Retenção\*\* \| ([^\n]+)\n\| \*\*Deleção\*\* \| ([^\n]+)/);
  assert.ok(g1, 'linhas de Retenção e Deleção do G.1 não encontradas');
  assert.match(g1[1], /^\*\*5 anos a contar do evento\*\*/);
  assert.match(g1[1], /retention_until = data do evento \+ 5 anos/);
  assert.match(g1[2], /rodar dry-run após 16\/07\/2031/);
});
