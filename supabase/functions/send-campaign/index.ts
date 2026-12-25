import { COMMS_ORIGIN } from '../_shared/comms-host.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { isServiceRoleToken } from '../_shared/service-auth.ts'
import { isSandboxMode } from '../_shared/email-utils.ts'
import { suppressedAmong, normalizeEmail } from '../_shared/suppression.ts'
import { escapeHtml, renderFreeform, resolveReplyTo } from '../_shared/freeform-message.ts'
import { buildAgendaIcs, icsAttachment, langFromKey, renderAgendaGuestMessage } from '../_shared/agenda-guest-invite.ts'
import { loadTermAttachment } from '../_shared/term-delivery.ts'
import { campaignLabel, markCampaignLinks } from '../_shared/campaign-links.ts'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const json = (d: Record<string, unknown>, s = 200) =>
  new Response(JSON.stringify(d), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } })

// #3260/#2755: a conta da Resend tem 10 chamadas por segundo, divididas entre os projetos; o hub fica em 4. As
// chamadas saem uma de cada vez, com este intervalo, e um envio por vez (campaign_send_claim).
const RESEND_GAP_MS = 250
// Orçamento por chamada do EF. A trava do banco (campaign_send_lease, 10 min) é maior, com folga, que isto e que o
// teto de execução da Edge Function; o que não coube fica 'throttled' e o cron retoma.
const RUN_BUDGET_MS = 120_000
// #3259: um marcador {{nome}} que sobrou no e-mail final é variável que não chegou; o e-mail não sai assim.
const UNRESOLVED_PLACEHOLDER = /\{\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}\}/
type SendResult = { body: Record<string, unknown>; status: number }

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })

  try {
    if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

    const url = Deno.env.get('SUPABASE_URL') ?? ''
    const srk = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    const rkey = Deno.env.get('RESEND_API_KEY') ?? ''
    const from = Deno.env.get('RESEND_FROM_ADDRESS') || 'onboarding@resend.dev'

    if (!rkey) return json({ error: 'No RESEND key' }, 500)

    // Sandbox mode: onboarding@resend.dev can only send to account owner
    const sandbox = isSandboxMode(from)
    console.log('[campaign] from:', from, 'sandbox:', sandbox)

    // Auth: verify caller (accepts both user JWT and service_role key)
    const ah = req.headers.get('Authorization') ?? ''
    const tk = ah.replace(/^Bearer\s+/i, '').trim()
    if (!tk) return json({ error: 'No token' }, 401)

    const sb = createClient<any, "public", any>(url, srk)
    // Service-role gate (#738): exact env-key match, else PostgREST verifies the
    // JWT signature via current_caller_role() (accepts the vault service_role_key
    // pg_net sends, rejects forgeries). A non-service token still falls through to
    // the getUser() admin path below. See _shared/service-auth.ts.
    const isServiceRole = await isServiceRoleToken(url, tk)

    if (!isServiceRole) {
      const { data: { user }, error: userError } = await sb.auth.getUser(tk)
      if (userError || !user) return json({ error: `Auth failed: ${userError?.message || 'token invalid'}` }, 401)

      const { data: caller } = await sb.from('members')
        .select('id, is_superadmin, operational_role')
        .eq('auth_id', user.id).single()
      if (!caller) return json({ error: 'No member' }, 403)
      const isAdmin = caller.is_superadmin || ['manager', 'deputy_manager'].includes(caller.operational_role)
      if (!isAdmin) return json({ error: 'Forbidden: GP/DM only' }, 403)
    }

    // Parse payload
    const body = await req.json()
    // #2755 decisão (a): o cron manda a fila numa chamada só (send_ids, em ordem); quem chama com um envio manda
    // send_id. O cron manda os dois, para o EF anterior seguir funcionando com o primeiro da lista.
    const listMode = Array.isArray(body.send_ids) && body.send_ids.length > 0
    const ids: string[] = listMode ? body.send_ids.map(String) : (body.send_id ? [String(body.send_id)] : [])
    if (ids.length === 0) return json({ error: 'Missing send_id' }, 400)
    const deadline = Date.now() + RUN_BUDGET_MS

    // Um envio. O `json` daqui devolve o resultado em vez da Response, para o laço da lista decidir se segue.
    const processSend = async (sendId: string): Promise<SendResult> => {
    const json = (d: Record<string, unknown>, s = 200): SendResult => ({ body: d, status: s })

    // Load send record
    const { data: send, error: sendErr } = await sb.from('campaign_sends')
      .select('*, campaign_templates(*)')
      .eq('id', sendId).single()
    if (!send) return json({ error: 'Send not found', detail: sendErr?.message }, 404)
    if (send.status === 'sent') return json({ error: 'Already sent' }, 400)

    const tmpl = send.campaign_templates
    if (!tmpl) return json({ error: 'Template not found' }, 404)

    // #2586: reply-to pelo tema do envio (ou do template); sem reply-to no tema, o padrão da plataforma.
    // A resposta da pessoa chega a uma caixa que alguém lê, e não ao remetente técnico.
    const themeSlug: string | null = send.theme ?? tmpl.theme ?? null
    const [{ data: themeRow }, { data: defaultReply }] = await Promise.all([
      themeSlug
        ? sb.from('campaign_themes').select('reply_to').eq('slug', themeSlug).maybeSingle()
        : Promise.resolve({ data: null }),
      sb.from('platform_settings').select('value').eq('key', 'campaign_default_reply_to').maybeSingle(),
    ])
    const replyTo = resolveReplyTo(themeRow?.reply_to, typeof defaultReply?.value === 'string' ? defaultReply.value : null)
    const isFreeform = send.audience_filter?.freeform === true
    const utmLabel = campaignLabel({ category: tmpl.category, source: send.audience_filter?.source, templateSlug: tmpl.slug })
    // #2023: via assinada do Termo de Voluntariado, com o PDF do certificado em anexo
    const isTermDelivery = send.audience_filter?.source === 'term_delivery'
    // #2593: convite/cancelamento ao convidado externo da Agenda Viva (valores escapados + anexo ICS)
    const isAgendaGuest = send.audience_filter?.source === 'agenda_guest'

    // #2580: teto diário do hub, lido do banco (site_config, chave email_daily_cap), contra o que o hub
    // enviou hoje (notificações e campanhas). Ao bater no teto, os destinatários ficam pending_throttled e
    // o cron `dispatch-pending-emails` retoma no dia seguinte. Sem conseguir ler o teto ou a contagem,
    // não envia: um teto que não se lê não protege nada.
    const { data: capData, error: capErr } = await sb.rpc('email_daily_cap')
    const { data: todayData, error: todayErr } = await sb.rpc('email_sends_today')
    if (capErr || todayErr || typeof capData !== 'number' || typeof todayData !== 'number') {
      return json({ error: 'email_cap_unreadable', detail: capErr?.message ?? todayErr?.message ?? 'no value' }, 503)
    }
    const DAILY_LIMIT = capData
    const todayCount = todayData
    console.log('[campaign] daily throttle check: hub_sent_today=', todayCount, 'limit=', DAILY_LIMIT)
    if (todayCount >= DAILY_LIMIT) {
      await sb.rpc('email_cap_reached', { p_lane: 'campanhas' })
      await sb.from('campaign_recipients').update({
        status: 'pending_throttled',
        error_message: `daily_limit_${DAILY_LIMIT}_reached_retry_tomorrow`,
      }).eq('send_id', sendId)
      await sb.from('campaign_sends').update({
        status: 'throttled',
        error_log: `Daily hub email cap ${DAILY_LIMIT} reached (today=${todayCount}). Cron will retry tomorrow.`,
      }).eq('id', sendId)
      return json({
        throttled: true,
        today_count: todayCount,
        daily_limit: DAILY_LIMIT,
        send_id: sendId,
        message: 'Daily limit reached; retried by cron tomorrow.',
      })
    }

    // #2593: convite de bloco que já não está confirmado (cancelado antes da entrega) não sai; na C3, a atualização
    // e o lembrete seguem a mesma regra. A atualização vira um REQUEST de mesmo UID e SEQUENCE maior (a agenda do
    // convidado se atualiza); o lembrete não leva anexo.
    const agendaGuestKind = String(send.audience_filter?.kind ?? '')
    if (isAgendaGuest && ['invite', 'update', 'reminder'].includes(agendaGuestKind)) {
      const { data: blk } = await sb.from('event_agenda_blocks')
        .select('status').eq('id', String(send.audience_filter?.block_id ?? '')).maybeSingle()
      if (blk?.status !== 'confirmed') {
        await sb.from('campaign_sends').update({ status: 'failed', error_log: 'agenda block no longer confirmed (#2593)' }).eq('id', sendId)
        return json({ skipped: true, reason: 'agenda_block_not_confirmed', send_id: sendId })
      }
    }

    // #3260: trava única de envio. Só um envio fica em 'sending' por vez no hub; com outro em curso, este fica como
    // está (pending_delivery ou throttled) e o cron o retoma. Fecha também a corrida entre o cron e uma chamada manual.
    const { data: claim, error: claimErr } = await sb.rpc('campaign_send_claim', { p_send_id: sendId })
    if (claimErr) return json({ error: 'claim_unreadable', detail: claimErr.message, send_id: sendId }, 503)
    if (claim === 'busy') return json({ deferred: 'busy', send_id: sendId, message: 'outro envio em curso; o cron retoma' }, 202)
    if (claim === 'in_progress') return json({ error: 'in_progress', send_id: sendId }, 409)
    if (claim === 'already_sent') return json({ error: 'Already sent' }, 400)
    if (claim !== 'claimed') return json({ error: `claim_${String(claim)}`, send_id: sendId }, 404)

    // Load recipients
    const { data: recipients, error: recipErr } = await sb.from('campaign_recipients')
      .select('id, member_id, external_email, external_name, language, unsubscribed, unsubscribe_token, delivered, deferred_until')
      .eq('send_id', sendId)
    if (!recipients || recipients.length === 0) {
      await sb.from('campaign_sends').update({ status: 'failed', error_log: `No recipients: ${recipErr?.message || 'empty'}` }).eq('id', sendId)
      return json({ error: 'No recipients' }, 400)
    }
    console.log('[campaign] recipients:', recipients.length)

    // Load member emails
    const memberIds = recipients.filter(r => r.member_id).map(r => r.member_id)
    const memberMap: Record<string, { email: string; name: string; tribe_name: string; chapter: string }> = {}
    if (memberIds.length > 0) {
      const { data: members, error: memErr } = await sb.from('members')
        .select('id, email, name, tribe_id, chapter')
        .in('id', memberIds)
      if (memErr) console.error('[campaign] members query error:', memErr.message)
      const tribeIds = [...new Set((members || []).filter(m => m.tribe_id).map(m => m.tribe_id))]
      const tribeMap: Record<number, string> = {}
      if (tribeIds.length > 0) {
        // #2399: o capítulo é da pessoa. Pedido a tribes, que não tem a coluna, a consulta inteira falhava e
        // {member.tribe} saía em branco sem aviso.
        const { data: tribes, error: tribeErr } = await sb.from('tribes').select('id, name').in('id', tribeIds)
        if (tribeErr) console.error('[campaign] tribes query error:', tribeErr.message)
        for (const t of (tribes || [])) tribeMap[t.id] = t.name
      }
      for (const m of (members || [])) {
        memberMap[m.id] = {
          email: m.email,
          name: m.name || 'Membro',
          tribe_name: (m.tribe_id && tribeMap[m.tribe_id]) || '',
          chapter: m.chapter || '',
        }
      }
      console.log('[campaign] memberMap entries:', Object.keys(memberMap).length)
    }

    // #2580 regra 5: no maximo um e-mail por pessoa por dia, campanha incluida. Quem ja recebeu hoje fica
    // adiado para as 07h de Brasilia do dia seguinte (campaign_defer_recipients) e sai nessa hora mesmo que
    // tenha recebido outro. Sem conseguir ler a contagem, nenhum membro recebe agora e o cron tenta de novo.
    // Destinatario externo (sem member_id) segue como antes.
    const pendingMemberIds = [...new Set(recipients
      .filter((r) => r.member_id && !r.delivered && !r.unsubscribed && !r.deferred_until)
      .map((r) => r.member_id as string))]
    let sentTodayByPerson: Record<string, number> = {}
    let perPersonReadable = true
    if (pendingMemberIds.length > 0) {
      const { data: countData, error: countErr } = await sb.rpc('email_people_sent_today', {
        p_member_ids: pendingMemberIds,
      })
      perPersonReadable = !countErr && !!countData && typeof countData === 'object'
      if (perPersonReadable) sentTodayByPerson = countData as Record<string, number>
      else console.error('[campaign] per-person count unreadable:', countErr?.message ?? 'no value')
    }
    const sentThisRun = new Set<string>()
    const toDefer: string[] = []
    let waiting = 0

    // #2130 E-b: endereco suprimido (reclamacao, supressao do provedor ou bounce permanente sem entrega depois) nao
    // recebe; em campanha, quem se descadastrou tambem nao. O avulso transacional (campaign_send_one_off) so respeita a
    // supressao. A linha suprimida ganha suppressed_at e sai da fila do cron. Sem conseguir ler a supressao, o envio
    // volta para 'throttled' e o cron tenta de novo.
    const isOneOff = send.audience_filter?.one_off === true
    const addressOf = (r: { member_id: string | null; external_email: string | null }) =>
      r.member_id && memberMap[r.member_id] ? memberMap[r.member_id].email : r.external_email
    const pendingRows = recipients.filter((r) => !r.delivered && !r.unsubscribed)
    // #2586: a mensagem avulsa de corpo livre a um EXTERNO oferece descadastro no rodapé e o respeita; a um membro
    // ela é administrativa (o membro não recebe o link) e segue só a supressão, como o avulso transacional.
    const freeformToExternal = isFreeform && recipients.some((r) => !r.member_id)
    // #2593: o convidado externo da agenda também respeita o descadastro
    const agendaToExternal = isAgendaGuest && recipients.some((r) => !r.member_id)
    const suppressedSet = await suppressedAmong(sb, pendingRows.map(addressOf), !isOneOff || freeformToExternal || agendaToExternal)
    if (suppressedSet === null) {
      await sb.from('campaign_sends').update({ status: 'throttled', error_log: 'suppression_unreadable' }).eq('id', sendId)
      return json({ error: 'suppression_unreadable', send_id: sendId }, 503)
    }
    const suppressedIds = new Set(pendingRows
      .filter((r) => { const a = addressOf(r); return !!a && suppressedSet.has(normalizeEmail(a)) })
      .map((r) => r.id))
    if (suppressedIds.size > 0) {
      await sb.from('campaign_recipients').update({ suppressed_at: new Date().toISOString() }).in('id', [...suppressedIds])
    }

    const platformUrl = `${COMMS_ORIGIN}`
    let delivered = 0
    const errors: string[] = []
    // #3260: o lote para no primeiro 429 da Resend ou quando o orçamento da chamada acaba; o envio fica 'throttled'
    // com os destinatários que faltam, e o cron retoma.
    let stoppedEarly: 'rate_limited' | 'out_of_time' | null = null

    for (const r of recipients) {
      if (r.unsubscribed || r.delivered) continue
      if (suppressedIds.has(r.id)) continue
      if (Date.now() >= deadline) { stoppedEarly = 'out_of_time'; break }

      if (r.member_id) {
        if (r.deferred_until) {
          if (Date.parse(r.deferred_until) > Date.now()) { waiting++; continue }
        } else if (!perPersonReadable) {
          waiting++
          continue
        } else if ((sentTodayByPerson[r.member_id] ?? 0) >= 1 || sentThisRun.has(r.member_id)) {
          toDefer.push(r.id)
          continue
        }
      }

      // Aceita tag completa (pt-BR/en-US/es-LATAM) E subtag nua legada (pt/en/es):
      // o prefixo casa os dois, entao esta EF pode ser deployada ANTES ou DEPOIS
      // da migracao que alinha campaign_recipients.language. Igualdade exata
      // mandava en-US para o ELSE, e o argentino recebia portugues em silencio.
      const lang = (r.language || 'pt-BR').toLowerCase()
      const langKey = lang.startsWith('en') ? 'en' : lang.startsWith('es') ? 'es' : 'pt'

      let toEmail = ''
      let memberName = ''
      let tribeName = ''
      let chapterName = ''

      if (r.member_id && memberMap[r.member_id]) {
        const m = memberMap[r.member_id]
        toEmail = m.email
        memberName = m.name
        tribeName = m.tribe_name
        chapterName = m.chapter
      } else if (r.external_email) {
        toEmail = r.external_email
        memberName = r.external_name || ''
      }

      if (!toEmail) {
        console.log('[campaign] skip: no email for recipient', r.id)
        continue
      }

      // Sandbox: override recipient to test address (Resend free tier only sends to account owner)
      const sandboxTo = Deno.env.get('RESEND_TEST_TO') || 'nucleoia@pmigo.org.br'
      const finalTo = sandbox ? [sandboxTo] : [toEmail]

      // Render template
      let subject = (tmpl.subject[langKey] || tmpl.subject['pt'] || '').replace('{member.name}', memberName)
      let html = tmpl.body_html[langKey] || tmpl.body_html['pt'] || ''
      let text = tmpl.body_text[langKey] || tmpl.body_text['pt'] || ''

      // #2586: corpo livre. O texto do admin é escapado e vira parágrafos; o aviso de privacidade só vai a
      // quem é externo. Não passa pelo laço {{key}} abaixo, que injeta valores crus no HTML.
      if (isFreeform) {
        const fv = (send.audience_filter?.variables ?? {}) as Record<string, unknown>
        const rendered = renderFreeform({
          subject: String(fv.subject ?? ''),
          body: String(fv.body ?? ''),
          recipientName: memberName,
          isExternal: !r.member_id,
          templateSubject: tmpl.subject[langKey] || tmpl.subject['pt'] || '{{subject}}',
          templateHtml: html,
          templateText: text,
        })
        subject = rendered.subject
        html = rendered.html
        text = rendered.text
      }

      // #2593: os valores do convite vêm do bloco (título digitado por quem reservou) e dos nomes; no HTML todos
      // entram escapados, e por isso o convite também não passa pelo laço {{key}} abaixo
      let attachments: { filename: string; content: string; content_type: string }[] | undefined
      if (isAgendaGuest) {
        const av = (send.audience_filter?.variables ?? {}) as Record<string, unknown>
        const ics = (send.audience_filter?.ics ?? {}) as Record<string, unknown>
        const kind = agendaGuestKind === 'cancel' ? 'cancel' : 'invite'
        const rendered = renderAgendaGuestMessage({
          vars: {
            recipientName: memberName,
            memberName: String(av.member_name ?? ''),
            blockTitle: String(av.block_title ?? ''),
            durationMin: String(av.duration ?? ''),
            startUtc: String(av.start_utc ?? ''),
            link: String(av.link ?? ''),
          },
          lang: langFromKey(langKey),
          isExternal: !r.member_id,
          templateSubject: tmpl.subject[langKey] || tmpl.subject['pt'] || '',
          templateHtml: html,
          templateText: text,
        })
        subject = rendered.subject
        html = rendered.html
        text = rendered.text
        // o lembrete da véspera não leva ICS: a agenda do convidado já tem o evento do convite
        if (agendaGuestKind !== 'reminder') {
          try {
            const icsText = buildAgendaIcs({
              kind,
              uid: String(ics.uid ?? ''),
              sequence: Number(ics.sequence ?? 0),
              startUtc: String(av.start_utc ?? ''),
              endUtc: String(ics.end_utc ?? ''),
              // o mesmo título no convite e no cancelamento: a agenda reconhece o evento que está sendo cancelado
              summary: `${String(av.block_title ?? '').trim()} · Núcleo IA & GP`,
              description: text.split(/\n\s*--\s*\n/)[0].trim(),
              url: String(av.link ?? ''),
              organizerEmail: String(ics.organizer_email ?? ''),
              organizerName: String(ics.organizer_name ?? 'Núcleo IA & GP'),
              attendeeEmail: toEmail,
              attendeeName: memberName,
            })
            attachments = [icsAttachment(icsText, kind)]
          } catch (e: unknown) {
            // sem ICS válido o convite não sai: um e-mail que promete "o convite em anexo" sem anexo engana
            errors.push(`${toEmail}: ics ${e instanceof Error ? e.message : String(e)}`)
            continue
          }
        }
      }

      // #2023: sem a via em anexo o e-mail nao sai; um e-mail que diz "segue em anexo" sem anexo engana
      let termDelivery: { memberId: string; certificateId: string } | null = null
      if (isTermDelivery) {
        const term = await loadTermAttachment(sb, String((send.audience_filter?.variables ?? {}).certificate_id ?? ''), toEmail)
        if (!term.ok) {
          errors.push(`${toEmail}: term ${term.reason}`)
          continue
        }
        attachments = [term.attachment]
        termDelivery = { memberId: term.memberId, certificateId: term.certificateId }
      }

      // #2130: a pagina abre no idioma de quem recebeu; o POST de um clique (RFC 8058) vai para a mesma URL.
      const unsubLang = langKey === 'en' ? 'en-US' : langKey === 'es' ? 'es-LATAM' : 'pt-BR'
      const unsubUrl = `${platformUrl}/unsubscribe?token=${r.unsubscribe_token}&lang=${unsubLang}`

      const vars: [string, string][] = [
        ['{member.name}', memberName],
        ['{member.tribe}', tribeName],
        ['{member.chapter}', chapterName],
        ['{platform.url}', platformUrl],
        ['{unsubscribe_url}', unsubUrl],
      ]
      // #2586: no corpo livre, um "{member.name}" digitado no texto já escapado não pode trazer HTML cru de volta
      for (const [k, v] of vars) {
        html = html.split(k).join(isFreeform || isAgendaGuest ? escapeHtml(v) : v)
        text = text.split(k).join(v)
      }

      // Transactional one-off support: render {{key}} placeholders from
      // audience_filter.variables (used by campaign_send_one_off RPC).
      const oneOffVars = (isFreeform || isAgendaGuest ? {} : (send.audience_filter?.variables ?? {})) as Record<string, unknown>
      for (const [k, v] of Object.entries(oneOffVars)) {
        const needle = `{{${k}}}`
        const replacement = String(v ?? '')
        subject = subject.split(needle).join(replacement)
        html = html.split(needle).join(replacement)
        text = text.split(needle).join(replacement)
      }

      // #3259 rede: marcador que sobrou não é entregue como se fosse o texto; o destinatário fica com erro.
      if (UNRESOLVED_PLACEHOLDER.test(subject) || UNRESOLVED_PLACEHOLDER.test(html)) {
        errors.push(`${toEmail}: unresolved_placeholder`)
        continue
      }

      // #3432: depois de todas as substituições, para ver a URL final (e pular a que tem token)
      html = markCampaignLinks(html, utmLabel)

      // Send via Resend
      try {
        const payload = {
          from,
          to: finalTo,
          subject: sandbox ? `[SANDBOX] ${subject}` : subject,
          html,
          text,
          headers: { 'List-Unsubscribe': `<${unsubUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
          tracking: { open: true, click: true },
          ...(replyTo ? { reply_to: replyTo } : {}),
          ...(attachments ? { attachments } : {}),
        }
        console.log('[campaign] sending to:', finalTo[0], 'from:', from)

        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer ' + rkey, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })

        const rt = await res.text()
        console.log('[campaign] resend:', res.status, rt)

        if (res.ok) {
          // Parse resend_id for webhook correlation
          let resendId: string | undefined
          try { resendId = JSON.parse(rt)?.id } catch { /* ignore */ }
          await sb.from('campaign_recipients').update({
            delivered: true,
            ...(resendId ? { resend_id: resendId } : {}),
          }).eq('id', r.id)
          delivered++
          if (r.member_id) sentThisRun.add(r.member_id)
          // #2023/#2044: a entrega so e registrada depois que o provedor ACEITOU, e nunca em sandbox (o e-mail
          // foi para a caixa de teste, nao para o voluntario). O registro guarda o hash do endereco, nao o endereco.
          if (termDelivery && !sandbox) {
            const { error: logErr } = await sb.rpc('log_certificate_delivery', {
              p_certificate_id: termDelivery.certificateId,
              p_channel: 'email',
              p_recipient_kind: 'volunteer',
              p_recipient_member_id: termDelivery.memberId,
              p_recipient_secret: toEmail,
              p_details: { resend_id: resendId ?? null, send_id: sendId },
            })
            if (logErr) console.error('[campaign] term delivery log:', logErr.message)
          }
          // #2593: o nome do convidado só fica público depois que o convite com o aviso de privacidade foi ACEITO
          // pelo provedor; o carimbo é deste envio, e só se o bloco ainda não tinha sido avisado
          // em sandbox o e-mail foi para a caixa de teste, não para o convidado: nada a carimbar
          if (isAgendaGuest && !sandbox && send.audience_filter?.kind === 'invite' && send.audience_filter?.block_id) {
            const { error: notifErr } = await sb.from('event_agenda_blocks')
              .update({ guest_notified_at: new Date().toISOString() })
              .eq('id', String(send.audience_filter.block_id))
              .eq('status', 'confirmed')
              .is('guest_notified_at', null)
            if (notifErr) console.error('[campaign] guest_notified_at:', notifErr.message)
          }
        } else if (res.status === 429) {
          errors.push(`${toEmail}: ${rt}`)
          stoppedEarly = 'rate_limited'
          break
        } else {
          errors.push(`${toEmail}: ${rt}`)
        }
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e)
        errors.push(`${toEmail}: ${msg}`)
      }

      // #3260: no máximo 4 chamadas por segundo à Resend
      await new Promise(resolve => setTimeout(resolve, RESEND_GAP_MS))
    }

    let deferred = 0
    let releaseAt: string | null = null
    if (toDefer.length > 0) {
      const { data: rel, error: deferErr } = await sb.rpc('campaign_defer_recipients', { p_recipient_ids: toDefer })
      if (deferErr) console.error('[campaign] defer failed:', deferErr.message)
      else { deferred = toDefer.length; releaseAt = rel as string }
    }

    // Update send status. Com destinatario adiado ou esperando, o envio fica 'throttled' e o cron o retoma.
    const pendingLater = waiting + toDefer.length
    const alreadyDelivered = recipients.some((r) => r.delivered)
    const finalStatus = (pendingLater > 0 || stoppedEarly) ? 'throttled' : (delivered > 0 || alreadyDelivered) ? 'sent' : 'failed'
    const notes = [
      ...errors,
      ...(stoppedEarly ? [`lote interrompido (${stoppedEarly}); o cron retoma os que faltam`] : []),
      ...(pendingLater > 0 ? [`${pendingLater} adiado(s) pelo limite de 1 e-mail por pessoa por dia`] : []),
      ...(suppressedIds.size > 0 ? [`${suppressedIds.size} suprimido(s): reclamacao, bounce permanente ou descadastro`] : []),
    ]
    await sb.from('campaign_sends').update({
      status: finalStatus,
      sent_at: send.sent_at ?? (finalStatus === 'throttled' && delivered === 0 ? null : new Date().toISOString()),
      error_log: notes.length > 0 ? notes.join('\n') : (sandbox ? 'sandbox: sent to account owner only' : null),
    }).eq('id', sendId)

    console.log('[campaign] done:', { delivered, deferred, waiting, errors: errors.length, total: recipients.length, status: finalStatus, stopped: stoppedEarly, sandbox })
    return json({ delivered, deferred, waiting, suppressed: suppressedIds.size, release_at: releaseAt, errors: errors.length, total: recipients.length, status: finalStatus, stopped: stoppedEarly, sandbox })
    }

    if (!listMode) {
      const one = await processSend(ids[0])
      return json(one.body, one.status)
    }
    // Lista: um envio de cada vez. Para no 'busy' (outro envio em curso), no 429 e no fim do orçamento; o resto fica
    // na fila para a próxima execução do cron.
    const results: Record<string, unknown>[] = []
    for (const id of ids) {
      if (Date.now() >= deadline) break
      const one = await processSend(id)
      results.push({ send_id: id, http: one.status, ...one.body })
      if (one.status === 202 || one.body.stopped) break
    }
    return json({ requested: ids.length, processed: results.length, results })
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[campaign] FATAL:', msg)
    return json({ error: msg }, 500)
  }
})
