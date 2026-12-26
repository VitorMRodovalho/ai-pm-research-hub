import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Lang } from '../i18n/utils';
import type { ImpactData } from '../components/islands/ImpactPageIsland';

/**
 * #2553 PR 2: as leituras públicas da home, no servidor, com a chave anônima (o que o visitante pode ver).
 *
 * Cada loader devolve null quando a leitura falha, e a seção então diz que o bloco está indisponível ou some.
 * Nenhum número, rótulo ou link de reserva é escrito aqui: a fonte é o banco (decisões D3, D9 e cursos, GP 20/10/2026).
 * Prazo curto em cada chamada, para que um banco lento (#2758) não segure a página.
 */
const TIMEOUT_MS = 2000;

function anonClient(): SupabaseClient {
  return createClient(import.meta.env.PUBLIC_SUPABASE_URL, import.meta.env.PUBLIC_SUPABASE_ANON_KEY, {
    auth: { persistSession: false },
  });
}

async function rpcOnce<T>(name: string): Promise<T | null> {
  try {
    const { data, error } = await anonClient().rpc(name).abortSignal(AbortSignal.timeout(TIMEOUT_MS));
    return error || data === null || data === undefined ? null : (data as T);
  } catch {
    return null;
  }
}

// Duas seções da home leem a mesma RPC (as linhas, na lista e na agenda). Uma leitura boa vale 60 s no módulo; falha
// não fica guardada, para a próxima requisição tentar de novo.
// ⚠️ Guarde só o VALOR pronto, nunca a promessa em voo: no Worker, a leitura pertence à requisição que a abriu. Se
// aquele visitante sai antes do fim, quem espera a mesma promessa trava, e a página chega cortada com status 200.
const CACHE_MS = 60 * 1000;
const cache = new Map<string, { at: number; value: unknown }>();

async function rpc<T>(name: string): Promise<T | null> {
  const hit = cache.get(name);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value as T;
  const result = await rpcOnce<T>(name);
  if (result !== null) cache.set(name, { at: Date.now(), value: result });
  return result;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const shortLang = (lang: Lang) => (lang === 'en-US' ? 'en' : lang === 'es-LATAM' ? 'es' : 'pt');

// ── Metas (exec_portfolio_health) ────────────────────────────────────────────────────────────────────────────────
export type GoalUnit = 'count' | 'percent' | 'hours';
export interface HomeGoal {
  key: string;
  label: string;
  /** null quando o cálculo não devolveu número: a meta continua na tela, como "dado indisponível". */
  current: number | null;
  target: number | null;
  unit: GoalUnit;
}

// D9: nenhuma meta sai da tela. Toda linha que a RPC devolve vira um item, sem filtro por valor: um filtro
// aqui seria exatamente o que esconderia uma meta atrasada no dia em que o cálculo dela quebrasse.
export async function loadHomeGoals(lang: Lang): Promise<HomeGoal[] | null> {
  const rows = await rpc<unknown[]>('exec_portfolio_health');
  if (!Array.isArray(rows)) return null;
  const l = shortLang(lang);
  const goals = rows
    .map((r) => (r ?? {}) as Record<string, any>)
    .sort((a, b) => (Number(a.display_order) || 0) - (Number(b.display_order) || 0))
    .map((r, i) => ({
      key: String(r.metric_key ?? `meta-${i + 1}`),
      label: String(r.label?.[l] ?? r.label?.pt ?? r.metric_key ?? ''),
      current: isNum(r.current) ? r.current : null,
      target: isNum(r.target) && r.target > 0 ? r.target : null,
      unit: (['percent', 'hours'].includes(r.unit) ? r.unit : 'count') as GoalUnit,
    }));
  return goals.length ? goals : null;
}

// ── O que completa as metas (GP 19/11/2026) ──────────────────────────────────────────────────────────────────────
// A meta da curadoria fica como está, e logo abaixo dela vêm as publicações do ano com avaliação externa, em quebra
// (get_public_publication_outcomes). A meta de capítulos ganha a nota de quantos têm acordo assinado (get_chapter_metrics,
// a mesma base do hero). Leitura que falha devolve null, e a linha ou a nota não aparecem: nunca número de reserva.
export interface PublicationOutcomes {
  published: number;
  presented: number;
  presentedCongress: number;
  presentedChapterEvent: number;
  underEvaluation: number;
}

export async function loadPublicationOutcomes(): Promise<PublicationOutcomes | null> {
  const d = await rpc<Record<string, unknown>>('get_public_publication_outcomes');
  const keys = ['published', 'presented', 'presented_congress', 'presented_chapter_event', 'under_evaluation'];
  if (!d || !keys.every((k) => isNum(d[k]))) return null;
  const n = d as Record<string, number>;
  return {
    published: n.published,
    presented: n.presented,
    presentedCongress: n.presented_congress,
    presentedChapterEvent: n.presented_chapter_event,
    underEvaluation: n.under_evaluation,
  };
}

export interface ChapterAgreements { engaged: number; signed: number; unsigned: number; }

export async function loadChapterAgreements(): Promise<ChapterAgreements | null> {
  const d = await rpc<Record<string, unknown>>('get_chapter_metrics');
  if (!d || !isNum(d.engaged) || !isNum(d.signed) || d.signed > d.engaged) return null;
  return { engaged: d.engaged, signed: d.signed, unsigned: d.engaged - d.signed };
}

// Onde cada complemento entra. As chaves moram aqui, e não na seção: a seção desenha toda meta que a RPC devolve, sem
// mapa por meta (kpi-portfolio-health, #2553 D9). Uma chave que some da RPC só tira a nota, nunca a meta.
export const PUBLICATIONS_AFTER_GOAL = 'articles_published';
export type GoalNote = { kind: 'chapters' } | { kind: 'impactHours' };
const GOAL_NOTES: Record<string, GoalNote> = {
  chapters_participating: { kind: 'chapters' },
  impact_hours: { kind: 'impactHours' },
};
export const goalNote = (key: string): GoalNote | null => GOAL_NOTES[key] ?? null;

/** atingida = igual ao alvo; superada = acima; atrás = abaixo (a barra mostra o real); sem número = indisponível. */
export function goalState(g: Pick<HomeGoal, 'current' | 'target'>): 'surpassed' | 'met' | 'behind' | 'unavailable' {
  if (g.current === null || g.target === null) return 'unavailable';
  return g.current > g.target ? 'surpassed' : g.current === g.target ? 'met' : 'behind';
}

// ── Cursos da trilha (get_trail_courses) ─────────────────────────────────────────────────────────────────────────
export type CourseTier = 'core' | 'specialty' | 'complementary' | 'master';
export interface PublicCourse {
  code: string;
  name: string;
  tier: CourseTier;
  url: string;
  isTrail: boolean;
  freeFor: 'everyone' | 'pmi_members' | null;
}

export async function loadTrailCourses(): Promise<PublicCourse[] | null> {
  const rows = await rpc<unknown[]>('get_trail_courses');
  if (!Array.isArray(rows)) return null;
  const courses = rows
    .map((r) => r as Record<string, any>)
    .filter((r) => typeof r.code === 'string' && typeof r.name === 'string' && /^https:\/\//.test(String(r.url ?? ''))
      && ['core', 'specialty', 'complementary', 'master'].includes(r.tier))
    .map((r) => ({
      code: r.code as string,
      name: r.name as string,
      tier: r.tier as CourseTier,
      url: r.url as string,
      isTrail: r.is_trail === true,
      freeFor: r.free_for === 'everyone' || r.free_for === 'pmi_members' ? r.free_for : null,
    }));
  return courses.length ? courses : null;
}

// ── Mural PMI-CPMAI (get_public_cpmai_wall) ──────────────────────────────────────────────────────────────────────
export interface CpmaiWallEntry {
  name: string;
  certifiedYear: number | null;
  credlyUrl: string;
}

export async function loadCpmaiWall(): Promise<CpmaiWallEntry[] | null> {
  const rows = await rpc<unknown[]>('get_public_cpmai_wall');
  if (!Array.isArray(rows)) return null;
  return rows
    .map((r) => r as Record<string, any>)
    .filter((r) => typeof r.name === 'string' && /^https:\/\/(www\.)?credly\.com\//i.test(String(r.credly_url ?? '')))
    .map((r) => ({
      name: r.name as string,
      certifiedYear: isNum(r.certified_year) ? r.certified_year : null,
      credlyUrl: r.credly_url as string,
    }));
}

/** O ano corrente em Brasília, o mesmo que as metas usam como janela. */
export function currentYearBrt(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', year: 'numeric' }).format(now);
}

// ── Linhas de pesquisa (get_public_research_lines, DB-3) ─────────────────────────────────────────────────────────
export interface ResearchLineSlot { day_of_week: number; time_start: string; time_end: string | null }
export interface ResearchLine {
  id: number;
  name: string;
  quadrant: string;
  quadrantName: string;
  description: string;
  deliverables: string[];
  slots: ResearchLineSlot[];
  members: number;
  capacity: number;
}

const pickText = (v: unknown, l: string): string => {
  const o = v as Record<string, unknown> | null;
  const own = o?.[l];
  const pt = o?.pt;
  return typeof own === 'string' && own.trim() ? own.trim() : typeof pt === 'string' ? pt.trim() : '';
};
const pickList = (v: unknown, l: string): string[] => {
  const o = v as Record<string, unknown> | null;
  const own = o?.[l];
  const list = Array.isArray(own) && own.length ? own : o?.pt;
  return (Array.isArray(list) ? list : []).filter((x): x is string => typeof x === 'string' && x.trim() !== '');
};

export async function loadResearchLines(lang: Lang): Promise<ResearchLine[] | null> {
  const rows = await rpc<unknown[]>('get_public_research_lines');
  if (!Array.isArray(rows)) return null;
  const l = shortLang(lang);
  return rows
    .map((r) => (r ?? {}) as Record<string, any>)
    .filter((r) => Number.isInteger(r.tribe_id))
    .map((r) => ({
      id: r.tribe_id as number,
      name: pickText(r.name_i18n, l),
      quadrant: String(r.quadrant ?? ''),
      quadrantName: pickText(r.quadrant_name_i18n, l),
      description: pickText(r.description_i18n, l),
      deliverables: pickList(r.deliverables_i18n, l),
      slots: Array.isArray(r.slots) ? (r.slots as ResearchLineSlot[]) : [],
      members: isNum(r.members) ? r.members : 0,
      capacity: isNum(r.capacity) ? r.capacity : 0,
    }))
    .sort((a, b) => a.id - b.id);
}

// ── Campo de atuação de cada linha (get_public_line_fields; vazio = sem filtro por campo) ─────────────────────────
export interface LineField { tribeId: number; verticalId: string; verticalTitle: string }

export async function loadLineFields(): Promise<LineField[]> {
  const rows = await rpc<unknown[]>('get_public_line_fields');
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => (r ?? {}) as Record<string, any>)
    .filter((r) => Number.isInteger(r.tribe_id) && typeof r.vertical_id === 'string' && typeof r.vertical_title === 'string')
    .map((r) => ({ tribeId: r.tribe_id, verticalId: r.vertical_id, verticalTitle: r.vertical_title }));
}

/** Os campos de atuação (verticais ativas), para o filtro mostrar também campo ainda sem linha. */
export async function loadVerticals(): Promise<{ id: string; title: string }[]> {
  const rows = await rpc<unknown[]>('get_public_verticals');
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => (r ?? {}) as Record<string, any>)
    .filter((r) => typeof r.id === 'string' && typeof r.title === 'string')
    .map((r) => ({ id: r.id, title: r.title }));
}

// ── Quem faz, em contagem (get_public_home_team) e trilha (get_public_trail_summary) ─────────────────────────────
export type HomeTeam = Record<'management' | 'line_leaders' | 'initiative_leaders' | 'curators' | 'hub_members' | 'chapter_focal_points' | 'researchers', number>;
const TEAM_KEYS = ['management', 'line_leaders', 'initiative_leaders', 'curators', 'hub_members', 'chapter_focal_points', 'researchers'] as const;

export async function loadHomeTeam(): Promise<HomeTeam | null> {
  const data = await rpc<Record<string, unknown>>('get_public_home_team');
  if (!data || typeof data !== 'object') return null;
  if (!TEAM_KEYS.every((k) => isNum(data[k]))) return null;
  return Object.fromEntries(TEAM_KEYS.map((k) => [k, data[k] as number])) as HomeTeam;
}

export interface TrailSummary { population: number; trailCourses: number; completedAll: number; avgPct: number }

export async function loadTrailSummary(): Promise<TrailSummary | null> {
  const d = await rpc<Record<string, unknown>>('get_public_trail_summary');
  if (!d || ![d.population, d.trail_courses, d.completed_all, d.avg_pct].every(isNum)) return null;
  return { population: d.population as number, trailCourses: d.trail_courses as number, completedAll: d.completed_all as number, avgPct: d.avg_pct as number };
}

// ── Rostos: a liderança de cada linha (get_public_line_leaders) e "Quem faz" (get_public_team_faces) ──────────────
// Pertencimento (GP 26/10/2026): só aparece quem autorizou o uso da imagem na Cláusula 11 do Termo de Adesão e não
// revogou no perfil; a regra mora no banco (_member_has_image_consent). Aqui a foto passa por um segundo filtro: só o
// objeto de nome opaco avatars/<32 hex>.(jpg|png) do bucket member-photos vira imagem, servida pela rendição pequena
// do endpoint de transformação no host do próprio projeto. Qualquer outro endereço vira "sem foto".
export const FACE_PX = 40;
const OPAQUE_PHOTO_RE = /\/storage\/v1\/object\/public\/member-photos\/(avatars\/[0-9a-f]{32}\.(?:jpg|png))(?:\?t=(\d{1,16}))?$/;

/** A rendição de 2x o tamanho exibido, ou null quando a foto não é o objeto de nome opaco. */
export function facePhotoSrc(url: unknown): string | null {
  const m = typeof url === 'string' ? url.match(OPAQUE_PHOTO_RE) : null;
  if (!m) return null;
  const size = FACE_PX * 2;
  return `${import.meta.env.PUBLIC_SUPABASE_URL}/storage/v1/render/image/public/member-photos/${m[1]}`
    + `?width=${size}&height=${size}&resize=cover&quality=70${m[2] ? `&t=${m[2]}` : ''}`;
}

export interface LineLeader { name: string; photo: string | null; video: string | null }
const YOUTUBE_RE = /^https:\/\/(www\.)?(youtube\.com\/watch\?v=|youtu\.be\/)[A-Za-z0-9_-]{11}$/;

/** Por linha, quem lidera e consentiu: nome, foto opaca e vídeo de apresentação. Linha sem ninguém fica de fora. */
export async function loadLineLeaders(): Promise<Map<number, LineLeader[]>> {
  const rows = await rpc<unknown[]>('get_public_line_leaders');
  const byLine = new Map<number, LineLeader[]>();
  if (!Array.isArray(rows)) return byLine;
  for (const r of rows.map((x) => (x ?? {}) as Record<string, any>)) {
    if (!Number.isInteger(r.tribe_id) || typeof r.leader_name !== 'string' || !r.leader_name.trim()) continue;
    const entry: LineLeader = {
      name: r.leader_name.trim(),
      photo: facePhotoSrc(r.photo_url),
      video: typeof r.video_url === 'string' && YOUTUBE_RE.test(r.video_url) ? r.video_url : null,
    };
    byLine.set(r.tribe_id, [...(byLine.get(r.tribe_id) ?? []), entry]);
  }
  return byLine;
}

export interface TeamFace { name: string; photo: string }
export interface TeamFaces { faces: Partial<Record<keyof HomeTeam, TeamFace[]>>; focalChapters: string[] }
export const FACES_PER_GROUP = 8;

/** Até 8 rostos por grupo de "Quem faz", e os capítulos dos pontos focais (que não aparecem com rosto). */
export async function loadTeamFaces(): Promise<TeamFaces> {
  const data = await rpc<Record<string, any>>('get_public_team_faces');
  const faces: TeamFaces['faces'] = {};
  for (const key of TEAM_KEYS) {
    if (key === 'chapter_focal_points') continue;
    const list = Array.isArray(data?.faces?.[key]) ? (data!.faces[key] as unknown[]) : [];
    faces[key] = list
      .map((f) => (f ?? {}) as Record<string, any>)
      .map((f) => ({ name: typeof f.name === 'string' ? f.name.trim() : '', photo: facePhotoSrc(f.photo_url) }))
      .filter((f): f is TeamFace => f.name !== '' && f.photo !== null)
      .slice(0, FACES_PER_GROUP);
  }
  const chapters = Array.isArray(data?.focal_point_chapters) ? (data!.focal_point_chapters as unknown[]) : [];
  return { faces, focalChapters: chapters.filter((c): c is string => typeof c === 'string' && c.trim() !== '') };
}

// ── Capítulos: ano de entrada e sede (get_public_chapter_entries) ────────────────────────────────────────────────
export interface ChapterEntry { code: string; entryYear: number | null; isHost: boolean }

export async function loadChapterEntries(): Promise<ChapterEntry[]> {
  const rows = await rpc<unknown[]>('get_public_chapter_entries');
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => (r ?? {}) as Record<string, any>)
    .filter((r) => typeof r.display_code === 'string')
    .map((r) => ({ code: r.display_code, entryYear: isNum(r.entry_year) ? r.entry_year : null, isHost: r.is_host === true }));
}

// ── Produção: o item mais recente de cada formato ────────────────────────────────────────────────────────────────
export interface LatestOutput { title: string; date: string; context: string; href: string; external: boolean; count: number }

export async function loadLatestWebinar(): Promise<LatestOutput | null> {
  const rows = await rpc<unknown[]>('get_public_webinars');
  if (!Array.isArray(rows)) return null;
  const done = rows
    .map((r) => (r ?? {}) as Record<string, any>)
    .filter((r) => r.status === 'completed' && typeof r.title === 'string' && /^https:\/\//.test(String(r.youtube_url ?? '')))
    .sort((a, b) => String(b.scheduled_at).localeCompare(String(a.scheduled_at)));
  const w = done[0];
  return w ? { title: w.title, date: String(w.scheduled_at), context: String(w.tribe_name ?? ''), href: w.youtube_url, external: true, count: done.length } : null;
}

export async function loadLatestEpisode(): Promise<LatestOutput | null> {
  const d = await rpc<Record<string, any>>('get_public_podcast_episodes');
  const eps = Array.isArray(d?.episodes) ? (d!.episodes as Record<string, any>[]) : [];
  const e = eps.filter((x) => typeof x?.title === 'string').sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)))[0];
  return e ? { title: e.title, date: String(e.published_at), context: String(e.series ?? ''), href: '/podcast', external: false, count: isNum(d?.total) ? d!.total : eps.length } : null;
}

export async function loadLatestPost(lang: Lang): Promise<LatestOutput | null> {
  try {
    const { data, error } = await anonClient().from('blog_posts')
      .select('slug, title, published_at')
      .eq('status', 'published')
      .order('published_at', { ascending: false })
      .limit(1)
      .abortSignal(AbortSignal.timeout(TIMEOUT_MS));
    const p = !error && Array.isArray(data) ? (data[0] as Record<string, any> | undefined) : undefined;
    if (!p || typeof p.slug !== 'string') return null;
    const title = typeof p.title === 'string' ? p.title : String(p.title?.[lang] ?? p.title?.['pt-BR'] ?? '');
    return title ? { title, date: String(p.published_at), context: '', href: `/blog/${p.slug}`, external: false, count: 0 } : null;
  } catch {
    return null;
  }
}

// ── Impacto do /about (get_public_impact_data), no servidor (PR4 A6, GP 25/10/2026) ──────────────────────────────
// O /about chega com os números no HTML, como a home: quem lê sem JavaScript (buscador, prévia de link) vê a página.
// O HTML leva só o que a página mostra: cada campo é copiado pelo nome, e uma chave nova da RPC só chega à página
// passando por aqui. Resposta fora do formato devolve null, e a página busca no navegador, como fazia antes.
const IMPACT_COUNTERS = ['chapters', 'active_members', 'tribes', 'articles_published', 'impact_hours'] as const;

const isText = (v: unknown): v is string => typeof v === 'string';
const optText = (v: unknown): string => (isText(v) ? v : '');
const rowsOf = (v: unknown): Record<string, any>[] | null =>
  Array.isArray(v) && v.every((x) => x !== null && typeof x === 'object') ? (v as Record<string, any>[]) : null;

export async function loadImpactData(): Promise<ImpactData | null> {
  const d = await rpc<Record<string, any>>('get_public_impact_data');
  if (!d || typeof d !== 'object' || !IMPACT_COUNTERS.every((k) => isNum(d[k]))) return null;
  const pubs = rowsOf(d.recent_publications);
  const tribes = rowsOf(d.tribes_summary);
  const chapters = rowsOf(d.chapters_summary);
  const timeline = rowsOf(d.timeline);
  if (!pubs || !tribes || !chapters || !timeline) return null;
  if (!tribes.every((t) => Number.isInteger(t.id) && isText(t.name) && isNum(t.member_count))) return null;
  if (!chapters.every((c) => isText(c.chapter) && (c.member_count === null || isNum(c.member_count)))) return null;
  if (!timeline.every((t) => isText(t.year) && isText(t.title)) || !pubs.every((p) => isText(p.title))) return null;
  return {
    chapters: d.chapters,
    active_members: d.active_members,
    tribes: d.tribes,
    articles_published: d.articles_published,
    impact_hours: d.impact_hours,
    impact_hours_since: isNum(d.impact_hours_since) ? d.impact_hours_since : null,
    recent_publications: pubs.map((p) => ({
      title: p.title, platform: optText(p.platform), publication_date: optText(p.publication_date), external_url: optText(p.external_url),
    })),
    tribes_summary: tribes.map((t) => ({ id: t.id, name: t.name, quadrant_name: optText(t.quadrant_name), member_count: t.member_count })),
    chapters_summary: chapters.map((c) => ({ chapter: c.chapter, member_count: c.member_count })),
    timeline: timeline.map((t) => ({ year: t.year, title: t.title, description: optText(t.description) })),
  };
}

// ── Vagas abertas do VEP (get_public_home_openings, GP 31/10/2026) ──────────────────────────────────────────────────
// Quais vagas aparecem é uma marcação por vaga no banco (vep_opportunities.home_listing), nunca um id neste código. A
// RPC já exclui iniciativa confidencial e vaga vencida; aqui só se confere o formato, e uma vaga aberta sem link
// público ou sem prazo não vira cartão. Lista vazia ou leitura que falha devolvem [], e a seção não aparece.
const VEP_PUBLIC_URL = /^https:\/\/volunteer\.pmi\.org\/opportunities\/\d+$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface HomeOpening {
  id: string;
  /**
   * O rótulo de exibição da vaga (vep_opportunities.home_label, GP 03/11/2026). Sem ele, o título do VEP sem o sufixo
   * da organização, pela mesma regra do e-mail de boas-vindas (worker, openingLabel).
   */
  label: string;
  /** O título inteiro, como está no VEP. */
  title: string;
  role: string;
  listing: 'open' | 'soon';
  url: string | null;
  deadline: string | null;
  start: string | null;
  /** Como o VEP grava, em inglês ("11-20 hours per month"); a seção traduz o formato conhecido. */
  hours: string | null;
  /** Nome da linha de pesquisa, quando a vaga é de uma linha (a RPC só o devolve para iniciativa não confidencial). */
  line: string | null;
}

const isoOrNull = (v: unknown): string | null => (isText(v) && ISO_DATE.test(v) ? v : null);

export async function loadHomeOpenings(): Promise<HomeOpening[]> {
  const rows = rowsOf(await rpc<unknown>('get_public_home_openings'));
  if (!rows) return [];
  return rows
    .filter((r) => isText(r.opportunity_id) && isText(r.title) && (r.listing === 'open' || r.listing === 'soon'))
    .map((r) => {
      const own = isText(r.home_label) ? r.home_label.trim() : '';
      const cut = r.title.search(/\s+-\s+Núcleo\b/);
      return {
        id: r.opportunity_id,
        label: own || (cut > 0 ? r.title.slice(0, cut) : r.title).trim(),
        title: r.title,
        role: optText(r.role_default),
        listing: r.listing,
        url: isText(r.vep_url) && VEP_PUBLIC_URL.test(r.vep_url) ? r.vep_url : null,
        deadline: isoOrNull(r.application_deadline),
        start: isoOrNull(r.start_date),
        hours: isText(r.time_commitment) ? r.time_commitment : null,
        line: isText(r.line_title) ? r.line_title : null,
      } as HomeOpening;
    })
    .filter((o) => o.listing === 'soon' || (o.url !== null && o.deadline !== null));
}
