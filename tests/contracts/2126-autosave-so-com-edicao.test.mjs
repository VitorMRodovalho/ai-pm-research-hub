/**
 * #2126: o auto-save do DocumentVersionEditor so dispara depois de uma edicao real do usuario.
 *
 * Antes, `isDirty` era derivado de `content !== lastSavedContentRef.current` num useEffect. Qualquer
 * divergencia de conteudo, inclusive a normalizacao do HTML pelo Tiptap ao re-sincronizar a prop
 * `content` (setContent emite onUpdate por default na v3), sujava o rascunho e armava o save de 30s
 * sem nenhum clique, gravando por cima a versao normalizada (tabelas fora do schema sao descartadas).
 *
 * O que este guard afirma, sempre amarrando CONDICAO a RESULTADO dentro do bloco que decide:
 *   A  o efeito que agenda o save sai cedo quando !isDirty, ANTES do setTimeout que chama save().
 *   B  nenhum setIsDirty recebe expressao derivada: so os literais true/false; e nenhum efeito que
 *      dependa de `content` mexe em isDirty.
 *   C  setIsDirty(true) so existe em handler de edicao do usuario: dentro de onEditorChange, depois
 *      do retorno cedo para mudanca que nao veio do usuario, e nos onChange dos campos de metadado.
 *   D  o editor rico entrega a mudanca a onEditorChange (nunca direto a setContent).
 *   E  setIsDirty(false) so existe no save, depois do retorno de erro, condicionado a nao ter havido
 *      edicao durante a gravacao.
 *   F  RichTextEditor marca userEdit=false para o onUpdate disparado pela propria sincronizacao da
 *      prop: a flag sobe antes do setContent e desce num finally depois dele.
 *
 * Camada viva (o navegador) NAO e exercida aqui: este guard e estatico.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const DVE = 'src/components/governance/DocumentVersionEditor.tsx';
const RTE = 'src/components/shared/RichTextEditor.tsx';

// Remove comentarios (// e /* */) preservando strings, para que texto explicativo nao satisfaca o guard.
function stripComments(src) {
  let out = '';
  let i = 0;
  let q = null;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (q) {
      out += c;
      if (c === '\\') { out += n ?? ''; i += 2; continue; }
      if (c === q) q = null;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { q = c; out += c; i++; continue; }
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue; }
    out += c;
    i++;
  }
  return out;
}

// Dado o indice de um '{' (ou '('), devolve o indice do fechamento correspondente.
function matchClose(src, openIdx) {
  const open = src[openIdx];
  const close = open === '{' ? '}' : ')';
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === open) depth++;
    else if (src[i] === close) { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// Todos os useEffect(...) com corpo e deps.
function effects(src) {
  const list = [];
  const re = /useEffect\(/g;
  let m;
  while ((m = re.exec(src))) {
    const open = m.index + 'useEffect'.length;
    const end = matchClose(src, open);
    const whole = src.slice(open + 1, end);
    const depsM = whole.match(/,\s*\[([^\]]*)\]\s*$/);
    list.push({ start: m.index, end, body: whole, deps: depsM ? depsM[1].split(',').map((s) => s.trim()).filter(Boolean) : null });
  }
  return list;
}

const dve = stripComments(readFileSync(DVE, 'utf8'));
const rte = stripComments(readFileSync(RTE, 'utf8'));

function onEditorChangeBlock() {
  const m = dve.match(/const onEditorChange = useCallback\(\(html: string, meta: \{ userEdit: boolean \}\) => \{/);
  assert.ok(m, 'onEditorChange (html, meta) precisa existir');
  const open = m.index + m[0].length - 1;
  return { start: m.index, end: matchClose(dve, open), body: dve.slice(open + 1, matchClose(dve, open)) };
}

function saveBlock() {
  const m = dve.match(/const save = useCallback\(async \(\) => \{/);
  assert.ok(m, 'save precisa existir');
  const open = m.index + m[0].length - 1;
  const end = matchClose(dve, open);
  return { start: m.index, end, body: dve.slice(open + 1, end) };
}

test('A: o efeito que agenda o save sai cedo quando !isDirty, antes do setTimeout que chama save()', () => {
  const sched = effects(dve).filter((e) => /setTimeout\(\s*\(\)\s*=>\s*\{\s*void save\(\);?\s*\}/.test(e.body));
  assert.equal(sched.length, 1, `esperado exatamente 1 efeito que agenda save(), achei ${sched.length}`);
  const e = sched[0];
  const guard = e.body.search(/^\s*\(\)\s*=>\s*\{\s*if \(!isDirty\) return;/);
  assert.equal(guard, 0, 'a PRIMEIRA instrucao do efeito tem de ser `if (!isDirty) return;`');
  assert.ok(e.body.indexOf('if (!isDirty) return;') < e.body.indexOf('setTimeout('), 'o retorno cedo vem antes do setTimeout');
  assert.ok(e.deps && e.deps.includes('isDirty'), 'o efeito depende de isDirty');
});

test('B: isDirty nao e derivado de conteudo', () => {
  const calls = [...dve.matchAll(/setIsDirty\(([^)]*)\)/g)].map((m) => m[1].trim());
  assert.ok(calls.length > 0, 'controle: ha chamadas a setIsDirty');
  const derived = calls.filter((a) => a !== 'true' && a !== 'false');
  assert.deepEqual(derived, [], `setIsDirty so aceita literal; derivados: ${derived.join(' | ')}`);
  const fromContent = effects(dve).filter((e) => e.deps && e.deps.includes('content') && /setIsDirty\(/.test(e.body));
  assert.equal(fromContent.length, 0, 'nenhum efeito dependente de `content` pode mexer em isDirty');
});

test('C: setIsDirty(true) so em handler de edicao do usuario, e onEditorChange descarta mudanca que nao e do usuario', () => {
  const blk = onEditorChangeBlock();
  const early = blk.body.indexOf('if (!meta?.userEdit) return;');
  assert.ok(early >= 0, 'onEditorChange tem retorno cedo para userEdit falso');
  const setC = blk.body.indexOf('setContent(html)');
  const setD = blk.body.indexOf('setIsDirty(true)');
  assert.ok(setC > early && setD > early, 'setContent(html) e setIsDirty(true) so depois do retorno cedo');

  const metaInputs = [...dve.matchAll(/onChange=\{e => \{ set(VersionLabel|Notes)\(e\.target\.value\);[^}]*setIsDirty\(true\);[^}]*\}\}/g)];
  assert.equal(metaInputs.length, 2, 'os dois campos de metadado sujam no proprio onChange');

  const allTrue = [...dve.matchAll(/setIsDirty\(true\)/g)].map((m) => m.index);
  const inEditor = allTrue.filter((i) => i > blk.start && i < blk.end);
  const inInputs = allTrue.filter((i) => metaInputs.some((m) => i > m.index && i < m.index + m[0].length));
  assert.equal(inEditor.length, 1, 'exatamente 1 setIsDirty(true) em onEditorChange');
  assert.equal(allTrue.length, inEditor.length + inInputs.length,
    `todo setIsDirty(true) precisa estar em handler de usuario; total ${allTrue.length}, em handler ${inEditor.length + inInputs.length}`);
});

test('D: o editor rico entrega a mudanca a onEditorChange', () => {
  const m = dve.match(/<RichTextEditor\b([\s\S]*?)\/>/);
  assert.ok(m, 'RichTextEditor renderizado');
  const onChange = m[1].match(/onChange=\{([^}]*)\}/);
  assert.ok(onChange, 'RichTextEditor recebe onChange');
  assert.equal(onChange[1].trim(), 'onEditorChange');
});

test('E: setIsDirty(false) so no save bem-sucedido e sem edicao durante a gravacao', () => {
  const s = saveBlock();
  const allFalse = [...dve.matchAll(/setIsDirty\(false\)/g)].map((m) => m.index);
  assert.equal(allFalse.length, 1, 'exatamente 1 setIsDirty(false)');
  assert.ok(allFalse[0] > s.start && allFalse[0] < s.end, 'setIsDirty(false) mora no save');
  assert.match(s.body, /const seqAtStart = editSeqRef\.current;\s*setSaving\(true\);/, 'captura a sequencia antes da gravacao');
  const errRet = s.body.search(/if \(res\.error \|\| res\.data\?\.error\) \{[^}]*return;\s*\}/);
  const clear = s.body.indexOf('if (editSeqRef.current === seqAtStart) setIsDirty(false);');
  assert.ok(errRet >= 0, 'save retorna cedo em erro');
  assert.ok(clear > errRet, 'limpa isDirty so depois do retorno de erro e condicionado a sequencia');
  const bumps = [...dve.matchAll(/editSeqRef\.current \+= 1;/g)].length;
  assert.equal(bumps, 3, 'cada handler de usuario (editor + 2 metadados) incrementa a sequencia');
});

test('F: RichTextEditor marca userEdit=false no onUpdate disparado pela propria sincronizacao', () => {
  assert.match(rte, /onUpdate: \(\{ editor: e \}\) => \{\s*onChange\(e\.getHTML\(\), \{ userEdit: !syncingFromPropRef\.current \}\);/,
    'onUpdate entrega userEdit como negacao da flag de sincronizacao');
  const eff = effects(rte).filter((e) => /editor\.commands\.setContent\(/.test(e.body));
  assert.equal(eff.length, 1, 'exatamente 1 efeito de sincronizacao da prop');
  assert.match(eff[0].body,
    /syncingFromPropRef\.current = true;\s*try \{\s*editor\.commands\.setContent\(content \|\| ''\);\s*\} finally \{\s*syncingFromPropRef\.current = false;\s*\}/,
    'flag sobe antes do setContent e desce num finally');
  const trues = [...rte.matchAll(/syncingFromPropRef\.current = true;/g)].length;
  assert.equal(trues, 1, 'a flag so sobe na sincronizacao');
});
