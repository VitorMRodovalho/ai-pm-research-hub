// #3342: envio de vídeo do portal iniciado e não concluído passa a deixar rastro e alerta.
//
// Medido em 15/12/2026: o envio falhou por duas causas (#3337, #3339) e a plataforma não viu nada, porque a linha
// em pmi_video_screenings só nasce depois do upload concluído. Agora pmi-video-init-upload grava a tentativa antes
// de falar com o Drive, e a conclusão é lida: existe vídeo enviado (ou opção pelo ao vivo) da mesma pergunta
// tocado depois do início.
//
// S = estático, com comentários mascarados; cada asserção casa a condição junto com o efeito.
// L = vivo, com credencial: uma candidatura SINTÉTICA com tentativa de 3 h atrás gera o alerta; uma tentativa de
// 30 min não gera (controle); a opção pelo ao vivo na mesma pergunta fecha a tentativa; o anônimo não executa.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { latestFunctionCapture, maskLineComments } from '../helpers/guard-pin-staleness.mjs';
import { createClient } from '@supabase/supabase-js';
import { createSyntheticApplication } from '../helpers/selection-fixtures.mjs';

const ROOT = process.cwd();
const MIGRATIONS = resolve(ROOT, 'supabase/migrations');
const plano = (s) => maskLineComments(s).replace(/\s+/g, ' ');

function captura(nome) {
  const cap = latestFunctionCapture(ROOT, nome);
  assert.ok(cap, `${nome}: nenhuma migration cria esta função`);
  return plano(cap.block);
}

function migration3342() {
  const f = readdirSync(MIGRATIONS).filter((n) => n.endsWith('_3342_envio_de_video_iniciado_deixa_rastro.sql'));
  assert.equal(f.length, 1, `esperava 1 migration _3342_envio_de_video_iniciado_deixa_rastro, achei ${f.length}`);
  return plano(readFileSync(join(MIGRATIONS, f[0]), 'utf8'));
}

test('#3342 S: o portal grava a tentativa antes de abrir a sessão no Drive', () => {
  const ef = plano(readFileSync(resolve(ROOT, 'supabase/functions/pmi-video-init-upload/index.ts'), 'utf8'));
  const ins = ef.search(/\.from\("selection_video_upload_attempts"\) \.insert\(\{ application_id: tokenRow\.source_id as string, organization_id: app\.organization_id as string, pillar, question_index, size_bytes, mime_type, \}\)/);
  assert.ok(ins > 0, 'o registro da tentativa sumiu do pmi-video-init-upload');
  const drive = ef.indexOf('const credsResult = await getOAuthCreds(sb);');
  assert.ok(drive > 0 && ins < drive, 'a tentativa é gravada depois de falar com o Drive, e a falha na abertura não deixaria rastro');
  assert.ok(ef.indexOf('if (tokenRow.source_type !== "pmi_application")') < ins, 'a tentativa é gravada antes de validar o token');
  assert.match(ef, /if \(resumableRes\.status !== 200\) \{ const errBody = await resumableRes\.text\(\); await marcarErro\(`drive_resumable_init_failed_\$\{resumableRes\.status\}`\);/,
    'a falha da abertura da sessão no Drive não marca a tentativa');
});

test('#3342 S: aberta = a última tentativa da pergunta, com mais de 2 h, sem vídeo nem opção depois do início', () => {
  const c = captura('_video_envios_abertos');
  assert.match(c, /SELECT DISTINCT ON \(t\.application_id, t\.pillar, t\.question_index\) .* ORDER BY t\.application_id, t\.pillar, t\.question_index, t\.started_at DESC/, 'não é a última tentativa por pergunta');
  assert.match(c, /WHERE u\.started_at < now\(\) - interval '2 hours' AND NOT EXISTS \( SELECT 1 FROM public\.pmi_video_screenings v WHERE v\.application_id = u\.application_id AND v\.pillar = u\.pillar AND v\.question_index = u\.question_index AND v\.status IN \('uploaded', 'opted_out'\) AND v\.updated_at >= u\.started_at\)/,
    'a regra de conclusão mudou');
  assert.match(c, /WHERE sa\.status NOT IN \('rejected', 'withdrawn'\)/, 'candidatura encerrada voltou a alertar');
});

test('#3342 S: alerta de aviso por candidatura, e a varredura o leva ao trilho antes da resolução', () => {
  const a = captura('_video_envio_alertas');
  assert.match(a, /SELECT 'video_envio_nao_concluido'::text, e\.application_id::text, 'warning'::text,/, 'kind, chave ou severidade do alerta mudou');
  const c = captura('_alert_sweep_cron');
  const m = c.match(/FOR v_rec IN SELECT \* FROM public\._video_envio_alertas\(\) LOOP INSERT INTO _alert_seen VALUES \(v_rec\.kind, v_rec\.key\); IF public\._alert_upsert\(v_rec\.kind, v_rec\.key, v_rec\.severity, v_rec\.title, v_rec\.detail\) THEN v_novo := v_novo \+ 1; END IF; END LOOP;/);
  assert.ok(m, 'a Fonte E sumiu da varredura');
  assert.ok(m.index < c.indexOf('UPDATE public.alert_deliveries a SET resolved_at'), 'a Fonte E roda depois da resolução');
});

test('#3342 S: a tabela é fechada ao cliente, os helpers também, e a anonimização apaga as tentativas', () => {
  const mig = migration3342();
  assert.match(mig, /ALTER TABLE public\.selection_video_upload_attempts ENABLE ROW LEVEL SECURITY; REVOKE ALL ON TABLE public\.selection_video_upload_attempts FROM PUBLIC, anon, authenticated;/);
  for (const f of ['_video_envios_abertos\\(\\)', '_video_envio_alertas\\(\\)']) {
    assert.match(mig, new RegExp(`REVOKE ALL ON FUNCTION public\\.${f} FROM PUBLIC, anon, authenticated;`), f);
  }
  const h = captura('get_video_envios_health');
  assert.match(h, /IF v_caller IS NULL OR NOT public\.can_by_member\(v_caller, 'view_internal_analytics'\) THEN RETURN jsonb_build_object\('error'/, 'a leitura da tela perdeu o portão');
  const er = captura('_erase_application_pii');
  assert.match(er, /DELETE FROM public\.selection_video_upload_attempts WHERE application_id = p_application_id;/, 'a anonimização não apaga as tentativas');
});

const SELECTION_PAGE = 'src/pages/admin/selection.astro';
test('#3342 S: a tela da gestão mostra as tentativas abertas por vaga, e some sem permissão', () => {
  const s = plano(readFileSync(resolve(ROOT, SELECTION_PAGE), 'utf8'));
  assert.match(s, /const \{ data: vid, error: vidErr \} = await sb\.rpc\('get_video_envios_health'\); const videoBloco = \(vidErr \|\| !vid \|\| vid\.error \|\| !Array\.isArray\(vid\.abertas\)\) \? '' :/, 'o bloco aparece com erro ou sem permissão');
  assert.match(s, /\$\{vid\.abertas\.map\(\(a: any\) => /, 'as tentativas abertas por vaga não são listadas');
  assert.match(s, /\$\{controle\} \$\{videoBloco\} <\/div>`;/, 'o bloco não entra no painel');
  assert.match(s, /toLocaleString\(document\.documentElement\.lang \|\| 'pt-BR', \{ dateStyle: 'short', timeStyle: 'short' \}\)/, 'a data voltou ao idioma do navegador');
  for (const d of ['pt-BR', 'en-US', 'es-LATAM']) {
    const dic = readFileSync(resolve(ROOT, `src/i18n/${d}.ts`), 'utf8');
    for (const k of ['title', 'none', 'attempts14d', 'candidates', 'questions', 'since']) {
      assert.ok(dic.includes(`'admin.selection.videoUploads.${k}':`), `${d}: falta admin.selection.videoUploads.${k}`);
    }
  }
});

const URL_BASE = process.env.SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ANON = process.env.SUPABASE_ANON_KEY || process.env.PUBLIC_SUPABASE_ANON_KEY;
const sb = URL_BASE && KEY ? createClient(URL_BASE, KEY, { auth: { persistSession: false } }) : null;
const skip = sb ? false : 'sem SUPABASE_URL + SERVICE_ROLE_KEY';

test('#3342 L: o cliente anônimo não lê a tabela nem executa os helpers e a saúde', { skip: sb && ANON ? false : 'sem chave anon' }, async () => {
  const anon = createClient(URL_BASE, ANON, { auth: { persistSession: false } });
  for (const fn of ['_video_envios_abertos', '_video_envio_alertas', 'get_video_envios_health']) {
    const r = await anon.rpc(fn, {});
    assert.ok(r.error, `${fn} respondeu ao anônimo`);
  }
  const t = await anon.from('selection_video_upload_attempts').select('id').limit(1);
  assert.ok(t.error || (t.data ?? []).length === 0, 'o anônimo leu tentativas');
});

// Candidatura SINTÉTICA (status submitted). As tentativas e a linha de vídeo morrem com ela (FK ON DELETE CASCADE).
// O alerta é lido em _video_envio_alertas, sem rodar a varredura, então nenhuma notificação sai daqui.
test('#3342 L: tentativa de 3 h alerta; de 30 min não; a opção pelo ao vivo na pergunta fecha', { skip }, async () => {
  const app = await createSyntheticApplication(sb, { cycleStatus: 'closed', label: '3342-envio' });
  try {
    const org = await sb.from('selection_applications').select('organization_id').eq('id', app.id).single();
    assert.ifError(org.error);
    const agora = Date.now();
    const tentativa = (pergunta, min) => ({
      application_id: app.id, organization_id: org.data.organization_id, pillar: 'background',
      question_index: pergunta, size_bytes: 1024, mime_type: 'video/mp4',
      started_at: new Date(agora - min * 60_000).toISOString(),
    });
    const meus = async () => {
      const r = await sb.rpc('_video_envio_alertas');
      assert.ifError(r.error);
      return r.data.filter((a) => a.key === app.id);
    };

    // controle: só uma tentativa recente não alerta
    assert.ifError((await sb.from('selection_video_upload_attempts').insert([tentativa(2, 30)])).error);
    assert.equal((await meus()).length, 0, 'tentativa de 30 min já alertou');

    assert.ifError((await sb.from('selection_video_upload_attempts').insert([tentativa(1, 180)])).error);
    const a1 = await meus();
    assert.equal(a1.length, 1, 'a tentativa de 3 h não gerou alerta');
    assert.equal(a1[0].kind, 'video_envio_nao_concluido');
    assert.equal(a1[0].severity, 'warning');
    assert.equal(a1[0].detail.perguntas, 1, 'a tentativa recente entrou na contagem');

    const opt = await sb.from('pmi_video_screenings').insert({
      application_id: app.id, organization_id: org.data.organization_id, pillar: 'background', question_index: 1,
      question_text: 'guard 3342', storage_provider: 'opted_out', status: 'opted_out',
    });
    assert.ifError(opt.error);
    assert.equal((await meus()).length, 0, 'a opção pelo ao vivo não fechou a tentativa');
  } finally {
    await app.cleanup();
  }
  const sobra = await sb.from('selection_video_upload_attempts').select('id', { count: 'exact', head: true }).eq('application_id', app.id);
  assert.ifError(sobra.error);
  assert.equal(sobra.count, 0, 'sobraram tentativas de teste');
});
