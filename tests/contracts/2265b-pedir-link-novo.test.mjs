/**
 * #2265, segunda parte: a pessoa pede o link novo do portal na tela de link vencido.
 * Cada asserção amarra a condição ao resultado: (A) destinatário só da candidatura; (B) resposta neutra; (C) teto por
 * IP e por candidatura antes de emitir; (D) o e-mail promete a validade que o banco dá; (E) a tela; (L) vivo.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const corpo = () => maskLineComments(latestFunctionCapture(ROOT, 'request_new_portal_link').block).replace(/\s+/g, ' ');
const NEUTRO = "jsonb_build_object('success', true, 'state', 'received')";

test('#2265b A: só o token entra, e o e-mail vai para o endereço da candidatura', () => {
  const c = corpo();
  assert.match(c, /FUNCTION public\.request_new_portal_link\(p_token text\) RETURNS jsonb/);
  assert.match(c, /PERFORM public\.campaign_send_one_off\( 'pmi_portal_new_link', v_app\.email,/);
  assert.match(c, /WHERE t\.token = p_token AND t\.source_type = 'pmi_application' AND t\.scopes && ARRAY\['profile_completion', 'consent_giving'\]::text\[\] AND sa\.status NOT IN \('withdrawn', 'rejected', 'cancelled', 'converted'\) AND sa\.anonymized_at IS NULL AND nullif\(btrim\(sa\.email\), ''\) IS NOT NULL; IF NOT FOUND THEN RETURN v_recebido; END IF;/,
    'o recorte da candidatura ou a saída neutra mudou');
});

test('#2265b B: fora do teto por IP, toda saída é a mesma resposta neutra', () => {
  const c = corpo();
  assert.ok(c.includes(`v_recebido constant jsonb := ${NEUTRO};`), 'a resposta neutra mudou');
  const saidas = [...c.matchAll(/RETURN ([^;]+);/g)].map((m) => m[1]);
  assert.deepEqual(saidas, ["jsonb_build_object('success', false, 'state', 'rate_limited')", 'v_recebido', 'v_recebido', 'v_recebido']);
});

test('#2265b C: teto por IP primeiro; por candidatura, com trava, antes de emitir', () => {
  const c = corpo();
  assert.match(c, /BEGIN IF NOT public\.rl_check_and_bump\('request_new_portal_link', 5, 3600\) THEN RETURN jsonb_build_object\('success', false, 'state', 'rate_limited'\); END IF;/);
  const trava = c.indexOf("PERFORM pg_advisory_xact_lock(hashtextextended('request_new_portal_link:' || v_app.id::text, 0));");
  const teto = c.search(/IF EXISTS \(SELECT 1 FROM public\.admin_audit_log l WHERE l\.target_type = 'selection_application' AND l\.target_id = v_app\.id AND l\.action = 'portal\.new_link_requested' AND l\.created_at > now\(\) - interval '24 hours'\) OR \(SELECT count\(\*\) FROM public\.admin_audit_log l WHERE l\.target_type = 'selection_application' AND l\.target_id = v_app\.id AND l\.action = 'portal\.new_link_requested' AND l\.created_at > now\(\) - interval '30 days'\) >= 3 THEN RETURN v_recebido; END IF;/);
  const emite = c.indexOf('INSERT INTO public.onboarding_tokens');
  assert.ok(trava > 0 && teto > trava && emite > teto, 'trava, teto e emissão fora de ordem ou alterados');
  assert.match(c, /INSERT INTO public\.admin_audit_log \([^)]*\) VALUES \(NULL, 'portal\.new_link_requested', 'selection_application', v_app\.id,/,
    'sem a linha de auditoria o teto por candidatura nunca conta');
});

test('#2265b D: os e-mails dizem a validade que o banco dá, com o consentimento e os passos, nas 3 línguas', () => {
  const prazo = maskLineComments(latestFunctionCapture(ROOT, '_prazo_do_resultado_do_piloto').block).match(/interval '(\d+) days'/)[1];
  const c = corpo();
  assert.match(c, /now\(\), now\(\) \+ public\._prazo_do_resultado_do_piloto\(\), v_app\.organization_id\)/);
  const dir = `${ROOT}/supabase/migrations`;
  const sql = readFileSync(`${dir}/${readdirSync(dir).find((f) => f.includes('2265_pedir_link_novo_do_portal'))}`, 'utf8');
  const bloco = (ini, fim) => { const i = sql.indexOf(ini); assert.ok(i >= 0, ini); return sql.slice(i, sql.indexOf(fim, i)); };
  const novo = bloco("'pmi_portal_new_link',\n", 't.target_audience');
  const geral = bloco('UPDATE public.campaign_templates', "WHERE slug = 'pmi_welcome_with_token';");
  const membro = sql.slice(sql.indexOf("WHERE slug = 'pmi_welcome_with_token';"), sql.indexOf("WHERE slug = 'pmi_application_member_received';"));
  for (const [nome, b] of Object.entries({ novo, geral, membro })) {
    for (const re of [`${prazo} dias ou até sua candidatura ser encerrada`, `${prazo} days or until your application is closed`, `${prazo} días o hasta que su candidatura se cierre`])
      assert.equal(b.split(re).length - 1, 2, `${nome}: validade ausente no HTML ou no texto (${re})`);
    assert.doesNotMatch(b, /—|expires_in_days/, `${nome}: travessão ou a validade antiga`);
  }
  for (const [nome, b] of Object.entries({ geral, membro }))
    for (const re of ['É opcional. Com ou sem ele', 'It is optional. With or without it', 'Es opcional. Con o sin él', 'Próximos passos:', 'Next steps:', 'Próximos pasos:'])
      assert.equal(b.split(re).length - 1, 2, `${nome}: falta "${re}"`);
  assert.doesNotMatch(membro.slice(membro.indexOf('UPDATE')), /complete seu cadastro|complete your registration|complete su registro/, 'pede cadastro a quem já é membro');
});

test('#2265b E: a tela de link vencido pede pela RPC, e só "received" vira recebido', () => {
  const src = maskJsComments(readFileSync(`${ROOT}/src/pages/pmi-onboarding/[token].astro`, 'utf8')).replace(/\s+/g, ' ');
  assert.match(src, /<div id="new-link" data-token=\{token\}/);
  assert.match(src, /\/rest\/v1\/rpc\/request_new_portal_link`, \{ method: 'POST'/);
  assert.match(src, /recebido = r\.ok && \(await r\.json\(\)\)\?\.state === 'received';/);
  assert.match(src, /msg\.textContent = \(recebido \? done : failed\) \?\? ''; if \(recebido\) box\.hidden = true; else btn\.disabled = false;/);
  // As páginas en e es renderizam a da raiz: cópia própria ficava sem o botão.
  for (const l of ['en', 'es']) {
    const pg = maskJsComments(readFileSync(`${ROOT}/src/pages/${l}/pmi-onboarding/[token].astro`, 'utf8'));
    assert.match(pg, /import Portal from '\.\.\/\.\.\/pmi-onboarding\/\[token\]\.astro';[\s\S]*---\s*<Portal \/>\s*$/, `${l}: a página voltou a ser cópia`);
  }
  for (const d of ['pt-BR', 'en-US', 'es-LATAM']) {
    const i18n = readFileSync(`${ROOT}/src/i18n/${d}.ts`, 'utf8');
    for (const k of ['expiredTitle', 'expiredBody', 'newLink', 'newLinkDone', 'newLinkFailed'])
      assert.match(i18n, new RegExp(`^  'pmi\\.onboarding\\.error\\.${k}': '[^—']+',$`, 'm'), `${d}: ${k}`);
  }
});

const URL_BASE = process.env.PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
const ANON = process.env.SUPABASE_ANON_KEY || process.env.PUBLIC_SUPABASE_ANON_KEY;
test('#2265b L: anon pede com link desconhecido e recebe a resposta neutra', { skip: URL_BASE && ANON ? false : 'sem credencial' }, async () => {
  const r = await fetch(`${URL_BASE}/rest/v1/rpc/request_new_portal_link`, {
    method: 'POST', headers: { apikey: ANON, Authorization: `Bearer ${ANON}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_token: 'nao_existe_2265_zzzzzzzzzzzzzzzz' }),
  });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  // O CI repete esta chamada do mesmo IP: o teto por IP também é resposta válida, e as duas não dizem nada do link.
  assert.ok(['received', 'rate_limited'].includes(j.state), JSON.stringify(j));
});
