/**
 * ═══════════════════════════════════════════════════════════════════════════
 * GOVERNANÇA: A atualização da árvore de navegação neste arquivo é
 * Critério de Aceite obrigatório para qualquer nova feature ou página.
 *
 * Este arquivo é a FONTE ÚNICA DE VERDADE para a estrutura de menus.
 * Os componentes de UI (Nav.astro, Profile Drawer) leem daqui e renderizam
 * dinamicamente. Nenhuma regra de acesso deve ser hardcoded nos componentes.
 *
 * Preparado para futura feature: Superadmin poderá editar permissões via
 * frontend (merge DB override + defaults deste arquivo).
 * ═══════════════════════════════════════════════════════════════════════════
 */
import type { AccessTier } from './admin/constants';
import { hasPermission, canForUnscoped, type Permission } from './permissions.ts';
import { canAccessAdminRoute, type AdminRouteKey } from './admin/route-access.ts';

/* ────────────────────────── Acesso por rota (#2974 F1) ────────────────────── */
/**
 * Uma declaração por rota, lida pelo menu (`getItemAccessibility`), pela sidebar (`isAdminSidebarItemVisible`) e pela
 * página (`canEnterAdminRoute`). Link e página respondem pela mesma entrada, então não divergem.
 *
 * - `actions`: ações V4, qualquer uma basta, perguntadas como as RPCs da tela perguntam: can(pessoa, ação) sem
 *   recurso (`canForUnscoped`).
 * - `designations`: só as que o próprio servidor lê no portão das RPCs da tela.
 * - `ownChapter`: o portão de uma RPC da tela aceita o próprio capítulo de qualquer membro. Entra quem tem capítulo.
 * - `rpcs`: as RPCs da tela de onde as ações saíram. O guard confere cada uma contra a última captura nas
 *   migrations e exige que a tela as chame.
 * - `policies`: para a tela que lê e grava a tabela direto pela API, as policies de onde as ações saíram. O guard lê
 *   a definição vigente de cada uma nas migrations (CREATE e os ALTER depois dele) e exige que a tela use a tabela.
 */
export interface AdminRouteAccess {
  actions: readonly string[];
  designations?: readonly string[];
  ownChapter?: boolean;
  rpcs: readonly string[];
  policies?: readonly { table: string; name: string }[];
}

export const ADMIN_ROUTE_ACCESS: Record<string, AdminRouteAccess> = {
  // create_initiative e admin_create_research_tribe pedem manage_platform.
  '/admin/initiatives': { actions: ['manage_platform'], rpcs: ['create_initiative', 'admin_create_research_tribe'] },
  // A fila e as verificações pedem manage_member ou a designação filiacao_director.
  '/admin/filiacao': { actions: ['manage_member'], designations: ['filiacao_director'], rpcs: ['get_affiliation_verification_queue'] },
  // A jornada de onboarding: manage_member e as diretorias veem todos; presidências e vice, o próprio capítulo; o
  // líder de linha (manage_initiative sem recurso, pela tribo legada), a própria linha. O recorte é do servidor.
  // Marcar pelo GP e reabrir pedem manage_platform no servidor.
  '/admin/jornadas': {
    actions: ['manage_member', 'manage_initiative'],
    designations: ['voluntariado_director', 'filiacao_director', 'certificacao_director', 'deputy_manager', 'co_gp', 'sponsor', 'chapter_vice_president'],
    rpcs: ['get_onboarding_journey_admin'],
  },
  // As transições de papel pedem view_internal_analytics (pelo helper) ou view_aggregate_analytics.
  '/admin/analytics': { actions: ['view_internal_analytics', 'view_aggregate_analytics'], rpcs: ['exec_role_transitions'] },
  // O funil e o retrato pedem view_internal_analytics ou view_aggregate_analytics; o retrato aceita também o
  // próprio capítulo de qualquer membro (ADR-0030, Path Y).
  '/admin/chapter-report': { actions: ['view_internal_analytics', 'view_aggregate_analytics'], ownChapter: true, rpcs: ['get_selection_pipeline_metrics', 'exec_chapter_dashboard'] },
  // Salvar a configuração pede manage_platform.
  '/admin/report': { actions: ['manage_platform'], rpcs: ['set_site_config'] },
  // Os itens arquivados pedem view_internal_analytics; as estatísticas, manage_platform.
  '/admin/governance-v2': { actions: ['view_internal_analytics', 'manage_platform'], rpcs: ['admin_list_archived_board_items', 'get_governance_stats'] },
  // O pipeline pede view_partner; criar e editar a entidade, manage_partner.
  '/admin/partnerships': { actions: ['view_partner', 'manage_partner'], rpcs: ['get_partner_pipeline', 'admin_manage_partner_entity'] },
  // O status dos canais pede manage_comms ou view_internal_analytics (pelo helper); gravar o canal, manage_comms.
  '/admin/comms': { actions: ['manage_comms', 'view_internal_analytics'], rpcs: ['comms_channel_status', 'admin_manage_comms_channel'] },
  // O histórico de disparos, o painel e a fila de webinars pedem manage_comms ou view_internal_analytics (pelo
  // helper); agendar, manage_comms.
  '/admin/comms-ops': { actions: ['manage_comms', 'view_internal_analytics'], rpcs: ['broadcast_history', 'get_comms_dashboard_metrics', 'webinars_pending_comms', 'schedule_comms_post'] },
  // Criar, editar e ligar o webinar ao evento pedem manage_member.
  '/admin/webinars': { actions: ['manage_member'], rpcs: ['upsert_webinar', 'link_webinar_event'] },
  // A tela lê e grava blog_posts pela API: ler rascunho e gravar pedem manage_comms (policy blog_posts_manage_v4).
  '/admin/blog': { actions: ['manage_comms'], rpcs: [], policies: [{ table: 'blog_posts', name: 'blog_posts_manage_v4' }] },
};

function routeAccessAllows(access: AdminRouteAccess, designations: readonly string[], chapter?: string | null): boolean {
  return access.actions.some((a) => canForUnscoped(a))
    || (access.designations || []).some((d) => designations.includes(d))
    || (!!access.ownChapter && typeof chapter === 'string' && chapter !== '');
}

/** O portão da página de uma rota declarada em `ADMIN_ROUTE_ACCESS`. Rota não declarada não abre. */
export function canEnterAdminRoute(href: string, member: any): boolean {
  const access = ADMIN_ROUTE_ACCESS[href];
  if (!access || !member) return false;
  return routeAccessAllows(access, Array.isArray(member.designations) ? member.designations : [], member.chapter);
}

export interface NavItem {
  key: string;
  labelKey: string;
  href: string;
  disabled?: boolean;
  minTier: AccessTier;
  allowedDesignations?: string[];
  allowedOperationalRoles?: string[];
  /**
   * #1591 — quarto eixo de autoridade: participação no comitê de seleção do ciclo vivo.
   *
   * Existe porque os três eixos acima não conseguem exprimir "é do comitê". `designations` é
   * atribuição institucional (sponsor, curator) e o comitê não tem uma; `operationalRole` é papel
   * na tribo (tribe_leader) e usá-lo abriria a rota para TODO tribe_leader, que é exatamente o que
   * o `route-acl.test.mjs` barra numa rota `lgpdSensitive`.
   *
   * O sinal vem de `get_member_by_auth().selection_committee_role`, que é verdade do domínio
   * (`selection_committee` × ciclo aberto/avaliando), não um espelho mantido à mão.
   *
   * ⚠️ O eixo distingue PAPEL, e a primeira versão não distinguia — tratava `evaluator` e
   * `observer` como a mesma coisa. Isso importa porque observador OBSERVA: dar a ele a fila de
   * avaliação é convidá-lo a pontuar candidato, que não é a função dele.
   *
   *   'any'       — qualquer membro do comitê, inclusive observador (ex.: o painel do processo,
   *                 que é literalmente o que o observador existe para acompanhar)
   *   'evaluator' — só quem avalia (ex.: a fila de avaliação)
   */
  allowedSelectionCommittee?: 'any' | 'evaluator';
  /**
   * #3261 — quinto eixo: o membro tem atribuição de avaliação ativa
   * (`get_member_by_auth().has_active_evaluation_assignment`).
   *
   * Existe porque, no piloto de linha, o líder avalia por ATRIBUIÇÃO, sem entrar em
   * `selection_committee`, e a fila dele sumia do menu. Não reaproveita o eixo do comitê de
   * propósito: pôr esse líder como `evaluator` no comitê abriria também `/admin/selection` e a
   * escrita do comitê, que ele não tem. Como os outros eixos, só conta onde a entrada o declara.
   */
  allowedEvaluationAssignment?: boolean;
  requiresAuth: boolean;
  section: 'main' | 'drawer' | 'both';
  group?: string;
  badge?: 'crimson' | 'purple' | 'teal';
  drawerSection?: 'meu-espaco' | 'minha-tribo' | 'producao' | 'explorar' | 'admin';
  navSlot?: 'home-sections-dropdown' | 'primary' | 'none';
  dynamic?: boolean;
  resolver?: string;
  lgpdSensitive?: boolean;
}

export interface ItemAccessibility {
  visible: boolean;
  enabled: boolean;
  requiredTier: AccessTier;
}

export const TIER_RANK: Record<AccessTier, number> = {
  visitor: 0,
  member: 1,
  observer: 2,
  leader: 3,
  admin: 4,
  superadmin: 5,
};

export const NAV_ITEMS: NavItem[] = [
  // ─── Home anchor links (always visible) ───
  // #2553 PR 2 (home v2, GP 19 e 20/10/2026): as seções da home nova, em ordem de página. Saíram com as seções:
  // verticals (vira o filtro por campo em #tribes), platform-stats (números no hero), partners (porta em #join),
  // rules e resources (guia de pré-onboarding), trail-ranking (/gamification). As âncoras antigas levam ao destino
  // novo (LegacyHomeAnchors.astro).
  { key: 'outputs',        labelKey: 'nav.v2.outputs',    href: '/#outputs',        minTier: 'visitor', requiresAuth: false, section: 'main', group: 'home-anchors', navSlot: 'home-sections-dropdown' },
  { key: 'tribes',         labelKey: 'nav.v2.lines',      href: '/#tribes',         minTier: 'visitor', requiresAuth: false, section: 'main', group: 'home-anchors', navSlot: 'home-sections-dropdown' },
  { key: 'chapters',       labelKey: 'nav.chapters',      href: '/#capitulos',      minTier: 'visitor', requiresAuth: false, section: 'main', group: 'home-anchors', navSlot: 'home-sections-dropdown' },
  { key: 'join',           labelKey: 'nav.join',          href: '/#join',           minTier: 'visitor', requiresAuth: false, section: 'main', group: 'home-anchors', navSlot: 'home-sections-dropdown' },
  { key: 'agenda',         labelKey: 'nav.agenda',        href: '/#agenda',         minTier: 'visitor', requiresAuth: false, section: 'main', group: 'home-anchors', navSlot: 'home-sections-dropdown' },
  { key: 'team',           labelKey: 'nav.v2.team',       href: '/#team',           minTier: 'visitor', requiresAuth: false, section: 'main', group: 'home-anchors', navSlot: 'home-sections-dropdown' },
  { key: 'trail',          labelKey: 'ladder.label',      href: '/#trail',          minTier: 'visitor', requiresAuth: false, section: 'main', group: 'home-anchors', navSlot: 'home-sections-dropdown' },
  { key: 'kpis',           labelKey: 'nav.v2.goals',      href: '/#kpis',           minTier: 'visitor', requiresAuth: false, section: 'main', group: 'home-anchors', navSlot: 'home-sections-dropdown' },

  // ─── Workspace ───
  { key: 'workspace', labelKey: 'nav.workspace', href: '/workspace', minTier: 'visitor', requiresAuth: true, section: 'both', group: 'member', navSlot: 'primary', drawerSection: 'meu-espaco' }, // #867 pre-term journey — guest-reachable (page self-gates own data; RLS/SECDEF is the boundary, not nav)

  // ─── Tool pages (public) ───
  // #2555: hub_resources so e legivel por autenticado (acervo interno, sem curadoria publica); fora do menu do visitante.
  { key: 'library',      labelKey: 'nav.library',      href: '/library',      minTier: 'member', requiresAuth: true, section: 'both', group: 'tools', navSlot: 'none', drawerSection: 'explorar' },
  { key: 'onboarding',   labelKey: 'nav.onboarding',   href: '/workspace',   minTier: 'visitor', requiresAuth: true,  section: 'main', group: 'profile', navSlot: 'none' }, // #867 pre-term journey — guest-reachable
  { key: 'gamification', labelKey: 'nav.gamification',  href: '/gamification', minTier: 'visitor', requiresAuth: false, section: 'both', group: 'tools', navSlot: 'none', drawerSection: 'explorar' },
  // Pertencimento (GP 26/10/2026): a equipe por função, só para membro (get_team_by_function; anon não executa).
  // Na gaveta, ao lado do ranking; o menu do visitante não muda.
  { key: 'equipe',       labelKey: 'nav.equipe',        href: '/equipe',       minTier: 'member', requiresAuth: true, section: 'drawer', group: 'member', navSlot: 'none', drawerSection: 'explorar' },
  // #701 Agenda Viva — public General Meetings agenda (anon-OK; reservation gated in-page).
  { key: 'reunioes-gerais', labelKey: 'nav.reunioesGerais', href: '/reunioes-gerais', minTier: 'visitor', requiresAuth: false, section: 'both', group: 'tools', navSlot: 'none', drawerSection: 'explorar' },
  { key: 'presentations', labelKey: 'nav.presentations', href: '/presentations', minTier: 'member', requiresAuth: true, section: 'main', group: 'tools', navSlot: 'none' },

  // ─── Authenticated pages ───
  { key: 'attendance', labelKey: 'nav.attendance',  href: '/attendance', minTier: 'member', requiresAuth: true, section: 'both', group: 'member', badge: 'crimson', drawerSection: 'meu-espaco', navSlot: 'primary' },
  { key: 'meetings',   labelKey: 'nav.meetings',   href: '/meetings',   minTier: 'member', requiresAuth: true, section: 'both', group: 'member', drawerSection: 'minha-tribo', navSlot: 'none' },
  { key: 'my-initiatives', labelKey: 'nav.myInitiatives', href: '/initiatives', minTier: 'member', requiresAuth: true, section: 'both', group: 'member', drawerSection: 'meu-espaco', navSlot: 'none' },
  // #2495 wiki vivo (ADR-0129): a leitura é de membro ativo pela RLS de wiki_pages; escrever,
  // publicar e auditar são decididos pelas RPCs do piloto, não por esta entrada. Na barra principal
  // (27/09, GP): só na gaveta, como último item de Explorar, ninguém o achava.
  { key: 'wiki',       labelKey: 'nav.wiki',       href: '/wiki',       minTier: 'member', requiresAuth: true, section: 'both', group: 'member', drawerSection: 'explorar', navSlot: 'primary' },
  { key: 'my-tribe',   labelKey: 'nav.myTribe',    href: '/tribe/',     minTier: 'member', requiresAuth: true, section: 'both', group: 'member', badge: 'teal', drawerSection: 'minha-tribo', navSlot: 'primary', dynamic: true, resolver: 'resolveMyTribeHref' },
  { key: 'webinars',   labelKey: 'nav.adminWebinars', href: '/webinars', minTier: 'leader', requiresAuth: true, section: 'main', group: 'subprojects', navSlot: 'none', allowedDesignations: ['comms_leader', 'comms_member', 'curator', 'co_gp'], allowedOperationalRoles: ['facilitator'] },
  { key: 'publications', labelKey: 'nav.publications', href: '/publications', minTier: 'leader', requiresAuth: true, section: 'both', group: 'subprojects', drawerSection: 'producao', navSlot: 'none', allowedDesignations: ['curator', 'co_gp', 'comms_leader', 'comms_member'], allowedOperationalRoles: ['communicator'] },
  { key: 'board-comms',    labelKey: 'nav.boardComms',      href: '/initiative/9ea82b09-55c6-4cc3-ab7f-178518d0ab47', minTier: 'member', requiresAuth: true, section: 'drawer', group: 'subprojects', drawerSection: 'producao', allowedDesignations: ['comms_leader', 'comms_member', 'curator', 'co_gp'] },
  { key: 'board-publications', labelKey: 'nav.boardPublications', href: '/initiative/e885525e-a0f1-4e16-813c-497047209047', minTier: 'member', requiresAuth: true, section: 'drawer', group: 'subprojects', drawerSection: 'producao', allowedDesignations: ['comms_leader', 'comms_member', 'curator', 'co_gp'] },
  { key: 'ia-pilots',    labelKey: 'nav.projects',     href: '/projects',      minTier: 'visitor', requiresAuth: false, section: 'main', group: 'subprojects', navSlot: 'none' },
  { key: 'blog',         labelKey: 'nav.blog',         href: '/blog',          minTier: 'visitor', requiresAuth: false, section: 'main',   group: 'tools', navSlot: 'primary' },
  // #2553 D7 (GP 24/10/2026): o /about entra no menu de quem visita
  { key: 'about',        labelKey: 'nav.about',        href: '/about',         minTier: 'visitor', requiresAuth: false, section: 'main',   group: 'tools', navSlot: 'primary' },

  // ─── Profile drawer only ───
  { key: 'profile', labelKey: 'nav.profile', href: '/profile', minTier: 'visitor', requiresAuth: true, section: 'drawer', group: 'profile', drawerSection: 'meu-espaco' }, // #867 pre-term journey — guest-reachable (profile.astro self-gates via isRegisteredMember; own-row SECDEF)
  { key: 'my-points', labelKey: 'nav.myPoints', href: '/minha-pontuacao', minTier: 'member', requiresAuth: true, section: 'drawer', group: 'profile', drawerSection: 'meu-espaco' }, // #1473 Onda 5a — ledger de pontuação auditável (self via get_my_points_statement; admin ?member= via get_member_points_ledger)
  // #1591 — a fila do próprio avaliador, finalmente no menu.
  //
  // A nota anterior (auditoria 2026-08-03, Achado G) registrava por que esta entrada NÃO existia:
  // aproximar "está no comitê" por `allowedOperationalRoles:['tribe_leader']` era barrado pelo
  // `route-acl.test.mjs`, e com razão — a tela expõe PII de candidato, e há muito mais líder de
  // tribo do que membro de comitê. A nota concluía que o sinal certo era participação em
  // `selection_committee`, ausente do payload de `get_member_by_auth`, e que adicioná-lo seria
  // item de spec.
  //
  // Foi o que o PR #1677 fez: `selection_committee_active` passou a vir no payload, DERIVADO do
  // domínio, e `allowedSelectionCommittee` virou o quarto eixo, modelado também no guard de ACL.
  // Com isso a aproximação perigosa deixa de ser necessária: quem entra aqui é quem está no
  // comitê de um ciclo vivo, e mais ninguém.
  //
  // `lgpdSensitive` porque a fila lista nome de candidato. As RPCs continuam sendo a autoridade
  // real (`get_my_pending_evaluations` / `get_evaluation_form` / `submit_evaluation`, todas
  // committee-scoped); esta entrada é UX, não fronteira.
  { key: 'my-evaluations', labelKey: 'nav.myEvaluations', href: '/minhas-avaliacoes', minTier: 'admin', requiresAuth: true, section: 'drawer', group: 'profile', drawerSection: 'meu-espaco', allowedSelectionCommittee: 'evaluator', allowedEvaluationAssignment: true, lgpdSensitive: true },

  // ─── Admin area ───
  { key: 'admin',           labelKey: 'nav.admin',          href: '/admin',           minTier: 'observer', requiresAuth: true, section: 'both',   group: 'admin', badge: 'purple', drawerSection: 'admin', navSlot: 'primary' },
  { key: 'admin-analytics', labelKey: 'nav.adminAnalytics', href: '/admin/analytics', minTier: 'admin',    requiresAuth: true, section: 'drawer', group: 'admin-sub', drawerSection: 'admin' }, // acesso: ADMIN_ROUTE_ACCESS
  { key: 'admin-comms',     labelKey: 'nav.adminComms',     href: '/admin/comms',     minTier: 'admin',    requiresAuth: true, section: 'drawer', group: 'admin-sub', drawerSection: 'admin', lgpdSensitive: true }, // acesso: ADMIN_ROUTE_ACCESS
  { key: 'admin-comms-ops', labelKey: 'nav.adminCommsOps',  href: '/admin/comms-ops', minTier: 'admin',    requiresAuth: true, section: 'main', group: 'admin-sub', navSlot: 'none', lgpdSensitive: true }, // acesso: ADMIN_ROUTE_ACCESS
  { key: 'stakeholder-dashboard', labelKey: 'nav.stakeholder', href: '/stakeholder', minTier: 'member', requiresAuth: true, section: 'drawer', group: 'profile', drawerSection: 'meu-espaco', navSlot: 'none', allowedDesignations: ['sponsor', 'chapter_liaison', 'chapter_board'], allowedOperationalRoles: ['chapter_liaison'] },
  { key: 'admin-portfolio', labelKey: 'nav.adminPortfolio', href: '/admin/portfolio', minTier: 'admin',    requiresAuth: true, section: 'main', group: 'admin-sub', navSlot: 'none', allowedDesignations: ['sponsor', 'chapter_liaison', 'curator', 'chapter_board', 'comms_leader', 'comms_member'], allowedOperationalRoles: ['chapter_liaison'] },
  { key: 'admin-cycle-report', labelKey: 'nav.adminCycleReport', href: '/report', minTier: 'admin', requiresAuth: true, section: 'drawer', group: 'admin-sub', drawerSection: 'admin', allowedDesignations: ['sponsor', 'chapter_liaison'], allowedOperationalRoles: ['chapter_liaison'] },
  { key: 'admin-exec-report', labelKey: 'nav.adminReport', href: '/admin/report', minTier: 'admin', requiresAuth: true, section: 'main', group: 'admin-sub', navSlot: 'none' }, // acesso: ADMIN_ROUTE_ACCESS
  { key: 'boards', labelKey: 'nav.boards', href: '/boards', minTier: 'member', requiresAuth: true, section: 'both', group: 'member', drawerSection: 'meu-espaco', navSlot: 'primary' },
  { key: 'governance', labelKey: 'nav.governance', href: '/governance', minTier: 'visitor', requiresAuth: false, section: 'both', group: 'tools', drawerSection: 'explorar', navSlot: 'none' },
  // /cpmai saiu do menu (GP, 09/10/2026): Grupo de Estudos CPMAI · Piloto, só participantes e gestão.
  { key: 'docs-mcp',   labelKey: 'nav.docsMcp',    href: '/docs/mcp',   minTier: 'visitor', requiresAuth: false, section: 'drawer', group: 'tools', drawerSection: 'explorar', navSlot: 'none' },
  { key: 'admin-governance-v2', labelKey: 'nav.adminBoardGovernance', href: '/admin/governance-v2', minTier: 'admin', requiresAuth: true, section: 'main', group: 'admin-sub', navSlot: 'none' }, // acesso: ADMIN_ROUTE_ACCESS
  { key: 'admin-curatorship', labelKey: 'nav.adminCuratorship', href: '/admin/curatorship', minTier: 'observer', requiresAuth: true, section: 'main', group: 'admin-sub', navSlot: 'none' },
  // #701 Agenda Viva coordination — manage_event holders (org-scope: manager/deputy_manager/co_gp/comms_leader). UX gate only; reorder/confirm/revoke RPCs are the real boundary.
  { key: 'admin-agenda-viva', labelKey: 'nav.adminAgendaViva', href: '/admin/agenda-viva', minTier: 'admin', requiresAuth: true, section: 'main', group: 'admin-sub', navSlot: 'none', allowedDesignations: ['deputy_manager', 'co_gp', 'comms_leader', 'sponsor'], allowedOperationalRoles: ['manager'] },
  { key: 'admin-partnerships', labelKey: 'nav.adminPartnerships', href: '/admin/partnerships', minTier: 'admin', requiresAuth: true, section: 'main', group: 'admin-sub', navSlot: 'none' }, // acesso: ADMIN_ROUTE_ACCESS
  { key: 'admin-chapter-report', labelKey: 'nav.adminChapterReport', href: '/admin/chapter-report', minTier: 'observer', requiresAuth: true, section: 'main', group: 'admin-sub', navSlot: 'none' }, // acesso: ADMIN_ROUTE_ACCESS
  { key: 'admin-sustainability', labelKey: 'nav.adminSustainability', href: '/admin/sustainability', minTier: 'admin', requiresAuth: true, section: 'main', group: 'admin-sub', navSlot: 'none', allowedDesignations: ['sponsor', 'chapter_liaison', 'curator'], allowedOperationalRoles: ['chapter_liaison'] },
  { key: 'admin-cross-tribes', labelKey: 'nav.adminCrossTribes', href: '/admin/tribes', minTier: 'admin', requiresAuth: true, section: 'main', group: 'admin-sub', navSlot: 'none', allowedDesignations: ['sponsor'] },
  { key: 'admin-tribe-dashboard', labelKey: 'nav.adminTribeDashboard', href: '/admin/tribe/', minTier: 'leader', requiresAuth: true, section: 'main', group: 'admin-sub', navSlot: 'none', dynamic: true, resolver: 'resolveMyTribeDashboard', allowedDesignations: ['sponsor', 'chapter_liaison'], allowedOperationalRoles: ['chapter_liaison'] },
  // #1591: `allowedSelectionCommittee` entra ao lado de `sponsor`, não no lugar dele. Sponsor é a
  // leitura institucional (presidente de capítulo anfitrião); o comitê é quem OPERA a seleção e
  // até aqui não tinha porta nenhuma — o domínio sabia (`selection_committee.role`), o menu não.
  // As RPCs de dashboard passaram a aceitar o mesmo predicado na MESMA migration: abrir só o menu
  // faria a página carregar e negar os dados, que é o defeito do #1590 ao contrário.
  { key: 'admin-selection', labelKey: 'nav.adminSelection', href: '/admin/selection', minTier: 'admin', requiresAuth: true, section: 'drawer', group: 'admin-sub', drawerSection: 'admin', allowedDesignations: ['sponsor'], allowedSelectionCommittee: 'any', lgpdSensitive: true }, // sponsor = host/chapter president full read (Wave 1 — member A/LIM; RPC data already gated view_chapter_dashboards which sponsor holds)
  { key: 'admin-vep-reconciliation', labelKey: 'nav.adminVepReconciliation', href: '/admin/vep-reconciliation', minTier: 'admin', requiresAuth: true, section: 'drawer', group: 'admin-sub', drawerSection: 'admin', allowedDesignations: ['sponsor'] },
  { key: 'admin-campaigns', labelKey: 'nav.adminCampaigns', href: '/admin/campaigns', minTier: 'admin', requiresAuth: true, section: 'main', group: 'admin-sub', navSlot: 'none', allowedDesignations: ['comms_team'] },
  { key: 'admin-blog', labelKey: 'nav.adminBlog', href: '/admin/blog', minTier: 'admin', requiresAuth: true, section: 'main', group: 'admin-sub', navSlot: 'none' }, // acesso: ADMIN_ROUTE_ACCESS
  { key: 'admin-settings',  labelKey: 'nav.adminSettings',  href: '/admin/settings', minTier: 'superadmin', requiresAuth: true, section: 'drawer', group: 'admin-sub', drawerSection: 'admin' },
  { key: 'notifications',   labelKey: 'nav.notifications', href: '/notifications',  minTier: 'member',   requiresAuth: true, section: 'main', group: 'member', navSlot: 'none' },
  { key: 'help',            labelKey: 'nav.adminHelp',     href: '/help',           minTier: 'visitor',  requiresAuth: false, section: 'both', group: 'member', navSlot: 'none', drawerSection: 'meu-espaco' },

  // ─── Drawer-only secondary links (R4) ───
  { key: 'certificates',        labelKey: 'nav.certificates',  href: '/certificates',        minTier: 'visitor', requiresAuth: true,  section: 'drawer', group: 'profile', drawerSection: 'meu-espaco' }, // #867 pre-term journey — guest-reachable (own-scope SECDEF)
  { key: 'volunteer-agreement', labelKey: 'nav.volunteer',     href: '/volunteer-agreement', minTier: 'visitor', requiresAuth: true,  section: 'drawer', group: 'profile', drawerSection: 'meu-espaco' }, // #867 pre-term journey — guest-reachable (signing surface; term body gated in-page)
  { key: 'changelog',           labelKey: 'nav.changelog',     href: '/changelog',           minTier: 'visitor', requiresAuth: false, section: 'drawer', group: 'tools',   drawerSection: 'explorar' },
  { key: 'my-pending',          labelKey: 'nav.myPending',     href: '/governance/my-pending', minTier: 'member', requiresAuth: true,  section: 'drawer', group: 'profile', drawerSection: 'meu-espaco' },
];

export function getItemAccessibility(
  item: NavItem,
  tier: AccessTier,
  designations: string[],
  isLoggedIn: boolean,
  operationalRole?: string,
  selectionCommitteeRole?: string | null,
  chapter?: string | null,
  hasEvaluationAssignment?: boolean
): ItemAccessibility {
  if (item.requiresAuth && !isLoggedIn) {
    return { visible: false, enabled: false, requiredTier: item.minTier };
  }

  // #2974 (F1): rota com acesso declarado responde pela declaração, como a página.
  const declared = ADMIN_ROUTE_ACCESS[item.href];
  if (declared) {
    const enabledByRoute = isLoggedIn && routeAccessAllows(declared, designations, chapter);
    if (item.lgpdSensitive && !enabledByRoute) return { visible: false, enabled: false, requiredTier: item.minTier };
    return { visible: isLoggedIn || enabledByRoute, enabled: enabledByRoute, requiredTier: item.minTier };
  }

  const meetsMinTier = TIER_RANK[tier] >= TIER_RANK[item.minTier];
  const hasDesig = item.allowedDesignations?.length
    ? item.allowedDesignations.some(d => designations.includes(d))
    : false;
  const hasOperationalRole = item.allowedOperationalRoles?.length
    ? item.allowedOperationalRoles.includes(operationalRole || '')
    : false;
  // #1591: só conta quando a entrada declara o eixo — um `true` solto no perfil não abre nada.
  // #1591: só conta quando a ENTRADA declara o eixo — um papel solto no perfil não abre nada.
  // E distingue papel: 'any' inclui observador, 'evaluator' não.
  const hasCommittee =
    item.allowedSelectionCommittee === 'any'
      ? Boolean(selectionCommitteeRole)
      : item.allowedSelectionCommittee === 'evaluator'
        ? selectionCommitteeRole === 'evaluator'
        : false;
  // #3261: atribuição ativa abre só a entrada que declara o eixo, e só com o sinal estritamente true.
  const hasAssignment = item.allowedEvaluationAssignment === true && hasEvaluationAssignment === true;
  const enabled = meetsMinTier || hasDesig || hasOperationalRole || hasCommittee || hasAssignment;

  if (item.lgpdSensitive && !enabled) {
    return { visible: false, enabled: false, requiredTier: item.minTier };
  }

  if (isLoggedIn && item.requiresAuth) {
    return { visible: true, enabled, requiredTier: item.minTier };
  }

  return { visible: enabled, enabled, requiredTier: item.minTier };
}

export function isItemVisible(item: NavItem, tier: AccessTier, designations: string[], isLoggedIn: boolean): boolean {
  return getItemAccessibility(item, tier, designations, isLoggedIn).visible;
}

export function getVisibleItems(
  section: NavItem['section'] | 'all',
  tier: AccessTier,
  designations: string[],
  isLoggedIn: boolean
): NavItem[] {
  return NAV_ITEMS.filter(item => {
    if (section !== 'all' && item.section !== section && item.section !== 'both') return false;
    return isItemVisible(item, tier, designations, isLoggedIn);
  });
}

export function getItemsByGroup(items: NavItem[], group: string): NavItem[] {
  return items.filter(i => i.group === group);
}

export function getItemsByDrawerSection(items: NavItem[], section: NavItem['drawerSection']): NavItem[] {
  return items.filter(i => i.drawerSection === section);
}

/* ────────────────────────── Sidebar do admin (#2974 F0b) ────────────────────── */
// Movido de src/components/admin/AdminSidebar.tsx sem mudar nenhuma entrada. A fusão com NAV_ITEMS é a F1.
export interface AdminSidebarItem {
  href: string;
  label: Record<string, string>;
  icon: string;
  /**
   * Permission gate for this item. A single permission string, or an array =
   * OR-semantics (item shows if the member holds ANY of them). Arrays exist
   * because some pages admit more than one audience the permission model can't
   * fold into one string (e.g. chapter-report: GP via admin.access OR chapter
   * roles via admin.analytics.chapter). Nav is a UX hint; the page self-gates.
   */
  permission?: Permission | Permission[];
  /**
   * #1590 — porta alternativa por ROTA, em OR com `permission`.
   *
   * `permission` fala o vocabulário V3 (tabela hardcoded de tier + designação). A página fala
   * `canAccessAdminRoute`, que desde a correção do #1590 também conhece o comitê de seleção. Um
   * avaliador de comitê passava na página e sumia daqui: a tela abria com o menu lateral sem a
   * entrada que descreve onde ele está.
   *
   * Só a entrada de Seleção declara isto por enquanto; reconciliar as ~40 restantes é o #1046.
   */
  routeKey?: AdminRouteKey;
}

export interface AdminSidebarSection {
  id: string;
  emoji: string;
  label: Record<string, string>;
  items: AdminSidebarItem[];
}

// Normalize an item's permission gate to a list (see AdminSidebarItem.permission).
export const adminSidebarItemPerms = (item: AdminSidebarItem): Permission[] =>
  item.permission == null ? [] : Array.isArray(item.permission) ? item.permission : [item.permission];

export const ADMIN_SIDEBAR_SECTIONS: AdminSidebarSection[] = [
  {
    id: 'overview', emoji: '📊',
    label: { 'pt-BR': 'Visão Geral', 'en-US': 'Overview', 'es-LATAM': 'Visión General' },
    items: [
      { href: '/admin', label: { 'pt-BR': 'Dashboard', 'en-US': 'Dashboard', 'es-LATAM': 'Dashboard' }, icon: 'LayoutDashboard', permission: 'admin.access' },
    ],
  },
  {
    id: 'people', emoji: '👥',
    label: { 'pt-BR': 'Pessoas', 'en-US': 'People', 'es-LATAM': 'Personas' },
    items: [
      { href: '/admin/members', label: { 'pt-BR': 'Membros', 'en-US': 'Members', 'es-LATAM': 'Miembros' }, icon: 'Users', permission: 'admin.access' },
      { href: '/admin/initiatives', label: { 'pt-BR': 'Iniciativas', 'en-US': 'Initiatives', 'es-LATAM': 'Iniciativas' }, icon: 'Briefcase' }, // acesso: ADMIN_ROUTE_ACCESS
      { href: '/admin/tribes', label: { 'pt-BR': 'Comparação de Tribos', 'en-US': 'Tribes Comparison', 'es-LATAM': 'Comparación de Tribus' }, icon: 'GitCompare', permission: 'admin.access' },
      { href: '/admin/selection', label: { 'pt-BR': 'Processo Seletivo', 'en-US': 'Selection Process', 'es-LATAM': 'Proceso Selectivo' }, icon: 'UserPlus', permission: 'admin.members.manage', routeKey: 'admin_selection' },
      { href: '/admin/filiacao', label: { 'pt-BR': 'Filiação', 'en-US': 'Affiliation', 'es-LATAM': 'Afiliación' }, icon: 'SearchCheck' }, // acesso: ADMIN_ROUTE_ACCESS
      { href: '/admin/jornadas', label: { 'pt-BR': 'Jornadas de Onboarding', 'en-US': 'Onboarding Journeys', 'es-LATAM': 'Jornadas de Onboarding' }, icon: 'Route' }, // acesso: ADMIN_ROUTE_ACCESS
      { href: '/admin/vep-reconciliation', label: { 'pt-BR': 'Reconciliação VEP', 'en-US': 'VEP Reconciliation', 'es-LATAM': 'Reconciliación VEP' }, icon: 'ArrowLeftRight', permission: 'admin.access' },
      { href: '/admin/adoption', label: { 'pt-BR': 'Adoção', 'en-US': 'Adoption', 'es-LATAM': 'Adopción' }, icon: 'Activity', permission: 'admin.analytics' },
      { href: '/admin/certificates', label: { 'pt-BR': 'Certificados & Termos', 'en-US': 'Certificates & Agreements', 'es-LATAM': 'Certificados y Acuerdos' }, icon: 'FileCheck', permission: 'admin.access' },
      { href: '/admin/members/drive-teardown', label: { 'pt-BR': 'Teardown de Drive', 'en-US': 'Drive Teardown', 'es-LATAM': 'Teardown de Drive' }, icon: 'HardDrive', permission: 'admin.members.manage' },
      { href: '/admin/cohort-health', label: { 'pt-BR': 'Saúde da Coorte', 'en-US': 'Cohort Health', 'es-LATAM': 'Salud de la Cohorte' }, icon: 'HeartPulse', permission: ['admin.members.manage', 'admin.analytics'] },
    ],
  },
  {
    id: 'content', emoji: '📋',
    label: { 'pt-BR': 'Conteúdo', 'en-US': 'Content', 'es-LATAM': 'Contenido' },
    items: [
      { href: '/admin/blog', label: { 'pt-BR': 'Blog', 'en-US': 'Blog', 'es-LATAM': 'Blog' }, icon: 'PenSquare' }, // acesso: ADMIN_ROUTE_ACCESS
      { href: '/admin/publications', label: { 'pt-BR': 'Publicações', 'en-US': 'Publications', 'es-LATAM': 'Publicaciones' }, icon: 'BookOpen', permission: 'admin.publications' },
      { href: '/admin/curatorship', label: { 'pt-BR': 'Curadoria', 'en-US': 'Curatorship', 'es-LATAM': 'Curaduría' }, icon: 'CheckCircle', permission: 'admin.curation' },
      { href: '/admin/comms-ops', label: { 'pt-BR': 'Comunicação', 'en-US': 'Communications', 'es-LATAM': 'Comunicación' }, icon: 'Megaphone' }, // acesso: ADMIN_ROUTE_ACCESS
      { href: '/admin/comms', label: { 'pt-BR': 'Mídia Social', 'en-US': 'Social Media', 'es-LATAM': 'Redes Sociales' }, icon: 'BarChart3' }, // acesso: ADMIN_ROUTE_ACCESS
      { href: '/admin/webinars', label: { 'pt-BR': 'Webinars', 'en-US': 'Webinars', 'es-LATAM': 'Webinars' }, icon: 'MonitorPlay' }, // acesso: ADMIN_ROUTE_ACCESS
      { href: '/admin/knowledge', label: { 'pt-BR': 'Biblioteca de Recursos', 'en-US': 'Resource Library', 'es-LATAM': 'Biblioteca de Recursos' }, icon: 'Library', permission: 'admin.access' },
    ],
  },
  {
    id: 'reports', emoji: '📈',
    label: { 'pt-BR': 'Relatórios', 'en-US': 'Reports', 'es-LATAM': 'Informes' },
    items: [
      { href: '/admin/portfolio', label: { 'pt-BR': 'Portfólio Executivo', 'en-US': 'Executive Portfolio', 'es-LATAM': 'Portafolio Ejecutivo' }, icon: 'Briefcase', permission: 'admin.portfolio' },
      { href: '/admin/report', label: { 'pt-BR': 'Gerador de Relatório', 'en-US': 'Report Builder', 'es-LATAM': 'Generador de Informes' }, icon: 'FileBarChart' }, // acesso: ADMIN_ROUTE_ACCESS
      { href: '/admin/cycle-report', label: { 'pt-BR': 'Relatório do Ciclo', 'en-US': 'Cycle Report', 'es-LATAM': 'Informe del Ciclo' }, icon: 'FileText', permission: 'admin.analytics' },
      { href: '/admin/chapter', label: { 'pt-BR': 'Meu Capítulo', 'en-US': 'My Chapter', 'es-LATAM': 'Mi Capítulo' }, icon: 'Building', permission: 'admin.analytics.chapter' },
      { href: '/admin/chapter-report', label: { 'pt-BR': 'Relatório do Capítulo', 'en-US': 'Chapter Report', 'es-LATAM': 'Informe del Capítulo' }, icon: 'FileText' }, // acesso: ADMIN_ROUTE_ACCESS
      { href: '/admin/analytics', label: { 'pt-BR': 'Analytics', 'en-US': 'Analytics', 'es-LATAM': 'Analytics' }, icon: 'BarChart3' }, // acesso: ADMIN_ROUTE_ACCESS
    ],
  },
  {
    id: 'operations', emoji: '⚙️',
    label: { 'pt-BR': 'Operações', 'en-US': 'Operations', 'es-LATAM': 'Operaciones' },
    items: [
      { href: '/admin/campaigns', label: { 'pt-BR': 'Campanhas', 'en-US': 'Campaigns', 'es-LATAM': 'Campañas' }, icon: 'Mail', permission: 'admin.campaigns' },
      { href: '/admin/sustainability', label: { 'pt-BR': 'Sustentabilidade', 'en-US': 'Sustainability', 'es-LATAM': 'Sostenibilidad' }, icon: 'Leaf', permission: 'admin.sustainability' },
      { href: '/admin/pilots', label: { 'pt-BR': 'Pilotos', 'en-US': 'Pilots', 'es-LATAM': 'Pilotos' }, icon: 'Rocket', permission: 'admin.portfolio' },
      { href: '/admin/agenda-recorrente', label: { 'pt-BR': 'Agenda Recorrente', 'en-US': 'Recurring Agenda', 'es-LATAM': 'Agenda Recurrente' }, icon: 'CalendarClock', permission: 'system.global_config' },
      { href: '/admin/agenda-viva', label: { 'pt-BR': 'Agenda Viva', 'en-US': 'Live Agenda', 'es-LATAM': 'Agenda Viva' }, icon: 'CalendarDays', permission: 'admin.events.manage' },
      { href: '/admin/organization', label: { 'pt-BR': 'Organização', 'en-US': 'Organization', 'es-LATAM': 'Organización' }, icon: 'Building', permission: 'system.global_config' },
      { href: '/admin/settings', label: { 'pt-BR': 'Configurações', 'en-US': 'Settings', 'es-LATAM': 'Configuraciones' }, icon: 'Settings', permission: 'system.global_config' },
      { href: '/admin/audit-log', label: { 'pt-BR': 'Registro de Auditoria', 'en-US': 'Audit Log', 'es-LATAM': 'Registro de Auditoría' }, icon: 'ClipboardList', permission: 'system.global_config' },
      { href: '/admin/data-health', label: { 'pt-BR': 'Data Health', 'en-US': 'Data Health', 'es-LATAM': 'Data Health' }, icon: 'SearchCheck', permission: 'system.global_config' },
      { href: '/admin/ai-calibration', label: { 'pt-BR': 'Calibração de IA', 'en-US': 'AI Calibration', 'es-LATAM': 'Calibración de IA' }, icon: 'SlidersHorizontal', permission: 'system.global_config' },
      { href: '/admin/initiative-kinds', label: { 'pt-BR': 'Tipos de Iniciativa', 'en-US': 'Initiative Kinds', 'es-LATAM': 'Tipos de Iniciativa' }, icon: 'Shapes', permission: 'system.global_config' },
      { href: '/admin/tags', label: { 'pt-BR': 'Tags', 'en-US': 'Tags', 'es-LATAM': 'Tags' }, icon: 'Tag', permission: 'admin.access' },
      { href: '/admin/governance-v2', label: { 'pt-BR': 'Governança', 'en-US': 'Governance', 'es-LATAM': 'Gobernanza' }, icon: 'Shield' }, // acesso: ADMIN_ROUTE_ACCESS
      { href: '/admin/gamification', label: { 'pt-BR': 'Gamificação', 'en-US': 'Gamification', 'es-LATAM': 'Gamificación' }, icon: 'Trophy', permission: 'admin.gamification' },
      { href: '/admin/partnerships', label: { 'pt-BR': 'Parcerias', 'en-US': 'Partnerships', 'es-LATAM': 'Alianzas' }, icon: 'Handshake' }, // acesso: ADMIN_ROUTE_ACCESS
      { href: '/help', label: { 'pt-BR': 'Ajuda / Guia', 'en-US': 'Help / Guide', 'es-LATAM': 'Ayuda / Guía' }, icon: 'HelpCircle', permission: 'workspace.access' },
    ],
  },
];

/**
 * #2974 (F0b): o predicado da sidebar, fora do componente para que o componente e o teste de matriz usem a mesma
 * função. Item sem portão aparece sempre; item com portão aparece se o membro tem alguma das permissões
 * (`hasPermission`) ou passa em `canAccessAdminRoute` pela `routeKey`. Sem membro, só os itens sem portão.
 */
export function isAdminSidebarItemVisible(member: any, item: AdminSidebarItem): boolean {
  // #2974 (F1): rota com acesso declarado responde pela declaração, como a página.
  if (ADMIN_ROUTE_ACCESS[item.href]) return canEnterAdminRoute(item.href, member);
  const ps = adminSidebarItemPerms(item);
  if (ps.length === 0 && !item.routeKey) return true;
  if (!member) return false;
  return ps.some(p => hasPermission(member, p))
    || (!!item.routeKey && canAccessAdminRoute(member, item.routeKey));
}
