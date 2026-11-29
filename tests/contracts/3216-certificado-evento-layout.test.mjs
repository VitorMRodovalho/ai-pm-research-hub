/**
 * #3216: event certificates (event_participation, event_staff) print their data on separate lines,
 * after a benchmark against another PMI event's certificate (GP decision, 2026-11-29).
 *
 * Each assertion binds the condition to the result inside the block that decides
 * (.claude/rules/guards.md), over comment-masked text:
 *   A. the ribbon names the certificate KIND for an event cert, and keeps the title for member certs
 *   B. the event body is lines, not a paragraph: lead-in by type, role (staff only), event, date,
 *      thank-you (staff only); member certs keep the paragraph
 *   C. the event date reaches the PDF from the frozen snapshot on BOTH render paths
 *   D. the three languages carry every new string, and the lead-in "Conferido a"
 *   E. the repeated "promovido pelo Núcleo... capítulos do PMI" sentence is gone from event copy
 *   F. the regeneration script carries the counter-signer frozen at issuance, like the route (#3201)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const pdfTs = maskJsComments(readFileSync(resolve(ROOT, 'src/lib/certificates/pdf.ts'), 'utf8'));
const routeTs = maskJsComments(readFileSync(resolve(ROOT, 'src/pages/api/internal/cert-pdf-render/[id].ts'), 'utf8'));
const backfillTs = maskJsComments(readFileSync(resolve(ROOT, 'scripts/backfill-cert-pdfs.ts'), 'utf8'));
const LANGS = ['pt-BR', 'en-US', 'es-LATAM'];
const block = (lang) => {
  const start = pdfTs.indexOf(`'${lang}': {`);
  assert.ok(start > 0, `TEMPLATES block for ${lang}`);
  return pdfTs.slice(start, pdfTs.indexOf('\n  },', start));
};

test('A: the ribbon names the kind for an event cert, the title for a member cert', () => {
  assert.match(pdfTs, /const isEvent = isEventGuestCertType\(type\);\s+const ribbon = isEvent\s+\? \(type === 'event_staff' \? tpl\.ribbonEventStaff : tpl\.ribbonEventParticipation\)\s+: \(certData\.title \|\| tpl\.title\);/);
  assert.match(pdfTs, /<div class="rc-ribbon">★ \$\{ribbon\}<\/div>/);
});

test('B: the event body is separate lines; member certs keep the paragraph', () => {
  assert.match(pdfTs, /\$\{isEvent \? eventHtml : `<p class="rc-text">\$\{bodyText\}<\/p>`\}/);
  const m = pdfTs.match(/const eventHtml = isEvent\s+\?([\s\S]*?)\n\s+: '';/);
  assert.ok(m, 'eventHtml is built only for event certs');
  const h = m[1];
  assert.match(h, /`<div class="rc-evlead">\$\{type === 'event_staff' \? tpl\.leadEventStaff : tpl\.leadEventParticipation\}<\/div>`/);
  assert.match(h, /\+ \(eventRole \? `<div class="rc-evrole">\$\{escHtml\(eventRole\)\}<\/div>` : ''\)/);
  assert.match(h, /\+ `<div class="rc-evname">\$\{escHtml\(certData\.event_title \|\| certData\.title \|\| ''\)\}<\/div>`/);
  assert.match(h, /\+ \(eventDate \? `<div class="rc-evdate">\$\{eventDate\}<\/div>` : ''\)/);
  assert.match(h, /\+ \(type === 'event_staff' \? `<p class="rc-evthanks">\$\{tpl\.thanksEventStaff\}<\/p>` : ''\)/);
  assert.match(pdfTs, /const eventDate = formatEventDate\(certData\.event_date, lang\);/);
  // the old paragraph path for event types is gone, so an event cert cannot print both
  assert.doesNotMatch(pdfTs, /type === 'event_(participation|staff)' \? \(?tpl\.bodyEvent/);
});

test('C: the event date comes from the frozen snapshot on both render paths', () => {
  assert.match(pdfTs, /event_date\?: string;/);
  for (const [name, src] of [['route', routeTs], ['backfill', backfillTs]]) {
    assert.match(src, /event_title: eventTitle,\s+event_date: snap\.event_date \|\| undefined,/, name);
  }
});

test('D: the three languages carry every new string and the "conferred to" lead-in', () => {
  const want = { 'pt-BR': 'Conferido a', 'en-US': 'Presented to', 'es-LATAM': 'Otorgado a' };
  for (const lang of LANGS) {
    const b = block(lang);
    for (const k of ['ribbonEventStaff', 'ribbonEventParticipation', 'leadEventStaff', 'leadEventParticipation', 'thanksEventStaff']) {
      assert.match(b, new RegExp(`\\n    ${k}: '[^'\\n]+',`), `${lang} ${k}`);
    }
    assert.match(b, new RegExp(`event_participation: '${want[lang]}',\\s+event_staff: '${want[lang]}',`), lang);
  }
  // the date is printed in the certificate's language, not only in Portuguese
  const f = pdfTs.match(/function formatEventDate\(date: string \| undefined, lang: string\): string \{([\s\S]*?)\n\}/);
  assert.ok(f, 'formatEventDate');
  assert.match(f[1], /if \(lang === 'en-US'\) \{[\s\S]*?return `\$\{en\[p\.m - 1\]\} \$\{day\}, \$\{p\.y\}`;/);
  assert.match(f[1], /const months = lang === 'es-LATAM'\s+\? \['enero'/);
});

test('E: event copy no longer repeats the hosting sentence', () => {
  assert.doesNotMatch(pdfTs, /bodyEvent(Staff|Participation):/);
  const eventCopy = (pdfTs.match(/(?:ribbon|lead|thanks)Event\w+: '[^'\n]*'/g) || []).join('\n');
  assert.ok(eventCopy.length > 0, 'event copy found');
  assert.doesNotMatch(eventCopy, /capítulos|chapters|PDU/i);
});

test('F: the regeneration script prints the counter-signer frozen at issuance, like the route', () => {
  for (const [name, src] of [['route', routeTs], ['backfill', backfillTs]]) {
    assert.match(src, /counter_signed_by_name: guest\.counter_signed_by \? \(snap\.counter_signed_by_name \|\| undefined\) : undefined,/, name);
    assert.match(src, /counter_signed_by_role: guest\.counter_signed_by \? \(snap\.counter_signed_by_role \|\| undefined\) : undefined,/, name);
  }
});
