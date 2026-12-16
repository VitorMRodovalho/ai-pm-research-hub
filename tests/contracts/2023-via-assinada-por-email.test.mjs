/**
 * #2023 + #1952: a via assinada do Termo de Voluntariado vai por e-mail ao voluntario, com o PDF em anexo.
 *
 * Cada regra amarrada ao resultado que ela decide:
 * (A) o enfileiramento recusa ANTES de chamar o envio: termo sem contra-assinatura (#2022, o parecer exige as duas
 *     assinaturas), PDF ainda nao gerado, termo ja entregue por e-mail ao voluntario, envio enfileirado nas
 *     ultimas 24 h; e o ensaio retorna antes do envio;
 * (B) o gatilho so age com a chave ligada e para termo contra-assinado a partir do `since` (backfill B depois C,
 *     decisao de 28/08), e uma falha no enfileiramento nao derruba a gravacao do PDF;
 * (C) o gatilho dispara na transicao do PDF de nulo para pronto, em termo contra-assinado; a chave nasce desligada;
 * (D) a RPC da gestao exige manage_member antes de enfileirar, e anon nao a executa;
 * (E) a EF nao manda o e-mail sem o anexo, e registra a entrega so depois do aceite do provedor e fora do sandbox;
 * (F) o anexo e lido do certificado, e o destinatario tem de ser o titular, conferido ANTES de baixar o PDF.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { latestFunctionCapture, maskLineComments, maskJsComments } from '../helpers/guard-pin-staleness.mjs';

const ROOT = process.cwd();
const MIG = `${ROOT}/supabase/migrations/20261215193852_2023_via_assinada_por_email.sql`;
const corpo = (fn) => maskLineComments(latestFunctionCapture(ROOT, fn).block).replace(/\s+/g, ' ');

test('#2023 A: o enfileiramento recusa antes de chamar o envio', () => {
  const b = corpo('_term_delivery_enqueue');
  const envio = b.search(/v_send := public\.campaign_send_one_off\(/);
  assert.ok(envio > 0, 'a chamada ao envio avulso sumiu');
  const antes = (re, msg) => {
    const i = b.search(re);
    assert.ok(i >= 0, msg);
    assert.ok(i < envio, `${msg} (tem de vir antes do envio)`);
  };
  antes(/IF v_cert\.counter_signed_at IS NULL THEN RETURN jsonb_build_object\('success', false, 'reason', 'sem_contra_assinatura'\)/,
    'a recusa de termo sem contra-assinatura sumiu');
  antes(/IF v_cert\.pdf_url IS NULL THEN RETURN jsonb_build_object\('success', false, 'reason', 'pdf_ainda_nao_gerado'\)/,
    'a recusa sem PDF sumiu');
  antes(/WHERE a\.action = 'certificate\.delivered' AND a\.target_id = p_certificate_id AND a\.changes->>'channel' = 'email' AND a\.changes->>'recipient_kind' = 'volunteer'; IF v_delivered_at IS NOT NULL THEN RETURN jsonb_build_object\('success', false, 'reason', 'ja_entregue'/,
    'a recusa de termo ja entregue sumiu');
  antes(/AND s\.created_at > now\(\) - interval '24 hours'; IF v_recent_send IS NOT NULL THEN RETURN jsonb_build_object\('success', false, 'reason', 'envio_recente'/,
    'a recusa de envio recente sumiu');
  antes(/IF p_dry_run THEN RETURN jsonb_build_object\('success', true, 'dry_run', true/, 'o ensaio sumiu');
  // #2023 C: o modelo vem da data de contra-assinatura (guard 2023c-via-dos-termos-antigos).
  assert.match(b, /p_template_slug := v_template,/);
  assert.match(b, /'source', 'term_delivery'/, 'sem a origem term_delivery a EF nao anexa o PDF');
});

test('#2023 B: o gatilho so age com a chave ligada e a partir do since, e falha nao derruba o PDF', () => {
  const b = corpo('_trg_term_delivery_on_pdf');
  const chamada = b.search(/PERFORM public\._term_delivery_enqueue\(NEW\.id, false\);/);
  assert.ok(chamada > 0, 'o gatilho nao enfileira mais');
  const desligada = b.search(/IF COALESCE\(\(v_cfg->>'enabled'\)::boolean, false\) IS NOT TRUE THEN RETURN NULL; END IF;/);
  const corte = b.search(/IF v_since IS NULL OR NEW\.counter_signed_at < v_since THEN RETURN NULL; END IF;/);
  assert.ok(desligada >= 0 && desligada < chamada, 'a chave desligada deixou de impedir o envio');
  assert.ok(corte >= 0 && corte < chamada, 'o corte do since deixou de separar o backfill');
  assert.match(b, /BEGIN PERFORM public\._term_delivery_enqueue\(NEW\.id, false\); EXCEPTION WHEN OTHERS THEN RAISE WARNING/,
    'uma falha no enfileiramento derrubaria a gravacao do PDF');
});

test('#2023 C: o gatilho dispara quando o PDF do termo contra-assinado fica pronto; a chave nasce desligada', () => {
  const mig = readFileSync(MIG, 'utf8').replace(/\s+/g, ' ');
  const trg = mig.match(/CREATE OR REPLACE TRIGGER trg_term_delivery_on_pdf AFTER UPDATE OF pdf_url ON public\.certificates FOR EACH ROW WHEN \(([^)]*)\) EXECUTE FUNCTION public\._trg_term_delivery_on_pdf\(\);/);
  assert.ok(trg, 'o gatilho sumiu ou mudou de forma');
  assert.match(trg[1], /OLD\.pdf_url IS NULL AND NEW\.pdf_url IS NOT NULL/, 'o gatilho deixou de olhar a transicao do PDF');
  assert.match(trg[1], /NEW\.counter_signed_at IS NOT NULL/, 'o gatilho alcancaria termo sem contra-assinatura');
  assert.match(trg[1], /NEW\.type = 'volunteer_agreement'/);
  assert.match(mig, /VALUES \('term_delivery_email', '\{"enabled": false, "since": null\}'::jsonb\)/, 'a chave tem de nascer desligada');
});

test('#2023 D: a RPC da gestao exige manage_member antes de enfileirar, e anon nao executa', () => {
  const b = corpo('send_term_copy');
  const portao = b.search(/IF v_caller IS NULL OR NOT public\.can_by_member\(v_caller, 'manage_member'\) THEN RETURN jsonb_build_object\('success', false, 'reason', 'not_authorized'\)/);
  const chamada = b.search(/v_res := public\._term_delivery_enqueue\(p_certificate_id, p_dry_run\);/);
  assert.ok(portao >= 0, 'o portao manage_member sumiu');
  assert.ok(chamada > portao, 'o enfileiramento tem de vir depois do portao');
  const mig = readFileSync(MIG, 'utf8');
  assert.match(mig, /REVOKE ALL ON FUNCTION public\.send_term_copy\(uuid, boolean\) FROM PUBLIC, anon;/);
  assert.match(mig, /REVOKE ALL ON FUNCTION public\._term_delivery_enqueue\(uuid, boolean\) FROM PUBLIC, anon, authenticated;/,
    'o nucleo interno nao pode ser chamado direto por quem esta logado');
});

test('#2023 E: a EF nao envia sem o anexo e registra a entrega so apos o aceite, fora do sandbox', () => {
  const src = maskJsComments(readFileSync(`${ROOT}/supabase/functions/send-campaign/index.ts`, 'utf8')).replace(/\s+/g, ' ');
  assert.match(src, /const isTermDelivery = send\.audience_filter\?\.source === 'term_delivery'/);
  assert.match(src, /if \(isTermDelivery\) \{ const term = await loadTermAttachment\(sb, String\(\(send\.audience_filter\?\.variables \?\? \{\}\)\.certificate_id \?\? ''\), toEmail\) if \(!term\.ok\) \{ errors\.push\(`\$\{toEmail\}: term \$\{term\.reason\}`\) continue \} attachments = \[term\.attachment\]/,
    'sem anexo o e-mail que diz "segue em anexo" sairia');
  const aceite = src.indexOf('if (res.ok) {');
  const rejeicao = src.indexOf("} else if (res.status === 429) {");
  const log = src.search(/if \(termDelivery && !sandbox\) \{ const \{ error: logErr \} = await sb\.rpc\('log_certificate_delivery'/);
  assert.ok(log > aceite && log < rejeicao, 'o registro de entrega tem de ficar dentro do ramo do aceite');
  assert.match(src, /p_channel: 'email', p_recipient_kind: 'volunteer'/);
});

test('#2023 F: o anexo vem do certificado e o destinatario e conferido antes de baixar o PDF', () => {
  const src = maskJsComments(readFileSync(`${ROOT}/supabase/functions/_shared/term-delivery.ts`, 'utf8')).replace(/\s+/g, ' ');
  const confere = src.search(/if \(!member\?\.email \|\| normalizeEmail\(member\.email\) !== normalizeEmail\(toEmail\)\) \{ return \{ ok: false, reason: 'destinatario_nao_e_o_titular' \} \}/);
  const baixa = src.search(/await sb\.storage\.from\('certificates'\)\.download\(cert\.pdf_url\)/);
  assert.ok(confere >= 0, 'a conferencia do titular sumiu');
  assert.ok(baixa > confere, 'o PDF tem de ser baixado so depois de conferir o titular');
  assert.match(src, /if \(!cert\.counter_signed_at\) return \{ ok: false, reason: 'sem_contra_assinatura' \}/);
});
