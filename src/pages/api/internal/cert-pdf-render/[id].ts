// p225 #281 — Forward auto-gen of certificate PDFs via CF Browser Rendering
//
// Internal endpoint invoked by DB trigger trg_certificate_pdf_autogen via pg_net.
// Reuses the same buildCertificateHTML + hydrateCertData pipeline as the p221
// backfill script (scripts/backfill-cert-pdfs.ts) → zero visual drift between
// the stored PDF and the member-print PDF.
//
// Auth: Bearer shared secret CERT_PDF_INTERNAL_SECRET (wrangler secret).
// Must match the vault secret `cert_pdf_internal_secret` that both autogen triggers read (#2709;
// a GUC cannot be set on managed Postgres). Missing/empty secret = trigger silently skips
// upstream; this endpoint rejects 401 if reached.
//
// CSRF: /api/internal/ is on the CSRF bypass allowlist (src/middleware.ts).
//
// Idempotency: cert is fetched first; if pdf_url IS NOT NULL, returns 200 with
// skip=true. Storage upload uses upsert=true (re-renders overwrite, same path).
//
// Best-effort: the DB trigger does NOT await this endpoint. Failures here only
// leave cert.pdf_url IS NULL — recoverable via scripts/backfill-cert-pdfs.ts.
//
// Cross-ref: ADR-0098, migration 20260805000005, src/lib/certificates/pdf.ts.

import type { APIRoute } from 'astro';
import { env as cfEnv } from 'cloudflare:workers';
import { createClient } from '@supabase/supabase-js';
import puppeteer from '@cloudflare/puppeteer';
import { timingSafeEqual } from '../../../../lib/timing-safe-equal';
import {
  buildCertificateHTML,
  hydrateCertData,
  IMAGES_LOADED_PREDICATE,
  certOrientation,
  type CertificateData,
} from '../../../../lib/certificates/pdf';

export const prerender = false;

const BUCKET = 'certificates';

interface CertRow {
  id: string;
  member_id: string;
  verification_code: string | null;
  type: string;
  pdf_url: string | null;
  issued_by: string | null;
  language: string | null;
  function_role: string | null;
  title: string | null;
  description: string | null;
  period_start: string | null;
  period_end: string | null;
  content_snapshot: Record<string, any> | null;
}

// #1098 — external event guest certificate (event_guest_certificates, persons-anchored).
// Both tables have uuid PKs, so this endpoint resolves the id in certificates first
// and falls back to the guest table; each table's autogen trigger posts the same URL.
interface GuestCertRow {
  id: string;
  person_id: string;
  event_id: string;
  verification_code: string | null;
  type: string;
  pdf_url: string | null;
  issued_by: string | null;
  counter_signed_by: string | null;
  counter_signed_at: string | null; // #3218: the counter-sign ACT; counter_signed_by alone is the designation
  language: string | null;
  title: string | null;
  description: string | null;
  content_snapshot: Record<string, any> | null;
  issued_at: string | null;
}

function buildPrintDocument(title: string, innerHtml: string, lang: string, orientation: 'portrait' | 'landscape' = 'portrait'): string {
  const pageRule = orientation === 'landscape'
    ? '@page{size:A4 landscape;margin:0}'
    : '@page{size:A4 portrait;margin:15mm 12mm 18mm 12mm}';
  return `<!DOCTYPE html><html lang="${lang}"><head>
    <meta charset="UTF-8">
    <title>${title.replace(/</g, '&lt;')}</title>
    <style>
      ${pageRule}
      html,body{margin:0 !important;padding:0 !important;background:#fff !important;-webkit-print-color-adjust:exact;print-color-adjust:exact}
      .cert-page{box-shadow:none !important;margin:0 !important;width:auto !important;min-height:auto !important;padding:0 !important;max-width:none !important}
      body{font-family:Georgia,serif}
    </style>
  </head><body>${innerHtml}</body></html>`;
}

async function buildCertData(cert: CertRow, sb: any): Promise<CertificateData> {
  // Mirrors scripts/backfill-cert-pdfs.ts buildCertData; intentionally kept in
  // sync (drift surfaces via tests/contracts/certificate-pdf-autogen.test.mjs).
  if (cert.type === 'volunteer_agreement') {
    const snap = cert.content_snapshot ?? {};
    const certData: CertificateData = {
      member_name: snap.member_name || '',
      type: 'volunteer_agreement',
      verification_code: cert.verification_code || undefined,
      issued_by: cert.issued_by || undefined,
      function_role: cert.function_role || snap.member_role || undefined,
      period_start: cert.period_start || snap.period_start || undefined,
      period_end: cert.period_end || snap.period_end || undefined,
      language: cert.language || snap.language || 'pt-BR',
    };
    await hydrateCertData(certData, sb);
    if (!certData.member_name) {
      const { data: m } = await sb
        .from('members')
        .select('name')
        .eq('id', cert.member_id)
        .maybeSingle();
      certData.member_name = m?.name ?? '(nome indisponível)';
    }
    return certData;
  }

  const { data: m } = await sb
    .from('members')
    .select('name')
    .eq('id', cert.member_id)
    .maybeSingle();
  const certData: CertificateData = {
    member_name: m?.name ?? '(nome indisponível)',
    type: cert.type,
    title: cert.title || undefined,
    verification_code: cert.verification_code || undefined,
    issued_by: cert.issued_by || undefined,
    function_role: cert.function_role || undefined,
    description: cert.description || undefined,
    period_start: cert.period_start || undefined,
    period_end: cert.period_end || undefined,
    language: cert.language || 'pt-BR',
  };
  await hydrateCertData(certData, sb);
  return certData;
}

async function buildGuestCertData(guest: GuestCertRow, sb: any): Promise<CertificateData> {
  // content_snapshot is frozen at issuance (issue_event_guest_certificate);
  // persons/events lookups are only fallbacks for legacy or hand-inserted rows.
  const snap = guest.content_snapshot ?? {};
  let guestName: string | undefined = snap.guest_name;
  if (!guestName) {
    const { data: p } = await sb.from('persons').select('name').eq('id', guest.person_id).maybeSingle();
    guestName = p?.name ?? '(nome indisponível)';
  }
  let eventTitle: string | undefined = snap.event_title;
  if (!eventTitle) {
    const { data: e } = await sb.from('events').select('title').eq('id', guest.event_id).maybeSingle();
    eventTitle = e?.title ?? undefined;
  }
  const certData: CertificateData = {
    member_name: guestName!,
    type: guest.type,
    title: guest.title || undefined,
    event_title: eventTitle,
    // #3216: the event date printed on the certificate, frozen at issuance
    event_date: snap.event_date || undefined,
    // #3203: an event staff cert prints the function exercised, frozen at issuance
    function_role: guest.type === 'event_staff' ? (snap.staff_role || undefined) : undefined,
    verification_code: guest.verification_code || undefined,
    issued_by: guest.issued_by || undefined,
    // #3218: the counter-signer's IMAGE is resolved from this id, so it is passed only after the counter-sign act;
    // before it the PDF names the designated counter-signer (below) with no signature image
    counter_signed_by: guest.counter_signed_at ? (guest.counter_signed_by || undefined) : undefined,
    // #3201: the second signatory printed on the PDF is the counter-signer frozen at issuance
    counter_signed_by_name: guest.counter_signed_by ? (snap.counter_signed_by_name || undefined) : undefined,
    counter_signed_by_role: guest.counter_signed_by ? (snap.counter_signed_by_role || undefined) : undefined,
    description: guest.description || undefined,
    language: guest.language || 'pt-BR',
    signed_at: guest.issued_at || undefined,
  };
  await hydrateCertData(certData, sb);
  return certData;
}

export const POST: APIRoute = async ({ params, request }) => {
  // 1. Auth: Bearer shared secret
  const expectedSecret = (cfEnv as any)?.CERT_PDF_INTERNAL_SECRET as string | undefined;
  if (!expectedSecret) {
    return new Response(
      JSON.stringify({ error: 'server_misconfig', detail: 'CERT_PDF_INTERNAL_SECRET not set' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const auth = request.headers.get('Authorization') ?? '';
  // #1050 — constant-time compare so the Bearer secret can't be recovered byte-by-byte via timing.
  if (!(await timingSafeEqual(auth, `Bearer ${expectedSecret}`))) {
    return new Response(
      JSON.stringify({ error: 'unauthorized' }),
      { status: 401, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const certId = params.id;
  if (!certId || typeof certId !== 'string') {
    return new Response(
      JSON.stringify({ error: 'cert_id_required' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  // 2. Service-role Supabase client (bypass RLS for cert + members read + storage upload)
  // Pattern matches src/pages/api/calendar-webhook.ts + src/pages/api/admin/import-pmi-vep-json.ts:
  // SUPABASE_URL falls back to import.meta.env.PUBLIC_SUPABASE_URL (build-time from .env);
  // SUPABASE_SERVICE_ROLE_KEY is runtime only (wrangler secret).
  const supabaseUrl = (cfEnv as any)?.SUPABASE_URL || import.meta.env.PUBLIC_SUPABASE_URL;
  const serviceRoleKey = (cfEnv as any)?.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    return new Response(
      JSON.stringify({ error: 'server_misconfig', detail: 'SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY not set' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const sb = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false },
  });

  // 3. Fetch cert + idempotency guard — certificates first, then the #1098
  // event_guest_certificates fallback (both autogen triggers post this same URL).
  const { data: cert, error: certErr } = await sb
    .from('certificates')
    .select('id, member_id, verification_code, type, pdf_url, issued_by, language, function_role, title, description, period_start, period_end, content_snapshot')
    .eq('id', certId)
    .maybeSingle();

  if (certErr) {
    return new Response(
      JSON.stringify({ error: 'cert_lookup_failed', detail: certErr.message }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }

  let guest: GuestCertRow | null = null;
  if (!cert) {
    const { data: g, error: guestErr } = await sb
      .from('event_guest_certificates')
      .select('id, person_id, event_id, verification_code, type, pdf_url, issued_by, counter_signed_by, counter_signed_at, language, title, description, content_snapshot, issued_at')
      .eq('id', certId)
      .maybeSingle();
    if (guestErr) {
      return new Response(
        JSON.stringify({ error: 'cert_lookup_failed', detail: guestErr.message }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      );
    }
    guest = (g as GuestCertRow | null) ?? null;
  }

  const row = (cert ?? guest) as CertRow | GuestCertRow | null;
  if (!row) {
    return new Response(
      JSON.stringify({ error: 'cert_not_found', cert_id: certId }),
      { status: 404, headers: { 'Content-Type': 'application/json' } },
    );
  }
  if (row.pdf_url) {
    return new Response(
      JSON.stringify({ ok: true, skip: 'pdf_already_set', cert_id: row.id, pdf_url: row.pdf_url }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  if (!row.verification_code) {
    return new Response(
      JSON.stringify({ error: 'verification_code_missing', cert_id: row.id }),
      { status: 422, headers: { 'Content-Type': 'application/json' } },
    );
  }

  // 4. Build certData + HTML (mirrors backfill script + browser-print pipeline)
  let certData: CertificateData;
  try {
    certData = cert
      ? await buildCertData(cert as CertRow, sb)
      : await buildGuestCertData(guest as GuestCertRow, sb);
  } catch (e: any) {
    return new Response(
      JSON.stringify({ error: 'hydrate_failed', detail: e?.message ?? String(e) }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }

  // #648 — buildVolunteerAgreementHTML throws when the clause snapshot is unavailable
  // (it refuses to freeze a BLANK legal instrument). Surface as a structured 422 instead
  // of an unhandled 500; the cert keeps pdf_url NULL and stays recoverable via backfill.
  let innerHtml: string;
  try {
    innerHtml = buildCertificateHTML(certData);
  } catch (e: any) {
    return new Response(
      JSON.stringify({ error: 'build_failed', detail: e?.message ?? String(e), cert_id: row.id }),
      { status: 422, headers: { 'Content-Type': 'application/json' } },
    );
  }
  const title = `${row.verification_code} — ${certData.member_name}`;
  const orientation = certOrientation(certData.type);
  const fullDoc = buildPrintDocument(title, innerHtml, certData.language ?? 'pt-BR', orientation);

  // 5. Render PDF via CF Browser Rendering binding
  const browserBinding = (cfEnv as any)?.BROWSER;
  if (!browserBinding) {
    return new Response(
      JSON.stringify({ error: 'server_misconfig', detail: 'BROWSER binding not available' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }

  let pdfBytes: Uint8Array;
  let browser: any = null;
  // #2811: requests the page started and did not finish, so a render that times out says
  // what it was waiting for. Query strings are dropped (a signed URL carries a token).
  const pending = new Map<any, string>();
  try {
    browser = await puppeteer.launch(browserBinding);
    const page = await browser.newPage();
    page.on('request', (r: any) => {
      const url = String(r.url());
      if (!url.startsWith('data:')) pending.set(r, url.split('?')[0].slice(0, 200));
    });
    page.on('requestfinished', (r: any) => { pending.delete(r); });
    page.on('requestfailed', (r: any) => { pending.delete(r); });
    // #2811: wait for `load`, not `networkidle0`. From 2026-10-27 every render timed out
    // on networkidle0 with a document whose images are all data URIs, so the network
    // never went idle for a reason outside the document. `load` still waits for every
    // <img>, and the predicate below is what proves each one decoded. The two waits
    // stay under the 30 s that the DB trigger and the sweep give this endpoint, so a
    // slow render answers with render_failed instead of a client timeout.
    await page.setContent(fullDoc, { waitUntil: 'load', timeout: 15000 });
    // #1047 — fail LOUD if any image did not decode. networkidle0 does NOT reject on a
    // broken image (the 2026-05-22 root cause: a transient logo-fetch failure froze 41
    // defective term PDFs). On timeout this throws → caught below as render_failed 500,
    // the cert keeps pdf_url NULL, recoverable via backfill. The logo is now an inlined
    // data URI (always decodes); this guard covers the remaining remote issuer signature.
    await page.waitForFunction(IMAGES_LOADED_PREDICATE, { timeout: 8000 });
    pdfBytes = orientation === 'landscape'
      ? await page.pdf({ format: 'A4', landscape: true, margin: { top: '0', right: '0', bottom: '0', left: '0' }, printBackground: true, preferCSSPageSize: false })
      : await page.pdf({ format: 'A4', margin: { top: '15mm', right: '12mm', bottom: '18mm', left: '12mm' }, printBackground: true, preferCSSPageSize: false });
  } catch (e: any) {
    const pendingUrls = [...pending.values()].slice(0, 10);
    console.error('cert-pdf-render render_failed', row.id, e?.message ?? String(e), 'pending:', pendingUrls);
    return new Response(
      JSON.stringify({ error: 'render_failed', detail: e?.message ?? String(e), pending: pendingUrls, cert_id: row.id }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  } finally {
    if (browser) {
      try { await browser.close(); } catch { /* ignore */ }
    }
  }

  // 6. Upload to storage — guest certs live under guests/<person_id>/ so the
  // ROPA G.1 retention purge can target the prefix without touching member PDFs.
  const storagePath = cert
    ? `${(cert as CertRow).member_id}/${row.verification_code}.pdf`
    : `guests/${(guest as GuestCertRow).person_id}/${row.verification_code}.pdf`;
  const { error: upErr } = await sb.storage
    .from(BUCKET)
    .upload(storagePath, pdfBytes, {
      contentType: 'application/pdf',
      upsert: true,
      cacheControl: '31536000',
    });
  if (upErr) {
    return new Response(
      JSON.stringify({ error: 'upload_failed', detail: upErr.message, cert_id: row.id }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }

  // 7. UPDATE pdf_url — only if still NULL (race-safe; concurrent renders would
  // both succeed at upload step due to upsert, but only first UPDATE flips).
  const targetTable = cert ? 'certificates' : 'event_guest_certificates';
  const { error: updErr, data: updData } = await sb
    .from(targetTable)
    .update({ pdf_url: storagePath })
    .eq('id', row.id)
    .is('pdf_url', null)
    .select('id, pdf_url');
  if (updErr) {
    return new Response(
      JSON.stringify({ error: 'pdf_url_update_failed', detail: updErr.message, cert_id: row.id }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const wasRaceWinner = Array.isArray(updData) && updData.length > 0;

  return new Response(
    JSON.stringify({
      ok: true,
      cert_id: row.id,
      verification_code: row.verification_code,
      pdf_url: storagePath,
      bytes: pdfBytes.byteLength,
      race_winner: wasRaceWinner,
      kind: cert ? 'member' : 'event_guest',
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
};

// GET: probe/health endpoint (returns 405 for security; only POST allowed).
export const GET: APIRoute = () => {
  return new Response(
    JSON.stringify({ error: 'method_not_allowed', allowed: ['POST'] }),
    { status: 405, headers: { 'Content-Type': 'application/json', Allow: 'POST' } },
  );
};
