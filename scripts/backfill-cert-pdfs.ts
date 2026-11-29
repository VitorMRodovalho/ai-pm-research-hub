/**
 * p221 #267 alpha — Backfill server-side PDF for existing certificates.
 *
 * Renders the same HTML template the browser uses (src/lib/certificates/pdf.ts)
 * via local headless Chromium (playwright) and uploads to the `certificates`
 * Supabase Storage bucket, then UPDATEs certificates.pdf_url with the storage path.
 *
 * Storage path convention: <member_id>/<verification_code>.pdf
 *
 * This is a ONE-SHOT backfill script. Forward auto-gen for new certs is a
 * separate ticket (Option C — pending architecture decision). After backfill
 * completes, this script remains in-tree for re-runs / future audits but is
 * not invoked by app code.
 *
 * ⚠️ COMO INVOCAR (o `node scripts/...` cru NÃO funciona):
 *
 *   npm run certs:backfill -- --cert TERM-2026-XXXXXX --dry-run --out-dir /tmp/certs
 *
 * ou, na mão, com o hook de resolução do repo:
 *
 *   node --import ./scripts/lib/register-ts-resolve.mjs scripts/backfill-cert-pdfs.ts ...
 *
 * O Node 22.18+/24 já faz type-stripping, mas NÃO resolve import relativo sem extensão — e
 * `src/lib/certificates/pdf.ts` importa `"../canonical"`. Sem o hook, o script morre em
 * `ERR_MODULE_NOT_FOUND` antes de qualquer coisa. Medido em 27/08/2026, quando 47 termos
 * precisaram de backfill e este script estava inutilizável. Ver `scripts/lib/ts-resolve-hook.mjs`.
 *
 * O fuso do documento está fixado no template desde a #2024 (`America/Sao_Paulo`, com o
 * deslocamento impresso no PDF), então rodar isto de qualquer máquina produz a mesma hora que a
 * produção produz. O aviso que vivia aqui — "não rode fora de UTC, reescreve hora em documento
 * assinado" — era a mitigação enquanto o defeito existia, e saiu junto com ele.
 *
 * Usage:
 *   # All certs WHERE pdf_url IS NULL
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
 *     npm run certs:backfill
 *
 *   # Dry-run (no upload, no DB write — only render + local file out)
 *   npm run certs:backfill -- --dry-run --out-dir /tmp/cert-pdfs-debug
 *
 *   # Single cert sanity check
 *   npm run certs:backfill -- --cert CERT-2026-10752E --out-dir /tmp/cert-pdfs-debug
 *
 *   # Limit count
 *   npm run certs:backfill -- --limit 3
 *
 *   # Force re-upload even if pdf_url already set
 *   npm run certs:backfill -- --force
 *
 *   # #1098 — event GUEST certificates (event_guest_certificates, persons-anchored):
 *   # same flags, sourced from the guest table; storage path guests/<person_id>/<code>.pdf.
 *   # This is the recovery lane when the autogen 429s on a post-event batch (C3 lesson).
 *   npm run certs:backfill -- --guests
 *   npm run certs:backfill -- --guests --cert CERT-EVT-2026-ABC123 --out-dir /tmp/cert-pdfs-debug
 */
import { createClient } from '@supabase/supabase-js';
import { chromium, type Browser } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildCertificateHTML,
  hydrateCertData,
  IMAGES_LOADED_PREDICATE,
  certOrientation,
  type CertificateData,
} from '../src/lib/certificates/pdf.ts';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY env vars.');
  process.exit(1);
}

const args = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const idx = args.findIndex((a) => a === name || a.startsWith(name + '='));
  if (idx < 0) return undefined;
  const v = args[idx];
  if (v.includes('=')) return v.split('=').slice(1).join('=');
  return args[idx + 1];
};
const flag = (name: string): boolean => args.includes(name);

const LIMIT = arg('--limit') ? parseInt(arg('--limit')!, 10) : undefined;
const DRY_RUN = flag('--dry-run');
const FORCE = flag('--force');
const CERT_FILTER = arg('--cert');
const TYPE_FILTER = arg('--type'); // #1047 — scope a --force re-render to one cert type (e.g. volunteer_agreement)
const OUT_DIR = arg('--out-dir');
const GUESTS = flag('--guests'); // #1098 — source event_guest_certificates instead of certificates

if (OUT_DIR) mkdirSync(OUT_DIR, { recursive: true });

const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

const BUCKET = 'certificates';

/**
 * Wrap inner cert HTML in a full print-ready document.
 * Same @page CSS as src/lib/certificates/pdf.ts buildPrintDocument(), minus the
 * screen-only "Dica para gerar PDF limpo" banner (we're not invoking a print dialog).
 */
function buildBackfillDocument(title: string, innerHtml: string, orientation: 'portrait' | 'landscape' = 'portrait'): string {
  const pageRule = orientation === 'landscape'
    ? '@page{size:A4 landscape;margin:0}'
    : '@page{size:A4 portrait;margin:15mm 12mm 18mm 12mm}';
  return `<!DOCTYPE html><html lang="pt-BR"><head>
    <meta charset="UTF-8">
    <title>${title}</title>
    <style>
      ${pageRule}
      html,body{margin:0 !important;padding:0 !important;background:#fff !important;-webkit-print-color-adjust:exact;print-color-adjust:exact}
      .cert-page{box-shadow:none !important;margin:0 !important;width:auto !important;min-height:auto !important;padding:0 !important;max-width:none !important}
      body{font-family:Georgia,serif}
    </style>
  </head><body>${innerHtml}</body></html>`;
}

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

// #1098 — external event guest certificate (persons-anchored sibling table).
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

async function fetchGuestCerts(): Promise<GuestCertRow[]> {
  let q = sb
    .from('event_guest_certificates')
    .select('id, person_id, event_id, verification_code, type, pdf_url, issued_by, counter_signed_by, counter_signed_at, language, title, description, content_snapshot, issued_at')
    .order('issued_at', { ascending: true });

  if (CERT_FILTER) {
    q = q.eq('verification_code', CERT_FILTER);
  } else if (!FORCE) {
    q = q.is('pdf_url', null);
  }

  const { data, error } = await q;
  if (error) throw error;
  let rows = (data ?? []) as GuestCertRow[];
  if (LIMIT) rows = rows.slice(0, LIMIT);
  return rows;
}

// Mirrors buildGuestCertData in src/pages/api/internal/cert-pdf-render/[id].ts —
// snapshot first, persons/events lookups as fallback; counter_signed_by passed
// directly so hydrateCertData resolves the co-signature without a certificates row.
async function buildGuestCertData(guest: GuestCertRow): Promise<CertificateData> {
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
    verification_code: guest.verification_code || undefined,
    issued_by: guest.issued_by || undefined,
    // #3218: the counter-signer's IMAGE is resolved from this id, so it is passed only after the counter-sign act;
    // before it the PDF names the designated counter-signer (below) with no signature image
    counter_signed_by: guest.counter_signed_at ? (guest.counter_signed_by || undefined) : undefined,
    // #3216: the second signatory frozen at issuance (#3201), same as the render route; without it a
    // regenerated counter-signed PDF prints the fixed co-manager name under the counter-signer's image
    counter_signed_by_name: guest.counter_signed_by ? (snap.counter_signed_by_name || undefined) : undefined,
    counter_signed_by_role: guest.counter_signed_by ? (snap.counter_signed_by_role || undefined) : undefined,
    // #3214: the function frozen at issuance, printed only on the event staff certificate, same as
    // the render route (#3203); without it a regenerated event_staff PDF loses "atuou como {função}"
    function_role: guest.type === 'event_staff' ? (snap.staff_role || undefined) : undefined,
    description: guest.description || undefined,
    language: guest.language || 'pt-BR',
    signed_at: guest.issued_at || undefined,
  };
  await hydrateCertData(certData, sb);
  return certData;
}

async function fetchCerts(): Promise<CertRow[]> {
  let q = sb
    .from('certificates')
    .select('id, member_id, verification_code, type, pdf_url, issued_by, language, function_role, title, description, period_start, period_end, content_snapshot')
    .order('issued_at', { ascending: true });

  if (CERT_FILTER) {
    q = q.eq('verification_code', CERT_FILTER);
  } else if (!FORCE) {
    q = q.is('pdf_url', null);
  }
  // #1047 — --type scopes the fetch to a single cert type. Combined with --force this
  // re-renders exactly the affected cohort (e.g. the 41 volunteer_agreement terms)
  // without overwriting the frozen PDFs of unaffected typographic certs.
  if (TYPE_FILTER) {
    q = q.eq('type', TYPE_FILTER);
  }

  const { data, error } = await q;
  if (error) throw error;
  let rows = (data ?? []) as CertRow[];
  if (LIMIT) rows = rows.slice(0, LIMIT);
  return rows;
}

async function buildCertData(cert: CertRow): Promise<CertificateData> {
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

async function renderPdf(browser: Browser, html: string, title: string, orientation: 'portrait' | 'landscape' = 'portrait'): Promise<Buffer> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  // Note: this renderer uses playwright's `networkidle` (≤2 idle connections) while the
  // forward endpoint uses puppeteer's `networkidle0` (0 connections). The intentional
  // baseline difference is harmless because the IMAGES_LOADED_PREDICATE guard below is
  // the actual gate in BOTH renderers (an undecoded image fails the render either way).
  await page.setContent(html, { waitUntil: 'networkidle', timeout: 30000 });
  // #1047 — fail LOUD if any image did not decode (broken logo/signature). networkidle
  // does NOT reject on a broken image, so without this guard a transient fetch failure
  // freezes a silently-defective PDF. On timeout this throws → the cert keeps pdf_url
  // NULL and stays recoverable, instead of persisting a defective legal instrument.
  try {
    await page.waitForFunction(IMAGES_LOADED_PREDICATE, { timeout: 10000 });
  } catch {
    throw new Error('images_not_loaded: one or more <img> failed to decode before render (#1047)');
  }
  const pdfBuffer = orientation === 'landscape'
    ? await page.pdf({ format: 'A4', landscape: true, margin: { top: '0', right: '0', bottom: '0', left: '0' }, printBackground: true, preferCSSPageSize: false })
    : await page.pdf({ format: 'A4', margin: { top: '15mm', right: '12mm', bottom: '18mm', left: '12mm' }, printBackground: true, preferCSSPageSize: false });
  await ctx.close();
  return Buffer.from(pdfBuffer);
}

async function uploadPdf(storagePath: string, pdfBuffer: Buffer): Promise<void> {
  const { error } = await sb.storage
    .from(BUCKET)
    .upload(storagePath, pdfBuffer, {
      contentType: 'application/pdf',
      upsert: true,
      cacheControl: '31536000',
    });
  if (error) throw new Error(`storage upload failed: ${error.message}`);
}

async function main() {
  console.log('[backfill-cert-pdfs] start');
  console.log(`  dry_run=${DRY_RUN}  force=${FORCE}  limit=${LIMIT ?? 'all'}  cert=${CERT_FILTER ?? '<all-null-pdf_url>'}  type=${TYPE_FILTER ?? '<any>'}  out_dir=${OUT_DIR ?? '<none>'}  guests=${GUESTS}`);

  const certs: (CertRow | GuestCertRow)[] = GUESTS ? await fetchGuestCerts() : await fetchCerts();
  console.log(`[backfill-cert-pdfs] fetched ${certs.length} cert(s) to process`);

  if (!certs.length) {
    console.log('[backfill-cert-pdfs] nothing to do');
    return;
  }

  const browser = await chromium.launch({ headless: true });
  let okCount = 0;
  let skipCount = 0;
  const errors: { cert_id: string; verification_code: string | null; error: string }[] = [];

  try {
    for (const cert of certs) {
      const vc = cert.verification_code || `id-${cert.id.slice(0, 8)}`;
      if (!FORCE && cert.pdf_url && !CERT_FILTER) {
        console.log(`  [skip] ${vc} — pdf_url already set`);
        skipCount += 1;
        continue;
      }
      try {
        const certData = GUESTS
          ? await buildGuestCertData(cert as GuestCertRow)
          : await buildCertData(cert as CertRow);
        const innerHtml = buildCertificateHTML(certData);
        const title = `${vc} — ${certData.member_name}`;
        const orientation = certOrientation(certData.type);
        const fullDoc = buildBackfillDocument(title, innerHtml, orientation);
        const pdfBuffer = await renderPdf(browser, fullDoc, title, orientation);

        const storagePath = GUESTS
          ? `guests/${(cert as GuestCertRow).person_id}/${vc}.pdf`
          : `${(cert as CertRow).member_id}/${vc}.pdf`;

        if (OUT_DIR) {
          const localPath = resolve(OUT_DIR, `${vc}.pdf`);
          writeFileSync(localPath, pdfBuffer);
          console.log(`  [debug] wrote ${localPath} (${pdfBuffer.length} bytes)`);
        }

        if (DRY_RUN) {
          console.log(`  [dry] ${vc} — would upload ${pdfBuffer.length} bytes to ${storagePath}`);
        } else {
          await uploadPdf(storagePath, pdfBuffer);
          const { error: updErr } = await sb
            .from(GUESTS ? 'event_guest_certificates' : 'certificates')
            .update({ pdf_url: storagePath })
            .eq('id', cert.id);
          if (updErr) throw new Error(`UPDATE pdf_url failed: ${updErr.message}`);
          console.log(`  [ok]   ${vc} — uploaded ${pdfBuffer.length} bytes → ${storagePath}`);
        }
        okCount += 1;
      } catch (e: any) {
        const msg = e?.message || String(e);
        console.error(`  [err]  ${vc} — ${msg}`);
        errors.push({ cert_id: cert.id, verification_code: cert.verification_code, error: msg });
      }
    }
  } finally {
    await browser.close();
  }

  console.log('[backfill-cert-pdfs] done');
  console.log(`  processed=${certs.length}  ok=${okCount}  skip=${skipCount}  err=${errors.length}`);
  if (errors.length) {
    console.log('[backfill-cert-pdfs] errors:');
    for (const e of errors) console.log(`  - ${e.verification_code ?? e.cert_id}: ${e.error}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('[backfill-cert-pdfs] fatal:', e);
  process.exit(1);
});
