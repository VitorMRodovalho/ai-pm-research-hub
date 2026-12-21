// src/lib/securityHeaders.ts
// ─────────────────────────────────────────────────────────────────────────────
// SINGLE SOURCE OF TRUTH for the SSR security-header policy (#855).
//
// WHY this exists: the platform deploys to Cloudflare WORKERS (astro.config
// output:'server', adapter @astrojs/cloudflare, wrangler main =
// @astrojs/cloudflare/entrypoints/server). `public/_headers` is a Cloudflare
// PAGES feature — on Workers it ONLY decorates the static-asset system
// (/_astro/*). SSR HTML routes (home `/`, `/admin/*`, every .astro page) are
// served by the Worker and `_headers` NEVER touches them. So the CSP /
// X-Frame-Options / etc. that `_headers` declares are a NO-OP for SSR responses
// (confirmed live 2026-06-23: /_astro/* carries them, `/` and `/admin` return
// 200 with ZERO of them).
//
// The fix (src/middleware.ts) re-applies the SAME policy from THIS module onto
// SSR responses. To stop the two from drifting, the canonical CSP and the global
// header map live HERE, and a contract test
// (tests/contracts/855-ssr-security-headers-parity.test.mjs) parses the `/*`
// block of public/_headers and asserts it byte-equals CSP below.
//
// Framework-free on purpose: NO astro imports, so the contract test can import
// it under plain `node --test`.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Canonical Content-Security-Policy. MUST stay byte-identical to the `/*` block
 * of public/_headers (guarded by the parity contract test). When you change the
 * CSP, change it in BOTH places in the same PR — the test fails the build if you
 * forget one side.
 *
 * `frame-ancestors 'none'` mirrors `X-Frame-Options: DENY` in the CSP layer
 * (modern UAs prefer frame-ancestors; this prevents a future permissive CSP from
 * silently overriding the XFO header) — this is the clickjacking guard and stays
 * `'none'` ALWAYS. `frame-src` controls what WE may embed (not who embeds us);
 * it is scoped to `https://calendar.google.com`, for the editorial calendar
 * iframe on /admin/comms (#886), and `https://www.youtube-nocookie.com`, for the home
 * hero video (#2553 PR 3, GP decision of 2026-10-31): YouTube's privacy-enhanced domain,
 * loaded only after the visitor clicks play. Adding any new frame source is a security
 * review item — keep this allowlist minimal. `img-src` includes `https://i.ytimg.com`
 * for YouTube video thumbnails on /admin/comms (#886).
 *
 * #2553: a página pública /podcast toca o áudio do RSS do Spotify for Creators e mostra
 * a capa de cada episódio. O feed serve as capas por `d3t3ozftmdmh3i.cloudfront.net`
 * (img-src) e o áudio por `anchor.fm`, que redireciona para `d3ctxlq1ktw2nl.cloudfront.net`
 * (media-src; a CSP confere cada salto do redirecionamento). Medido no feed em 06/10/2026.
 * Não há frame-src novo: o player é o <audio> nativo, não o embed do Spotify.
 *
 * Exportação de PDF dos documentos de governança (09/10/2026): o @react-pdf/renderer carrega o
 * motor de layout (WebAssembly) por fetch de uma URL `data:` (connect-src) e decodifica o PNG do
 * logo num worker criado de `blob:` (worker-src; sem ele a CSP cai no script-src). Os dois eram
 * bloqueados e a exportação falhava no navegador.
 *
 * #3371: o vídeo da seleção toca no <video> nativo a partir da EF selection-video-stream (media-src do Supabase).
 */
export const CSP =
  "default-src 'self'; " +
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://us-assets.i.posthog.com https://us.posthog.com https://static.cloudflareinsights.com; " +
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
  "font-src 'self' https://fonts.gstatic.com; " +
  "img-src 'self' data: blob: https://ldrfrvwhxsmgaabwmaik.supabase.co https://*.googleusercontent.com https://i.ytimg.com https://d3t3ozftmdmh3i.cloudfront.net; " +
  "media-src 'self' https://anchor.fm https://d3ctxlq1ktw2nl.cloudfront.net https://ldrfrvwhxsmgaabwmaik.supabase.co; " +
  "connect-src 'self' data: https://ldrfrvwhxsmgaabwmaik.supabase.co wss://ldrfrvwhxsmgaabwmaik.supabase.co https://us.posthog.com https://us.i.posthog.com https://us-assets.i.posthog.com https://*.sentry.io https://cloudflareinsights.com https://viacep.com.br https://www.googleapis.com; " +
  "worker-src 'self' blob:; " +
  "frame-src https://calendar.google.com https://www.youtube-nocookie.com; " +
  "object-src 'none'; " +
  "frame-ancestors 'none'; " +
  "base-uri 'self'";

/**
 * HSTS, phase 1 of a ramp (GP decision, 2026-09-25, #2471): 300 s now, then 1 week
 * (604800) once observed, then 1 year (31536000). Change ONLY the number, and
 * change `public/_headers` in the same PR (parity test).
 *
 * WHY no `includeSubDomains`: HSTS is sent by every host the app answers on, and
 * from a host at a zone apex it would pin every sibling subdomain of that zone. Each
 * host is forced to https on its own (Cloudflare "Always Use HTTPS" on the Núcleo
 * zones; a Redirect Rule scoped to the OAuth/MCP host on the personal zone, so the
 * other sites of that zone are untouched).
 * WHY no `preload`: preload is a one-way door (removal takes months), and the
 * OAuth/MCP host (CANONICAL_HOST) stays co-hosted FOREVER for already-issued
 * certificate verification URLs and live MCP clients.
 */
export const HSTS_MAX_AGE_SECONDS = 300;
export const HSTS_VALUE = `max-age=${HSTS_MAX_AGE_SECONDS}`;

/**
 * Global security headers applied to EVERY SSR response (mirrors `_headers /*`).
 */
export const GLOBAL_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Strict-Transport-Security": HSTS_VALUE,
  "Content-Security-Policy": CSP,
};

/**
 * Path prefixes / exact-paths that must NOT be cached (mirrors the per-route
 * `Cache-Control: no-cache, no-store, must-revalidate` blocks in _headers).
 * The public home (`/`) is deliberately ABSENT so it stays cacheable-ish.
 * `/api/` is added defensively: Workers do not cache Worker responses by default,
 * but a future cache rule could otherwise catch JSON endpoints.
 */
export const NO_STORE_PREFIXES: readonly string[] = [
  "/tribe/",
  "/admin/",
  "/en/",
  "/es/",
  "/api/",
];
export const NO_STORE_EXACT: readonly string[] = ["/profile", "/workspace"];

/** Path prefixes that must carry X-Robots-Tag: noindex, nofollow (admin only). */
export const NOINDEX_PREFIXES: readonly string[] = ["/admin/"];

export const NO_STORE_VALUE = "no-cache, no-store, must-revalidate";
export const NOINDEX_VALUE = "noindex, nofollow";

/**
 * Set both the legacy `X-Frame-Options`/etc. headers and the CSP onto a response.
 * Defensive against Cloudflare Workers immutable-Headers responses: a normal
 * Astro SSR render returns a Response with MUTABLE headers, but a cached/redirect
 * Response can have immutable headers and `.set()` would throw. On throw we clone
 * into a fresh mutable Response so we never 500 a page over a header write.
 *
 * Lives here (not in middleware.ts) so it is framework-free and so the parity
 * test sees the SSOT applying its own constants.
 *
 * @param response  the Response coming back from `next()`
 * @param pathname  context.url.pathname (drives per-route no-store / noindex)
 * @returns         the same response (mutated) or a mutable clone of it
 */
export function applySecurityHeaders(
  response: Response,
  pathname: string,
): Response {
  let target = response;
  try {
    target.headers.set(
      "X-Frame-Options",
      GLOBAL_SECURITY_HEADERS["X-Frame-Options"],
    );
  } catch {
    target = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    });
    target.headers.set(
      "X-Frame-Options",
      GLOBAL_SECURITY_HEADERS["X-Frame-Options"],
    );
  }

  for (const [name, value] of Object.entries(GLOBAL_SECURITY_HEADERS)) {
    target.headers.set(name, value);
  }

  if (isNoStorePath(pathname)) {
    target.headers.set("Cache-Control", NO_STORE_VALUE);
  }
  if (isNoIndexPath(pathname)) {
    target.headers.set("X-Robots-Tag", NOINDEX_VALUE);
  }

  return target;
}

// A `/foo/` prefix also matches the BARE `/foo` (no trailing slash). Without this,
// the index route `/admin` escaped `/admin/` and shipped without no-store/noindex
// (caught in live validation of #855) while `/admin/members` was covered.
function prefixMatches(pathname: string, prefix: string): boolean {
  return pathname === prefix.slice(0, -1) || pathname.startsWith(prefix);
}

/** True when `pathname` must be served with a no-store Cache-Control. */
export function isNoStorePath(pathname: string): boolean {
  return (
    NO_STORE_EXACT.includes(pathname) ||
    NO_STORE_PREFIXES.some((p) => prefixMatches(pathname, p))
  );
}

/** True when `pathname` must carry X-Robots-Tag: noindex, nofollow. */
export function isNoIndexPath(pathname: string): boolean {
  return NOINDEX_PREFIXES.some((p) => prefixMatches(pathname, p));
}
