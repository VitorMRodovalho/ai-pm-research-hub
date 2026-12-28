// tests/contracts/1877-video-na-escolha-da-tribo.test.mjs
// Hermetic (reads files only).
/**
 * #1877: a escolha da tribo mostra o vídeo de apresentação da liderança, com a mesma regra de consentimento da
 * home. A fonte é get_public_line_leaders (consentimento e formato do link decididos no banco, guardados em
 * pertencimento-consentimento-clausula-11); ler tribes.video_url aqui publicaria o vídeo de quem não autorizou.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const BLOCK = maskJsComments(readFileSync(resolve(process.cwd(), 'src/components/tribe/TribeRequestBlock.tsx'), 'utf8'));
const between = (from, to) => {
  const a = BLOCK.indexOf(from);
  assert.ok(a > 0, `trecho sumiu: ${from}`);
  const b = BLOCK.indexOf(to, a);
  assert.ok(b > a, `fim do trecho sumiu: ${to}`);
  return BLOCK.slice(a, b);
};

test('o vídeo vem do leitor com consentimento, e leitura que falhou não mostra link', () => {
  const fn = between('const loadVideos = useCallback(', 'const load = useCallback(');
  assert.match(fn, /sb\.rpc\('get_public_line_leaders'\)\.then\(\(r: any\) => r, \(\) => null\);\s+if \(res\?\.error \|\| !Array\.isArray\(res\?\.data\)\) return;\s+setVideos\(new Map\(/);
  assert.match(fn, /\.filter\(\(l\) => typeof l\?\.video_url === 'string' && l\.video_url !== ''\)\s+\.map\(\(l\) => \[l\.tribe_id, l\.video_url\]\)/);
  assert.equal((BLOCK.match(/setVideos\(/g) ?? []).length, 1, 'outra fonte grava os vídeos');
  assert.doesNotMatch(BLOCK, /from\('tribes'\)/, 'tribes.video_url não passa pelo consentimento');
});

test('a leitura só acontece quando a escolha vai aparecer', () => {
  const gate = between('if (next.eligible && !next.pending && Array.isArray(next.tribes) && next.tribes.length > 0) {', '}, [getSb,');
  assert.match(gate, /\bloadVideos\(sb\);/);
  assert.equal((BLOCK.match(/\bloadVideos\(/g) ?? []).length, 1);
});

test('o link é o vídeo da mesma tribo, só existe com vídeo, e fica fora do label', () => {
  const map = between('ctx.tribes.map((tr) =>', '</fieldset>');
  assert.match(map, /const video = videos\.get\(tr\.tribe_id\);/);
  const link = map.search(/\{video && \(\s+<a\s+href=\{video\}\s+target="_blank"\s+rel="noopener noreferrer"\s+aria-label=\{copy\.watchVideoAria\(tr\.title\)\}/);
  assert.ok(link > 0, 'o link do vídeo precisa depender do vídeo daquela tribo e abrir em nova aba');
  assert.ok(link > map.indexOf('</label>'), 'dentro do label, abrir o vídeo marcaria a tribo');
});

test('o texto existe nos três idiomas', () => {
  for (const c of ['Vídeo da liderança', 'Video by the tribe lead', 'Video del liderazgo']) {
    assert.ok(BLOCK.includes(`watchVideo: '${c}'`), c);
  }
});
