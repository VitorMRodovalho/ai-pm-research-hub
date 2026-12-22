/**
 * selection-video-stream — o avaliador assiste ao vídeo do candidato dentro da plataforma (#3371).
 *
 * O arquivo fica no Drive, visível só para a conta do Núcleo. Quem avalia não recebe permissão no Drive: a função
 * confere o acesso, e só então entrega os bytes.
 *
 *   POST { application_id, screening_id } + Authorization do usuário
 *     Lê o vídeo por get_application_video_screenings COM A SESSÃO DE QUEM PEDE. É ela que tem o portão (atribuição
 *     ativa, comitê ou gestão), o impedimento por conflito, a trava do corte e o registro de acesso. Aprovado,
 *     devolve { url, expires_at }, com um bilhete assinado de 60 min preso àquele arquivo.
 *   GET ?t=<bilhete> (com Range)
 *     Confere o bilhete e repassa um pedaço do arquivo. O <video> não manda Authorization, daí o bilhete.
 *
 * verify_jwt fica desligado no deploy por causa do GET; a autenticação é a descrita acima.
 */
import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { origemDoPortal } from "../_shared/comms-host.ts";
import { driveRange, playableType, signTicket, TICKET_TTL_SECONDS, verifyTicket } from "../_shared/video-ticket.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const VAULT_KEY = "google_drive_oauth_credentials";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let tokenCache: { value: string; exp: number } | null = null;

async function driveToken(sb: SupabaseClient<any, "public", any>): Promise<string> {
  const now = Date.now();
  if (tokenCache && tokenCache.exp > now) return tokenCache.value;
  const { data, error } = await sb.rpc("_get_vault_secret", { p_name: VAULT_KEY });
  if (error || typeof data !== "string" || !data) throw new Error("drive_oauth_unavailable");
  const creds = JSON.parse(data) as { client_id: string; client_secret: string; refresh_token: string };
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      refresh_token: creds.refresh_token,
      grant_type: "refresh_token",
    }),
  });
  if (!res.ok) throw new Error(`drive_token_refresh_failed_${res.status}`);
  const j = await res.json();
  tokenCache = { value: j.access_token as string, exp: now + (Number(j.expires_in ?? 3600) - 300) * 1000 };
  return tokenCache.value;
}

function corsPara(origem: string | null): Record<string, string> {
  return {
    ...(origem ? { "Access-Control-Allow-Origin": origem } : {}),
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

async function abrir(req: Request, json: (d: unknown, s?: number) => Response): Promise<Response> {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return json({ error: "unauthenticated" }, 401);
  let body: any;
  try { body = await req.json(); }
  catch { return json({ error: "invalid_json" }, 400); }
  const applicationId = String(body?.application_id ?? "");
  const screeningId = String(body?.screening_id ?? "");
  if (!UUID_RE.test(applicationId) || !UUID_RE.test(screeningId)) return json({ error: "invalid_id" }, 400);

  // A sessão é a de quem pede, nunca a de serviço: o portão e o registro de acesso rodam para a pessoa.
  const userClient = createClient<any, "public", any>(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: auth } },
    auth: { persistSession: false },
  });
  const { data, error } = await userClient.rpc("get_application_video_screenings", { p_application_id: applicationId });
  if (error) return json({ error: "forbidden" }, 403);
  if (data?.error) return json({ error: data.error }, 403);
  const video = (Array.isArray(data?.rows) ? data.rows : []).find((v: any) => v.id === screeningId);
  if (!video?.drive_file_id) return json({ error: "video_not_found" }, 404);

  const exp = Math.floor(Date.now() / 1000) + TICKET_TTL_SECONDS;
  const t = await signTicket({ s: screeningId, f: String(video.drive_file_id), exp }, SUPABASE_SERVICE_ROLE_KEY);
  return json({ url: `${SUPABASE_URL}/functions/v1/selection-video-stream?t=${encodeURIComponent(t)}`, expires_at: exp });
}

async function tocar(req: Request, json: (d: unknown, s?: number) => Response): Promise<Response> {
  const raw = new URL(req.url).searchParams.get("t") ?? "";
  const ticket = await verifyTicket(raw, SUPABASE_SERVICE_ROLE_KEY, Math.floor(Date.now() / 1000));
  if (!ticket) return json({ error: "invalid_or_expired_ticket" }, 401);
  const range = driveRange(req.headers.get("Range"));
  if (!range) return json({ error: "invalid_range" }, 416);

  const sb = createClient<any, "public", any>(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  let token: string;
  try { token = await driveToken(sb); }
  catch (e) {
    console.error("[selection-video-stream]", (e as Error).message);
    return json({ error: "drive_unavailable" }, 503);
  }
  const drive = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(ticket.f)}?alt=media&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}`, Range: range } },
  );
  if (drive.status !== 200 && drive.status !== 206) {
    await drive.body?.cancel();
    console.error("[selection-video-stream] drive", drive.status, "screening", ticket.s);
    return json({ error: "drive_error", status: drive.status }, drive.status === 416 ? 416 : 502);
  }
  const headers = new Headers({
    "Content-Type": playableType(drive.headers.get("Content-Type")),
    "Content-Disposition": "inline",
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  for (const h of ["Content-Range", "Content-Length"]) {
    const v = drive.headers.get(h);
    if (v) headers.set(h, v);
  }
  return new Response(drive.body, { status: drive.status, headers });
}

Deno.serve(async (req) => {
  const origem = origemDoPortal(req);
  const cors = corsPara(origem);
  const json = (d: unknown, s = 200) =>
    new Response(JSON.stringify(d), {
      status: s,
      headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  if (req.headers.has("Origin") && origem === null) return json({ error: "origin_not_allowed" }, 403);
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method === "POST") return await abrir(req, json);
  if (req.method === "GET") return await tocar(req, json);
  return json({ error: "method_not_allowed" }, 405);
});
