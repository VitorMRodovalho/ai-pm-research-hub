// supabase/functions/_shared/video-ticket.ts
// Bilhete de reprodução do vídeo da seleção, e o recorte de Range (#3371). Só WebCrypto, sem import: o teste de
// contrato carrega este arquivo direto no Node.
//
// O <video> do navegador não manda header Authorization, então a página troca a sessão por um bilhete curto,
// assinado, preso a UM arquivo. O bilhete só nasce depois da leitura com portão e registro de acesso.

export const TICKET_TTL_SECONDS = 60 * 60;
export const MAX_CHUNK_BYTES = 8 * 1024 * 1024;

export interface VideoTicket {
  /** pmi_video_screenings.id */
  s: string;
  /** id do arquivo no Drive */
  f: string;
  /** expira em (epoch, segundos) */
  exp: number;
}

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Chave própria do bilhete, derivada do segredo do servidor: o segredo em si nunca assina nada que sai. */
async function ticketKey(secret: string): Promise<CryptoKey> {
  if (!secret) throw new Error("video-ticket: segredo ausente");
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const derived = await crypto.subtle.sign("HMAC", base, enc.encode("selection-video-ticket-v1"));
  return crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function signTicket(ticket: VideoTicket, secret: string): Promise<string> {
  const payload = b64url(enc.encode(JSON.stringify(ticket)));
  const sig = await crypto.subtle.sign("HMAC", await ticketKey(secret), enc.encode(payload));
  return `${payload}.${b64url(new Uint8Array(sig))}`;
}

/** Devolve o bilhete, ou null: assinatura errada, formato errado ou vencido. */
export async function verifyTicket(raw: string, secret: string, nowSeconds: number): Promise<VideoTicket | null> {
  const [payload, sig, extra] = String(raw ?? "").split(".");
  if (!payload || !sig || extra !== undefined) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await ticketKey(secret), unb64url(sig), enc.encode(payload));
    if (!ok) return null;
    const t = JSON.parse(new TextDecoder().decode(unb64url(payload))) as VideoTicket;
    if (typeof t?.exp !== "number" || t.exp <= nowSeconds) return null;
    if (!/^[A-Za-z0-9_-]+$/.test(String(t.f ?? ""))) return null;
    return t;
  } catch {
    return null;
  }
}

/**
 * O Range que vai ao Drive. O pedido aberto (`bytes=N-`) ou grande vira um pedaço de até MAX_CHUNK_BYTES: o navegador
 * pede o seguinte sozinho, e a função não fica presa a um arquivo de centenas de MB. Sem Range, o começo do arquivo.
 * Devolve null quando o header não é um Range simples.
 */
export function driveRange(header: string | null): string | null {
  if (!header) return `bytes=0-${MAX_CHUNK_BYTES - 1}`;
  const suffix = header.match(/^bytes=-(\d+)$/);
  if (suffix) {
    const n = Math.min(Number(suffix[1]), MAX_CHUNK_BYTES);
    return n > 0 ? `bytes=-${n}` : null;
  }
  const m = header.match(/^bytes=(\d+)-(\d*)$/);
  if (!m) return null;
  const start = Number(m[1]);
  const max = start + MAX_CHUNK_BYTES - 1;
  const end = m[2] === "" ? max : Math.min(Number(m[2]), max);
  return end >= start ? `bytes=${start}-${end}` : null;
}

/** O .mov do iPhone chega como video/quicktime, que o Chrome recusa pelo rótulo; o contêiner é da mesma família. */
export function playableType(mime: string | null): string {
  const base = String(mime ?? "").split(";")[0].trim().toLowerCase();
  if (!base.startsWith("video/") || base === "video/quicktime") return "video/mp4";
  return base;
}
