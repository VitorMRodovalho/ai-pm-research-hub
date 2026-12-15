// storage-deletion-drain — #3329. Apaga pela API de Storage os arquivos que a anonimização enfileirou.
//
// A Supabase barra DELETE direto em storage.objects (storage.protect_delete), e apagar só a linha deixaria o
// arquivo órfão no armazenamento. Então _erase_application_pii grava o caminho em storage_deletion_queue, e
// esta função, chamada de hora em hora pelo pg_cron, pega um lote, apaga pela API e marca o resultado.
//
// Autenticação: só service-role (isServiceRoleToken, #1513). O cron manda a service_role_key do vault, como as
// outras drenagens. Quem marca "apagado" é o banco (_storage_deletion_mark), e só quando o objeto sumiu de
// storage.objects.
// Deploy: supabase functions deploy storage-deletion-drain --no-verify-jwt

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders } from "../_shared/cors.ts";
import { isServiceRoleToken, bearerFrom } from "../_shared/service-auth.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
// Mesma lista do CHECK da tabela: a função não apaga fora dela, nem se a fila disser outra coisa.
const ALLOWED_BUCKETS = new Set(["selection-resumes"]);

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

function extractError(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    if (typeof e.message === "string" && e.message) return e.message;
    try { return JSON.stringify(err); } catch { /* fallthrough */ }
  }
  return String(err || "Unknown error");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  if (!(await isServiceRoleToken(SUPABASE_URL, bearerFrom(req)))) {
    return jsonResponse({ success: false, error: "unauthorized" }, 401);
  }

  let limit = DEFAULT_LIMIT;
  try {
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    if (typeof body?.limit === "number" && body.limit > 0) limit = Math.min(Math.floor(body.limit), MAX_LIMIT);
  } catch { /* limite padrão */ }

  const sb = createClient<any, "public", any>(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  try {
    const { data: claimed, error: claimErr } = await sb.rpc("_storage_deletion_claim", { p_limit: limit });
    if (claimErr) throw claimErr;
    const items = (claimed ?? []) as { id: string; bucket_id: string; object_name: string }[];
    if (items.length === 0) return jsonResponse({ success: true, claimed: 0, deleted: 0, failed: 0 });

    let deleted = 0, failed = 0;
    for (const it of items) {
      let err: string | null = null;
      if (!ALLOWED_BUCKETS.has(it.bucket_id)) {
        err = `bucket fora da lista: ${it.bucket_id}`;
      } else {
        // Objeto que já não existe volta sem erro: o objetivo (o arquivo fora do storage) está cumprido, e
        // _storage_deletion_mark confere em storage.objects antes de marcar.
        const { error } = await sb.storage.from(it.bucket_id).remove([it.object_name]);
        if (error) err = extractError(error);
      }
      // O banco devolve true só quando o objeto sumiu de storage.objects.
      const { data: gone, error: markErr } = await sb.rpc("_storage_deletion_mark", { p_id: it.id, p_error: err });
      if (!markErr && gone === true) deleted++; else failed++;
    }
    // Sem nomes de arquivo na resposta: o caminho pode identificar a pessoa.
    return jsonResponse({ success: true, claimed: items.length, deleted, failed });
  } catch (error) {
    // O detalhe vai para o log da função, nunca para a resposta (CodeQL js/stack-trace-exposure).
    console.error("storage-deletion-drain:", extractError(error));
    return jsonResponse({ success: false, error: "internal_error" }, 500);
  }
});
