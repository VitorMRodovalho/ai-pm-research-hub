/**
 * #3312: as três anonimizações apagam o e-mail real de member_emails.
 *
 * members.email vira anon_…@removed.local, e sync_member_email_trigger só rebaixa o endereço antigo a não
 * primário. Cada anonimizador apaga as linhas do membro que não são o pseudônimo, e a ordem importa:
 *   - depois de _anonymize_member_drive_emails, que lê member_emails para casar as tabelas do Drive (#3184);
 *   - depois do UPDATE que pôs o pseudônimo em members.email, porque o DELETE poupa justamente esse valor.
 * O guard lê a ÚLTIMA migration que define cada função. Comentários SQL saem antes do assert.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { maskLineComments as mask } from '../helpers/guard-pin-staleness.mjs';

const DIR = resolve(process.cwd(), 'supabase/migrations');
const FILES = readdirSync(DIR).filter((f) => /^\d{14}_.*\.sql$/.test(f)).sort();

function latest(name) {
  const head = `CREATE OR REPLACE FUNCTION public.${name}(`;
  const hits = FILES.filter((f) => mask(readFileSync(resolve(DIR, f), 'utf8')).includes(head));
  assert.ok(hits.length > 0, `alguma migration define ${name}`);
  const file = hits.at(-1);
  const sql = mask(readFileSync(resolve(DIR, file), 'utf8'));
  const start = sql.indexOf(head);
  const end = sql.indexOf('$function$;', start);
  assert.ok(end > start, `${file}: fim do corpo de ${name}`);
  return { file, body: sql.slice(start, end) };
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const del = (id) => new RegExp(
  `DELETE FROM public\\.member_emails me\\s+WHERE me\\.member_id = ${esc(id)}\\s+` +
  `AND me\\.email IS DISTINCT FROM \\(SELECT m\\.email FROM public\\.members m WHERE m\\.id = ${esc(id)}\\)::citext;`);

const CASOS = {
  admin_anonymize_member: {
    id: 'p_member_id',
    pseudonimo: /UPDATE public\.members SET[\s\S]*?email = 'anon_'[\s\S]*?WHERE id = p_member_id;/,
  },
  anonymize_inactive_members: {
    id: 'v_candidate.member_id',
    pseudonimo: /UPDATE public\.members SET[\s\S]*?email = 'anon_'[\s\S]*?WHERE id = v_candidate\.member_id;/,
  },
  anonymize_by_engagement_kind: {
    id: 'v_person.legacy_member_id',
    pseudonimo: /UPDATE public\.members SET[\s\S]*?email = 'anon_'[\s\S]*?WHERE id = v_person\.legacy_member_id;/,
  },
};

for (const [fn, c] of Object.entries(CASOS)) {
  test(`#3312: ${fn} apaga o e-mail real de member_emails, depois do helper do Drive e do pseudônimo`, () => {
    const { file, body } = latest(fn);
    const d = body.match(del(c.id));
    assert.ok(d, `${file}: DELETE de member_emails do membro, poupando só o e-mail atual de members`);
    assert.equal(body.split(/DELETE FROM public\.member_emails/).length - 1, 1, `${file}: um único DELETE de member_emails`);
    const posDel = d.index;
    const drive = body.search(/:= public\._anonymize_member_drive_emails\(/);
    assert.ok(drive >= 0 && drive < posDel, `${file}: o helper do Drive lê member_emails ANTES do DELETE`);
    const ps = body.match(c.pseudonimo);
    assert.ok(ps && ps.index + ps[0].length <= posDel, `${file}: members.email já é o pseudônimo quando o DELETE roda`);
  });
}
