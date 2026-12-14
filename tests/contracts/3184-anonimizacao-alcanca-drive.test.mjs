/**
 * #3184 — a anonimização do membro alcança o e-mail guardado nas tabelas do acesso ao Drive.
 *
 * As três anonimizações (admin_anonymize_member, anonymize_inactive_members, anonymize_by_engagement_kind)
 * trocavam o e-mail em members e persons e deixavam o endereço real nas tabelas do Drive.
 * _anonymize_member_drive_emails troca o e-mail da pessoa pelo pseudônimo 'sha256:' com o mesmo salt de
 * purge_expired_logs, sem apagar linha, em toda tabela do Drive que guarda e-mail.
 *
 * Invariante CORRENTE: lê a captura mais nova de cada função (latestFunctionCapture, #1932), não um arquivo fixo.
 * Cada asserção casa a condição junto com o resultado, dentro do bloco que decide (.claude/rules/guards.md).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = resolve(process.cwd());
const DIR = join(ROOT, 'supabase/migrations');
const HELPER = '_anonymize_member_drive_emails';

const cap = (name) => {
  const c = latestFunctionCapture(ROOT, name);
  return { ...c, body: maskLineComments(c.body), sql: maskLineComments(readFileSync(join(DIR, c.file), 'utf8')) };
};
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Fonte enumerada, não lista de memória: toda tabela public.drive_* criada nas migrations com uma coluna de
// e-mail em texto (citext ou text). drive_teardown_scans.emails_scanned é integer e fica fora por construção.
function driveTablesWithEmail() {
  const out = new Set();
  for (const f of readdirSync(DIR).filter((x) => x.endsWith('.sql')).sort()) {
    const sql = maskLineComments(readFileSync(join(DIR, f), 'utf8'));
    const re = /CREATE TABLE (?:IF NOT EXISTS )?public\.(drive_[a-z_]+)\s*\(([\s\S]*?)\n\);/g;
    let m;
    while ((m = re.exec(sql)) !== null) {
      if (/^\s*[a-z_]*email[a-z_]*\s+(?:public\.)?(?:citext|text)\b/m.test(m[2])) out.add(m[1]);
    }
  }
  return [...out].sort();
}

// O UPDATE que pseudonimiza uma tabela, recortado do helper: do UPDATE até o GET DIAGNOSTICS dele.
function pseudonymUpdate(body, table) {
  const re = new RegExp(`UPDATE public\\.${table} (\\w+)\\s+SET permission_email = [\\s\\S]*?GET DIAGNOSTICS`, 'g');
  return [...body.matchAll(re)].map((m) => ({ alias: m[1], block: m[0], index: m.index }));
}

const PERSON_KEY = { drive_membership_grants: 'grantee_person_id', drive_folder_access_findings: 'person_id' };
const MEMBER_KEY = {
  drive_membership_grants: 'grantee_member_id',
  drive_offboarding_audit: 'member_id',
  drive_folder_access_findings: 'member_id',
  drive_curation_grants: 'grantee_member_id',
};

test('#3184: toda tabela do Drive com e-mail passa pelo helper, com o pseudônimo da retenção, chaveada pela pessoa', () => {
  const tables = driveTablesWithEmail();
  assert.deepEqual(
    tables,
    Object.keys(MEMBER_KEY).sort(),
    'a fonte (migrations) e o mapa de chaves deste guard divergem: tabela nova do Drive com e-mail precisa entrar no helper',
  );
  const { file, body } = cap(HELPER);
  for (const t of tables) {
    const hits = pseudonymUpdate(body, t);
    assert.equal(hits.length, 1, `${file}: ${t} precisa de exatamente um UPDATE que troca permission_email (achei ${hits.length})`);
    const { alias, block } = hits[0];
    const a = esc(alias);
    // resultado: o pseudônimo 'sha256:' do próprio e-mail com o salt c_salt
    assert.match(
      block,
      new RegExp(`SET permission_email = 'sha256:' \\|\\| encode\\(extensions\\.digest\\(${a}\\.permission_email::text \\|\\| c_salt, 'sha256'\\), 'hex'\\)`),
      `${file}: ${t} troca o e-mail pelo pseudônimo sha256 com c_salt`,
    );
    // condição: só o que ainda não é pseudônimo, E da pessoa anonimizada (membro, pessoa ou um dos endereços dela)
    const keys = [`${a}\\.${MEMBER_KEY[t]} = p_member_id`];
    if (PERSON_KEY[t]) keys.push(`${a}\\.${PERSON_KEY[t]} = p_person_id`);
    keys.push(`lower\\(${a}\\.permission_email::text\\) = ANY \\(v_emails\\)`);
    assert.match(
      block,
      new RegExp(`WHERE ${a}\\.permission_email NOT LIKE 'sha256:%'\\s+AND \\(${keys.join('\\s+OR ')}\\);\\s+GET DIAGNOSTICS`),
      `${file}: ${t} é casada pela pessoa anonimizada, e só a linha ainda em claro`,
    );
  }
});

test('#3184: o salt do helper é o mesmo de purge_expired_logs (mesmo pseudônimo para a mesma linha)', () => {
  const helper = cap(HELPER);
  const purge = cap('purge_expired_logs');
  const salt = helper.body.match(/c_salt constant text := '([^']+)';/);
  const purgeSalt = purge.body.match(/v_drive_audit_salt\s+constant text := '([^']+)';/);
  assert.ok(salt && purgeSalt, 'os dois salts precisam estar declarados como constante');
  assert.equal(salt[1], purgeSalt[1], `${helper.file}: c_salt difere do salt de ${purge.file}`);
});

test('#3184: o helper lê também member_emails do membro, que a anonimização não troca', () => {
  const { file, body } = cap(HELPER);
  assert.match(
    body,
    /SELECT coalesce\(array_agg\(DISTINCT lower\(btrim\(e\)\)\), ARRAY\[\]::text\[\]\)\s+INTO v_emails\s+FROM \( SELECT unnest\(coalesce\(p_emails, ARRAY\[\]::text\[\]\)\) AS e\s+UNION ALL\s+SELECT me\.email::text FROM public\.member_emails me\s+WHERE p_member_id IS NOT NULL AND me\.member_id = p_member_id \) s/,
    `${file}: v_emails = endereços passados pelo chamador + member_emails do membro`,
  );
});

test('#3184: curadoria em pending_grant é cancelada ANTES do pseudônimo (o dreno não concede ao pseudônimo)', () => {
  const { file, body } = cap(HELPER);
  const cancel = body.match(
    /UPDATE public\.drive_curation_grants c\s+SET status = 'cancelled', revoked_at = now\(\), updated_at = now\(\)\s+WHERE c\.status = 'pending_grant'\s+AND \(c\.grantee_member_id = p_member_id OR lower\(c\.permission_email::text\) = ANY \(v_emails\)\);/,
  );
  assert.ok(cancel, `${file}: pending_grant da pessoa vira cancelled`);
  const pseudo = pseudonymUpdate(body, 'drive_curation_grants')[0];
  assert.ok(pseudo && cancel.index < pseudo.index, `${file}: o cancelamento vem antes do UPDATE do pseudônimo da curadoria`);
});

test('#3184: o helper não é SECURITY DEFINER e só service_role executa (como _anonymize_person_pii)', () => {
  const { file, block, sql } = cap(HELPER);
  const head = block.slice(0, block.indexOf('AS $function$'));
  assert.doesNotMatch(head, /SECURITY DEFINER/, `${file}: roda no contexto da anonimização que o chama`);
  assert.match(head, /SET search_path TO 'public', 'pg_temp'/, `${file}: search_path fixo`);
  assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION public\\.${HELPER}\\(uuid, uuid, text\\[\\]\\) FROM PUBLIC, anon, authenticated;`));
  assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${HELPER}\\(uuid, uuid, text\\[\\]\\) TO service_role;`));
});

// Os três chamadores: lê os endereços ANTES de members/persons serem limpos, chama o helper com eles no ramo que
// anonimiza, e registra o resultado na trilha do admin_audit_log.
const CALLERS = {
  admin_anonymize_member: {
    capture: /SELECT array_remove\(ARRAY\[m\.email, p\.email\] \|\| coalesce\(m\.secondary_emails, ARRAY\[\]::text\[\]\)\s+\|\| coalesce\(p\.secondary_emails, ARRAY\[\]::text\[\]\), NULL\)\s+INTO v_drive_emails\s+FROM public\.members m LEFT JOIN public\.persons p ON p\.id = m\.person_id\s+WHERE m\.id = p_member_id;/,
    scrub: /UPDATE public\.members SET/,
    call: /v_drive := public\._anonymize_member_drive_emails\(\s*p_member_id, \(SELECT m\.person_id FROM public\.members m WHERE m\.id = p_member_id\), v_drive_emails\);/,
    branch: null,
    audit: /'lgpd_manual_anonymization'[^;]*'drive_emails_pseudonymized', v_drive\s*\)\);/,
  },
  anonymize_inactive_members: {
    capture: /SELECT array_remove\(ARRAY\[m\.email, p\.email\] \|\| coalesce\(m\.secondary_emails, ARRAY\[\]::text\[\]\)\s+\|\| coalesce\(p\.secondary_emails, ARRAY\[\]::text\[\]\), NULL\)\s+INTO v_drive_emails\s+FROM public\.members m LEFT JOIN public\.persons p ON p\.id = m\.person_id\s+WHERE m\.id = v_candidate\.member_id;/,
    scrub: /IF NOT p_dry_run THEN\s+(?:PERFORM set_config\('app\.bypass_secondary_emails_lock', 'true', true\);\s+)?UPDATE public\.members SET/,
    call: /v_drive := public\._anonymize_member_drive_emails\(\s*v_candidate\.member_id, \(SELECT m\.person_id FROM public\.members m WHERE m\.id = v_candidate\.member_id\),\s+v_drive_emails\);/,
    branch: /IF NOT p_dry_run THEN\s+(?:PERFORM set_config\('app\.bypass_secondary_emails_lock', 'true', true\);\s+)?UPDATE public\.members SET[\s\S]*?'lgpd_automated_anonymization'/,
    audit: /'lgpd_automated_anonymization'[^;]*'drive_emails_pseudonymized', v_drive\s*\)\);/,
  },
  anonymize_by_engagement_kind: {
    capture: /SELECT array_remove\(ARRAY\[p\.email, m\.email\] \|\| coalesce\(p\.secondary_emails, ARRAY\[\]::text\[\]\)\s+\|\| coalesce\(m\.secondary_emails, ARRAY\[\]::text\[\]\), NULL\)\s+INTO v_drive_emails\s+FROM public\.persons p LEFT JOIN public\.members m ON m\.id = v_person\.legacy_member_id\s+WHERE p\.id = v_person\.person_id;/,
    scrub: /PERFORM public\._anonymize_person_pii\(v_person\.person_id, NULL\);/,
    call: /v_drive := public\._anonymize_member_drive_emails\(v_person\.legacy_member_id, v_person\.person_id, v_drive_emails\);/,
    branch: /IF NOT p_dry_run THEN\s+v_emails := '\{\}';[\s\S]*?'lgpd_v4_anonymization'/,
    audit: /'lgpd_v4_anonymization'[^;]*'drive_emails_pseudonymized', v_drive\s*\)\);/,
  },
};

for (const [fn, spec] of Object.entries(CALLERS)) {
  test(`#3184: ${fn} lê os endereços antes da limpeza e chama o helper com eles, no ramo que anonimiza`, () => {
    const { file, body } = cap(fn);
    const capture = body.match(spec.capture);
    const scrub = body.match(spec.scrub);
    const call = body.match(spec.call);
    assert.ok(capture, `${file}: ${fn} lê os endereços de members e persons em v_drive_emails`);
    assert.ok(scrub, `${file}: âncora da limpeza encontrada`);
    assert.ok(call, `${file}: ${fn} chama ${HELPER} com o membro, a pessoa e v_drive_emails`);
    assert.ok(capture.index < scrub.index, `${file}: ${fn} lê os endereços ANTES de members/persons serem limpos`);
    if (fn === 'anonymize_by_engagement_kind') {
      assert.ok(call.index < scrub.index, `${file}: o helper roda antes de persons ser limpa`);
      const del = body.indexOf('DELETE FROM public.persons WHERE id = v_person.person_id;');
      assert.ok(del > call.index, `${file}: o helper roda antes do DELETE da política 'delete'`);
    }
    if (spec.branch) {
      const br = body.match(spec.branch);
      assert.ok(br, `${file}: ramo que anonimiza encontrado`);
      assert.ok(
        call.index > br.index && call.index < br.index + br[0].length,
        `${file}: ${fn} só chama o helper fora do dry run`,
      );
    }
    assert.match(body, spec.audit, `${file}: ${fn} registra drive_emails_pseudonymized na trilha`);
  });
}
