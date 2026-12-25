// supabase/functions/resend-webhook/index.ts
// Receives webhooks from Resend and updates campaign_recipients tracking
// Deploy: npx supabase functions deploy resend-webhook --no-verify-jwt

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { parseWebhookEvent } from '../_shared/webhook-parser.ts'
import { verifySvixSignature } from '../_shared/svix.ts'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, svix-id, svix-timestamp, svix-signature',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const json = (d: Record<string, unknown>, s = 200) =>
  new Response(JSON.stringify(d), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } })

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })

  try {
    if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

    // ─── #1513 onda 4 — verificação de assinatura Svix ────────────────────────
    //
    // Esta EF era a única das 8 abertas do #1513 que não fecha com service-role:
    // quem a chama é a Resend, de fora, sem credencial nossa. Ela já declarava os
    // headers `svix-*` no CORS, mas NUNCA verificava a assinatura — declarar o
    // header não é validá-lo.
    //
    // O que estava aberto não era só "webhook falso". Esta EF insere em
    // `email_webhook_events`, e é dessa tabela que `send-notification-email`
    // deriva o DAILY_SEND_CAP (#1424): `dailyBudget = 90 - sentToday`. Inserir 90
    // eventos `email.sent` forjados zera o orçamento e PARA toda a lane de e-mail
    // transacional (aprovações, termos, convites de entrevista), com a plataforma
    // reportando `{"capped": true}` — o sintoma parece cota estourada, não ataque.
    //
    // O corpo tem de ser lido CRU. Reserializar o JSON depois de parsear muda
    // espaçamento e ordem de chaves e invalida a assinatura; por isso `text()`
    // aqui e `JSON.parse` só depois de verificar.
    const rawBody = await req.text()
    const ok = await verifySvixSignature(
      rawBody,
      req.headers,
      Deno.env.get('RESEND_WEBHOOK_SECRET'),
    )
    if (!ok) {
      // Fail-closed inclusive quando o segredo não está configurado. Um segredo
      // ausente nunca autoriza (bug #618 do backup-to-r2).
      return json({ error: 'unauthorized', detail: 'invalid or missing svix signature' }, 401)
    }

    let payload: any
    try {
      payload = JSON.parse(rawBody)
    } catch {
      return json({ error: 'Invalid JSON body' }, 400)
    }
    const parsed = parseWebhookEvent(payload)
    const { eventType, resendId, recipientEmail } = parsed

    console.log(`[resend-webhook] ${eventType} for ${resendId} to ${recipientEmail}`)

    if (!resendId || !eventType) {
      return json({ error: 'Missing resend_id or event_type' }, 400)
    }

    const data = (payload.data || {}) as Record<string, any>

    const sb = createClient<any, "public", any>(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    )

    // 1. Log raw event for audit
    const { error: logErr } = await sb.from('email_webhook_events').insert({
      resend_id: resendId,
      event_type: eventType,
      recipient_email: recipientEmail,
      payload,
    })
    if (logErr) console.error('[resend-webhook] log insert error:', logErr.message)

    // 2. Build update fields
    const updateFields: Record<string, string> = {}
    if (eventType === 'email.bounced') {
      updateFields.bounce_type = data?.bounce?.type || 'unknown'
    }
    if (eventType === 'email.opened') {
      // #3432: a Resend manda o agente dentro de `open`, em camelCase.
      const ua = data?.open?.userAgent
      if (ua) updateFields.user_agent = String(ua)
    }

    // 3. Process via RPC (idempotent updates)
    // #2130 — `email.suppressed` NAO ESTAVA nesta lista. Ele era gravado em `email_webhook_events`
    // (o insert acontece ANTES do filtro) e caia no `else` abaixo, entao nunca virava decisao: 43
    // sinais de parada registrados e zero processados. `email.delivery_delayed` tinha o mesmo
    // destino (57). `email.sent` fica FORA de proposito: e ruido de aceite, nao desfecho — quem
    // mede o envio do dia le `email_webhook_events` direto (#1424 Fase B).
    //
    // ⚠️ Admitir um tipo aqui sem ramo correspondente no `CASE` de `process_email_webhook` faz a RPC
    // levantar CASE_NOT_FOUND (o CASE nao tem ELSE, de proposito). Os dois andam JUNTOS.
    const validEvents = ['email.delivered', 'email.opened', 'email.clicked', 'email.bounced', 'email.complained', 'email.suppressed', 'email.delivery_delayed']
    if (validEvents.includes(eventType)) {
      const { error: rpcErr } = await sb.rpc('process_email_webhook', {
        p_resend_id: resendId,
        p_event_type: eventType,
        p_update_fields: updateFields,
      })
      if (rpcErr) {
        console.error(`[resend-webhook] RPC error: ${rpcErr.message}`)
      } else {
        console.log(`[resend-webhook] processed ${eventType} for ${resendId}`)
      }
    } else {
      console.log(`[resend-webhook] unhandled event type: ${eventType}`)
    }

    return json({ received: true })
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[resend-webhook] FATAL:', msg)
    return json({ error: msg }, 500)
  }
})
