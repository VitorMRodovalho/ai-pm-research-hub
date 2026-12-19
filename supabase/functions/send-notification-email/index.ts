/// <reference types="https://esm.sh/@supabase/functions-js@2.116.0/src/edge-runtime.d.ts" />
import { COMMS_ORIGIN } from '../_shared/comms-host.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { isServiceRoleToken, bearerFrom } from '../_shared/service-auth.ts'
import { suppressedAmong, normalizeEmail } from '../_shared/suppression.ts'

// #1513: read once at module scope so the caller gate and the handler share it.
const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''

// ADR-0022 W1 (2026-04-26): filter migrated from hardcoded CRITICAL_TYPES list to
// notifications.delivery_mode. The catalog at docs/adr/ADR-0022-notification-types-catalog.json
// is the single source of truth for type → delivery_mode mapping; producers set
// delivery_mode explicitly via public._delivery_mode_for(p_type) at INSERT time.
// Catalog says `transactional_immediate` ⇒ this EF; `digest_weekly` ⇒ send-weekly-member-digest;
// `suppress` ⇒ never emailed (in-app only).
const TRANSACTIONAL_DELIVERY_MODE = 'transactional_immediate'

const TYPE_SUBJECTS: Record<string, string> = {
  governance_cr_approved: 'CR aprovado por quorum',
  governance_cr_vote: 'Novo voto em Change Request',
  governance_cr_new: 'Novo Change Request',
  volunteer_agreement_signed: 'Termo de Voluntariado assinado',
  certificate_ready: 'Certificado disponivel',
  certificate_issued: 'Certificado emitido',
  attendance_detractor: 'Alerta de presenca',
  webinar_status_confirmed: 'Webinar confirmado',
  webinar_status_completed: 'Webinar realizado',
  webinar_status_cancelled: 'Webinar cancelado',
  entry_chapter_action_needed: 'Capitulo de entrada: acao necessaria',
  ip_ratification_gate_pending: 'Acao necessaria — ratificacao de documento',
  ip_ratification_gate_advanced: 'Gate satisfeito — cadeia avancou',
  ip_ratification_chain_approved: 'Cadeia de aprovacao concluida',
  ip_ratification_awaiting_members: 'Aguardando sua ratificacao',
  weekly_card_digest_member: 'Seu resumo semanal de atividades',
  volunteer_term_signed_digest: 'Termos de Voluntariado assinados',
  weekly_member_digest: 'Seu resumo semanal — Núcleo IA',
  weekly_tribe_digest_leader: 'Resumo semanal — Núcleo IA',
  management_daily_digest: 'Resumo diário da gestão',
}

// Digest types render body as multi-line text (preserve \n as <br>) without CTA deadline block.
const DIGEST_TYPES = new Set([
  'weekly_card_digest_member',
  // PR-2 email audit: daily aggregate of term signings — body is a \n-delimited list,
  // rendered via formatDigestBody (preserves line breaks) with the digest opt-out block.
  'volunteer_term_signed_digest',
])

// ADR-0022 W2/W3: digest types with JSON body (from RPC). Rendered via
// dedicated builders — separate from buildHtml dispatch.
const WEEKLY_MEMBER_DIGEST_TYPE = 'weekly_member_digest'
const WEEKLY_TRIBE_DIGEST_LEADER_TYPE = 'weekly_tribe_digest_leader'
// #2580 regra 4: resumo diario da gestao (08h de Brasilia), corpo JSON de _management_daily_digest_cron.
const MANAGEMENT_DAILY_DIGEST_TYPE = 'management_daily_digest'

// Escape HTML-significant characters. Applied to title/body on all notification types
// to prevent XSS via user-influenced content (doc names, submitter names, card titles).
function escapeHtml(s: string | null | undefined): string {
  if (!s) return ''
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// Convert plain-text body (with \n linebreaks) to HTML preserving paragraph/line structure.
// Used for digest-style notifications where body is markdown-like output from the RPC.
function formatDigestBody(body: string): string {
  if (!body) return ''
  const escaped = escapeHtml(body)
  // \n\n → paragraph break, \n → line break
  return escaped.split(/\n\n+/).map(p => p.replace(/\n/g, '<br>')).map(p => `<p style="color: #495057; font-size: 14px; line-height: 1.6; margin: 0 0 12px 0;">${p}</p>`).join('')
}

// Corpo em LINHAS, com os itens da lista ("- <url>") como links clicaveis. So vira link a URL de issue ou PR do
// GitHub, inteira na linha, e depois de escapar: o resto do corpo continua texto. Usado pelo aviso de dado pessoal
// no tracker, cujo corpo e contagem + lista de links.
const LINK_LIST_BODY_TYPES = new Set(['tracker_pii_found'])
const GITHUB_ITEM_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/\d+(?:#[A-Za-z0-9_-]+)?$/
function formatLinkListBody(body: string): string {
  if (!body) return ''
  const p = 'color: #495057; font-size: 14px; line-height: 1.6; margin: 0 0 8px 0;'
  const out: string[] = []
  let itens: string[] = []
  const fecharLista = () => {
    if (itens.length) out.push(`<ul style="margin: 0 0 12px 0; padding-left: 20px;">${itens.join('')}</ul>`)
    itens = []
  }
  for (const linha of escapeHtml(body).split(/\r?\n/)) {
    const m = linha.match(/^- (.+)$/)
    if (m && GITHUB_ITEM_URL.test(m[1])) {
      itens.push(`<li style="margin-bottom: 4px;"><a href="${m[1]}" style="color: #1976d2;">${m[1]}</a></li>`)
      continue
    }
    fecharLista()
    if (linha.trim()) out.push(`<p style="${p}">${linha}</p>`)
  }
  fecharLista()
  return out.join('')
}

// Governance types get a gentle deadline nudge inline (15 dias suggested)
const GOVERNANCE_TYPES = new Set([
  'ip_ratification_gate_pending',
  'ip_ratification_awaiting_members',
])

// F6 #740 — approval / VEP-acceptance emails must PREPARE the candidate: tell them
// which email to log in with (avoids the "Conta não cadastrada" confusion when the
// OAuth email differs from the VEP email — see WS-B #735) and give a direct link to
// the onboarding workspace. Block rendered for these candidate-facing approval types.
const ONBOARDING_PREP_TYPES = new Set([
  'selection_approved',
  'selection_cutoff_approved',
])

// ─── #1424 / #2580 daily cap ────────────────────────────────────────────────
// One daily cap for the whole hub, read from the database (site_config key
// email_daily_cap, via the email_daily_cap RPC), against what the hub itself sent
// today in Brasilia time (email_sends_today: notifications and campaigns). The
// account-wide email_webhook_events also carry the other projects on the same
// Resend account, so they no longer drive the budget. Deferred rows keep
// email_sent_at NULL and drain on the next */5 run or the next day.

// ADR-0022 W2 Leaf 6 (p228 #260): candidate-facing operational types bypass
// suppress_all. Lock-step with SQL helper public._is_operational_candidate_facing(text)
// — keep byte-for-byte (guarded by adr-0022-delivery-mode contract test). Hoisted
// to module scope by #1424 so the per-recipient grouping loop can reuse it.
const OPERATIONAL_CANDIDATE_FACING = new Set([
  'selection_termo_due',
  'selection_approved',
  'selection_interview_scheduled',
  'selection_cutoff_approved',
])

// #1424 Fase A: rich JSON-body digests render as their own full email via
// dedicated builders; onboarding-prep + governance types carry dedicated blocks
// (login help, legal deadline). None of these are coalesced into the generic
// list — only simple title+body+CTA notifications are, so one person's burst of
// N simple notifications becomes ONE email instead of N.
const ALWAYS_INDIVIDUAL_TYPES = new Set<string>([
  WEEKLY_MEMBER_DIGEST_TYPE,
  WEEKLY_TRIBE_DIGEST_LEADER_TYPE,
  MANAGEMENT_DAILY_DIGEST_TYPE,
  ...ONBOARDING_PREP_TYPES,
  ...GOVERNANCE_TYPES,
  // Aviso da varredura de dado pessoal no tracker publico: o corpo e a lista de links dos itens, e no e-mail
  // coalescido ele viraria um trecho de 160 caracteres sem os links.
  'tracker_pii_found',
])
const RICH_DIGEST_TYPES = new Set<string>([WEEKLY_MEMBER_DIGEST_TYPE, WEEKLY_TRIBE_DIGEST_LEADER_TYPE, MANAGEMENT_DAILY_DIGEST_TYPE])

// #2580 regra 1 (decisao do GP, 08/10/2026): no maximo 1 e-mail por pessoa por dia, salvo os urgentes (D2). Mesma
// lista de public._is_urgent_email_type(text); o guard 2580-um-email-por-pessoa-por-dia trava as duas juntas. Tipo
// novo nasce nao urgente. O excesso fica pendente (email_sent_at NULL) e sai num unico e-mail a partir das 07h de
// Brasilia do dia seguinte, quando o coalescimento abaixo junta tudo o que ficou retido.
const URGENT_EMAIL_TYPES = new Set<string>([
  'selection_approved',
  'selection_interview_scheduled',
  'selection_reschedule_escalated',
  'selection_termo_due',
  'selection_cutoff_approved',
  'affiliation_renewal_d7_urgent',
  // Decisao do GP de 10/10/2026: o dado pessoal achado no tracker publico segue publico enquanto ninguem age.
  'tracker_pii_found',
])
const RELEASE_HOUR_BRT = 7

function hourInBrasilia(d: Date): number {
  const h = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hourCycle: 'h23' }).format(d)
  return Number(h)
}

// #1424 Fase B: when the daily budget is tight, digest/summary mail yields the
// remaining quota to transactional/operational mail (recipients with any
// non-low-priority notification are served first).
const LOW_PRIORITY_TYPES = new Set<string>([
  WEEKLY_MEMBER_DIGEST_TYPE,
  WEEKLY_TRIBE_DIGEST_LEADER_TYPE,
  'weekly_card_digest_member',
  'volunteer_term_signed_digest',
])

// ADR-0022 W2: rich rendering for weekly_member_digest. Body is JSON text from
// get_weekly_member_digest RPC with 7 sections. Renders responsive HTML with
// collapsible-style headers (no <details> — Gmail strips it; uses bordered
// section blocks for clarity).
function buildWeeklyMemberDigestHtml(notification: any): string {
  let payload: any = {}
  try {
    payload = JSON.parse(notification.body || '{}')
  } catch {
    payload = {}
  }
  const sections = payload.sections || {}
  const cards = sections.cards || {}
  const events = sections.events_upcoming || []
  const pubs = sections.publications_new || []
  const broadcasts = sections.broadcasts || []
  const governance = sections.governance_pending || []
  // #2106: fila de Termos aguardando contra-assinatura. A RPC so preenche para quem pode contra-assinar.
  const counterSign = sections.counter_signature_pending || []
  const engagements = sections.engagements_new || []
  // #2286: tres secoes que a RPC monta e este renderizador nunca desenhou. As duas
  // primeiras existem desde p95 #99 (1A/1B) e tinham ZERO ocorrencia no repositorio:
  // o carimbo `digest_delivered_at` as consumia e o e-mail jamais as mostrou.
  // `other_notifications` e o balde do ELSE da RPC — o que garante que um tipo novo
  // apareca por default em vez de sumir por omissao.
  const attendancePending = sections.attendance_reminders_pending || []
  const otherNotifications = sections.other_notifications || []
  const achievements = sections.achievements || {}
  const certs = achievements.certificates_issued || []
  const xp = Number(achievements.xp_delta || 0)

  const sectionBlock = (title: string, count: number, color: string, contentHtml: string) => `
    <div style="background: white; border: 1px solid #e9ecef; border-radius: 8px; margin: 0 0 16px 0; overflow: hidden;">
      <div style="background: ${color}; padding: 10px 14px;">
        <h3 style="color: white; font-size: 13px; margin: 0; font-weight: 600;">${escapeHtml(title)} <span style="opacity: 0.85;">(${count})</span></h3>
      </div>
      <div style="padding: 12px 16px;">${contentHtml}</div>
    </div>`

  const renderCardList = (items: any[], showOverdue: boolean) => items.length === 0 ? '' :
    `<ul style="margin: 0; padding-left: 18px; color: #495057; font-size: 13px; line-height: 1.6;">
      ${items.map(c => `<li><strong>${escapeHtml(c.title)}</strong>${c.due_date ? ` — ${escapeHtml(String(c.due_date))}` : ''}${showOverdue && c.days_overdue ? ` <span style="color: #d32f2f;">(${c.days_overdue}d atrasado)</span>` : ''}${c.initiative_title ? ` <span style="color: #868e96;">· ${escapeHtml(c.initiative_title)}</span>` : ''}</li>`).join('')}
    </ul>`

  const renderEventList = (items: any[]) => items.length === 0 ? '' :
    `<ul style="margin: 0; padding-left: 18px; color: #495057; font-size: 13px; line-height: 1.6;">
      ${items.map(e => `<li><strong>${escapeHtml(e.title)}</strong> — ${escapeHtml(String(e.date))}${e.type ? ` <span style="color: #868e96;">(${escapeHtml(e.type)})</span>` : ''}${e.initiative_title ? ` · ${escapeHtml(e.initiative_title)}` : ''}</li>`).join('')}
    </ul>`

  const renderTitleList = (items: any[]) => items.length === 0 ? '' :
    `<ul style="margin: 0; padding-left: 18px; color: #495057; font-size: 13px; line-height: 1.6;">
      ${items.map(x => `<li>${escapeHtml(x.title || x.type || 'Sem título')}</li>`).join('')}
    </ul>`

  // #2286: as notificacoes da sobra so tem valor com um trecho do corpo — o titulo
  // sozinho ("Voce tem pendencias") nao diz de que se trata.
  const renderNotificationList = (items: any[]) => items.length === 0 ? '' :
    `<ul style="margin: 0; padding-left: 18px; color: #495057; font-size: 13px; line-height: 1.6;">
      ${items.map(x => `<li><strong>${escapeHtml(x.title || x.type || 'Sem título')}</strong>${x.body ? ` — ${escapeHtml(String(x.body).slice(0, 160))}${String(x.body).length > 160 ? '…' : ''}` : ''}</li>`).join('')}
    </ul>`

  // #2106: a fila, nao o evento. Quem ja saiu do programa aparece marcado: o termo continua pendente.
  const renderCounterSignList = (items: any[]) => items.length === 0 ? '' :
    `<ul style="margin: 0; padding-left: 18px; color: #495057; font-size: 13px; line-height: 1.6;">
      ${items.map(x => `<li><strong>${escapeHtml(x.member_name || 'Voluntário')}</strong>${x.issued_at ? ` — assinou em ${escapeHtml(new Date(x.issued_at).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }))}` : ''}${x.departed ? ' <span style="color: #868e96;">(saiu do programa)</span>' : ''}</li>`).join('')}
    </ul>
    <p style="margin: 10px 0 0 0; font-size: 13px;"><a href="${COMMS_ORIGIN}/admin/certificates" style="color: #c62828; font-weight: 600;">Abrir a fila de contra-assinatura</a></p>`

  const newAssignments = cards.new_assignments || []
  const overdue = cards.overdue_7plus || []
  const thisWeek = cards.this_week_pending || []
  const nextWeek = cards.next_week_due || []
  const cardsCount = overdue.length + thisWeek.length + nextWeek.length + newAssignments.length

  let cardsContent = ''
  if (overdue.length > 0) cardsContent += `<p style="margin: 0 0 6px 0; color: #d32f2f; font-size: 13px; font-weight: 600;">Atrasados há mais de 7 dias:</p>${renderCardList(overdue, true)}`
  if (thisWeek.length > 0) cardsContent += `<p style="margin: 12px 0 6px 0; color: #f57c00; font-size: 13px; font-weight: 600;">Esta semana (vencem nos próximos 7 dias atrás):</p>${renderCardList(thisWeek, true)}`
  if (nextWeek.length > 0) cardsContent += `<p style="margin: 12px 0 6px 0; color: #1976d2; font-size: 13px; font-weight: 600;">Próxima semana:</p>${renderCardList(nextWeek, false)}`
  if (newAssignments.length > 0) cardsContent += `<p style="margin: 12px 0 6px 0; color: #388e3c; font-size: 13px; font-weight: 600;">Novas atribuições:</p>${renderNotificationList(newAssignments)}`

  const certsContent = certs.length > 0
    ? `<p style="margin: 0 0 6px 0; color: #495057; font-size: 13px; line-height: 1.6;">Certificados emitidos:</p>${renderTitleList(certs)}`
    : ''
  const xpContent = xp > 0
    ? `<p style="margin: ${certs.length > 0 ? '12px' : '0'} 0 0 0; color: #495057; font-size: 13px; line-height: 1.6;"><strong>+${xp} XP</strong> ganhos esta semana 🎉</p>`
    : ''
  const achievementsCount = certs.length + (xp > 0 ? 1 : 0)

  // #2580 regra 2: resumo unico. Cada item de `leadership` e um resumo de lider (payload v2 com `initiatives`,
  // ou v1 com a iniciativa no topo) que o gerador gravou como digest_weekly minutos antes.
  const leadership = sections.leadership || []
  const leaderInitiatives: any[] = []
  for (const item of leadership) {
    let lp: any = {}
    try { lp = JSON.parse(item.body || '{}') } catch { lp = {} }
    if (Array.isArray(lp?.initiatives)) leaderInitiatives.push(...lp.initiatives)
    else if (lp && Object.keys(lp).length > 0) leaderInitiatives.push(lp)
  }
  const leadershipHtml = leaderInitiatives.length === 0 ? '' : `
        <div style="background: #003B5C; border-radius: 8px 8px 0 0; padding: 10px 14px; margin: 0;">
          <h3 style="color: white; font-size: 13px; margin: 0; font-weight: 600;">🧭 Sua liderança <span style="opacity: 0.85;">(${leaderInitiatives.length})</span></h3>
        </div>
        <div style="padding: 12px 0 0 0; margin: 0 0 16px 0;">
          ${leaderInitiatives.map((lp) => {
            const m = leaderInitiativeMeta(lp)
            return `
          <div style="border-top: 3px solid #003B5C; margin: 0 0 12px 0; padding: 12px 0 0 0;">
            <h2 style="color: #003B5C; font-size: 15px; margin: 0 0 2px 0; font-weight: 700;">${escapeHtml(m.name)}</h2>
            <p style="color: #868e96; font-size: 11px; margin: 0 0 12px 0;">${m.kindCap} · ${m.activeMembers} membros ativos</p>
          </div>
          ${buildLeaderInitiativeBodyHtml(lp)}`
          }).join('')}
          <p style="color: #6b4e00; background: #fff8e1; border-left: 4px solid #ffc107; padding: 10px 12px; font-size: 12px; margin: 0; line-height: 1.5; border-radius: 4px;">
            Os indicadores de cards da liderança mostram só contadores, sem nomes nem títulos. Para o detalhe, abra o <a href="${COMMS_ORIGIN}/admin/portfolio" style="color: #6b4e00;">portfolio</a>.
          </p>
        </div>`

  const totalItems = cardsCount + counterSign.length + events.length + pubs.length + broadcasts.length + governance.length + engagements.length + achievementsCount + attendancePending.length + otherNotifications.length + leaderInitiatives.length

  return `
    <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 640px; margin: 0 auto; background: #f8f9fa;">
      <div style="background: #003B5C; padding: 24px 20px; text-align: center;">
        <h1 style="color: white; font-size: 20px; margin: 0;">Núcleo IA &amp; GP — Resumo Semanal</h1>
        <p style="color: #b8d8e8; font-size: 12px; margin: 8px 0 0 0;">${totalItems} itens nesta semana</p>
      </div>
      <div style="padding: 20px 16px;">
        ${counterSign.length > 0 ? sectionBlock('✍️ Termos aguardando sua contra-assinatura', counterSign.length, '#c62828', renderCounterSignList(counterSign)) : ''}
        ${cardsCount > 0 ? sectionBlock('📋 Seus cards', cardsCount, '#003B5C', cardsContent) : ''}
        ${leadershipHtml}
        ${events.length > 0 ? sectionBlock('📅 Próximos eventos (7 dias)', events.length, '#1976d2', renderEventList(events)) : ''}
        ${engagements.length > 0 ? sectionBlock('🤝 Novos vínculos', engagements.length, '#388e3c', renderTitleList(engagements)) : ''}
        ${broadcasts.length > 0 ? sectionBlock('📢 Comunicados da tribo', broadcasts.length, '#f57c00', renderTitleList(broadcasts)) : ''}
        ${pubs.length > 0 ? sectionBlock('📚 Publicações novas', pubs.length, '#7b1fa2', renderTitleList(pubs)) : ''}
        ${governance.length > 0 ? sectionBlock('⚖️ Governança pendente', governance.length, '#c62828', renderTitleList(governance)) : ''}
        ${achievementsCount > 0 ? sectionBlock('🏆 Conquistas', achievementsCount, '#ffa000', certsContent + xpContent) : ''}
        ${attendancePending.length > 0 ? sectionBlock('✅ Presença a confirmar', attendancePending.length, '#0288d1', renderNotificationList(attendancePending)) : ''}
        ${otherNotifications.length > 0 ? sectionBlock('🔔 Outras notificações', otherNotifications.length, '#5e35b1', renderNotificationList(otherNotifications)) : ''}

        <div style="text-align: center; margin: 24px 0 0 0;">
          <a href="${COMMS_ORIGIN}/profile" style="display: inline-block; background: #003B5C; color: white; padding: 12px 28px; text-decoration: none; border-radius: 8px; font-size: 14px; font-weight: 600;">Abrir minha plataforma</a>
        </div>
        <p style="color: #adb5bd; font-size: 11px; margin: 24px 0 0 0; line-height: 1.5; text-align: center;">
          Este resumo consolida ${totalItems} notificação(ões) que você receberia em emails separados ao longo da semana. Quer mudar a cadência? <a href="${COMMS_ORIGIN}/settings/notifications" style="color: #6c757d;">Preferências de notificação</a>.
        </p>
      </div>
      <div style="padding: 16px; text-align: center; font-size: 11px; color: #868e96; background: white; border-top: 1px solid #e9ecef;">
        <p>Núcleo de Estudos e Pesquisa em IA &amp; GP</p>
      </div>
    </div>`
}

// #1424 Fase C: naming/kind metadata for ONE initiative payload. Shared by the
// single- and multi-initiative renderers so both label a tribe as "Tribo" and
// every other kind as "Iniciativa".
function leaderInitiativeMeta(payload: any): { name: string; kindCap: string; kindLower: string; activeMembers: number } {
  // p173: initiative-aware. payload.is_tribe distinguishes research_tribe (Tribo)
  // from other kinds (workgroup/committee/study_group/congress = Iniciativa).
  // Default true for legacy payloads without the field.
  const isTribe = payload?.is_tribe !== false
  return {
    name: payload?.tribe_name || payload?.initiative_name || 'sua iniciativa',
    kindCap: isTribe ? 'Tribo' : 'Iniciativa',
    kindLower: isTribe ? 'tribo' : 'iniciativa',
    activeMembers: Number(payload?.aggregates?.active_members || 0),
  }
}

// ADR-0022 W3: leader digest aggregate-only renderer. Body is JSON from
// get_weekly_initiative_digest RPC. Card aggregates remain privacy-preserving
// (counts only). p162 Track B' added 3 documentation-hygiene sections
// (ata_pending recurrence-grouped, attendance_pending, champion_pending)
// — these expose event titles/dates by design so the leader can act, but
// no member names. Hide-if-empty per section. Deep-link CTAs into
// /meetings, /attendance?eventId=…, /admin/gamification?award_event_id=….
// PT-BR inline (i18n EN/ES tech debt — backlog).
//
// #1424 Fase C: this renders the sections for ONE initiative only (health +
// aggregates + documentation hygiene) — no page header, privacy note, CTA or
// footer. The wrapper buildWeeklyTribeDigestLeaderHtml frames it once, whether
// the leader has one initiative or eight.
function buildLeaderInitiativeBodyHtml(payload: any): string {
  const agg = payload?.aggregates || {}
  const overdue = Number(agg.cards_overdue_total || 0)
  const dueNext = Number(agg.cards_due_next_7d || 0)
  const noAssignee = Number(agg.cards_without_assignee || 0)
  const noDate = Number(agg.cards_without_due_date || 0)
  const completed = Number(agg.cards_completed_window || 0)
  const membersOverdue = Number(agg.members_with_overdue_cards || 0)
  const healthPct = Number(agg.tribe_health_pct || 100)

  const healthColor = healthPct >= 80 ? '#388e3c' : healthPct >= 50 ? '#f57c00' : '#d32f2f'
  const statRow = (label: string, value: number, color: string) => `
    <tr>
      <td style="padding: 10px 12px; color: #495057; font-size: 13px; border-bottom: 1px solid #f1f3f5;">${escapeHtml(label)}</td>
      <td style="padding: 10px 12px; text-align: right; color: ${color}; font-size: 16px; font-weight: 600; border-bottom: 1px solid #f1f3f5;">${value}</td>
    </tr>`

  // p162 Track B' G3a — 3 documentation hygiene sections.
  // ataPending: { count_groups, count_events, top_groups: [{ is_recurring, occurrence_count, sample_title, latest_event_id, latest_date }] }
  // attendancePending: { count, top_events: [{ event_id, title, date }] }
  // championPending: { count, top_events: [{ event_id, title, date }] }
  const ataPending = agg.ata_pending || { count_groups: 0, count_events: 0, top_groups: [] }
  const attendancePending = agg.attendance_pending || { count: 0, top_events: [] }
  const championPending = agg.champion_pending || { count: 0, top_events: [] }

  const fmtDate = (iso: string | null | undefined): string => {
    if (!iso) return ''
    try {
      const d = new Date(iso)
      return d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', timeZone: 'America/Sao_Paulo' })
    } catch { return String(iso).slice(0, 10) }
  }

  const docSection = (title: string, headerColor: string, rowsHtml: string, ctaHref: string, ctaLabel: string, helpText: string) => `
    <div style="background: white; border: 1px solid #e9ecef; border-radius: 8px; overflow: hidden; margin-bottom: 16px;">
      <div style="background: ${headerColor}; padding: 10px 14px;">
        <h3 style="color: white; font-size: 13px; margin: 0; font-weight: 600;">${escapeHtml(title)}</h3>
      </div>
      <div style="padding: 14px 16px;">
        ${rowsHtml}
        <p style="color: #868e96; font-size: 11px; margin: 12px 0 0 0; line-height: 1.5;">${escapeHtml(helpText)}</p>
        <div style="margin: 12px 0 0 0;">
          <a href="${ctaHref}" style="display: inline-block; background: ${headerColor}; color: white; padding: 8px 16px; text-decoration: none; border-radius: 6px; font-size: 12px; font-weight: 600;">${escapeHtml(ctaLabel)}</a>
        </div>
      </div>
    </div>`

  // Ata pending — recurrence-grouped. Each top_group: latest_event_id is the
  // most recent occurrence and is the deep-link target. The label combines
  // sample_title + occurrence count when recurring (e.g. "Tribo Semanal · 4 ocorrências sem ata").
  const ataCount = Number(ataPending.count_groups || 0)
  const ataEvents = Number(ataPending.count_events || 0)
  let ataHtml = ''
  if (ataCount > 0) {
    const topGroups = Array.isArray(ataPending.top_groups) ? ataPending.top_groups : []
    const rows = topGroups.map((g: any) => {
      const occ = Number(g.occurrence_count || 1)
      const isRec = !!g.is_recurring
      const suffix = isRec && occ > 1 ? ` <span style="color: #868e96;">· ${occ} ocorrências sem ata</span>` : ''
      return `<li style="margin-bottom: 4px;"><strong>${escapeHtml(g.sample_title || 'Sem título')}</strong> <span style="color: #868e96;">— ${escapeHtml(fmtDate(g.latest_date))}</span>${suffix}</li>`
    }).join('')
    const moreNote = ataCount > topGroups.length
      ? `<p style="color: #868e96; font-size: 12px; margin: 6px 0 0 0;">+${ataCount - topGroups.length} grupo(s) adicional(is) — abra a página de atas para ver tudo.</p>`
      : ''
    const summary = isAtaSummaryNeeded(ataCount, ataEvents)
      ? `<p style="color: #495057; font-size: 12px; margin: 0 0 10px 0;">${ataCount} grupo(s) de reuniões aguardam ata${ataEvents > ataCount ? ` (${ataEvents} ocorrências no total)` : ''}.</p>`
      : ''
    const listHtml = `${summary}<ul style="margin: 0; padding-left: 18px; color: #495057; font-size: 13px; line-height: 1.6;">${rows}</ul>${moreNote}`
    // Deep-link target: /meetings (page lists pending). Includes anchor focus on latest_event_id of first group as best-effort.
    const focusId = topGroups[0]?.latest_event_id || ''
    const ataHref = focusId
      ? `${COMMS_ORIGIN}/meetings?event_id=${encodeURIComponent(focusId)}`
      : `${COMMS_ORIGIN}/meetings`
    ataHtml = docSection(
      `📝 Atas pendentes (${ataCount})`,
      '#c62828',
      listHtml,
      ataHref,
      'Publicar ata',
      'Reuniões da tribo, geral e liderança que ainda não têm ata publicada no ciclo atual.'
    )
  }

  // Attendance pending — per-event (no recurrence grouping).
  const attCount = Number(attendancePending.count || 0)
  let attHtml = ''
  if (attCount > 0) {
    const topEvents = Array.isArray(attendancePending.top_events) ? attendancePending.top_events : []
    const rows = topEvents.map((e: any) => {
      const eid = e.event_id || ''
      const href = eid
        ? `${COMMS_ORIGIN}/attendance?eventId=${encodeURIComponent(eid)}&action=register`
        : `${COMMS_ORIGIN}/attendance`
      return `<li style="margin-bottom: 4px;"><a href="${href}" style="color: #1976d2; text-decoration: none;"><strong>${escapeHtml(e.title || 'Sem título')}</strong></a> <span style="color: #868e96;">— ${escapeHtml(fmtDate(e.date))}</span></li>`
    }).join('')
    const moreNote = attCount > topEvents.length
      ? `<p style="color: #868e96; font-size: 12px; margin: 6px 0 0 0;">+${attCount - topEvents.length} evento(s) adicional(is).</p>`
      : ''
    const summary = `<p style="color: #495057; font-size: 12px; margin: 0 0 10px 0;">${attCount} reunião(ões) sem registro de presença no ciclo atual.</p>`
    const listHtml = `${summary}<ul style="margin: 0; padding-left: 18px; color: #495057; font-size: 13px; line-height: 1.6;">${rows}</ul>${moreNote}`
    const focusId = topEvents[0]?.event_id || ''
    const href = focusId
      ? `${COMMS_ORIGIN}/attendance?eventId=${encodeURIComponent(focusId)}&action=register`
      : `${COMMS_ORIGIN}/attendance`
    attHtml = docSection(
      `📋 Presenças não registradas (${attCount})`,
      '#f57c00',
      listHtml,
      href,
      'Marcar presença',
      'Reuniões passadas onde nenhum membro foi marcado como presente. Registre presença para reconhecer engajamento.'
    )
  }

  // Champion pending — per-event. Heuristic-only (no events.event_champion_waived column yet → false positives possible).
  const champCount = Number(championPending.count || 0)
  let champHtml = ''
  if (champCount > 0) {
    const topEvents = Array.isArray(championPending.top_events) ? championPending.top_events : []
    const rows = topEvents.map((e: any) => {
      const eid = e.event_id || ''
      const href = eid
        ? `${COMMS_ORIGIN}/admin/gamification?award_event_id=${encodeURIComponent(eid)}&surface=tribe`
        : `${COMMS_ORIGIN}/admin/gamification`
      return `<li style="margin-bottom: 4px;"><a href="${href}" style="color: #7b1fa2; text-decoration: none;"><strong>${escapeHtml(e.title || 'Sem título')}</strong></a> <span style="color: #868e96;">— ${escapeHtml(fmtDate(e.date))}</span></li>`
    }).join('')
    const moreNote = champCount > topEvents.length
      ? `<p style="color: #868e96; font-size: 12px; margin: 6px 0 0 0;">+${champCount - topEvents.length} evento(s) adicional(is).</p>`
      : ''
    const summary = `<p style="color: #495057; font-size: 12px; margin: 0 0 10px 0;">${champCount} reunião(ões) sem Champion conferido no ciclo atual.</p>`
    const listHtml = `${summary}<ul style="margin: 0; padding-left: 18px; color: #495057; font-size: 13px; line-height: 1.6;">${rows}</ul>${moreNote}<p style="color: #868e96; font-size: 11px; margin: 8px 0 0 0; font-style: italic;">Nem toda reunião precisa de Champion — se for o caso, ignore. (Marca de "dispensado" virá em release futuro.)</p>`
    const focusId = topEvents[0]?.event_id || ''
    const href = focusId
      ? `${COMMS_ORIGIN}/admin/gamification?award_event_id=${encodeURIComponent(focusId)}&surface=tribe`
      : `${COMMS_ORIGIN}/admin/gamification`
    champHtml = docSection(
      `🏆 Champions ainda não conferidos (${champCount})`,
      '#7b1fa2',
      listHtml,
      href,
      'Conferir Champion',
      'Reuniões passadas onde ninguém recebeu Champion. Reconheça contribuições para sustentar engajamento.'
    )
  }

  const docHygieneAny = ataCount + attCount + champCount > 0

  return `
        <div style="background: white; border: 1px solid #e9ecef; border-radius: 8px; padding: 20px; margin-bottom: 16px; text-align: center;">
          <div style="font-size: 11px; color: #868e96; margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.5px;">Tribe Health</div>
          <div style="font-size: 36px; font-weight: 700; color: ${healthColor};">${healthPct}%</div>
          <div style="font-size: 11px; color: #868e96; margin-top: 4px;">% de cards ativos com baseline definido</div>
        </div>

        <div style="background: white; border: 1px solid #e9ecef; border-radius: 8px; overflow: hidden; margin-bottom: 16px;">
          <div style="background: #003B5C; padding: 10px 14px;">
            <h3 style="color: white; font-size: 13px; margin: 0; font-weight: 600;">📊 Indicadores agregados</h3>
          </div>
          <table style="width: 100%; border-collapse: collapse;">
            ${statRow('Cards atrasados', overdue, overdue > 0 ? '#d32f2f' : '#868e96')}
            ${statRow('Membros com cards atrasados', membersOverdue, membersOverdue > 0 ? '#d32f2f' : '#868e96')}
            ${statRow('Cards vencendo nos próximos 7 dias', dueNext, dueNext > 0 ? '#f57c00' : '#868e96')}
            ${statRow('Cards sem assignee', noAssignee, noAssignee > 0 ? '#f57c00' : '#868e96')}
            ${statRow('Cards sem data de entrega', noDate, noDate > 0 ? '#f57c00' : '#868e96')}
            ${statRow('Cards concluídos esta semana', completed, completed > 0 ? '#388e3c' : '#868e96')}
          </table>
        </div>

        ${docHygieneAny ? `
        <div style="margin: 0 0 8px 0;">
          <h2 style="color: #003B5C; font-size: 14px; margin: 0 0 4px 0; font-weight: 700;">Documentação pendente</h2>
          <p style="color: #868e96; font-size: 11px; margin: 0 0 12px 0;">Itens do ciclo atual que aguardam ação do líder ou delegado.</p>
        </div>
        ${ataHtml}
        ${attHtml}
        ${champHtml}
        ` : `
        <div style="background: #e8f5e9; border-left: 4px solid #388e3c; padding: 12px 14px; margin: 0 0 16px 0; border-radius: 4px;">
          <p style="color: #1b5e20; font-size: 12px; margin: 0; line-height: 1.5;">
            <strong>✓ Documentação em dia.</strong> Nenhuma ata, presença ou Champion pendente no ciclo atual. 🎉
          </p>
        </div>
        `}`
}

// #1424 Fase C: page frame shared by both shapes. The privacy note, portfolio
// CTA and footer appear ONCE per email, never once per initiative.
function leaderDigestFrame(headerHtml: string, sectionsHtml: string, whyHtml: string): string {
  return `
    <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 640px; margin: 0 auto; background: #f8f9fa;">
      ${headerHtml}
      <div style="padding: 20px 16px;">
        ${sectionsHtml}

        <div style="background: #fff8e1; border-left: 4px solid #ffc107; padding: 12px 14px; margin: 0 0 16px 0; border-radius: 4px;">
          <p style="color: #6b4e00; font-size: 12px; margin: 0; line-height: 1.5;">
            <strong>Privacy-preserving:</strong> indicadores de cards mostram apenas contadores agregados — sem nomes ou títulos. Para detalhe abra o portfolio do board.
          </p>
        </div>

        <div style="text-align: center; margin: 24px 0 0 0;">
          <a href="${COMMS_ORIGIN}/admin/portfolio" style="display: inline-block; background: #003B5C; color: white; padding: 12px 28px; text-decoration: none; border-radius: 8px; font-size: 14px; font-weight: 600;">Abrir portfolio</a>
        </div>
        <p style="color: #adb5bd; font-size: 11px; margin: 24px 0 0 0; line-height: 1.5; text-align: center;">
          ${whyHtml}
          <a href="${COMMS_ORIGIN}/settings/notifications" style="color: #6c757d;">Preferências de notificação</a>.
        </p>
      </div>
      <div style="padding: 16px; text-align: center; font-size: 11px; color: #868e96; background: white; border-top: 1px solid #e9ecef;">
        <p>Núcleo de Estudos e Pesquisa em IA &amp; GP</p>
      </div>
    </div>`
}

// #1424 Fase C — leader digest entry point. Two payload shapes:
//
//   v2 (aggregated, current): { version: 2, initiative_count, initiatives: [ <per-initiative payload>, … ] }
//     One email covering every initiative the leader runs. Emitted by
//     generate_weekly_leader_digest_cron since migration 20260805000490.
//
//   v1 (legacy, single): the per-initiative payload itself, at top level.
//     Kept because rows queued before that migration may still be pending, and
//     because get_weekly_initiative_digest output is consumed elsewhere.
//
// WHY v2 exists: the cron used to insert one row per (initiative, leader) — 40
// pairs for 20 leaders. Fase A then deduped rich digests to the newest row per
// type per recipient, so a leader of 8 initiatives got 1 email and silently
// lost the other 7 summaries. Aggregating at the producer keeps one email per
// leader AND all of their initiatives in it.
function buildWeeklyTribeDigestLeaderHtml(notification: any): string {
  let payload: any = {}
  try { payload = JSON.parse(notification.body || '{}') } catch { payload = {} }

  const list: any[] = Array.isArray(payload?.initiatives) ? payload.initiatives : []

  // One initiative renders identically in both shapes — a leader of a single
  // initiative sees no change from the aggregation. `list.length === 0` covers
  // v1 rows (and a failed parse, where payload is {}).
  const solo = list.length === 0 ? payload : (list.length === 1 ? list[0] : null)
  if (solo) {
    const meta = leaderInitiativeMeta(solo)
    const header = `
      <div style="background: #003B5C; padding: 24px 20px; text-align: center;">
        <h1 style="color: white; font-size: 20px; margin: 0;">Resumo da ${meta.kindCap} ${escapeHtml(meta.name)}</h1>
        <p style="color: #b8d8e8; font-size: 12px; margin: 8px 0 0 0;">Visão de líder · ${meta.activeMembers} membros ativos</p>
      </div>`
    const why = `Você recebe este resumo porque é líder da ${meta.kindLower} ${escapeHtml(meta.name)}.`
    return leaderDigestFrame(header, buildLeaderInitiativeBodyHtml(solo), why)
  }

  // v2 multi: one titled block per initiative, in the order the producer sent
  // them (cron orders by kind then title, so the reading order is stable).
  const metas = list.map(leaderInitiativeMeta)
  const totalMembers = metas.reduce((acc, m) => acc + m.activeMembers, 0)
  const header = `
      <div style="background: #003B5C; padding: 24px 20px; text-align: center;">
        <h1 style="color: white; font-size: 20px; margin: 0;">Resumo semanal de liderança</h1>
        <p style="color: #b8d8e8; font-size: 12px; margin: 8px 0 0 0;">Visão de líder · ${list.length} iniciativas · ${totalMembers} membros ativos</p>
      </div>`
  const index = `
        <div style="background: white; border: 1px solid #e9ecef; border-radius: 8px; padding: 14px 16px; margin: 0 0 20px 0;">
          <p style="color: #495057; font-size: 12px; margin: 0 0 8px 0;">Este e-mail reúne as ${list.length} iniciativas que você lidera:</p>
          <ol style="margin: 0; padding-left: 20px; color: #003B5C; font-size: 13px; line-height: 1.7;">
            ${metas.map(m => `<li><strong>${escapeHtml(m.name)}</strong> <span style="color: #868e96;">· ${m.kindCap}</span></li>`).join('')}
          </ol>
        </div>`
  const blocks = list.map((p, i) => {
    const m = metas[i]
    return `
        <div style="border-top: 3px solid #003B5C; margin: 0 0 12px 0; padding: 16px 0 0 0;">
          <h2 style="color: #003B5C; font-size: 16px; margin: 0 0 2px 0; font-weight: 700;">${i + 1}. ${escapeHtml(m.name)}</h2>
          <p style="color: #868e96; font-size: 11px; margin: 0 0 14px 0;">${m.kindCap} · ${m.activeMembers} membros ativos</p>
        </div>
        ${buildLeaderInitiativeBodyHtml(p)}`
  }).join('')
  const why = `Você recebe este resumo porque lidera ${list.length} iniciativas na plataforma.`
  return leaderDigestFrame(header, index + blocks, why)
}

// #2580 regra 4: resumo diario da gestao. Duas partes: os alertas da varredura da plataforma ainda nao enviados
// por e-mail, e os avisos operacionais que ficaram so no sino desde o ultimo resumo.
function buildManagementDailyDigestHtml(notification: any): string {
  let payload: any = {}
  try { payload = JSON.parse(notification.body || '{}') } catch { payload = {} }
  const alerts: any[] = Array.isArray(payload.alerts) ? payload.alerts : []
  const items: any[] = Array.isArray(payload.items) ? payload.items : []
  const openCount = Number(payload.open_count || 0)
  const resolved24h = Number(payload.resolved_24h || 0)

  const alertsHtml = alerts.length === 0 ? '' : `
        <div style="background: white; border: 1px solid #e9ecef; border-radius: 8px; margin: 0 0 16px 0; overflow: hidden;">
          <div style="background: #c62828; padding: 10px 14px;">
            <h3 style="color: white; font-size: 13px; margin: 0; font-weight: 600;">🚨 Alertas da plataforma <span style="opacity: 0.85;">(${alerts.length})</span></h3>
          </div>
          <ul style="margin: 0; padding: 12px 16px 12px 34px; color: #495057; font-size: 13px; line-height: 1.6;">
            ${alerts.map((a) => `<li><strong>[${escapeHtml(String(a.severity || '').toUpperCase())}]</strong> ${escapeHtml(a.title)}</li>`).join('')}
          </ul>
        </div>`

  const itemsHtml = items.length === 0 ? '' : `
        <div style="background: white; border: 1px solid #e9ecef; border-radius: 8px; margin: 0 0 16px 0; overflow: hidden;">
          <div style="background: #003B5C; padding: 10px 14px;">
            <h3 style="color: white; font-size: 13px; margin: 0; font-weight: 600;">🔔 Avisos operacionais <span style="opacity: 0.85;">(${items.length})</span></h3>
          </div>
          <ul style="margin: 0; padding: 12px 16px 12px 34px; color: #495057; font-size: 13px; line-height: 1.6;">
            ${items.map((x) => `<li><strong>${escapeHtml(x.title)}</strong>${x.body ? `: ${escapeHtml(String(x.body).slice(0, 240))}${String(x.body).length > 240 ? '…' : ''}` : ''}${x.link ? ` <a href="${COMMS_ORIGIN}${escapeHtml(x.link)}" style="color: #1976d2;">abrir</a>` : ''}</li>`).join('')}
          </ul>
        </div>`

  return `
    <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 640px; margin: 0 auto; background: #f8f9fa;">
      <div style="background: #003B5C; padding: 24px 20px; text-align: center;">
        <h1 style="color: white; font-size: 20px; margin: 0;">Resumo diário da gestão</h1>
        <p style="color: #b8d8e8; font-size: 12px; margin: 8px 0 0 0;">${openCount} alerta(s) em aberto · ${resolved24h} resolvido(s) nas últimas 24 horas</p>
      </div>
      <div style="padding: 20px 16px;">
        ${alertsHtml}
        ${itemsHtml}
        <div style="text-align: center; margin: 24px 0 0 0;">
          <a href="${COMMS_ORIGIN}/admin" style="display: inline-block; background: #003B5C; color: white; padding: 12px 28px; text-decoration: none; border-radius: 8px; font-size: 14px; font-weight: 600;">Abrir o painel</a>
        </div>
        <p style="color: #adb5bd; font-size: 11px; margin: 24px 0 0 0; line-height: 1.5; text-align: center;">
          Você recebe este resumo porque administra a plataforma. Alerta crítico continua chegando na hora.
        </p>
      </div>
    </div>`
}

// Helper used only by ata section: when 1-2 groups, list itself is enough;
// when 3+ groups, the explicit total improves scanability.
function isAtaSummaryNeeded(countGroups: number, countEvents: number): boolean {
  return countGroups >= 3 || countEvents > countGroups
}

function buildHtml(notification: any, recipientEmail?: string): string {
  if (notification.type === WEEKLY_MEMBER_DIGEST_TYPE) {
    return buildWeeklyMemberDigestHtml(notification)
  }
  if (notification.type === WEEKLY_TRIBE_DIGEST_LEADER_TYPE) {
    return buildWeeklyTribeDigestLeaderHtml(notification)
  }
  if (notification.type === MANAGEMENT_DAILY_DIGEST_TYPE) {
    return buildManagementDailyDigestHtml(notification)
  }
  const isGovernance = GOVERNANCE_TYPES.has(notification.type)
  const isDigest = DIGEST_TYPES.has(notification.type)
  const isOnboardingPrep = ONBOARDING_PREP_TYPES.has(notification.type)
  const ctaLabel = isDigest ? 'Abrir meu workspace' : isGovernance ? 'Revisar e assinar' : isOnboardingPrep ? 'Ir para meu espaço' : 'Ver na plataforma'
  const deadlineBlock = isGovernance
    ? `<div style="background: #fff8e1; border-left: 4px solid #ffc107; padding: 10px 14px; margin: 0 0 16px 0; border-radius: 4px;">
         <p style="color: #6b4e00; font-size: 12px; margin: 0; line-height: 1.5;">
           <strong>Prazo sugerido:</strong> 15 dias corridos. Este e um processo de governanca com peso legal; sua assinatura confirma ciencia ou aprovacao conforme o gate.
         </p>
       </div>`
    : ''
  const bodyHtml = isDigest
    ? formatDigestBody(notification.body || '')
    : LINK_LIST_BODY_TYPES.has(notification.type)
      ? formatLinkListBody(notification.body || '')
      : `<p style="color: #495057; font-size: 14px; line-height: 1.6; margin: 0 0 16px 0;">${escapeHtml(notification.body)}</p>`
  const optOutBlock = isDigest
    ? `<p style="color: #adb5bd; font-size: 11px; margin: 16px 0 0 0; line-height: 1.4;">
         Deseja parar de receber este resumo? Ajuste em <a href="${COMMS_ORIGIN}/profile" style="color: #6c757d;">preferencias de notificacao</a>.
       </p>`
    : ''

  // F6 #740 — "como entrar" block for approval emails: which email to log in with +
  // direct workspace link. Defends against the OAuth-email != VEP-email confusion.
  const prepBlock = isOnboardingPrep
    ? `<div style="background: #e8f4f8; border-left: 4px solid #003B5C; padding: 12px 16px; margin: 0 0 16px 0; border-radius: 4px;">
         <p style="color: #003B5C; font-size: 13px; margin: 0 0 6px 0; font-weight: 600;">Como acessar a plataforma</p>
         ${recipientEmail ? `<p style="color: #495057; font-size: 13px; line-height: 1.6; margin: 0 0 6px 0;">Entre em <a href="${COMMS_ORIGIN}/workspace" style="color: #003B5C; font-weight: 600;">nucleoia.pmigo.org.br</a> usando este e-mail: <strong style="color: #003B5C;">${escapeHtml(recipientEmail)}</strong>.</p>
         <p style="color: #6c757d; font-size: 12px; line-height: 1.5; margin: 0;">Se você normalmente entra com Google, LinkedIn ou Microsoft em outro e-mail, use a opção <strong>"Vincular minha conta"</strong> na plataforma para conectar seu login a este cadastro.</p>` : `<p style="color: #495057; font-size: 13px; line-height: 1.6; margin: 0;">Entre em <a href="${COMMS_ORIGIN}/workspace" style="color: #003B5C; font-weight: 600;">nucleoia.pmigo.org.br</a> e siga seu checklist de onboarding.</p>`}
       </div>`
    : ''

  // For approval emails without an explicit link, default the CTA to the workspace.
  // Guard the leading slash so a future RPC that omits it can't yield a malformed URL.
  const safeLink = notification.link
    ? (notification.link.startsWith('/') ? notification.link : `/${notification.link}`)
    : null
  const ctaHref = safeLink
    ? `${COMMS_ORIGIN}${safeLink}`
    : isOnboardingPrep ? `${COMMS_ORIGIN}/workspace` : ''

  return `
    <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <div style="background: #003B5C; padding: 20px; text-align: center;">
        <h1 style="color: white; font-size: 18px; margin: 0;">Nucleo IA &amp; GP</h1>
      </div>
      <div style="padding: 24px; background: #f8f9fa; border: 1px solid #e9ecef;">
        <h2 style="color: #003B5C; font-size: 16px; margin: 0 0 12px 0;">${escapeHtml(notification.title)}</h2>
        ${bodyHtml}
        ${prepBlock}
        ${deadlineBlock}
        ${ctaHref ? `<a href="${ctaHref}" style="display: inline-block; background: #003B5C; color: white; padding: 10px 20px; text-decoration: none; border-radius: 8px; font-size: 14px; font-weight: 600;">${ctaLabel}</a>` : ''}
        ${optOutBlock}
      </div>
      <div style="padding: 16px; text-align: center; font-size: 11px; color: #868e96;">
        <p>Nucleo de Estudos e Pesquisa em IA &amp; GP</p>
        <p>Enviado automaticamente pela plataforma. <a href="${COMMS_ORIGIN}/profile" style="color: #003B5C;">Gerir preferencias</a></p>
      </div>
    </div>`
}

// #1424: subject line for a single notification. IP ratification types carry a
// specific title (doc + version + action + submitter); other types fall back to
// the generic TYPE_SUBJECTS label.
function subjectFor(n: any): string {
  const isIpRatif = n.type?.startsWith('ip_ratification_')
  return isIpRatif
    ? `${n.title} — Nucleo IA & GP`
    : `${TYPE_SUBJECTS[n.type] || n.title} — Nucleo IA & GP`
}

// #1424 Fase A: one email listing N simple notifications for a single recipient.
// Each item keeps its own title + body + deep-link CTA. Rich digests and
// prep/governance types are NOT routed here — they render individually.
function buildCoalescedHtml(items: any[]): string {
  const rows = items.map(n => {
    const safeLink = n.link ? (n.link.startsWith('/') ? n.link : `/${n.link}`) : null
    const ctaHref = safeLink ? `${COMMS_ORIGIN}${safeLink}` : ''
    const label = TYPE_SUBJECTS[n.type] || n.title
    return `
      <div style="background: white; border: 1px solid #e9ecef; border-radius: 8px; padding: 14px 16px; margin: 0 0 12px 0;">
        <h3 style="color: #003B5C; font-size: 14px; margin: 0 0 6px 0;">${escapeHtml(label)}</h3>
        <p style="color: #495057; font-size: 13px; line-height: 1.6; margin: 0 0 ${ctaHref ? '10px' : '0'} 0;">${escapeHtml(n.body)}</p>
        ${ctaHref ? `<a href="${ctaHref}" style="display: inline-block; background: #003B5C; color: white; padding: 8px 16px; text-decoration: none; border-radius: 6px; font-size: 12px; font-weight: 600;">Ver na plataforma</a>` : ''}
      </div>`
  }).join('')
  return `
    <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #f8f9fa;">
      <div style="background: #003B5C; padding: 20px; text-align: center;">
        <h1 style="color: white; font-size: 18px; margin: 0;">Nucleo IA &amp; GP</h1>
        <p style="color: #b8d8e8; font-size: 12px; margin: 8px 0 0 0;">Você tem ${items.length} novas notificações</p>
      </div>
      <div style="padding: 20px 16px;">
        ${rows}
      </div>
      <div style="padding: 16px; text-align: center; font-size: 11px; color: #868e96;">
        <p>Nucleo de Estudos e Pesquisa em IA &amp; GP</p>
        <p>Enviado automaticamente pela plataforma. <a href="${COMMS_ORIGIN}/profile" style="color: #003B5C;">Gerir preferencias</a></p>
      </div>
    </div>`
}

Deno.serve(async (req) => {
  // #1513 — caller auth: service-role only.
  //
  // Measured live 2026-07-28: version 34, verify_jwt=false, and the handler
  // signature was `(_req)` — the request was discarded, so the EF had NO caller
  // check of any kind and was reachable unauthenticated from the public
  // internet. An anonymous POST could (a) force-drain the transactional queue
  // on demand, burning the Resend daily quota this lane shares with the
  // campaign lane (#1424 was a real incident), and (b) read member e-mail
  // addresses straight out of the response, which echoes them in `errors[]`.
  //
  // The sole legitimate caller is pg_cron jobid 9 (*/5 * * * *), which sends the
  // vault-stored `service_role_key`. That key is NOT the env key Supabase
  // injects here, so the literal fast-path misses and isServiceRoleToken falls
  // through to the PostgREST signature probe (#738) — the same path already
  // carrying 4 other cron-driven gated EFs in production, which is why this
  // gate is non-breaking. A forged token claiming `service_role` fails the
  // probe.
  //
  // Placed as the first statement in the handler: fail-closed BEFORE the Resend
  // key is read, before any DB client exists, and before any row is fetched.
  if (!(await isServiceRoleToken(SUPABASE_URL, bearerFrom(req)))) {
    return new Response(
      JSON.stringify({ error: 'unauthorized', detail: 'service-role only' }),
      { status: 401, headers: { 'Content-Type': 'application/json' } },
    )
  }

  try {
    const url = SUPABASE_URL
    const srk = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    const rkey = Deno.env.get('RESEND_API_KEY') ?? ''
    const from = Deno.env.get('RESEND_FROM_ADDRESS') || 'nucleoia@pmigo.org.br'

    if (!rkey) return new Response(JSON.stringify({ error: 'No RESEND_API_KEY' }), { status: 500 })

    const sb = createClient<any, "public", any>(url, srk, { auth: { autoRefreshToken: false, persistSession: false } })

    // #2580: the hub's daily cap and today's hub sends, both from the database. If either cannot be
    // read, send nothing this run: a cap that cannot be read protects nothing.
    const { data: capData, error: capErr } = await sb.rpc('email_daily_cap')
    const { data: sentData, error: sentErr } = await sb.rpc('email_sends_today')
    if (capErr || sentErr || typeof capData !== 'number' || typeof sentData !== 'number') {
      return new Response(JSON.stringify({ sent: 0, error: 'email_cap_unreadable', detail: capErr?.message ?? sentErr?.message ?? 'no value' }), { status: 503 })
    }
    const dailyCap = capData
    const sentToday = sentData
    const dailyBudget = Math.max(0, dailyCap - sentToday)

    if (dailyBudget <= 0) {
      await sb.rpc('email_cap_reached', { p_lane: 'notificacoes' })
      return new Response(JSON.stringify({ sent: 0, capped: true, sentToday, cap: dailyCap, message: 'Daily send cap reached — deferring to next run/day' }))
    }

    // ADR-0022 W1: route by delivery_mode = 'transactional_immediate'. Catalog
    // drives routing; EF stays type-agnostic. email_sent_at IS NULL is the guard
    // (no time window — fix p34). #1424: fetch raised 50 → 200 so a recipient's
    // burst of same-event rows lands in one run and coalesces; actual sends stay
    // bounded by dailyBudget below.
    const { data: notifications, error: fetchErr } = await sb
      .from('notifications')
      .select('id, recipient_id, type, title, body, link, created_at')
      .eq('delivery_mode', TRANSACTIONAL_DELIVERY_MODE)
      .is('email_sent_at', null)
      .order('created_at', { ascending: true })
      .limit(200)

    if (fetchErr) throw fetchErr
    if (!notifications?.length) {
      return new Response(JSON.stringify({ sent: 0, message: 'No pending notifications', sentToday, dailyBudget }))
    }

    // #1424: batch-load recipients (email/name/suppress pref) + preferences in 2
    // queries instead of 3 per notification row (was N×3 round-trips).
    const recipientIds = [...new Set(notifications.map(n => n.recipient_id).filter(Boolean))]
    const { data: memberRows } = await sb
      .from('members')
      .select('id, email, name, notify_delivery_mode_pref')
      .in('id', recipientIds)
    const memberById = new Map((memberRows ?? []).map((m: any) => [m.id, m]))
    const { data: prefRows } = await sb
      .from('notification_preferences')
      .select('member_id, muted_types')
      .in('member_id', recipientIds)
    const prefByMember = new Map((prefRows ?? []).map((p: any) => [p.member_id, p]))

    // Group by recipient, applying per-notification opt-out filters (muted_types +
    // suppress_all, with the candidate-facing operational bypass).
    const groups = new Map<string, any[]>()
    for (const notif of notifications) {
      const member = memberById.get(notif.recipient_id)
      if (!member?.email) continue
      const prefs = prefByMember.get(notif.recipient_id)
      if (prefs?.muted_types?.includes(notif.type)) continue

      // ADR-0022 Amendment D Leaf 6 (p228 #260): candidate-facing operational
      // selection emails BYPASS suppress_all per PM D-sel-4. Lock-step with SQL
      // helper public._is_operational_candidate_facing(text). Update both sides
      // together (guarded by adr-0022-delivery-mode contract test).
      const isOperationalCandidateFacing = OPERATIONAL_CANDIDATE_FACING.has(notif.type)
      if (member.notify_delivery_mode_pref === 'suppress_all' && !isOperationalCandidateFacing) continue

      if (!groups.has(notif.recipient_id)) groups.set(notif.recipient_id, [])
      groups.get(notif.recipient_id)!.push(notif)
    }

    // #2130 E-b: endereco suprimido (reclamacao, supressao do provedor ou bounce permanente sem entrega depois) nao
    // recebe e-mail; o aviso continua no sino. A linha fica 'suppressed' com email_sent_at, para nao voltar a fila.
    // Sem conseguir ler a supressao, esta rodada nao envia nada e o cron tenta de novo na proxima.
    const suppressed = await suppressedAmong(sb, [...groups.keys()].map((id) => memberById.get(id)?.email), false)
    if (suppressed === null) {
      return new Response(JSON.stringify({ sent: 0, error: 'suppression_unreadable', sentToday, dailyBudget }), { status: 503 })
    }
    let suppressedRows = 0
    for (const [recipientId, items] of [...groups.entries()]) {
      if (!suppressed.has(normalizeEmail(memberById.get(recipientId).email))) continue
      await sb.from('notifications').update({
        email_sent_at: new Date().toISOString(),
        email_delivery_status: 'suppressed',
      }).in('id', items.map((n: any) => n.id))
      suppressedRows += items.length
      groups.delete(recipientId)
    }

    // #1424 Fase B: recipients with at least one urgent (non-low-priority)
    // notification are served first, so a tight daily budget favours
    // transactional/operational mail over digests. Earliest-created breaks ties.
    const orderedRecipients = [...groups.entries()].sort((a, b) => {
      const aUrgent = a[1].some((n: any) => !LOW_PRIORITY_TYPES.has(n.type)) ? 0 : 1
      const bUrgent = b[1].some((n: any) => !LOW_PRIORITY_TYPES.has(n.type)) ? 0 : 1
      if (aUrgent !== bUrgent) return aUrgent - bUrgent
      return new Date(a[1][0].created_at).getTime() - new Date(b[1][0].created_at).getTime()
    })

    // #2580 regra 1: quantos e-mails nao urgentes cada pessoa ja recebeu hoje (dia de Brasilia). Sem conseguir ler,
    // nao envia nada nao urgente nesta rodada: um limite que nao se le nao protege ninguem.
    const { data: perPersonData, error: perPersonErr } = await sb.rpc('email_people_sent_today', {
      p_member_ids: [...groups.keys()],
    })
    const perPersonReadable = !perPersonErr && perPersonData !== null && typeof perPersonData === 'object'
    const sentTodayByPerson: Record<string, number> = perPersonReadable ? perPersonData as Record<string, number> : {}
    const releaseOpen = perPersonReadable && hourInBrasilia(new Date()) >= RELEASE_HOUR_BRT

    let sent = 0
    let deferred = 0
    let deduped = 0
    let held = 0
    const errors: string[] = []
    const nowIso = new Date().toISOString()

    for (const [recipientId, items] of orderedRecipients) {
      const member = memberById.get(recipientId)
      if (!member?.email) continue

      // Dedup rich digests: a recipient sometimes has >1 of the SAME rich type in a
      // run (producer re-run / fan-out — audit: weekly_member_digest 2.2×/pessoa).
      // Send only the newest per type; mark the rest sent so they don't re-queue.
      const newestRichByType = new Map<string, any>()
      const richDupIds: string[] = []
      const kept: any[] = []
      for (const n of items) {
        if (!RICH_DIGEST_TYPES.has(n.type)) { kept.push(n); continue }
        const cur = newestRichByType.get(n.type)
        if (!cur || new Date(n.created_at).getTime() > new Date(cur.created_at).getTime()) {
          if (cur) richDupIds.push(cur.id)
          newestRichByType.set(n.type, n)
        } else {
          richDupIds.push(n.id)
        }
      }
      for (const n of newestRichByType.values()) kept.push(n)
      if (richDupIds.length) {
        // #2130 — estas linhas recebem `email_sent_at` SEM QUE NADA SEJA ENVIADO, de proposito (é a
        // dedup). Marca-las como 'accepted' faria o campo significar duas coisas, e um detector de
        // nao-entrega leria "aceito pelo provedor" onde nunca houve provedor.
        await sb.from('notifications').update({
          email_sent_at: nowIso,
          email_delivery_status: 'deduplicated',
        }).in('id', richDupIds)
        deduped += richDupIds.length
      }

      // Split: ALWAYS_INDIVIDUAL (rich digests + onboarding-prep + governance)
      // render one email each; everything else coalesces into one list email.
      const buildSends = (rows: any[]) => {
        const out: { ids: string[]; subject: string; html: string; idemKey: string }[] = []
        const coalesce = rows.filter((n: any) => !ALWAYS_INDIVIDUAL_TYPES.has(n.type))
        const individual = rows.filter((n: any) => ALWAYS_INDIVIDUAL_TYPES.has(n.type))
        if (coalesce.length === 1) {
          out.push({
            ids: [coalesce[0].id],
            subject: subjectFor(coalesce[0]),
            html: buildHtml(coalesce[0], member.email),
            idemKey: `critical-notification/${coalesce[0].id}`,
          })
        } else if (coalesce.length > 1) {
          const ids = coalesce.map((n: any) => n.id)
          const anchor = ids.slice().sort()[0]
          out.push({
            ids,
            subject: `Você tem ${coalesce.length} novas notificações — Nucleo IA & GP`,
            html: buildCoalescedHtml(coalesce),
            idemKey: `coalesced-notification/${recipientId}/${anchor}`,
          })
        }
        for (const n of individual) {
          out.push({
            ids: [n.id],
            subject: subjectFor(n),
            html: buildHtml(n, member.email),
            idemKey: `critical-notification/${n.id}`,
          })
        }
        return out
      }

      // #2580 regra 1: urgentes saem todos; do resto sai no maximo UM envio por pessoa por dia, e so a partir das 07h
      // de Brasilia. O primeiro da lista e o coalescido (onde caem os avisos com prazo); o que sobra fica pendente.
      const urgentRows = kept.filter((n: any) => URGENT_EMAIL_TYPES.has(n.type))
      const normalRows = kept.filter((n: any) => !URGENT_EMAIL_TYPES.has(n.type))
      const normalSends = buildSends(normalRows)
      const normalAllowed = releaseOpen && (sentTodayByPerson[recipientId] ?? 0) < 1
      const sends = [...buildSends(urgentRows), ...(normalAllowed ? normalSends.slice(0, 1) : [])]
      for (const s of (normalAllowed ? normalSends.slice(1) : normalSends)) held += s.ids.length

      for (const s of sends) {
        // Fase B: stop once this run has consumed the day's remaining budget.
        // Deferred rows keep email_sent_at NULL → next */5 run or next day.
        if (sent >= dailyBudget) { deferred += s.ids.length; continue }
        try {
          // Resend Idempotency-Key prevents duplicate sends on retry after a
          // successful API call.
          const res = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${rkey}`,
              'Content-Type': 'application/json',
              'Idempotency-Key': s.idemKey,
            },
            body: JSON.stringify({
              from: `Nucleo IA e GP <${from}>`,
              to: [member.email],
              subject: s.subject,
              html: s.html,
            }),
          })

          if (res.ok) {
            sent++
            // #2130 — o id devolvido no aceite era JOGADO FORA, e era a unica chave capaz de ligar
            // este envio ao desfecho que o webhook traz depois ("o provedor aceitou" e "a pessoa
            // recebeu" sao dois fatos com tempos diferentes). `?? null` importa: se o parse falhar,
            // o comportamento anterior fica preservado inteiro — nenhum ramo de DECISAO do envio
            // muda aqui, a captura e puramente aditiva.
            const accepted = await res.json().catch(() => ({} as Record<string, unknown>))
            // Mark every row this email covered as sent.
            await sb.from('notifications').update({
              email_sent_at: new Date().toISOString(),
              resend_id: (accepted as { id?: string })?.id ?? null,
              email_delivery_status: 'accepted',
            }).in('id', s.ids)
          } else {
            const err = await res.json().catch(() => ({}))
            errors.push(`${member.email}: ${err.message || res.status}`)
          }
        } catch (e) {
          errors.push(`${member.email}: ${String(e)}`)
        }
      }
    }

    // #2580: the run ran out of budget mid-way, so the cap was hit today.
    if (deferred > 0) await sb.rpc('email_cap_reached', { p_lane: 'notificacoes' })

    return new Response(JSON.stringify({
      sent, deferred, deduped, held, suppressed: suppressedRows, release_open: releaseOpen,
      recipients: orderedRecipients.length,
      totalRows: notifications.length,
      sentToday, cap: dailyCap, dailyBudget,
      errors,
    }), {
      headers: { 'Content-Type': 'application/json' },
    })
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e) }), { status: 500 })
  }
})
