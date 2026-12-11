/**
 * TanStack Table 9 (Refs #611): every table API exists only when its feature is registered.
 * The attendance grid calls row.getVisibleCells(), header.getSize() and the sorting APIs; with a
 * feature missing, the method is undefined and the grid throws on its first render. Measured
 * before the migration commit with a server-side render: dropping columnVisibilityFeature gave
 * "getVisibleCells is not a function", dropping columnSizingFeature broke getSize. The TS check
 * does not catch it, because the grid reads rows with loose types.
 *
 * The assertion binds each API the file USES to the feature registered INSIDE gridFeatures,
 * with comments masked so the explanatory comment cannot satisfy it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SRC = readFileSync(resolve(process.cwd(), 'src/components/attendance/AttendanceGridTab.tsx'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const FEATURES = SRC.match(/const gridFeatures = tableFeatures\(\{([\s\S]*?)\}\);/);

const API_TO_FEATURE = [
  [/\.getVisibleCells\(/, 'columnVisibilityFeature'],
  [/\.getSize\(/, 'columnSizingFeature'],
  [/\.getCanSort\(|\.getIsSorted\(|\.getToggleSortingHandler\(/, 'rowSortingFeature'],
];

test('attendance grid: tableFeatures block exists and the table uses it', () => {
  assert.ok(FEATURES, 'const gridFeatures = tableFeatures({...}) must exist');
  assert.match(SRC, /useTable\(\{\s*features:\s*gridFeatures,/, 'useTable must receive gridFeatures');
});

test('attendance grid: every table API used has its feature registered', () => {
  for (const [api, feature] of API_TO_FEATURE) {
    if (!api.test(SRC)) continue;
    assert.match(FEATURES[1], new RegExp(`^\\s*${feature},`, 'm'),
      `${api} is used, so ${feature} must be registered in gridFeatures`);
  }
});

test('attendance grid: sorting registers its row model', () => {
  assert.match(FEATURES[1], /^\s*sortedRowModel:\s*createSortedRowModel\(\),/m);
});
