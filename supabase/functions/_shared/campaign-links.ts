// #3432: marca de campanha (UTM) nos links do portal que saem em e-mail de comunicação em massa.
// Puro, sem Deno nem rede, para o send-campaign e para o teste.
//
// A marca diz só de QUAL CAMPANHA veio a visita, nunca de quem: nada aqui identifica o destinatário.
import { PORTAL_ORIGINS } from './comms-host.ts'

/** Só comunicação em massa. Acesso, seleção e onboarding levam link pessoal e não são campanha. */
const MASS_CATEGORIES = ['announcement', 'newsletter']

// Link com segredo ou de ação: não se mexe, nem para acrescentar parâmetro.
const SECRET_PARAM = /(^|[?&])(token|code|key|sig|signature|secret|utm_[a-z]+)=/i
const ACTION_PATH = /^\/(unsubscribe|oauth|mcp|api|claim|pmi-onboarding)(\/|$)/i

/** Rótulo da campanha: a origem do envio, ou o slug do modelo. Null = este envio não é campanha. */
export function campaignLabel(i: { category?: string | null; source?: unknown; templateSlug?: string | null }): string | null {
  if (!MASS_CATEGORIES.includes(i.category ?? '')) return null
  const source = typeof i.source === 'string' && i.source !== 'manual' ? i.source : ''
  const label = (source || i.templateSlug || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80)
  return label || null
}

/** Acrescenta a marca ao href dos links do portal. O texto visível e os links de fora não mudam. */
export function markCampaignLinks(html: string, label: string | null): string {
  if (!label) return html
  return html.replace(/(<a\b[^>]*?\shref=)(["'])([^"']+)\2/gi, (all, before: string, quote: string, href: string) => {
    const raw = href.replace(/&amp;/g, '&')
    let url: URL
    try { url = new URL(raw) } catch { return all }
    if (!PORTAL_ORIGINS.includes(url.origin)) return all
    if (SECRET_PARAM.test(url.search) || ACTION_PATH.test(url.pathname)) return all
    const hashAt = raw.indexOf('#')
    const base = hashAt < 0 ? raw : raw.slice(0, hashAt)
    const hash = hashAt < 0 ? '' : raw.slice(hashAt)
    const mark = `utm_source=email&utm_medium=email&utm_campaign=${encodeURIComponent(label)}`
    const marked = `${base}${base.includes('?') ? '&' : '?'}${mark}${hash}`
    return `${before}${quote}${marked.replace(/&/g, '&amp;')}${quote}`
  })
}
