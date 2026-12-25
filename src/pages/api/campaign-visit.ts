// POST /api/campaign-visit: soma uma visita vinda de link de campanha (#3432).
//
// - Não lê nem guarda IP, navegador ou cookie: a política de privacidade (seção 10) promete isso. Por isso esta
//   rota NÃO usa checkIpRateLimit, que grava o IP no KV. Os tetos ficam em record_campaign_visit.
// - O aviso é refeito aqui com a mesma função do navegador, e o banco só aceita rótulo de campanha existente.
// - Responde sempre 204: contador fora do ar não pode atrapalhar a visita. A falha vai para o log do Worker.
import type { APIRoute } from 'astro';
import { env as cfEnv } from 'cloudflare:workers';
import { createClient } from '@supabase/supabase-js';
import { campaignVisit } from '../../lib/campaignVisit';

export const prerender = false;

const done = () => new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });

export const POST: APIRoute = async ({ request }) => {
  const raw = await request.text();
  if (raw.length > 600) return done();
  let body: { pathname?: unknown; search?: unknown };
  try { body = JSON.parse(raw); } catch { return done(); }
  if (typeof body?.pathname !== 'string' || typeof body.search !== 'string') return done();
  const visit = campaignVisit(body.pathname, body.search);
  if (!visit) return done();

  const supabaseUrl = (cfEnv as any)?.SUPABASE_URL || import.meta.env.PUBLIC_SUPABASE_URL;
  const serviceRoleKey = (cfEnv as any)?.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    console.error('[campaign-visit] sem configuração do banco');
    return done();
  }
  const sb = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
  const { error } = await sb.rpc('record_campaign_visit', {
    p_campaign: visit.campaign, p_source: visit.source, p_path: visit.path,
  });
  if (error) console.error('[campaign-visit]', error.message);
  return done();
};
