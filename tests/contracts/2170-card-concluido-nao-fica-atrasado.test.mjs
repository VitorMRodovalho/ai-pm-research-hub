/**
 * #2170 — card concluido exibia a data em vermelho como se estivesse atrasado.
 *
 * O indicador comparava o prazo com HOJE sem olhar o estado do card. A correcao e o helper
 * isOpenItemOverdue (src/lib/date-only.ts): item encerrado nunca esta atrasado, item sem prazo
 * nunca esta atrasado, e item ABERTO com prazo vencido continua acusando (o sinal verdadeiro
 * nao pode afrouxar).
 *
 * As assercoes de consumidor amarram o ESTADO ao calculo dentro da mesma expressao: um
 * `includes('done')` solto ficaria verde com o estado removido do calculo (guards.md).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { isOpenItemOverdue } = await import(resolve(ROOT, 'src/lib/date-only.ts'));

function code(rel) {
  return readFileSync(resolve(ROOT, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

const DEPOIS_DO_PRAZO = new Date(2026, 6, 28, 10, 0, 0);

test('2170: item encerrado com prazo vencido NAO esta atrasado', () => {
  assert.equal(isOpenItemOverdue('2026-07-27', true, DEPOIS_DO_PRAZO), false);
});

test('2170: item sem prazo NAO esta atrasado, aberto ou encerrado', () => {
  assert.equal(isOpenItemOverdue(null, false, DEPOIS_DO_PRAZO), false);
  assert.equal(isOpenItemOverdue(undefined, true, DEPOIS_DO_PRAZO), false);
});

test('2170: controle positivo — item ABERTO com prazo vencido continua atrasado', () => {
  assert.equal(isOpenItemOverdue('2026-07-27', false, DEPOIS_DO_PRAZO), true);
});

test('2170: item aberto no proprio dia do prazo nao esta atrasado (regra #1501 preservada)', () => {
  assert.equal(isOpenItemOverdue('2026-07-28', false, DEPOIS_DO_PRAZO), false);
});

test('2170: BoardKanban passa o estado done ao calculo de atraso', () => {
  const c = code('src/components/board/BoardKanban.tsx');
  assert.match(c, /const isOverdue = isOpenItemOverdue\(item\.due_date,\s*item\.status === 'done'\)/);
});

test('2170: TribeKanbanIsland passa a raia encerrada ao calculo de atraso', () => {
  const c = code('src/components/boards/TribeKanbanIsland.tsx');
  assert.match(c,
    /const dueOverdue = isOpenItemOverdue\(item\.due_date,\s*\['done',\s*'published'\]\.includes\(resolveItemLane\(item\)\)\)/);
});
