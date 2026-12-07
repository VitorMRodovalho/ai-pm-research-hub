/**
 * W96 Contract Test: Route ACL
 * Validates that every route in navigation.config.ts respects its minTier
 * and lgpdSensitive flag for all tier levels.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = process.cwd();
const NAV_CONFIG = readFileSync(resolve(ROOT, 'src/lib/navigation.config.ts'), 'utf8');

const TIER_RANK = {
  visitor: 0,
  member: 1,
  observer: 2,
  leader: 3,
  admin: 4,
  superadmin: 5,
};

const ALL_TIERS = Object.keys(TIER_RANK);

function extractItemBlock(key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`\\{\\s*key:\\s*'${escaped}'[\\s\\S]*?\\}`, 'm');
  const match = NAV_CONFIG.match(regex);
  if (!match) throw new Error(`Nav item not found: ${key}`);
  return match[0];
}

function readStringProp(block, name) {
  const match = block.match(new RegExp(`${name}:\\s*'([^']+)'`));
  return match ? match[1] : '';
}

function readBooleanProp(block, name, fallback = false) {
  const match = block.match(new RegExp(`${name}:\\s*(true|false)`));
  return match ? match[1] === 'true' : fallback;
}

function readArrayProp(block, name) {
  const match = block.match(new RegExp(`${name}:\\s*\\[([^\\]]*)\\]`));
  if (!match) return [];
  return match[1].split(',').map(e => e.trim().replace(/^'|'$/g, '')).filter(Boolean);
}

function parseNavItem(key) {
  const block = extractItemBlock(key);
  return {
    key,
    href: readStringProp(block, 'href'),
    minTier: readStringProp(block, 'minTier'),
    requiresAuth: readBooleanProp(block, 'requiresAuth'),
    lgpdSensitive: readBooleanProp(block, 'lgpdSensitive'),
    allowedDesignations: readArrayProp(block, 'allowedDesignations'),
    allowedOperationalRoles: readArrayProp(block, 'allowedOperationalRoles'),
    // #1591 — quarto eixo. Precisa estar MODELADO aqui: um eixo de autoridade que o guard de ACL
    // não conhece é um caminho para rota `lgpdSensitive` que ninguém vigia, e as asserções abaixo
    // continuariam verdes enquanto a porta estivesse aberta.
    allowedSelectionCommittee: readStringProp(block, 'allowedSelectionCommittee'),
    // #3261 — quinto eixo, modelado aqui pelo mesmo motivo do quarto.
    allowedEvaluationAssignment: readBooleanProp(block, 'allowedEvaluationAssignment'),
  };
}

function canAccess(item, profile) {
  if (item.requiresAuth && !profile.isLoggedIn) return false;
  const meetsMinTier = TIER_RANK[profile.tier] >= TIER_RANK[item.minTier];
  const hasDesig = item.allowedDesignations.some(d => profile.designations.includes(d));
  const hasOpRole = item.allowedOperationalRoles.includes(profile.operationalRole || '');
  // Só conta quando a ENTRADA declara o eixo: um perfil "sou do comitê" não abre rota que não o
  // declarou. Espelha `getItemAccessibility` em src/lib/navigation.config.ts.
  const hasCommittee =
    item.allowedSelectionCommittee === 'any' ? Boolean(profile.selectionCommitteeRole)
    : item.allowedSelectionCommittee === 'evaluator' ? profile.selectionCommitteeRole === 'evaluator'
    : false;
  const hasAssignment = item.allowedEvaluationAssignment === true && profile.hasEvaluationAssignment === true;
  const enabled = meetsMinTier || hasDesig || hasOpRole || hasCommittee || hasAssignment;
  if (item.lgpdSensitive && !enabled) return false;
  return enabled;
}

// Extract all nav item keys from config
const navItemKeys = [...NAV_CONFIG.matchAll(/key:\s*'([^']+)'/g)].map(m => m[1]);

// ─── Auth-required routes must deny unauthenticated access ───

test('all auth-required routes deny unauthenticated visitors', () => {
  const unauthenticatedVisitor = { tier: 'visitor', isLoggedIn: false, designations: [], operationalRole: '' };
  for (const key of navItemKeys) {
    const item = parseNavItem(key);
    if (item.requiresAuth) {
      assert.equal(canAccess(item, unauthenticatedVisitor), false,
        `Route ${key} (${item.href}) should deny unauthenticated visitors`);
    }
  }
});

// ─── LGPD-sensitive routes must be invisible to low-tier users ───

test('LGPD-sensitive routes are inaccessible to researchers', () => {
  const researcher = { tier: 'member', isLoggedIn: true, designations: [], operationalRole: 'researcher' };
  const lgpdRoutes = navItemKeys.map(parseNavItem).filter(i => i.lgpdSensitive);
  assert.ok(lgpdRoutes.length >= 3, `Expected ≥3 LGPD routes, found ${lgpdRoutes.length}`);
  for (const item of lgpdRoutes) {
    assert.equal(canAccess(item, researcher), false,
      `LGPD route ${item.key} (${item.href}) should deny researcher tier`);
  }
});

test('LGPD-sensitive routes are inaccessible to tribe leaders without designation', () => {
  const leader = { tier: 'leader', isLoggedIn: true, designations: [], operationalRole: 'tribe_leader' };
  const lgpdRoutes = navItemKeys.map(parseNavItem).filter(i => i.lgpdSensitive);
  for (const item of lgpdRoutes) {
    assert.equal(canAccess(item, leader), false,
      `LGPD route ${item.key} should deny tribe_leader without designation`);
  }
});

// ─── #1591: o quarto eixo abre o que declara, e SÓ o que declara ───

test('#1591: committee membership opens ONLY the routes that declare the axis', () => {
  // O risco de introduzir um eixo novo é ele virar uma chave-mestra. Um membro do comitê é, em
  // tudo o mais, um voluntário comum: não pode ganhar acesso a comms, finanças ou settings.
  const committeeMember = {
    tier: 'member', isLoggedIn: true, designations: [], operationalRole: 'tribe_leader',
    selectionCommitteeRole: 'evaluator',
  };
  const abertas = navItemKeys.map(parseNavItem)
    .filter(i => i.requiresAuth && canAccess(i, committeeMember))
    .filter(i => !i.allowedSelectionCommittee);

  // O que sobra tem de ser explicável por tier/designation, nunca pelo comitê.
  for (const item of abertas) {
    const semComite = canAccess(item, { ...committeeMember, selectionCommitteeRole: null });
    assert.equal(semComite, true,
      `${item.key} abriu POR CAUSA do comitê sem declarar allowedSelectionCommittee`);
  }
});

test('#1591: a rota de seleção abre para o comitê INTEIRO e fecha para quem não é', () => {
  const item = parseNavItem('admin-selection');
  assert.equal(item.lgpdSensitive, true, 'a tela expõe PII de candidato — o flag não pode sumir');
  assert.equal(item.allowedSelectionCommittee, 'any', 'o painel é o que o observador acompanha');

  const base = { tier: 'member', isLoggedIn: true, designations: [], operationalRole: 'tribe_leader' };
  assert.equal(canAccess(item, { ...base, selectionCommitteeRole: 'evaluator' }), true);
  assert.equal(canAccess(item, { ...base, selectionCommitteeRole: 'observer' }), true,
    'observar o processo é literalmente a função do observador');
  assert.equal(canAccess(item, { ...base, selectionCommitteeRole: null }), false,
    'tribe_leader FORA do comitê continua barrado — é o que separa o eixo novo de um vazamento');
});

test('#1591: a FILA de avaliação é só de quem avalia — observador não', () => {
  // Decisão do PM (07/08/2026): peer review aberto a todo o comitê, EXCETO observadores, que só
  // visualizam. A primeira versão do eixo não distinguia papel e teria posto a fila (com botão
  // "Avaliar") na frente dos 4 observadores do ciclo vivo.
  const item = parseNavItem('my-evaluations');
  assert.equal(item.allowedSelectionCommittee, 'evaluator');
  assert.equal(item.lgpdSensitive, true, 'a fila lista nome de candidato');

  const base = { tier: 'member', isLoggedIn: true, designations: [], operationalRole: 'tribe_leader' };
  assert.equal(canAccess(item, { ...base, selectionCommitteeRole: 'evaluator' }), true);
  assert.equal(canAccess(item, { ...base, selectionCommitteeRole: 'observer' }), false,
    'observador OBSERVA: convidá-lo a pontuar candidato não é a função dele');
  assert.equal(canAccess(item, { ...base, selectionCommitteeRole: null }), false);
});

// ─── #3261: o quinto eixo (atribuição de avaliação) abre o que declara, e SÓ o que declara ───

test('#3261: atribuição de avaliação abre a fila e nenhuma outra rota', () => {
  // Medido em 07/12/2026: o líder de uma linha em piloto avalia por atribuição, fora do comitê,
  // e o item "Minhas avaliações" não aparecia. O eixo novo não pode virar chave-mestra.
  const lider = { tier: 'leader', isLoggedIn: true, designations: [], operationalRole: 'tribe_leader',
    selectionCommitteeRole: null };
  const comAtribuicao = { ...lider, hasEvaluationAssignment: true };

  const fila = parseNavItem('my-evaluations');
  assert.equal(fila.allowedEvaluationAssignment, true, 'a fila precisa declarar o eixo');
  assert.equal(fila.lgpdSensitive, true, 'a fila lista nome de candidato');
  assert.equal(canAccess(fila, comAtribuicao), true, 'avaliador por atribuição vê a própria fila');
  assert.equal(canAccess(fila, lider), false, 'líder sem atribuição continua sem a fila');

  const painel = parseNavItem('admin-selection');
  assert.equal(canAccess(painel, comAtribuicao), false,
    'atribuição não abre o painel do comitê: é o motivo de o eixo não ser o do comitê');

  const abertas = navItemKeys.map(parseNavItem)
    .filter(i => i.requiresAuth && canAccess(i, comAtribuicao))
    .filter(i => !i.allowedEvaluationAssignment);
  for (const item of abertas) {
    assert.equal(canAccess(item, lider), true,
      `${item.key} abriu POR CAUSA da atribuição sem declarar allowedEvaluationAssignment`);
  }
});

test('LGPD-sensitive routes are accessible to admin tier', () => {
  const admin = { tier: 'admin', isLoggedIn: true, designations: [], operationalRole: 'manager' };
  const lgpdRoutes = navItemKeys.map(parseNavItem).filter(i => i.lgpdSensitive);
  for (const item of lgpdRoutes) {
    assert.equal(canAccess(item, admin), true,
      `LGPD route ${item.key} should allow admin tier`);
  }
});

// ─── Every route respects its declared minTier ───

test('every route with minTier blocks users below that tier (without qualifying designation)', () => {
  for (const key of navItemKeys) {
    const item = parseNavItem(key);
    if (!item.requiresAuth) continue; // skip public routes

    const minRank = TIER_RANK[item.minTier];
    // Test all tiers below minTier
    for (const tier of ALL_TIERS) {
      if (TIER_RANK[tier] >= minRank) continue;
      const profile = { tier, isLoggedIn: true, designations: [], operationalRole: '' };
      // Should be denied (unless they have a qualifying designation/role, which we don't provide)
      assert.equal(canAccess(item, profile), false,
        `Route ${key} (minTier=${item.minTier}) should deny tier=${tier}`);
    }
  }
});

// ─── Specific LGPD route checks ───

test('admin/selection requires admin tier and is LGPD-sensitive', () => {
  const item = parseNavItem('admin-selection');
  assert.equal(item.minTier, 'admin');
  assert.equal(item.lgpdSensitive, true);
  assert.equal(item.requiresAuth, true);
});

test('admin/comms requires admin tier and is LGPD-sensitive', () => {
  const item = parseNavItem('admin-comms');
  assert.equal(item.minTier, 'admin');
  assert.equal(item.lgpdSensitive, true);
  assert.equal(item.requiresAuth, true);
});

test('admin/comms-ops requires admin tier and is LGPD-sensitive', () => {
  const item = parseNavItem('admin-comms-ops');
  assert.equal(item.minTier, 'admin');
  assert.equal(item.lgpdSensitive, true);
  assert.equal(item.requiresAuth, true);
});

test('admin/settings requires superadmin', () => {
  const item = parseNavItem('admin-settings');
  assert.equal(item.minTier, 'superadmin');
  const admin = { tier: 'admin', isLoggedIn: true, designations: [], operationalRole: 'manager' };
  assert.equal(canAccess(item, admin), false, 'admin/settings should deny non-superadmin');
  const superadmin = { tier: 'superadmin', isLoggedIn: true, designations: [], operationalRole: 'manager' };
  assert.equal(canAccess(item, superadmin), true, 'admin/settings should allow superadmin');
});

// ─── Designation override tests ───

// #2974 (F1): o caso "comms_member abre admin-comms pela designação" saiu daqui. A rota decide pela ação V4
// (ADMIN_ROUTE_ACCESS), coberta no 2974-f1-link-e-pagina, e as RPCs da tela não leem designação.

// #2974 (F1): o caso "curator abre admin-analytics pela designação" saiu daqui. A rota decide pela ação V4
// (ADMIN_ROUTE_ACCESS), coberta no 2974-f1-link-e-pagina, e exec_role_transitions não lê designação.
