// #3432: contador de visitas por campanha, sem identificação. Puro, para o navegador, a rota e o teste.
//
// O que sai daqui é rótulo da campanha, canal e página. Nada identifica quem visitou: a política de privacidade
// (seção 10) promete isso, então não acrescente IP, navegador, membro nem horário.

export interface CampaignVisit { campaign: string; source: string; path: string }

// Páginas internas, de ação ou com código pessoal no endereço não são contadas.
const SKIP = /^\/(admin|api|claim|interview-booking|mcp|me|oauth|pmi-onboarding|unsubscribe|verify)(\/|$)/;

/** Página sem idioma, sem parâmetro e sem identificador. Null = não contar. */
export function visitPath(pathname: string): string | null {
  const clean = pathname.toLowerCase().replace(/^\/(en|es)(?=\/|$)/, '').replace(/\/+$/, '') || '/';
  if (!clean.startsWith('/') || SKIP.test(clean)) return null;
  if (clean === '/') return '/';
  const parts = clean.slice(1).split('/').slice(0, 4).map((s) => {
    const opaque = /^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(s) || (s.length >= 20 && !s.includes('-'));
    return opaque || s.length > 60 || !/^[a-z0-9_-]+$/.test(s) ? ':id' : s;
  });
  const path = `/${parts.join('/')}`;
  return path.length <= 160 ? path : null;
}

/** A visita a contar, ou null quando o endereço não traz marca de campanha. */
export function campaignVisit(pathname: string, search: string): CampaignVisit | null {
  const params = new URLSearchParams(search);
  const campaign = (params.get('utm_campaign') || '').toLowerCase();
  const source = (params.get('utm_source') || '').toLowerCase();
  if (!/^[a-z0-9_-]{1,80}$/.test(campaign)) return null;
  const path = visitPath(pathname);
  return path ? { campaign, source: /^[a-z0-9_-]{1,40}$/.test(source) ? source : 'outro', path } : null;
}
