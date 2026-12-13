/**
 * #2055 parte 2: attendance.checked_in_at só carrega horário quando houve check-in próprio.
 *
 * A coluna tinha DEFAULT now(), e quem inseria sem nomeá-la recebia da coluna um carimbo de
 * check-in que não aconteceu (falta justificada com horário de check-in, presença lançada por
 * líder como se fosse check-in). O conserto tem três partes, e este guard prende cada uma:
 *
 *   1. os escritores que não são check-in próprio nomeiam checked_in_at com NULL no INSERT, e o
 *      DO UPDATE deles não escreve horário (corpo VIGENTE: latestFunctionCapture);
 *   2. a migration do #2055 limpa os carimbos fabricados e só então derruba o DEFAULT;
 *   3. na história das migrations, o ÚLTIMO evento sobre o DEFAULT da coluna é DROP. Uma migration
 *      futura que devolva o DEFAULT reprova aqui.
 *
 * E o leitor que quebraria com NULL (detect_inactive_members, "última presença") lê
 * COALESCE(checked_in_at, created_at).
 *
 * Toda asserção corta o bloco que decide e amarra condição a resultado: a coluna é casada com o
 * valor na MESMA posição do INSERT, não por presença de string. Comentários SQL saem antes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { latestFunctionCapture, maskLineComments as mask } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const DIR = join(ROOT, 'supabase/migrations');

/** Divide uma lista SQL por vírgula de profundidade zero (respeita parênteses e literais). */
function splitTop(s) {
  const out = [];
  let depth = 0;
  let inStr = false;
  let buf = '';
  for (const c of s) {
    if (inStr) { buf += c; if (c === "'") inStr = false; continue; }
    if (c === "'") { inStr = true; buf += c; continue; }
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === ',' && depth === 0) { out.push(buf.trim()); buf = ''; continue; }
    buf += c;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

/** Fecha o parêntese aberto em `open` (índice do '('), devolvendo o índice do ')'. */
function closeParen(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    if (s[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

/**
 * Todo INSERT em public.attendance do corpo: colunas, valores na mesma ordem, e o texto do
 * DO UPDATE (até o ';'), se houver.
 */
function insertsInto(body) {
  const src = mask(body);
  const re = /INSERT INTO public\.attendance\s*\(/g;
  const out = [];
  let m;
  while ((m = re.exec(src)) !== null) {
    const colOpen = m.index + m[0].length - 1;
    const colClose = closeParen(src, colOpen);
    const cols = splitTop(src.slice(colOpen + 1, colClose));
    const rest = src.slice(colClose + 1);
    let vals;
    const v = rest.match(/^\s*VALUES\s*\(/);
    if (v) {
      const open = v[0].length - 1;
      vals = splitTop(rest.slice(open + 1, closeParen(rest, open)));
    } else {
      const s = rest.match(/^\s*SELECT\s+([^\n]*)/);
      assert.ok(s, 'INSERT sem VALUES nem SELECT: o parser não sabe ler, corrija o guard');
      vals = splitTop(s[1]);
    }
    const stmtEnd = rest.indexOf(';');
    const stmt = rest.slice(0, stmtEnd);
    const du = stmt.match(/DO UPDATE SET([\s\S]*)$/);
    out.push({ cols, vals, doUpdate: du ? du[1] : null, stmt });
  }
  return out;
}

const valueOf = (ins, col) => {
  const i = ins.cols.indexOf(col);
  return i === -1 ? undefined : ins.vals[i];
};

// Quantos INSERTs cada corpo tem. Um INSERT novo que apareça sem passar por aqui reprova, para
// alguém olhar se ele também nomeia a coluna.
const ESCRITORES = {
  bulk_mark_excused: 1,
  mark_member_excused: 1,
  mark_member_present: 2,
  register_attendance_batch: 1,
};

for (const [fn, n] of Object.entries(ESCRITORES)) {
  test(`#2055: ${fn} insere checked_in_at = NULL e o DO UPDATE não escreve horário`, () => {
    const { file, body } = latestFunctionCapture(ROOT, fn);
    const ins = insertsInto(body);
    assert.equal(ins.length, n, `${file}: ${fn} tem ${ins.length} INSERT(s) em attendance, esperado ${n}`);
    for (const [k, i] of ins.entries()) {
      assert.equal(i.cols.length, i.vals.length, `${file}: ${fn} INSERT ${k}: colunas e valores desalinhados`);
      assert.equal(valueOf(i, 'checked_in_at'), 'NULL',
        `${file}: ${fn} INSERT ${k} precisa nomear checked_in_at com NULL (cols: ${i.cols.join(', ')}; vals: ${i.vals.join(', ')})`);
      if (i.doUpdate !== null) {
        assert.doesNotMatch(i.doUpdate, /checked_in_at/,
          `${file}: ${fn} INSERT ${k}: o DO UPDATE não pode escrever checked_in_at (não é check-in próprio)`);
      }
    }
  });
}

test('#2055: admin_bulk_mark_attendance, o ramo de FALTA insere checked_in_at = NULL', () => {
  const { file, body } = latestFunctionCapture(ROOT, 'admin_bulk_mark_attendance');
  const faltas = insertsInto(body).filter((i) => valueOf(i, 'present') === 'false');
  assert.equal(faltas.length, 1, `${file}: esperava 1 INSERT de falta (present = false), achei ${faltas.length}`);
  const [f] = faltas;
  assert.equal(valueOf(f, 'checked_in_at'), 'NULL', `${file}: a falta em lote não pode carregar horário de check-in`);
  assert.doesNotMatch(f.doUpdate || '', /checked_in_at/, `${file}: o DO UPDATE da falta não escreve horário`);
});

test('#2055: detect_inactive_members lê COALESCE(checked_in_at, created_at) nos dois pontos que decidem', () => {
  const { file, body } = latestFunctionCapture(ROOT, 'detect_inactive_members');
  const src = mask(body);
  assert.match(src,
    /\(SELECT MAX\(COALESCE\(a\.checked_in_at, a\.created_at\)\) FROM public\.attendance a\s+WHERE a\.member_id = m\.id AND a\.present = true\) AS last_attendance_at/,
    `${file}: a última presença precisa sobreviver a checked_in_at NULL`);
  assert.match(src,
    /AND NOT EXISTS \(\s*SELECT 1 FROM public\.attendance a\s+WHERE a\.member_id = m\.id AND a\.present = true\s+AND COALESCE\(a\.checked_in_at, a\.created_at\) > \(now\(\) - make_interval\(days => v_threshold\)\)/,
    `${file}: a janela de inatividade precisa contar presença lançada por líder (checked_in_at NULL)`);
  assert.doesNotMatch(src.replace(/COALESCE\(a\.checked_in_at, a\.created_at\)/g, ''), /checked_in_at/,
    `${file}: sobrou leitura crua de checked_in_at, que trata NULL como "sem presença"`);
});

/** A migration do #2055, por SUFIXO: a versão é renomeada quando a orquestradora aplica. */
function migration2055() {
  const files = readdirSync(DIR).filter((f) => f.endsWith('_2055_checkin_sem_carimbo_falso.sql'));
  assert.equal(files.length, 1, `esperava 1 migration *_2055_checkin_sem_carimbo_falso.sql, achei ${files.length}`);
  return { file: files[0], sql: mask(readFileSync(join(DIR, files[0]), 'utf8')) };
}

test('#2055: a migration limpa só carimbo de linha não-presente e só então derruba o DEFAULT', () => {
  const { file, sql } = migration2055();
  const up = sql.match(/UPDATE public\.attendance a\s+SET checked_in_at = NULL\s+WHERE ([\s\S]*?);/);
  assert.ok(up, `${file}: o backfill zera checked_in_at`);
  const where = up[1];
  assert.match(where, /^a\.present = false\s+AND a\.checked_in_at IS NOT NULL\s+AND/,
    `${file}: o backfill só toca linha NÃO presente e com carimbo (presença não tem discriminador confiável; NOT NULL deixa idempotente)`);
  assert.match(where, /abs\(extract\(epoch FROM \(a\.checked_in_at - a\.created_at\)\)\) < 2/,
    `${file}: só carimbo que nasceu com a linha (o DEFAULT), não check-in posterior`);
  assert.match(where, /AND NOT EXISTS \(\s*SELECT 1 FROM public\.gamification_points gp[\s\S]*gp\.category = 'attendance'/,
    `${file}: linha que já rendeu crédito de presença fica de fora`);
  const drop = sql.search(/ALTER TABLE public\.attendance ALTER COLUMN checked_in_at DROP DEFAULT;/);
  assert.ok(drop > -1, `${file}: DROP DEFAULT presente`);
  assert.ok(up.index < drop, `${file}: o backfill vem ANTES do DROP DEFAULT`);
});

test('#2055: o último evento sobre o DEFAULT de attendance.checked_in_at, na história, é DROP', () => {
  const T = String.raw`ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:public\.)?attendance\b[^;]*?`;
  const PADROES = [
    ['set', new RegExp(`${T}\\bALTER\\s+COLUMN\\s+checked_in_at\\s+SET\\s+DEFAULT\\b`, 'gi')],
    ['set', new RegExp(`${T}\\bADD\\s+COLUMN\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?checked_in_at\\b[^,;]*\\bDEFAULT\\b`, 'gi')],
    ['set', /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?attendance\s*\([^;]*?\bchecked_in_at\b[^,;]*\bDEFAULT\b/gi],
    ['drop', new RegExp(`${T}\\bALTER\\s+COLUMN\\s+checked_in_at\\s+DROP\\s+DEFAULT\\b`, 'gi')],
  ];
  const eventos = [];
  for (const f of readdirSync(DIR).filter((x) => x.endsWith('.sql')).sort()) {
    const sql = mask(readFileSync(join(DIR, f), 'utf8'));
    if (!/checked_in_at/.test(sql)) continue;
    for (const [tipo, re] of PADROES) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(sql)) !== null) eventos.push({ f, at: m.index, tipo });
    }
  }
  eventos.sort((a, b) => (a.f === b.f ? a.at - b.at : a.f < b.f ? -1 : 1));
  // Controle positivo: o scanner precisa enxergar a origem do DEFAULT (ADD COLUMN ... DEFAULT now()).
  assert.ok(eventos.some((e) => e.tipo === 'set'), 'o scanner não viu a criação do DEFAULT: está cego');
  const ultimo = eventos.at(-1);
  assert.equal(ultimo.tipo, 'drop',
    `o último evento sobre o DEFAULT de checked_in_at é "${ultimo.tipo}" em ${ultimo.f}: a coluna voltou a inventar carimbo`);
});
