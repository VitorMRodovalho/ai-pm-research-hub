// #3432 — marca de campanha nos links do portal (send-campaign).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { campaignLabel, markCampaignLinks } from '../../supabase/functions/_shared/campaign-links.ts';

const link = (href) => `<p><a class="b" href="${href}" style="x">Ver</a></p>`;
const hrefOf = (html) => html.match(/href="([^"]*)"/)[1];
const mark = (href) => hrefOf(markCampaignLinks(link(href), 'natal_2026'));
const UTM = 'utm_source=email&amp;utm_medium=email&amp;utm_campaign=natal_2026';

test('link do portal ganha a marca antes da âncora', () => {
  assert.equal(mark('https://nucleoia.org/#vagas'), `https://nucleoia.org/?${UTM}#vagas`);
  assert.equal(mark('https://nucleoia.org'), `https://nucleoia.org?${UTM}`);
  assert.equal(mark('https://nucleoia.pmigo.org.br/webinars'), `https://nucleoia.pmigo.org.br/webinars?${UTM}`);
});

test('parâmetro que já existe é preservado', () => {
  assert.equal(mark('https://nucleoia.org/attendance?eventId=9&amp;action=register'),
    `https://nucleoia.org/attendance?eventId=9&amp;action=register&amp;${UTM}`);
});

test('link de fora, com segredo, de ação ou já marcado não muda', () => {
  for (const href of [
    'https://youtu.be/abc', 'https://nucleoia.org.exemplo.com/', 'mailto:dpo@pmigo.org.br', '{unsubscribe_url}',
    'https://nucleoia.pmigo.org.br/unsubscribe?token=T&amp;lang=pt-BR', 'https://nucleoia.org/unsubscribe',
    'https://nucleoia.org/x?token=T', 'https://nucleoia.org/x?a=1&amp;code=T',
    'https://nucleoia.org/pmi-onboarding/T', 'https://nucleoia.org/?utm_campaign=outra',
  ]) assert.equal(mark(href), href);
});

test('só o href muda: texto, estilo e corpo ficam idênticos', () => {
  const html = 'https://nucleoia.org ' + link('https://nucleoia.org/#vagas') + '<img src="https://nucleoia.org/a.png">';
  assert.equal(markCampaignLinks(html, 'natal_2026').replace(`?${UTM}`, ''), html);
});

test('só comunicação em massa vira campanha; acesso, seleção e avisos ficam de fora', () => {
  assert.equal(campaignLabel({ category: 'announcement', source: 'natal_2026', templateSlug: 'natal-2026-externo' }), 'natal_2026');
  assert.equal(campaignLabel({ category: 'newsletter', source: 'manual', templateSlug: 'News Dez/2026' }), 'news-dez-2026');
  assert.equal(campaignLabel({ category: 'announcement', source: undefined, templateSlug: 'geral-aberta' }), 'geral-aberta');
  for (const category of ['onboarding', 'operational', null]) {
    assert.equal(campaignLabel({ category, source: 'x', templateSlug: 'y' }), null);
  }
  assert.equal(markCampaignLinks(link('https://nucleoia.org/'), null), link('https://nucleoia.org/'));
});

test('send-campaign marca depois das substituições e antes de montar o envio', () => {
  const ef = readFileSync('supabase/functions/send-campaign/index.ts', 'utf8');
  const loop = ef.indexOf("['{unsubscribe_url}', unsubUrl]");
  const call = ef.indexOf('      html = markCampaignLinks(html, utmLabel)\n');
  const payload = ef.indexOf('const payload = {');
  assert.ok(loop > 0 && loop < call && call < payload, `ordem: ${loop} ${call} ${payload}`);
});
