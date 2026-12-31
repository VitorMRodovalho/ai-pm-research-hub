// tests/contracts/1358-diretoria-do-capitulo-no-rotulo.test.mjs
// #1358: `chapter_liaison` reune a diretoria do capitulo e o ponto focal. A tela separa os dois pelo ROTULO:
// quem tem a designacao `chapter_board` e nao e ponto focal aparece como "Diretoria do Capítulo".
//   A. a funcao do front, exercida nos cinco casos;
//   B. a gemea do banco tem a mesma condicao ligada ao mesmo resultado, e o banco vivo responde igual ao front;
//   C. os relatorios agrupam pela chave de exibicao, e a emissao em lote imprime os dois rotulos;
//   D. e so rotulo: nenhum arquivo que decide acesso usa a chave de exibicao;
//   F. o grupo que soma presidencias, diretorias e pontos focais diz os tres no titulo (home e /equipe);
//   G. o apoio juridico tem rotulo proprio, e o publico de campanha separa a diretoria do ponto focal;
//   E. os tres dicionarios tem o rotulo novo, e "Elo Capítulo" saiu.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { createClient } from '@supabase/supabase-js';
import { roleLabelKey } from '../../src/lib/role-label-key.ts';
import { latestFunctionCapture, maskJsComments, maskLineComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const read = (p) => readFileSync(p, 'utf8');
const norm = (s) => s.replace(/\s+/g, ' ').trim();
const body = (fn) => norm(maskLineComments(latestFunctionCapture(ROOT, fn).body));

const CASOS = [
  ['chapter_liaison', ['chapter_board'], 'chapter_board'],
  ['chapter_liaison', ['chapter_board', 'chapter_liaison'], 'chapter_liaison'],
  ['chapter_liaison', ['chapter_liaison'], 'chapter_liaison'],
  ['chapter_liaison', [], 'chapter_liaison'],
  ['chapter_liaison', null, 'chapter_liaison'],
  ['researcher', ['chapter_board'], 'researcher'],
  ['sponsor', ['chapter_board'], 'sponsor'],
  ['guest', ['legal_support'], 'legal_support'],
  ['guest', ['external_reviewer'], 'guest'],
  ['guest', null, 'guest'],
  ['researcher', ['legal_support'], 'researcher'],
];

test('#1358 A: a chave de exibicao separa diretoria de ponto focal', () => {
  for (const [r, d, esperado] of CASOS) assert.equal(roleLabelKey(r, d), esperado, `${r} ${JSON.stringify(d)}`);
});

export const regraDoBanco = (b) =>
  /SELECT CASE WHEN p_role = 'chapter_liaison' AND coalesce\('chapter_board' = ANY \(p_designations\), false\) AND NOT coalesce\('chapter_liaison' = ANY \(p_designations\), false\) THEN 'chapter_board' WHEN p_role = 'guest' AND coalesce\('legal_support' = ANY \(p_designations\), false\) THEN 'legal_support' ELSE p_role END;/.test(b);

const LEITURAS = {
  admin_send_campaign: /AND \( v_all OR \(array_length\(v_roles, 1\) > 0 AND public\.role_label_key\(m\.operational_role, m\.designations\) = ANY\(v_roles\)\) OR \(array_length\(v_desigs, 1\) > 0/,
  get_team_by_function: /THEN 'sponsor' ELSE public\.role_label_key\('chapter_liaison', a\.designations\) END,/,
  get_adoption_dashboard: /SELECT public\.role_label_key\(operational_role, designations\) AS role_key, count\(\*\)::integer as total,.*?FROM members WHERE is_active = true GROUP BY 1 .*?'tier', ts\.role_key,/,
  get_chapter_dashboard: /'by_role', \(SELECT jsonb_object_agg\(role, cnt\) FROM \(SELECT public\.role_label_key\(operational_role, designations\) AS role, count\(\*\) AS cnt FROM public\.members WHERE chapter = v_chapter AND member_status = 'active' GROUP BY 1\) r\)/,
  exec_cycle_report: /'by_role', COALESCE\(\(SELECT .*?SELECT COALESCE\(public\.role_label_key\(operational_role, designations\), 'none'\) AS operational_role, count\(\*\) AS cnt FROM public\.members WHERE current_cycle_active = true GROUP BY 1\)/,
  bulk_issue_certificates: /SELECT m\.id, m\.name, m\.operational_role, m\.designations, .*?v_function_role := CASE public\.role_label_key\(v_member\.operational_role, v_member\.designations\) .*?WHEN 'chapter_board' THEN 'Diretoria do Capítulo' WHEN 'chapter_liaison' THEN 'Ponto Focal do Capítulo'/,
};

test('#1358 B e C: o banco tem a mesma regra e os relatorios agrupam por ela', () => {
  assert.ok(regraDoBanco(body('role_label_key')));
  for (const [fn, re] of Object.entries(LEITURAS)) assert.match(body(fn), re, fn);
});

test('#1358 mutacao: cada detector reprova a forma do defeito', () => {
  const regra = body('role_label_key');
  for (const [a, b] of [["AND NOT coalesce('chapter_liaison'", "AND coalesce('chapter_liaison'"], ["THEN 'chapter_board' WHEN", 'THEN p_role WHEN'], ["THEN 'legal_support' ELSE", 'THEN p_role ELSE'], ["WHEN p_role = 'chapter_liaison' AND", 'WHEN']]) {
    const m = regra.replace(a, b);
    assert.notEqual(m, regra, `mutacao nao aplicou: ${a}`);
    assert.equal(regraDoBanco(m), false, a);
  }
  for (const [fn, re] of Object.entries(LEITURAS)) {
    const b = body(fn);
    const m = b.replace(/public\.role_label_key\(([^,]+), [\w.]+\)/, '$1');
    assert.notEqual(m, b, `mutacao nao aplicou: ${fn}`);
    assert.doesNotMatch(m, re, fn);
  }
});

const PORTOES = ['src/lib/admin/route-access.ts', 'src/lib/navigation.config.ts', 'src/lib/permissions.ts', 'src/lib/tribePermissions.ts',
  'src/hooks/useBoardPermissions.ts', 'src/pages/stakeholder.astro', 'src/pages/admin/tribe/[id].astro', 'src/pages/admin/board/[id].astro'];
const usaRotulo = (src) => /\brole-label-key\b|\broleLabelKey\b/.test(maskJsComments(src));

test('#1358 D: nenhum arquivo que decide acesso usa a chave de exibicao', () => {
  for (const p of PORTOES) assert.equal(usaRotulo(read(p)), false, p);
  // controle: o detector enxerga o uso onde ele existe
  assert.equal(usaRotulo(read('src/pages/profile.astro')), true);
});

test('#1358 E: rotulos nos tres idiomas, e "Elo Capítulo" saiu', () => {
  const nomes = { 'pt-BR': 'Diretoria do Capítulo', 'en-US': 'Chapter Board', 'es-LATAM': 'Directiva del Capítulo' };
  for (const [l, nome] of Object.entries(nomes)) {
    const dict = read(`src/i18n/${l}.ts`);
    for (const k of ['role.chapter_board', 'attendance.role.chapterBoard', 'profile.desig.chapterBoard', 'admin.desig.chapterBoard']) {
      assert.ok(dict.includes(`\n  '${k}': '${nome}',`), `${l} ${k}`);
    }
    assert.match(dict, /^  'equipe\.role\.chapter_board': '/m, l);
  }
  const dir = 'src/components/admin/members';
  for (const f of readdirSync(dir)) assert.doesNotMatch(read(`${dir}/${f}`), /Elo Cap[ií]tulo/, f);
});

test('#1358 F: o titulo do grupo de capitulos nomeia presidencia, diretoria e ponto focal', () => {
  const partes = {
    'pt-BR': /presidências, diretorias e pontos focais/i,
    'en-US': /chapter presidents, boards and focal points/i,
    'es-LATAM': /presidencias, directivas y puntos focales/i,
  };
  for (const [l, re] of Object.entries(partes)) {
    const dict = read(`src/i18n/${l}.ts`);
    for (const k of ['equipe.group.chapter_focal_points', 'homeV2.team.focalPoints']) {
      const linha = dict.split('\n').filter((x) => x.startsWith(`  '${k}':`));
      assert.equal(linha.length, 1, `${l} ${k}`);
      assert.match(linha[0], re, `${l} ${k}`);
    }
  }
});

const CAMPANHA = 'src/pages/admin/campaigns.astro';
/** Exerce getAudienceRoles/setAudienceRoles da pagina sobre um DOM minimo. */
function listaDePapeis(src, conhecidos) {
  const corpo = src.match(/  function getAudienceRoles\(\)[\s\S]*?(?=\n  function boot\(\))/);
  assert.ok(corpo, 'funcoes da lista de papeis nao encontradas');
  let itens = conhecidos.map((value) => ({ value, checked: false }));
  const box = {
    querySelectorAll: (q) => (q === '[data-extra]' ? itens.filter((i) => i.extra).map((i) => ({ remove: () => { itens = itens.filter((x) => x !== i); } })) : itens),
    append: (label) => { itens.push(Object.assign(label.input, { extra: label.dataset.extra === '1' })); },
  };
  const document = {
    getElementById: () => box,
    querySelectorAll: () => itens.filter((i) => i.checked),
    createElement: (tag) => (tag === 'label' ? { dataset: {}, append(i) { this.input = i; } } : {}),
  };
  const f = new Function('document', `${stripTypeScriptTypes(corpo[0])}\nreturn { getAudienceRoles, setAudienceRoles };`)(document);
  return { ...f, naTela: () => itens.map((i) => i.value) };
}

test('#1358 G: a campanha escolhe papeis por lista, e um codigo antigo nao se perde ao salvar', () => {
  const src = read(CAMPANHA);
  const lista = src.match(/const AUDIENCE_ROLES = \[([^\]]*)\]/);
  assert.ok(lista, 'lista de papeis nao encontrada');
  const chaves = [...lista[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  for (const k of ['chapter_liaison', 'chapter_board', 'legal_support']) assert.ok(chaves.includes(k), k);
  for (const l of ['pt-BR', 'en-US', 'es-LATAM']) {
    const dict = read(`src/i18n/${l}.ts`);
    for (const k of chaves) assert.ok(dict.includes(`\n  'role.${k}': '`), `${l} role.${k}`);
  }
  const p = listaDePapeis(src, chaves);
  p.setAudienceRoles(['chapter_liaison', 'codigo_antigo']);
  assert.deepEqual(p.getAudienceRoles(), ['chapter_liaison', 'codigo_antigo']);
  p.setAudienceRoles(['chapter_board']);
  assert.deepEqual(p.getAudienceRoles(), ['chapter_board'], 'sobrou marca do modelo anterior');
  assert.deepEqual(p.naTela(), chaves, 'o codigo antigo ficou na lista do modelo seguinte');
  assert.match(src, /const roles = getAudienceRoles\(\);/);
  assert.match(src, /target_audience: \{ roles, designations: editingTemplate\?\.target_audience\.designations \|\| \[\],/);
});

test('#1358 G: "Apoio Jurídico" nos tres idiomas', () => {
  for (const [l, nome] of Object.entries({ 'pt-BR': 'Apoio Jurídico', 'en-US': 'Legal Support', 'es-LATAM': 'Apoyo Jurídico' })) {
    const dict = read(`src/i18n/${l}.ts`);
    for (const k of ['role.legal_support', 'profile.desig.legalSupport']) assert.ok(dict.includes(`\n  '${k}': '${nome}',`), `${l} ${k}`);
  }
});

test('#1358 G: a etiqueta do papel some pela chave de exibicao, nunca pelo papel cru (o apoio juridico e convidado)', () => {
  const lista = read('src/components/admin/members/MemberListIsland.tsx');
  const ficha = read('src/components/admin/members/MemberDetailIsland.tsx');
  const porChave = /\{m\.operational_role && !\['none', 'guest'\]\.includes\(roleLabelKey\(m\.operational_role, m\.designations\)\) && \(\s*<span [^\n]*\n\s*\{OPROLE_LABELS\[roleLabelKey\(m\.operational_role, m\.designations\)\]/;
  assert.match(lista, porChave, 'lista de membros');
  assert.match(ficha, porChave, 'ficha do membro');
  assert.match(ficha, /\{\['none', 'guest'\]\.includes\(roleLabelKey\(m\.operational_role, m\.designations\)\) && \(/, 'ficha: etiqueta de convidado');
  assert.match(read('src/pages/profile.astro'), /\.\.\.\(opKey !== 'none' && opKey !== 'guest' \? \[opLabel\] : \[\]\),/, 'historico do perfil');
});

const URL = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

test('#1358 B (banco): a funcao viva responde igual a do front', { skip: !(URL && KEY) && 'sem credencial do banco' }, async () => {
  const sb = createClient(URL, KEY, { auth: { persistSession: false } });
  for (const [r, d, esperado] of CASOS) {
    const { data, error } = await sb.rpc('role_label_key', { p_role: r, p_designations: d });
    assert.equal(error, null, error?.message);
    assert.equal(data, esperado, `${r} ${JSON.stringify(d)}`);
  }
});
