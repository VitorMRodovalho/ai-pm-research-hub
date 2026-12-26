#!/usr/bin/env node
// #3438: sonda diária da página inicial publicada. Confere se o HTML chega até o fim, em pt, en e es.
//
// O defeito que originou a sonda respondia 200 e só aparecia depois que alguém abandonava a página no meio. Por isso
// cada rodada abandona um acesso de propósito e mede os seguintes. Sem parâmetro de campanha: não conta visita.
//
// Uso: node scripts/home-integrity-probe.mjs [--base https://nucleoia.org] [--rounds 5] [--out arquivo.json]
// Saída: 0 = todas inteiras; 1 = alguma cortada; 2 = não deu para medir.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const PATHS = ['/', '/en/', '/es/'];
const TIMEOUT_MS = 40_000;
const FOLLOWERS = 3;

/** 'inteira' | 'cortada' | 'indisponivel'. Status diferente de 200 é site fora do ar, não página cortada. */
export function classify(status, html) {
  if (status !== 200) return 'indisponivel';
  return html.includes('<footer') && html.trimEnd().endsWith('</html>') ? 'inteira' : 'cortada';
}

export async function visit(url) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'user-agent': 'nucleo-home-probe' } });
  } catch {
    return 'indisponivel';
  }
  try {
    return classify(res.status, await res.text());
  } catch {
    return res.status === 200 ? 'cortada' : 'indisponivel'; // o corpo parou no meio
  }
}

/** Abre a página e sai depois do primeiro pedaço, como quem fecha a aba. */
export async function abandon(url) {
  const ctrl = new AbortController();
  try {
    const res = await fetch(url, { signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(TIMEOUT_MS)]) });
    await res.body?.getReader().read();
  } catch { /* quem mede é o acesso seguinte */ }
  ctrl.abort();
}

/** Uma página cortada já é alerta. Um acesso indisponível isolado é rede; a partir de um terço, não houve medição. */
export function verdict(pages) {
  const all = Object.values(pages);
  const sum = (k) => all.reduce((n, p) => n + p[k], 0);
  const total = sum('inteira') + sum('cortada') + sum('indisponivel');
  if (sum('cortada') > 0) return 'cortada';
  return total === 0 || sum('indisponivel') * 3 >= total ? 'nao_medido' : 'ok';
}

export async function probe(base, rounds, pauseMs = 1000) {
  const pages = Object.fromEntries(PATHS.map((p) => [p, { inteira: 0, cortada: 0, indisponivel: 0 }]));
  for (let r = 0; r < rounds; r++) {
    for (const path of PATHS) {
      await abandon(base + path);
      for (let i = 0; i < FOLLOWERS; i++) pages[path][await visit(base + path)]++;
    }
    if (r < rounds - 1) await new Promise((ok) => setTimeout(ok, pauseMs));
  }
  return { state: verdict(pages), pages };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
  // o cache da página vale 60 s: a pausa espalha as rodadas por mais de um vencimento
  const result = await probe(arg('--base', 'https://nucleoia.org'), Number(arg('--rounds', '5')), 20_000);
  console.log(JSON.stringify(result, null, 2));
  const out = arg('--out', '');
  if (out) writeFileSync(out, JSON.stringify(result));
  process.exitCode = { ok: 0, cortada: 1 }[result.state] ?? 2;
}
