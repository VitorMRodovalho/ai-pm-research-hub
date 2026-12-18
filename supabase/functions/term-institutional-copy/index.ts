/**
 * #2023 — the PMI-GO's copy of each signed Volunteer Term, in a restricted Drive folder.
 *
 * WHY. The volunteer already gets their copy by e-mail (#3349). The contracting chapter (PMI-GO) and its
 * Volunteering Directorate had none outside the platform: if the platform goes away, the contract goes with it
 * (Clause 16.1 of the term itself foresees that). Design of 27/08 (#2023): the institutional copy lives in a
 * Drive folder owned by `nucleoia@pmigo.org.br` (the chapter's Workspace), readable only by
 * `diretoriavoluntariado@pmigo.org.br`. Privacy policy S3 row12 / S4 signedTerm / S6 row13 already declare it:
 * kept until 5 years after the person leaves, then the FILE is deleted.
 *
 * Drive auth: OAuth refresh token of `nucleoia@pmigo.org.br` (ADR-0064 amended, same as drive-upload-to-folder),
 * so the folder and every file are owned by the chapter's account.
 *
 * Caller auth: service-role only (pg_cron via pg_net, or the orchestrator). Fail-closed before any Vault read.
 *
 * Actions (body.action):
 *   setup       create the folder and share it as READER with the directorate, without Google's notice e-mail.
 *               Refuses when a folder is already configured. Without confirm:true it only reports what it would do.
 *   deposit     body.certificate_id: upload that term's PDF to the folder (overwrite by name, idempotent) and record
 *               `certificate.delivered` channel=drive. Refuses a term without both signatures or without a PDF.
 *   delete      body.certificate_id: delete the deposited file, ONLY if its parent is the configured folder and the
 *               holder is anonymized (the 5-year retention ran out, or an Art. 18 request). Records
 *               `certificate.custody_deleted`.
 *   acl_check   read the folder's live ACL and compare it with the two allowed entries (owner + directorate reader).
 *               Anything else, or the directorate missing, raises a management alert. Records the result.
 */
import { createClient } from "jsr:@supabase/supabase-js@2";
import { isServiceRoleToken, bearerFrom } from "../_shared/service-auth.ts";
import { type AclEntry, evaluateAcl } from "../_shared/term-custody-acl.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const VAULT_KEY = "google_drive_oauth_credentials";
const CONFIG_KEY = "term_institutional_copy";
const FOLDER_NAME = "Termos de Voluntariado – via do PMI-GO (restrito)";
const DRIVE = "https://www.googleapis.com/drive/v3";

// deno-lint-ignore no-explicit-any
type Client = any;

const json = (d: Record<string, unknown>, s = 200) =>
  new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } });

export type Config = {
  enabled: boolean;
  folder_id: string | null;
  owner_email: string;
  reader_email: string;
};

async function readConfig(sb: Client): Promise<Config | null> {
  const { data, error } = await sb.from("site_config").select("value").eq("key", CONFIG_KEY).maybeSingle();
  if (error) throw new Error(`site_config: ${error.message}`);
  if (!data?.value) return null;
  const v = data.value as Record<string, unknown>;
  return {
    enabled: v.enabled === true,
    folder_id: typeof v.folder_id === "string" && v.folder_id ? v.folder_id : null,
    owner_email: String(v.owner_email ?? ""),
    reader_email: String(v.reader_email ?? ""),
  };
}

async function accessToken(sb: Client): Promise<string> {
  const { data, error } = await sb.rpc("_get_vault_secret", { p_name: VAULT_KEY });
  if (error || typeof data !== "string" || !data) throw new Error(`vault: ${error?.message ?? "not seeded"}`);
  const creds = JSON.parse(data);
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
  if (!res.ok) throw new Error(`token refresh failed: ${res.status}`);
  return (await res.json()).access_token;
}

async function listPermissions(folderId: string, token: string): Promise<AclEntry[]> {
  const out: AclEntry[] = [];
  let pageToken: string | undefined;
  do {
    const url = new URL(`${DRIVE}/files/${folderId}/permissions`);
    url.searchParams.set("fields", "nextPageToken,permissions(id,type,role,emailAddress,deleted)");
    url.searchParams.set("pageSize", "100");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`permissions.list failed: ${res.status}`);
    const j = await res.json();
    for (const p of j.permissions ?? []) out.push(p);
    pageToken = j.nextPageToken;
  } while (pageToken);
  return out;
}

async function findByName(folderId: string, filename: string, token: string): Promise<string | null> {
  const q = `name = '${filename.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}' and '${folderId}' in parents and trashed = false`;
  const url = new URL(`${DRIVE}/files`);
  url.searchParams.set("q", q);
  url.searchParams.set("fields", "files(id)");
  url.searchParams.set("pageSize", "2");
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`lookup failed: ${res.status}`);
  const files = (await res.json()).files ?? [];
  return files.length > 0 ? files[0].id : null;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = new Uint8Array(bytes.length);
  buf.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function uploadPdf(folderId: string, filename: string, bytes: Uint8Array, token: string): Promise<{ id: string; action: string }> {
  const existing = await findByName(folderId, filename, token);
  const payload = new Uint8Array(bytes.length);
  payload.set(bytes);
  if (existing) {
    const url = new URL(`https://www.googleapis.com/upload/drive/v3/files/${existing}`);
    url.searchParams.set("uploadType", "media");
    url.searchParams.set("fields", "id");
    const res = await fetch(url, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/pdf" },
      body: payload,
    });
    if (!res.ok) throw new Error(`update failed: ${res.status}`);
    return { id: (await res.json()).id, action: "updated" };
  }
  const boundary = `term${crypto.randomUUID().replace(/-/g, "")}`;
  const enc = new TextEncoder();
  const head = enc.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      JSON.stringify({ name: filename, parents: [folderId], mimeType: "application/pdf" }) +
      `\r\n--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`,
  );
  const tail = enc.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.length + payload.length + tail.length);
  body.set(head, 0);
  body.set(payload, head.length);
  body.set(tail, head.length + payload.length);
  const url = new URL("https://www.googleapis.com/upload/drive/v3/files");
  url.searchParams.set("uploadType", "multipart");
  url.searchParams.set("fields", "id");
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
  if (!res.ok) throw new Error(`upload failed: ${res.status}`);
  return { id: (await res.json()).id, action: "created" };
}

async function setup(sb: Client, cfg: Config, confirm: boolean) {
  if (cfg.folder_id) return json({ ok: false, reason: "pasta_ja_configurada", folder_id: cfg.folder_id }, 409);
  if (!cfg.reader_email || !cfg.owner_email) return json({ ok: false, reason: "config_incompleta" }, 400);
  if (!confirm) {
    return json({ ok: true, dry_run: true, would_create: FOLDER_NAME, would_share_as_reader: cfg.reader_email, notify: false });
  }
  const token = await accessToken(sb);
  const res = await fetch(`${DRIVE}/files?fields=id,webViewLink`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: FOLDER_NAME, mimeType: "application/vnd.google-apps.folder" }),
  });
  if (!res.ok) return json({ ok: false, reason: "criar_pasta_falhou", status: res.status }, 502);
  const folder = await res.json();
  const grantUrl = new URL(`${DRIVE}/files/${folder.id}/permissions`);
  grantUrl.searchParams.set("sendNotificationEmail", "false");
  grantUrl.searchParams.set("fields", "id,role,type,emailAddress");
  const grant = await fetch(grantUrl, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ role: "reader", type: "user", emailAddress: cfg.reader_email }),
  });
  const grantOk = grant.ok;
  const { error } = await sb.rpc("_term_custody_set_folder", { p_folder_id: folder.id });
  if (error) return json({ ok: false, reason: "gravar_pasta_falhou", folder_id: folder.id, detail: error.message }, 500);
  const perms = await listPermissions(folder.id, token);
  return json({
    ok: grantOk,
    folder_id: folder.id,
    folder_url: folder.webViewLink,
    grant_status: grant.status,
    acl_findings: evaluateAcl(perms, cfg),
  }, grantOk ? 200 : 502);
}

async function deposit(sb: Client, cfg: Config, certificateId: string) {
  if (!cfg.folder_id) return json({ ok: false, reason: "pasta_nao_configurada" }, 409);
  const { data: cert, error: certErr } = await sb.from("certificates")
    .select("id, type, status, counter_signed_at, pdf_url, verification_code, member_id")
    .eq("id", certificateId).maybeSingle();
  if (certErr) return json({ ok: false, reason: "certificado_ilegivel", detail: certErr.message }, 500);
  if (!cert) return json({ ok: false, reason: "nao_encontrado" }, 404);
  if (cert.type !== "volunteer_agreement") return json({ ok: false, reason: "nao_e_termo" }, 400);
  if (cert.status !== "issued") return json({ ok: false, reason: "termo_nao_vigente" }, 400);
  if (!cert.counter_signed_at) return json({ ok: false, reason: "sem_contra_assinatura" }, 400);
  if (!cert.pdf_url) return json({ ok: false, reason: "pdf_ainda_nao_gerado" }, 400);

  const { data: already, error: depErr } = await sb.rpc("_term_custody_deposited", { p_certificate_id: certificateId });
  if (depErr) return json({ ok: false, reason: "deposito_ilegivel", detail: depErr.message }, 500);
  if (already === true) return json({ ok: true, reason: "ja_depositado" });

  const { data: blob, error: dlErr } = await sb.storage.from("certificates").download(cert.pdf_url);
  if (dlErr || !blob) return json({ ok: false, reason: "pdf_ilegivel" }, 500);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.length === 0) return json({ ok: false, reason: "pdf_vazio" }, 500);

  const code = String(cert.verification_code ?? "termo").replace(/[^A-Za-z0-9-]/g, "");
  const filename = `Termo-de-Voluntariado-${code}.pdf`;
  const token = await accessToken(sb);
  const up = await uploadPdf(cfg.folder_id, filename, bytes, token);

  const { error: logErr } = await sb.rpc("log_certificate_delivery", {
    p_certificate_id: certificateId,
    p_channel: "drive",
    p_recipient_kind: "institutional",
    p_recipient_member_id: null,
    p_recipient_ref: cfg.folder_id,
    p_recipient_secret: null,
    p_details: { drive_file_id: up.id, drive_action: up.action, size_bytes: bytes.length, sha256: await sha256Hex(bytes) },
  });
  if (logErr) return json({ ok: false, reason: "registro_falhou", drive_file_id: up.id, detail: logErr.message }, 500);
  return json({ ok: true, action: up.action, drive_file_id: up.id });
}

async function remove(sb: Client, cfg: Config, certificateId: string) {
  if (!cfg.folder_id) return json({ ok: false, reason: "pasta_nao_configurada" }, 409);
  const { data: target, error } = await sb.rpc("_term_custody_delete_target", { p_certificate_id: certificateId });
  if (error) return json({ ok: false, reason: "alvo_ilegivel", detail: error.message }, 500);
  const fileId = (target as { drive_file_id?: string } | null)?.drive_file_id;
  if (!fileId) return json({ ok: false, reason: (target as { reason?: string } | null)?.reason ?? "nao_elegivel" }, 400);

  const token = await accessToken(sb);
  // Delete ONLY inside the configured folder: a file id that resolves anywhere else is refused.
  const meta = await fetch(`${DRIVE}/files/${fileId}?fields=id,parents,trashed`, { headers: { Authorization: `Bearer ${token}` } });
  if (meta.status === 404) {
    const { error: recErr } = await sb.rpc("_term_custody_record_deleted", { p_certificate_id: certificateId, p_drive_file_id: fileId, p_outcome: "ja_ausente" });
    if (recErr) return json({ ok: false, reason: "registro_falhou", outcome: "ja_ausente", detail: recErr.message }, 500);
    return json({ ok: true, outcome: "ja_ausente" });
  }
  if (!meta.ok) return json({ ok: false, reason: "metadados_ilegiveis", status: meta.status }, 502);
  const m = await meta.json();
  const parents: string[] = Array.isArray(m.parents) ? m.parents : [];
  if (!parents.includes(cfg.folder_id)) return json({ ok: false, reason: "arquivo_fora_da_pasta" }, 409);

  const del = await fetch(`${DRIVE}/files/${fileId}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
  if (!del.ok && del.status !== 204) return json({ ok: false, reason: "exclusao_falhou", status: del.status }, 502);
  // a failed record leaves the file gone and the deposit still counted: the next run finds 404 and records ja_ausente
  const { error: recErr } = await sb.rpc("_term_custody_record_deleted", { p_certificate_id: certificateId, p_drive_file_id: fileId, p_outcome: "excluido" });
  if (recErr) return json({ ok: false, reason: "registro_falhou", outcome: "excluido", detail: recErr.message }, 500);
  return json({ ok: true, outcome: "excluido" });
}

async function aclCheck(sb: Client, cfg: Config) {
  if (!cfg.folder_id) return json({ ok: false, reason: "pasta_nao_configurada" }, 409);
  const token = await accessToken(sb);
  const perms = await listPermissions(cfg.folder_id, token);
  const findings = evaluateAcl(perms, cfg);
  const { error } = await sb.rpc("_term_custody_acl_result", {
    p_folder_id: cfg.folder_id,
    p_entries: perms.filter((p) => !p.deleted).length,
    p_findings: findings,
  });
  if (error) return json({ ok: false, reason: "registro_falhou", detail: error.message }, 500);
  return json({ ok: findings.length === 0, entries: perms.length, findings });
}

if (import.meta.main) {
  Deno.serve(async (req) => {
    if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    if (!(await isServiceRoleToken(SUPABASE_URL, bearerFrom(req)))) {
      return json({ error: "unauthorized", detail: "service-role only" }, 401);
    }
    let body: { action?: string; certificate_id?: string; confirm?: boolean } = {};
    try { body = await req.json(); } catch { /* empty body */ }

    const sb = createClient<any, "public", any>(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const cfg = await readConfig(sb);
    if (!cfg) return json({ ok: false, reason: "config_ausente" }, 500);

    try {
      switch (body.action) {
        case "setup":
          return await setup(sb, cfg, body.confirm === true);
        case "acl_check":
          return await aclCheck(sb, cfg);
        case "deposit":
        case "delete": {
          if (!cfg.enabled) return json({ ok: false, reason: "desligado" }, 409);
          const id = String(body.certificate_id ?? "");
          if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, reason: "certificate_id_invalido" }, 400);
          return body.action === "deposit" ? await deposit(sb, cfg, id) : await remove(sb, cfg, id);
        }
        default:
          return json({ ok: false, reason: "acao_desconhecida" }, 400);
      }
    } catch (e) {
      // #1966/CodeQL js/stack-trace-exposure: the exception goes to the function log, never to the response.
      console.error("[term-institutional-copy]", body.action, e);
      return json({ ok: false, reason: "erro" }, 500);
    }
  });
}
