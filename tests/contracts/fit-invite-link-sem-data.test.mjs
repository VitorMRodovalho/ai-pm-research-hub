/**
 * Convite do fit por vídeo (selection_fit_video_invite): a frase do link não leva data (decisão do GP, 16/12/2026).
 *
 * O e-mail dizia "O link é pessoal e vale até {{due_date}}", a mesma data do prazo do vídeo, e o link do portal vale
 * por mais tempo. O candidato lia que o link vencia junto com o prazo. A data fica só no prazo.
 *
 * Camada viva: em cada idioma do body_html, {{due_date}} aparece UMA vez, e essa vez é a do prazo; a frase do link
 * está lá sem data. Contar as ocorrências amarra a regra ao resultado: a frase antiga, se voltar, faz a conta dar 2.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const skip = SUPABASE_URL && SUPABASE_KEY ? false : 'Skipped: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY required';

const PRAZO = { pt: 'Prazo:</strong> até {{due_date}}', en: '{{due_date}}', es: '{{due_date}}' };
const LINK = {
  pt: 'O link é pessoal. Se ele não abrir',
  en: 'The link is personal. If it does not open',
  es: 'El enlace es personal. Si no abre',
};

test('convite do fit: a data aparece só no prazo, e a frase do link vem sem data', { skip }, async () => {
  const { createClient } = await import('@supabase/supabase-js');
  const sb = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false } });
  const { data, error } = await sb.from('campaign_templates').select('body_html').eq('slug', 'selection_fit_video_invite');
  assert.ok(!error, error?.message);
  assert.equal(data.length, 1, 'selection_fit_video_invite: um template só');
  const html = data[0].body_html;
  for (const lang of ['pt', 'en', 'es']) {
    const body = html[lang];
    assert.ok(typeof body === 'string' && body.length > 0, `${lang}: corpo vazio`);
    const n = body.split('{{due_date}}').length - 1;
    assert.equal(n, 1, `${lang}: {{due_date}} aparece ${n} vezes; deveria ser só no prazo`);
    assert.ok(body.includes(PRAZO[lang]), `${lang}: o prazo do vídeo saiu do e-mail`);
    assert.ok(body.includes(LINK[lang]), `${lang}: a frase do link sem data não está no corpo`);
  }
});
