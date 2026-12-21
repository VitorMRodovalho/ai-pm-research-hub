/**
 * Contract: #3371 — quem avalia assiste ao vídeo dentro da plataforma, sem permissão no Drive.
 *
 *   B  o bilhete: assinado, preso a um arquivo, com validade; adulterado, vencido ou de outro segredo não vale.
 *   R  o Range que vai ao Drive tem teto, inclusive no pedido aberto e no sufixo.
 *   P  a EF só emite o bilhete depois da leitura com portão, feita com a SESSÃO de quem pede; o GET confere o
 *      bilhete antes de falar com o Drive.
 *   T  as três telas usam o player; o dono da vaga chega ao vídeo pela aba Entrevistas, depois da nota.
 *   C  a CSP libera o vídeo nas duas cópias.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { maskJsComments } from '../helpers/guard-pin-staleness.mjs';
import {
  driveRange, MAX_CHUNK_BYTES, playableType, signTicket, TICKET_TTL_SECONDS, verifyTicket,
} from '../../supabase/functions/_shared/video-ticket.ts';

const ler = (p) => readFileSync(resolve(process.cwd(), p), 'utf8');
const EF = maskJsComments(ler('supabase/functions/selection-video-stream/index.ts')).replace(/\s+/g, ' ');
const AGORA = 1_800_000_000;
const BILHETE = { s: '11111111-1111-4111-8111-111111111111', f: 'arquivo_A-1', exp: AGORA + 60 };

test('#3371d B: o bilhete válido volta inteiro, e só ele', async () => {
  const raw = await signTicket(BILHETE, 'segredo');
  assert.deepEqual(await verifyTicket(raw, 'segredo', AGORA), BILHETE, 'controle: o bilhete bom precisa passar');
  assert.equal(await verifyTicket(raw, 'segredo', BILHETE.exp), null, 'vencido no próprio segundo');
  assert.equal(await verifyTicket(raw, 'outro', AGORA), null, 'segredo diferente');
  const [, sig] = raw.split('.');
  const trocado = Buffer.from(JSON.stringify({ ...BILHETE, f: 'arquivo_B-2' })).toString('base64url');
  assert.equal(await verifyTicket(`${trocado}.${sig}`, 'segredo', AGORA), null, 'arquivo trocado com a mesma assinatura');
  for (const ruim of ['', 'a', 'a.b', `${raw}.x`, '.', undefined]) {
    assert.equal(await verifyTicket(ruim, 'segredo', AGORA), null, `aceitou ${ruim}`);
  }
  await assert.rejects(signTicket(BILHETE, ''), /segredo ausente/);
  assert.ok(TICKET_TTL_SECONDS <= 3600, 'o bilhete vale mais de uma hora');
});

test('#3371d R: o Range tem teto e recusa o que não é simples', () => {
  assert.equal(driveRange(null), `bytes=0-${MAX_CHUNK_BYTES - 1}`);
  assert.equal(driveRange('bytes=0-'), `bytes=0-${MAX_CHUNK_BYTES - 1}`);
  assert.equal(driveRange('bytes=100-199'), 'bytes=100-199');
  assert.equal(driveRange('bytes=100-999999999'), `bytes=100-${100 + MAX_CHUNK_BYTES - 1}`);
  assert.equal(driveRange('bytes=-500'), 'bytes=-500');
  assert.equal(driveRange('bytes=-999999999'), `bytes=-${MAX_CHUNK_BYTES}`);
  for (const ruim of ['bytes=5-1', 'bytes=0-1,5-9', 'items=0-1', 'bytes=-0', 'bytes=-']) assert.equal(driveRange(ruim), null, ruim);
  assert.equal(playableType('video/quicktime'), 'video/mp4');
  assert.equal(playableType('video/webm; codecs=vp9'), 'video/webm');
  assert.equal(playableType('text/html'), 'video/mp4', 'nunca devolve HTML do Drive como página');
});

test('#3371d P: o bilhete só sai depois do portão, com a sessão de quem pede', () => {
  const abrir = EF.slice(EF.indexOf('async function abrir('), EF.indexOf('async function tocar('));
  const marcos = [
    'if (!auth.startsWith("Bearer ")) return json({ error: "unauthenticated" }, 401);',
    'createClient<any, "public", any>(SUPABASE_URL, SUPABASE_ANON_KEY, { global: { headers: { Authorization: auth } }',
    'await userClient.rpc("get_application_video_screenings", { p_application_id: applicationId });',
    'if (error) return json({ error: "forbidden" }, 403); if (data?.error) return json({ error: data.error }, 403);',
    '.find((v: any) => v.id === screeningId); if (!video?.drive_file_id) return json({ error: "video_not_found" }, 404);',
    'signTicket(',
  ];
  let antes = -1;
  for (const m of marcos) {
    const i = abrir.indexOf(m, antes + 1);
    assert.ok(i > antes, `fora de ordem ou ausente: ${m.slice(0, 80)}`);
    antes = i;
  }
  assert.equal(EF.split('signTicket(').length - 1, 1, 'o bilhete é emitido em outro lugar');
});

test('#3371d P: o GET confere o bilhete antes do Drive e usa só o arquivo do bilhete', () => {
  const tocar = EF.slice(EF.indexOf('async function tocar('), EF.indexOf('Deno.serve('));
  const confere = tocar.indexOf('if (!ticket) return json({ error: "invalid_or_expired_ticket" }, 401);');
  const drive = tocar.indexOf('https://www.googleapis.com/drive/v3/files/${encodeURIComponent(ticket.f)}?alt=media');
  assert.ok(confere > 0 && drive > confere, 'o Drive é chamado antes de conferir o bilhete');
  assert.match(tocar, /"Cache-Control": "private, no-store"/);
});

test('#3371d T: as três telas tocam o vídeo pelo player, com a chave nos 3 idiomas', () => {
  const vagas = maskJsComments(ler('src/pages/minhas-vagas.astro')).replace(/\s+/g, ' ');
  assert.match(vagas, /\$\{blocoVideos\(a\)\} \$\{blocoNotas\(a\)\}/, 'a aba Entrevistas perdeu o bloco de vídeo');
  assert.match(vagas, /if \(error \|\| data\?\.error\) \{ aviso\(P\('videosFailed'\)\); return; \}/);
  for (const p of ['src/pages/minhas-vagas.astro', 'src/pages/minhas-avaliacoes.astro', 'src/pages/admin/selection.astro']) {
    const s = ler(p);
    assert.match(s, /videoPlayButton\(v\.id, /, `${p}: sem botão`);
    assert.match(s, /installVideoPlayers\(\(\) => sb, /, `${p}: o botão não tem quem o escute`);
  }
  for (const l of ['pt-BR', 'en-US', 'es-LATAM']) {
    const d = ler(`src/i18n/${l}.ts`);
    for (const k of ['selectionVideo.watch', 'selectionVideo.loading', 'selectionVideo.failed', 'selectionVideo.unsupported',
      'myOpenings.panel.videosTitle', 'myOpenings.panel.videosLoad', 'myOpenings.panel.videosNone', 'myOpenings.panel.videosFailed']) {
      assert.ok(d.includes(`'${k}': '`), `${l}: falta ${k}`);
    }
  }
});

test('#3371d C: a CSP libera o vídeo vindo do Supabase nas duas cópias', () => {
  for (const p of ['src/lib/securityHeaders.ts', 'public/_headers']) {
    const m = ler(p).match(/media-src ('self'[^;]*);/);
    assert.ok(m?.[1].split(/\s+/).some((h) => h === 'https://ldrfrvwhxsmgaabwmaik.supabase.co'), `${p}: media-src sem o Supabase`);
  }
});
