import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  useTable,
  tableFeatures,
  columnSizingFeature,
  columnVisibilityFeature,
  rowSortingFeature,
  createSortedRowModel,
  sortFns,
  flexRender,
  type ColumnDef,
  type SortingState,
} from '@tanstack/react-table';
import { usePageI18n } from '../../i18n/usePageI18n';
import { canForAnyTribe } from '../../lib/permissions';
import { throwIfRefused } from '../../lib/rpc-checked';
import {
  Users,
  Percent,
  Clock,
  AlertTriangle,
  ShieldAlert,
  Trophy,
  Download,
  Search,
  ChevronUp,
  ChevronDown,
  ChevronRight,
  Loader2,
  AlertCircle,
} from 'lucide-react';

/* TanStack Table 9: features and row models are declared up front. The grid only sorts;
   filtering happens before the table (filteredRows), so no filtering feature is registered.
   columnSizingFeature backs the column `size` options and header.getSize() (sticky offsets);
   columnVisibilityFeature backs row.getVisibleCells(), which the body rows render (without it
   the grid throws on first render: measured with a server-side render before this commit).
   sortFns registers the built-ins so the default 'auto' sort keeps resolving as in v8. */
const gridFeatures = tableFeatures({
  columnSizingFeature,
  columnVisibilityFeature,
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns,
});

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

function getSb() {
  if (typeof window === 'undefined') return null;
  return (window as any).navGetSb?.();
}

async function waitForSb(maxRetries = 15): Promise<any> {
  let sb = getSb();
  let retries = 0;
  while (!sb && retries < maxRetries) {
    await new Promise((r) => setTimeout(r, 250));
    sb = getSb();
    retries++;
  }
  return sb;
}

function getMember() {
  if (typeof window === 'undefined') return null;
  return (window as any).navGetMember?.();
}

function canManageAttendance(): boolean {
  const m = getMember();
  if (!m) return false;
  if (m.is_superadmin) return true;
  if (m.operational_role === 'manager') return true;
  if ((m.designations || []).includes('deputy_manager')) return true;
  // ADR-0007 V4 (p163 Opção C): grid attendance management for tribe-scoped
  // leaders via canForAnyTribe('manage_event'). Replaces V3 tribe_leader cache
  // exact-match. See docs/audit/P163_A3_BACKFILL_DECISION_AUDIT.md.
  return canForAnyTribe('manage_event');
}

function isChapterBoard(): boolean {
  const m = getMember();
  return !!m && (m.designations || []).includes('chapter_board');
}

interface GridEvent {
  id: string;
  date: string;
  title: string;
  type: string;
  nature: string | null;
  tribe_id: string;
  tribe_name: string;
  duration_minutes: number;
  week_number: number;
  is_cancelled: boolean;
  /** #1710: quando o evento foi selado. NULO = lista aberta, e por isso a celula sem linha diz
   *  'unrecorded' em vez de falta. A grade decidia por este campo sem nunca o mostrar. */
  roster_sealed_at: string | null;
}

interface GridMember {
  id: string;
  name: string;
  chapter: string;
  /** @deprecated #1656 - fracao 0-1. Use rate_pct; sai na limpeza. */
  rate: number;
  /** #1656 - percentual 0-100, 1 casa. Mesma escala e arredondamento do painel. */
  rate_pct: number;
  hours: number;
  eligible_count: number;
  present_count: number;
  unrecorded_count?: number;
  detractor_status: string | null;
  consecutive_absences: number;
  attendance: Record<string, 'present' | 'absent' | 'excused' | 'na' | 'unrecorded'>;
  member_status?: string;
}

interface GridTribe {
  tribe_id: string;
  tribe_name: string;
  leader_name: string;
  /** @deprecated #1656 - fracao 0-1. Use avg_rate_pct. */
  avg_rate: number;
  /** #1656 - percentual 0-100, 1 casa. */
  avg_rate_pct: number;
  member_count: number;
  members: GridMember[];
}

interface GridSummary {
  total_members: number;
  /** @deprecated #1656 - fracao 0-1. Use overall_rate_pct. */
  overall_rate: number;
  /** #1656 - percentual 0-100, 1 casa. */
  overall_rate_pct: number;
  unrecorded_cells?: number;
  total_hours: number;
  detractors_count: number;
  at_risk_count: number;
}

interface GridData {
  summary: GridSummary;
  events: GridEvent[];
  tribes: GridTribe[];
}

interface FlatRow {
  memberId: string;
  name: string;
  tribeName: string;
  tribeId: string;
  chapter: string;
  rate: number;
  hours: number;
  detractorStatus: string | null;
  consecutiveAbsences: number;
  eligibleCount: number;
  presentCount: number;
  attendance: Record<string, 'present' | 'absent' | 'excused' | 'na' | 'unrecorded'>;
  memberStatus?: string;
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/* #1655: grupo sintetico que get_attendance_grid publica para quem nao tem tribo.
   Antes, a RPC indexava 'tribes' por public.tribes e essas pessoas ficavam sem linha
   (medido em 10/08: summary.total_members = 83, corpo renderizando 66). O rotulo vem
   traduzido no fetch; a RPC manda 'Cross-functional' como fallback para consumidores
   sem i18n (o CSV, por exemplo). */
const CROSS_FUNCTIONAL_ID = '__cross_functional__';

/* #1710: quem nao tem NENHUMA celula elegivel nao tem taxa, e exibir 0% para essa pessoa e uma
   acusacao de novo tipo: le como "nao foi a nada" sobre quem simplesmente nao e cobrada de
   presenca. A RPC entrega rate_pct COALESCE 0 para nao quebrar o contrato numerico; quem decide
   se ha o que mostrar e eligible_count. Medido em 10/08, depois de alinhar a elegibilidade a
   coorte do selo: 12 pessoas nesse estado. */
const SEM_TAXA = '-';
const temTaxa = (eligibleCount: number) => eligibleCount > 0;
const formatRate = (rate: number, eligibleCount: number) =>
  temTaxa(eligibleCount) ? `${rate.toFixed(1)}%` : SEM_TAXA;
const rateColorFor = (rate: number, eligibleCount: number) =>
  !temTaxa(eligibleCount)
    ? 'text-[var(--text-muted)]'
    : rate < 50 ? 'text-red-600' : rate < 75 ? 'text-amber-600' : 'text-green-600';

const TYPE_ABBR: Record<string, string> = {
  geral: '🌐 G',
  tribo: '🔬 T',
  lideranca: '👥 L',
  kickoff: '🚀 K',
  comms: '📢 C',
  webinar: '🎙️ W',
  evento_externo: '🌍 E',
  '1on1': '🔒 1',
  parceria: '🤝 P',
  entrevista: '📌 I',
};

function getTypeFull(t: (k: string, fb?: string) => string): Record<string, string> {
  return {
    G: t('attendance.grid.legendGeral', 'Geral'),
    T: t('attendance.grid.legendTribo', 'Tribo'),
    L: t('attendance.grid.legendLideranca', 'Liderança'),
    K: t('attendance.grid.legendKickoff', 'Kickoff'),
    C: t('attendance.grid.legendComms', 'Comms'),
  };
}

function getLocale(): string {
  const lang = document.documentElement.lang || 'pt-BR';
  if (lang.startsWith('en')) return 'en-US';
  if (lang.startsWith('es')) return 'es';
  return 'pt-BR';
}

function fmtDate(iso: string): string {
  const locale = getLocale();
  const date = new Date(iso + 'T12:00:00');
  const day = date.toLocaleDateString(locale, { day: '2-digit' });
  const month = date.toLocaleDateString(locale, { month: 'short' }).replace('.', '');
  return `${day}/${month.charAt(0).toUpperCase() + month.slice(1)}`;
}

function statusCell(v: string | undefined, hasReason: boolean = false) {
  switch (v) {
    case 'present':
      return { label: '\u2705', bg: 'bg-green-100 dark:bg-green-900/30', csv: 'P' };
    case 'absent':
      return { label: '\u274C', bg: 'bg-red-100 dark:bg-red-900/30', csv: 'F' };
    case 'excused':
      // p87 Sprint UX: asterisco quando reason persistida (audit trail visible)
      return { label: hasReason ? '\u26A0\uFE0F*' : '\u26A0\uFE0F', bg: 'bg-blue-100 dark:bg-blue-900/30', csv: 'FJ' };
    case 'unrecorded':
      // #1657: evento passado, nao selado e sem linha. Nao e falta - e ausencia de REGISTRO.
      return { label: '\u25CB', bg: 'bg-gray-50 dark:bg-gray-800/20', csv: 'SR' };
    default:
      return { label: '\u2014', bg: 'bg-gray-100 dark:bg-gray-800/40', csv: 'NA' };
  }
}

function rowTint(rate: number) {
  if (isChapterBoard()) return '';
  if (rate < 50) return 'bg-red-50/60 dark:bg-red-950/20';
  if (rate < 75) return 'bg-amber-50/60 dark:bg-amber-950/20';
  return '';
}

/* Sticky column styles */
const STICKY_LEFT_BASE: React.CSSProperties = {
  position: 'sticky' as const,
  zIndex: 20,
  background: 'var(--surface-base, #f9fafb)',
};

const STICKY_RIGHT: React.CSSProperties = {
  position: 'sticky' as const,
  right: 0,
  zIndex: 20,
  background: 'var(--surface-base, #f9fafb)',
};

const STICKY_LEFT_TD_BASE: React.CSSProperties = {
  position: 'sticky' as const,
  zIndex: 10,
  background: 'var(--surface-card, #fff)',
};

const STICKY_RIGHT_TD: React.CSSProperties = {
  position: 'sticky' as const,
  right: 0,
  zIndex: 10,
  background: 'var(--surface-card, #fff)',
};

/* ------------------------------------------------------------------ */
/*  KPI Cards                                                          */
/* ------------------------------------------------------------------ */

function KpiCard({
  icon: Icon,
  label,
  value,
  suffix,
  accent,
}: {
  icon: any;
  label: string;
  value: string | number;
  suffix?: string;
  accent?: string;
}) {
  return (
    <div className="bg-[var(--surface-card)] border border-[var(--border-subtle)] rounded-2xl p-4 flex flex-col gap-1">
      <div className="flex items-center gap-2 text-[var(--text-muted)] text-xs font-semibold">
        <Icon size={14} className={accent || 'text-[var(--color-teal)]'} />
        {label}
      </div>
      <p className="text-xl font-extrabold text-[var(--text-primary)]">
        {value}
        {suffix && <span className="text-xs font-normal text-[var(--text-muted)]"> {suffix}</span>}
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Main Component                                                     */
/* ------------------------------------------------------------------ */

type DetractorFilter = 'all' | 'detractor' | 'at_risk' | 'regular';

export default function AttendanceGridTab() {
  const t = usePageI18n();

  /* State */
  const [data, setData] = useState<GridData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tribeFilter, setTribeFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState('all');
  const [natureFilter, setNatureFilter] = useState('all');
  const [detractorFilter, setDetractorFilter] = useState<DetractorFilter>('all');
  const [search, setSearch] = useState('');
  const [sorting, setSorting] = useState<SortingState>([{ id: 'rate', desc: false }]);
  const [isMobile, setIsMobile] = useState(false);
  const [expandedTribes, setExpandedTribes] = useState<Set<string>>(new Set());
  const [toggling, setToggling] = useState<string | null>(null);
  const [showAllEvents, setShowAllEvents] = useState(false);
  const [showBulkExcused, setShowBulkExcused] = useState(false);
  const [excuseReasons, setExcuseReasons] = useState<Record<string, string>>({});
  const [memberReady, setMemberReady] = useState(!!getMember());

  /* Wait for member to be available (nav loads async) */
  useEffect(() => {
    if (memberReady) return;
    const check = () => { if (getMember()) setMemberReady(true); };
    window.addEventListener('nav:member', check, { once: true });
    const timer = setInterval(() => { if (getMember()) { setMemberReady(true); clearInterval(timer); } }, 500);
    return () => { window.removeEventListener('nav:member', check); clearInterval(timer); };
  }, [memberReady]);

  /* Toggle attendance cell — click handler for managers */
  /* p87 bug member A fix (2026-05-01, Sprint UX):
     Cycle SHORTENED: na/absent → present, present → absent, excused → absent.
     Excused only set via long-press modal (handleSetExcused) to capture reason.
     Confirms before destroying persisted reason on excused → absent. */
  const handleToggle = useCallback(async (eventId: string, memberId: string, current: string) => {
    const sb = getSb();
    if (!sb || toggling) return;
    const cellKey = `${eventId}:${memberId}`;

    // Cycle: present/excused → absent, na/absent → present (skip excused)
    const nextState: 'present' | 'absent' = current === 'present' || current === 'excused' ? 'absent' : 'present';

    // Confirm before destroying persisted reason
    if (current === 'excused' && excuseReasons[cellKey]) {
      const persistedReason = excuseReasons[cellKey];
      const confirmMsg = (t('attendance.grid.confirmDestroyReason', 'Isso removerá o motivo registrado: "{reason}". Continuar?') || 'Confirmar?').replace('{reason}', persistedReason);
      if (!window.confirm(confirmMsg)) return;
    }

    setToggling(cellKey);
    try {
      // #3149: na autoatendência, mark_member_present delega a register_own_presence, que recusa no corpo
      const { data: rpcData, error: rpcErr } = await sb.rpc('mark_member_present', {
        p_event_id: eventId, p_member_id: memberId, p_present: nextState === 'present',
      });
      if (rpcErr) throw rpcErr;
      throwIfRefused(rpcData);
      // If going from excused to absent, also clear excused flag
      if (current === 'excused') {
        const { error: clearErr } = await sb.rpc('mark_member_excused', { p_event_id: eventId, p_member_id: memberId, p_excused: false });
        if (clearErr) throw clearErr;
      }

      // Optimistic update in local data
      setData(prev => {
        if (!prev) return prev;
        const updated = JSON.parse(JSON.stringify(prev)) as GridData;
        for (const tribe of updated.tribes) {
          for (const m of tribe.members) {
            if (m.id === memberId) {
              m.attendance[eventId] = nextState as any;
            }
          }
        }
        return updated;
      });
      // Clear persisted reason if excused was cleared
      if (current === 'excused') {
        setExcuseReasons(prev => { const n = { ...prev }; delete n[cellKey]; return n; });
      }
      const toastMap: Record<string, string> = {
        present: t('attendance.grid.toastPresent', '✅ Presente'),
        absent: t('attendance.grid.toastAbsent', '❌ Ausente'),
      };
      (window as any).toast?.(toastMap[nextState], 'success');
    } catch (e: any) {
      console.error('Toggle failed:', e);
      (window as any).toast?.('Erro ao registrar presença', 'error');
    } finally {
      setToggling(null);
    }
  }, [toggling, excuseReasons, t]);

  /* p87 long-press modal state (Layer 2+3 — captures reason for excused) */
  const [excusedModal, setExcusedModal] = useState<null | { eventId: string; memberId: string; memberName: string; current: string }>(null);
  const [reasonDraft, setReasonDraft] = useState('');
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressFiredRef = useRef(false);

  const startLongPress = useCallback((data: { eventId: string; memberId: string; memberName: string; current: string }) => {
    longPressFiredRef.current = false;
    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = setTimeout(() => {
      longPressFiredRef.current = true;
      setExcusedModal(data);
      setReasonDraft(excuseReasons[`${data.eventId}:${data.memberId}`] || '');
    }, 300);
  }, [excuseReasons]);

  const cancelLongPress = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  /* Sets state via modal — handles all 3 states with optional reason */
  const handleSetState = useCallback(async (state: 'present' | 'absent' | 'excused', reason: string = '') => {
    if (!excusedModal) return;
    const sb = getSb();
    if (!sb) return;
    const { eventId, memberId, current } = excusedModal;
    const cellKey = `${eventId}:${memberId}`;

    // Confirm if destroying persisted reason
    if (current === 'excused' && state !== 'excused' && excuseReasons[cellKey]) {
      const persistedReason = excuseReasons[cellKey];
      const confirmMsg = (t('attendance.grid.confirmDestroyReason', 'Isso removerá o motivo registrado: "{reason}". Continuar?') || 'Confirmar?').replace('{reason}', persistedReason);
      if (!window.confirm(confirmMsg)) return;
    }

    setExcusedModal(null);
    setToggling(cellKey);
    try {
      if (state === 'excused') {
        const { error } = await sb.rpc('mark_member_excused', {
          p_event_id: eventId, p_member_id: memberId, p_excused: true, p_reason: reason || null,
        });
        if (error) throw error;
      } else {
        const { data: d1, error: e1 } = await sb.rpc('mark_member_present', {
          p_event_id: eventId, p_member_id: memberId, p_present: state === 'present',
        });
        if (e1) throw e1;
        throwIfRefused(d1);
        if (current === 'excused') {
          const { error: e2 } = await sb.rpc('mark_member_excused', { p_event_id: eventId, p_member_id: memberId, p_excused: false });
          if (e2) throw e2;
        }
      }

      // Optimistic update
      setData(prev => {
        if (!prev) return prev;
        const updated = JSON.parse(JSON.stringify(prev)) as GridData;
        for (const tribe of updated.tribes) {
          for (const m of tribe.members) {
            if (m.id === memberId) m.attendance[eventId] = state as any;
          }
        }
        return updated;
      });
      // Update reason map
      if (state === 'excused' && reason) {
        setExcuseReasons(prev => ({ ...prev, [cellKey]: reason }));
      } else if (state !== 'excused') {
        setExcuseReasons(prev => { const n = { ...prev }; delete n[cellKey]; return n; });
      }

      const toastMap: Record<string, string> = {
        present: t('attendance.grid.toastPresent', '✅ Presente'),
        excused: t('attendance.grid.toastExcused', '⚠️ Falta justificada'),
        absent: t('attendance.grid.toastAbsent', '❌ Ausente'),
      };
      (window as any).toast?.(toastMap[state], 'success');
    } catch (e: any) {
      console.error('SetState failed:', e);
      (window as any).toast?.('Erro ao registrar presença', 'error');
    } finally {
      setToggling(null);
    }
  }, [excusedModal, excuseReasons, t]);

  // #529: the excused modal is now openable via keyboard (focused ⋮ + Enter/Space), so it
  // must be closable via keyboard too — Escape closes it (mirror of the backdrop click).
  useEffect(() => {
    if (!excusedModal) return;
    const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') setExcusedModal(null); };
    document.addEventListener('keydown', onEsc);
    return () => document.removeEventListener('keydown', onEsc);
  }, [excusedModal]);

  /* Document-level click delegation for attendance cells */
  useEffect(() => {
    const clickHandler = (e: MouseEvent) => {
      // p87 Sprint UX: skip click if long-press already fired (modal opened)
      if (longPressFiredRef.current) {
        longPressFiredRef.current = false;
        return;
      }
      // #519: visible per-cell affordance (⋮) opens the SAME 3-option modal as the long-press
      // (Presente / Ausente / Falta justificada + motivo). Makes "Justificada" discoverable
      // without the hidden 300ms long-press.
      const excuseEl = (e.target as HTMLElement)?.closest('[data-excuse-affordance]') as HTMLElement | null;
      if (excuseEl) {
        const cell = excuseEl.closest('[data-toggle-event]') as HTMLElement | null;
        if (cell) {
          const eventId = cell.dataset.toggleEvent!;
          const memberId = cell.dataset.toggleMember!;
          const memberName = cell.dataset.toggleMemberName || 'Membro';
          const current = cell.dataset.toggleCurrent || 'none';
          setExcusedModal({ eventId, memberId, memberName, current });
          setReasonDraft(excuseReasons[`${eventId}:${memberId}`] || '');
        }
        return;
      }
      const target = (e.target as HTMLElement)?.closest('[data-toggle-event]') as HTMLElement;
      if (!target) return;
      const eventId = target.dataset.toggleEvent!;
      const memberId = target.dataset.toggleMember!;
      const current = target.dataset.toggleCurrent || 'none';
      handleToggle(eventId, memberId, current);
    };

    // p87 Sprint UX: long-press 300ms opens modal with 3-state choice + reason input
    let pressTimer: ReturnType<typeof setTimeout> | null = null;
    const pointerDownHandler = (e: PointerEvent) => {
      // #519 review: ignore the visible ⋮ affordance — it has its own click handler; starting
      // the long-press timer here would trigger the cell active:scale-95 jank on press.
      if ((e.target as HTMLElement)?.closest('[data-excuse-affordance]')) return;
      const target = (e.target as HTMLElement)?.closest('[data-toggle-event]') as HTMLElement;
      if (!target) return;
      longPressFiredRef.current = false;
      if (pressTimer) clearTimeout(pressTimer);
      pressTimer = setTimeout(() => {
        longPressFiredRef.current = true;
        const eventId = target.dataset.toggleEvent!;
        const memberId = target.dataset.toggleMember!;
        const memberName = target.dataset.toggleMemberName || 'Membro';
        const current = target.dataset.toggleCurrent || 'none';
        setExcusedModal({ eventId, memberId, memberName, current });
        setReasonDraft(excuseReasons[`${eventId}:${memberId}`] || '');
      }, 300);
    };
    const pointerUpHandler = () => {
      if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
    };
    const contextMenuHandler = (e: MouseEvent) => {
      // Prevent iOS native context menu when long-press fires on attendance cell
      const target = (e.target as HTMLElement)?.closest('[data-toggle-event]');
      if (target) e.preventDefault();
    };

    // Keyboard a11y: Enter/Space toggles cell (WCAG 2.1.1)
    const keyHandler = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      // #529: keyboard parity for the visible ⋮ excused affordance — when it is the
      // focused element, open the 3-option modal instead of toggling the cell (mirror of
      // the click handler). Checked FIRST so a focused affordance never falls through to
      // the cell's present/absent toggle. (Cell + ⋮ are each tabIndex=0 → two tab stops per
      // cell, intentional: each action is keyboard-distinct.)
      const excuseEl = (e.target as HTMLElement)?.closest('[data-excuse-affordance]') as HTMLElement | null;
      if (excuseEl) {
        e.preventDefault();
        const cell = excuseEl.closest('[data-toggle-event]') as HTMLElement | null;
        if (cell) {
          const eventId = cell.dataset.toggleEvent!;
          const memberId = cell.dataset.toggleMember!;
          const memberName = cell.dataset.toggleMemberName || 'Membro';
          const current = cell.dataset.toggleCurrent || 'none';
          setExcusedModal({ eventId, memberId, memberName, current });
          setReasonDraft(excuseReasons[`${eventId}:${memberId}`] || '');
        }
        return;
      }
      const target = (e.target as HTMLElement)?.closest('[data-toggle-event]') as HTMLElement;
      if (!target) return;
      e.preventDefault();
      const eventId = target.dataset.toggleEvent!;
      const memberId = target.dataset.toggleMember!;
      const current = target.dataset.toggleCurrent || 'none';
      handleToggle(eventId, memberId, current);
    };

    document.addEventListener('click', clickHandler);
    document.addEventListener('pointerdown', pointerDownHandler);
    document.addEventListener('pointerup', pointerUpHandler);
    document.addEventListener('pointercancel', pointerUpHandler);
    document.addEventListener('contextmenu', contextMenuHandler);
    document.addEventListener('keydown', keyHandler);
    return () => {
      document.removeEventListener('click', clickHandler);
      document.removeEventListener('pointerdown', pointerDownHandler);
      document.removeEventListener('pointerup', pointerUpHandler);
      document.removeEventListener('pointercancel', pointerUpHandler);
      document.removeEventListener('contextmenu', contextMenuHandler);
      document.removeEventListener('keydown', keyHandler);
      if (pressTimer) clearTimeout(pressTimer);
    };
  }, [handleToggle, excuseReasons]);

  /* Responsive */
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    setIsMobile(mq.matches);
    const handler = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  /* Fetch — FIX 6: proper error handling for RPC response */
  useEffect(() => {
    (async () => {
      try {
        const sb = await waitForSb();
        if (!sb) {
          setError(t('attendance.grid.errorNoSb', 'Could not connect to database'));
          setLoading(false);
          return;
        }
        const { data: result, error: rpcErr } = await sb.rpc('get_attendance_grid', {
          p_tribe_id: null,
          p_event_type: null,
        });
        if (rpcErr) throw rpcErr;

        /* FIX 6: check if RPC result itself contains an error key */
        if (result && typeof result === 'object' && 'error' in result && result.error) {
          setError(
            typeof result.error === 'string'
              ? result.error
              : result.error?.message || t('attendance.grid.errorGeneric', 'Failed to load attendance grid'),
          );
          setLoading(false);
          return;
        }

        const parsed = result as GridData;

        /* #1656: a normalizacao morreu com a escala. A RPC publica *_pct em 0-100 e o front
           nao adivinha mais a escala - o palpite "raw <= 1 => fracao" lia 1% como 100%. */

        /* #1655: o grupo dos sem-tribo chega rotulado em ingles; traduz aqui, uma vez, em vez
           de espalhar o sentinel por cada leitura de tribe_name. */
        if (parsed?.tribes) {
          for (const tr of parsed.tribes) {
            if (tr.tribe_id === CROSS_FUNCTIONAL_ID) {
              tr.tribe_name = t('attendance.grid.crossFunctional', 'Cross-functional');
            }
          }
        }

        setData(parsed);

        /* Load excuse reasons for tooltip */
        try {
          const { data: excuses } = await sb.from('attendance')
            .select('event_id, member_id, excuse_reason')
            .eq('excused', true)
            .not('excuse_reason', 'is', null);
          if (excuses) {
            const map: Record<string, string> = {};
            for (const ex of excuses) {
              map[`${ex.event_id}:${ex.member_id}`] = ex.excuse_reason;
            }
            setExcuseReasons(map);
          }
        } catch { /* best effort */ }

        /* Initialize expanded tribes — all expanded by default.
           #1655: o grupo dos sem-tribo ja vem em parsed.tribes, entao nao precisa mais ser
           empurrado a mao aqui. */
        if (parsed && parsed.tribes) {
          setExpandedTribes(new Set(parsed.tribes.map((tr) => tr.tribe_id)));
        }
      } catch (e: any) {
        setError(e?.message || t('attendance.grid.errorGeneric', 'Failed to load attendance grid'));
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  /* #246: live-refresh the grid via Supabase Realtime on the attendance table.
     Without this, presence marks made by other leaders (or in another tab) only appear
     after a manual reload. Requires public.attendance in the supabase_realtime publication
     (migration 20260805000099). Patches the same data.tribes[].members[].attendance[eventId]
     cell the optimistic toggle writes, keyed by member id + event id. The acting user's own
     write echoes back here too, but the `changed` guard makes it a no-op (already applied
     optimistically), so there is no flicker. NOTE: derived stats (member rate %, tribe avg,
     KPI cards) are NOT recomputed here — same as the optimistic toggle path; they refresh on
     the next full grid load. */
  useEffect(() => {
    if (!memberReady) return;
    let channel: any = null;
    let cancelled = false;
    (async () => {
      const sb = await waitForSb();
      if (!sb || cancelled) return;
      channel = sb
        .channel('attendance_grid_live')
        .on(
          'postgres_changes' as any,
          { event: '*', schema: 'public', table: 'attendance' },
          (payload: any) => {
            const isDelete = payload?.eventType === 'DELETE';
            const row = isDelete ? payload?.old : payload?.new;
            const eventId: string | undefined = row?.event_id;
            const memberId: string | undefined = row?.member_id;
            if (!eventId || !memberId) return;
            const nextState: 'present' | 'absent' | 'excused' | 'na' | 'unrecorded' =
              // #1657: apagar a linha (clear_member_attendance) devolve a celula a "sem registro",
              // que e o estado que ela tinha antes de alguem registrar. 'na' significa NAO ELEGIVEL
              // e diria outra coisa.
              isDelete ? 'unrecorded' : row.excused ? 'excused' : row.present ? 'present' : 'absent';
            setData(prev => {
              if (!prev) return prev;
              // Only act if this member + event are displayed in the current grid.
              const eventShown = prev.events.some(e => e.id === eventId);
              if (!eventShown) return prev;
              let changed = false;
              for (const tb of prev.tribes) {
                for (const m of tb.members) {
                  if (m.id === memberId && m.attendance[eventId] !== nextState) changed = true;
                }
              }
              if (!changed) return prev; // member off-grid, or echo of an already-applied write
              const updated = JSON.parse(JSON.stringify(prev)) as GridData;
              for (const tb of updated.tribes) {
                for (const m of tb.members) {
                  if (m.id === memberId) m.attendance[eventId] = nextState;
                }
              }
              return updated;
            });
            // keep the excuse-reason tooltip map in sync (REPLICA IDENTITY FULL carries excuse_reason)
            const key = `${eventId}:${memberId}`;
            if (!isDelete && row.excused && row.excuse_reason) {
              setExcuseReasons(prev => ({ ...prev, [key]: row.excuse_reason }));
            } else {
              // not excused, deleted, OR excused-without-reason → drop any stale cached reason
              setExcuseReasons(prev => { const n = { ...prev }; delete n[key]; return n; });
            }
          },
        )
        .subscribe();
    })();
    return () => {
      cancelled = true;
      if (channel) { const sb = getSb(); sb?.removeChannel(channel); }
    };
  }, [memberReady]);

  /* Flatten tribes->members */
  const flatRows = useMemo<FlatRow[]>(() => {
    if (!data) return [];
    const rows: FlatRow[] = [];
    for (const tribe of data.tribes) {
      for (const m of tribe.members) {
        rows.push({
          memberId: m.id,
          name: m.name,
          tribeName: tribe.tribe_name,
          tribeId: tribe.tribe_id,
          chapter: m.chapter,
          rate: m.rate_pct,   // #1656: 0-100 vindo do contrato, sem adivinhar escala
          hours: m.hours,
          detractorStatus: m.detractor_status,
          consecutiveAbsences: m.consecutive_absences,
          eligibleCount: m.eligible_count,
          presentCount: m.present_count,
          attendance: m.attendance,
          memberStatus: m.member_status,
        });
      }
    }
    return rows;
  }, [data]);

  /* Filtered events — show general events even when tribe-filtered if any
     filtered member has a non-"na" status for that event.
     Exclude events more than 7 days in the future to avoid grid clutter. */
  const filteredEvents = useMemo(() => {
    if (!data) return [];
    const maxDate = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    return data.events.filter((ev) => {
      if (ev.date > maxDate) return false;
      if (typeFilter !== 'all' && ev.type !== typeFilter) return false;
      if (natureFilter !== 'all' && ev.nature !== natureFilter) return false;
      if (tribeFilter !== 'all') {
        // Tribe-specific events: only show if they belong to the filtered tribe
        if (ev.tribe_id !== null && String(ev.tribe_id) !== tribeFilter) return false;
        // General events (tribe_id=null): show if any filtered member has non-"na" status
        if (ev.tribe_id === null) {
          const tribeMembers = flatRows.filter((r) => String(r.tribeId) === tribeFilter);
          const anyRelevant = tribeMembers.some((m) => {
            const status = m.attendance?.[ev.id];
            return status && status !== 'na';
          });
          if (!anyRelevant) return false;
        }
      }
      return true;
    });
  }, [data, typeFilter, natureFilter, tribeFilter, flatRows]);

  /* Filtered rows — FIX 7: detractor status filter */
  const filteredRows = useMemo(() => {
    let rows = flatRows;
    if (tribeFilter !== 'all') {
      rows = rows.filter((r) => String(r.tribeId) === tribeFilter);
    }
    if (detractorFilter !== 'all') {
      rows = rows.filter((r) => {
        if (detractorFilter === 'detractor') return r.detractorStatus === 'detractor';
        if (detractorFilter === 'at_risk') return r.detractorStatus === 'at_risk';
        if (detractorFilter === 'regular') return !r.detractorStatus || r.detractorStatus === 'regular';
        return true;
      });
    }
    if (search.trim()) {
      const q = search.toLowerCase();
      rows = rows.filter(
        (r) =>
          r.name.toLowerCase().includes(q) ||
          r.tribeName.toLowerCase().includes(q) ||
          r.chapter.toLowerCase().includes(q),
      );
    }
    return rows;
  }, [flatRows, tribeFilter, detractorFilter, search]);

  /* Filtered KPIs — computed from filteredRows so KPI cards reflect active filters */
  const filteredKPIs = useMemo(() => {
    const members = filteredRows;
    const total = members.length;
    /* #1710: a media so pode correr sobre quem TEM taxa. Incluir as 12 pessoas sem nenhuma
       celula elegivel (que a RPC entrega com rate_pct 0) puxaria a media para baixo com zeros
       que nao significam ausencia. */
    const comTaxa = members.filter((m) => temTaxa(m.eligibleCount));
    const avgRate = comTaxa.length > 0 ? comTaxa.reduce((s, m) => s + m.rate, 0) / comTaxa.length : 0;
    const totalHours = members.reduce((s, m) => s + m.hours, 0);
    const detractors = members.filter(m => m.detractorStatus === 'detractor').length;
    const atRisk = members.filter(m => m.detractorStatus === 'at_risk').length;
    return { total, avgRate, totalHours, detractors, atRisk };
  }, [filteredRows]);

  /* Best tribe */
  const bestTribe = useMemo(() => {
    /* #1655: o grupo dos sem-tribo aparece em data.tribes para ter linha na grade, mas nao
       e uma tribo - deixa-lo concorrer faria o KPI "melhor tribo" nomear o grupo sintetico. */
    const real = data?.tribes.filter((tr) => tr.tribe_id !== CROSS_FUNCTIONAL_ID) ?? [];
    if (real.length === 0) return null;
    return real.reduce((best, cur) => (cur.avg_rate_pct > best.avg_rate_pct ? cur : best), real[0]);
  }, [data]);

  /* FIX 1: Week-grouped event columns */
  /* FIX 4: Within each week, sub-group by date */
  const weekGroups = useMemo(() => {
    const weekMap = new Map<number, GridEvent[]>();
    filteredEvents.forEach((e) => {
      const week = e.week_number;
      if (!weekMap.has(week)) weekMap.set(week, []);
      weekMap.get(week)!.push(e);
    });
    return Array.from(weekMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([week, evts]) => {
        const dateMap = new Map<string, GridEvent[]>();
        evts.forEach((e) => {
          if (!dateMap.has(e.date)) dateMap.set(e.date, []);
          dateMap.get(e.date)!.push(e);
        });
        const dateGroups = Array.from(dateMap.entries()).sort(([a], [b]) => a.localeCompare(b));
        return { week, evts, dateGroups };
      });
  }, [filteredEvents]);

  /* Columns with week grouping */
  const columns = useMemo<ColumnDef<typeof gridFeatures, FlatRow, any>[]>(() => {
    const cols: ColumnDef<typeof gridFeatures, FlatRow, any>[] = [
      {
        id: 'status_icon',
        header: '',
        size: 36,
        enableSorting: false,
        meta: { sticky: 'left', leftOffset: 0 },
        cell: ({ row }) => {
          if (isChapterBoard()) return null;
          const d = row.original.detractorStatus;
          if (d === 'detractor') return <span title={t('attendance.grid.detractor', 'Detractor')}>🔴</span>;
          if (d === 'at_risk') return <span title={t('attendance.grid.atRisk', 'At risk')}>🟡</span>;
          return null;
        },
      },
      {
        accessorKey: 'name',
        header: t('attendance.grid.name', 'Name'),
        size: 160,
        enableSorting: true,
        meta: { sticky: 'left', leftOffset: 36 },
      },
      {
        accessorKey: 'chapter',
        header: t('attendance.grid.chapter', 'Chapter'),
        size: 100,
        enableSorting: true,
        meta: { sticky: 'left', leftOffset: 196 },
      },
    ];

    /* FIX 1+3+4: event columns grouped by week > date > type abbreviation */
    const typeFull = getTypeFull(t);
    for (const { dateGroups } of weekGroups) {
      for (const [, dateEvts] of dateGroups) {
        for (const ev of dateEvts) {
          const abbr = TYPE_ABBR[ev.type] || ev.type.charAt(0).toUpperCase();
          const fullTypeName = typeFull[abbr] || ev.type;
          cols.push({
            id: `ev_${ev.id}`,
            header: () => (
              <span title={`${fullTypeName} — ${ev.title}`} className="cursor-help font-extrabold">
                {abbr}
              </span>
            ),
            size: 52,
            enableSorting: false,
            meta: { weekNumber: ev.week_number, date: ev.date },
            cell: ({ row }) => {
              const cellKey = `${ev.id}:${row.original.memberId}`;
              const reason = row.original.attendance[ev.id] === 'excused' ? excuseReasons[cellKey] : undefined;
              const st = statusCell(row.original.attendance[ev.id], !!reason);
              const manage = canManageAttendance();
              const titleText = reason
                ? `⚠️ ${reason}`
                : manage
                  ? `${ev.title} — clique para alternar / segurar para menu`
                  : ev.title;
              return (
                <span
                  className={`relative inline-flex items-center justify-center w-full h-full text-xs ${st.bg} rounded px-1 ${manage ? 'cursor-pointer hover:ring-2 hover:ring-navy/30 select-none focus-visible:ring-2 focus-visible:ring-navy/50 focus:outline-none' : ''}`}
                  title={titleText}
                  {...(manage ? {
                    'data-toggle-event': ev.id,
                    'data-toggle-member': row.original.memberId,
                    'data-toggle-member-name': row.original.name,
                    'data-toggle-current': row.original.attendance[ev.id] || 'none',
                    role: 'button',
                    tabIndex: 0,
                  } : {})}
                >
                  {st.label}
                  {manage && (
                    <span data-excuse-affordance role="button" tabIndex={0}
                      aria-label={t('attendance.grid.cellMenu', 'Marcar: Presente / Ausente / Falta justificada (com motivo)')}
                      title={t('attendance.grid.cellMenu', 'Marcar: Presente / Ausente / Falta justificada (com motivo)')}
                      className="absolute top-0 right-0 px-0.5 text-[10px] leading-none font-bold text-[var(--text-muted)] hover:text-navy cursor-pointer select-none rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-navy/50">⋮</span>
                  )}
                </span>
              );
            },
          });
        }
      }
    }

    /* FIX 4: Rate column sticky right */
    cols.push({
      accessorKey: 'rate',
      header: t('attendance.grid.rate', 'Rate %'),
      size: 80,
      enableSorting: true,
      meta: { sticky: 'right' },
      cell: ({ row }) => {
        const { rate, eligibleCount } = row.original;
        return (
          <span
            className={`font-bold ${rateColorFor(rate, eligibleCount)}`}
            title={temTaxa(eligibleCount) ? undefined : t('attendance.grid.noEligibleEvents', 'Sem eventos elegíveis no ciclo')}
          >
            {temTaxa(eligibleCount) ? `${Math.round(rate)}%` : SEM_TAXA}
          </span>
        );
      },
    });

    return cols;
  }, [weekGroups, t, memberReady]);

  /* Table instance */
  const table = useTable({
    features: gridFeatures,
    data: filteredRows,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
  });

  /* FIX 5: Group rows by tribe for collapsible rendering */
  /* #1655: o grupo dos sem-tribo agora vem de data.tribes, como qualquer outro. O fallback
     antigo montava esse grupo aqui a partir de linhas orfas, e era inerte por construcao:
     as linhas sao achatadas de data.tribes[].members[], entao nenhuma podia ficar de fora
     do tribeMap. Quem nao tinha tribo nao chegava ate aqui - nao chegava nem na RPC. */
  const groupedByTribe = useMemo(() => {
    if (!data) return [];
    const sortedRows = table.getRowModel().rows;
    const tribeMap = new Map<string, { tribe: GridTribe; rows: typeof sortedRows }>();

    for (const tribe of data.tribes) {
      tribeMap.set(tribe.tribe_id, { tribe, rows: [] });
    }

    for (const row of sortedRows) {
      tribeMap.get(row.original.tribeId)?.rows.push(row);
    }

    return Array.from(tribeMap.values()).filter((g) => g.rows.length > 0);
  }, [data, table.getRowModel().rows]);

  const toggleTribe = useCallback((tribeId: string) => {
    setExpandedTribes((prev) => {
      const next = new Set(prev);
      if (next.has(tribeId)) {
        next.delete(tribeId);
      } else {
        next.add(tribeId);
      }
      return next;
    });
  }, []);

  /* CSV Export */
  function exportCsv() {
    if (!data) return;
    const headers = [
      'Name',
      'Tribe',
      'Chapter',
      ...filteredEvents.map((e) => `${fmtDate(e.date)} ${TYPE_ABBR[e.type] || e.type}`),
      'Rate %',
    ];
    const csvRows = [headers.join(',')];
    for (const row of table.getRowModel().rows) {
      const r = row.original;
      const cells = [
        `"${r.name}"`,
        `"${r.tribeName}"`,
        `"${r.chapter}"`,
        ...filteredEvents.map((e) => statusCell(r.attendance[e.id]).csv),
        temTaxa(r.eligibleCount) ? `${r.rate.toFixed(1)}` : '',
      ];
      csvRows.push(cells.join(','));
    }
    const blob = new Blob([csvRows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const today = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `attendance_grid_${today}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  /* Helper to get sticky style for a column */
  function getStickyThStyle(meta: any): React.CSSProperties {
    if (!meta) return {};
    if (meta.sticky === 'left') return { ...STICKY_LEFT_BASE, left: meta.leftOffset ?? 0 };
    if (meta.sticky === 'right') return STICKY_RIGHT;
    return {};
  }

  function getStickyTdStyle(meta: any): React.CSSProperties {
    if (!meta) return {};
    if (meta.sticky === 'left') return { ...STICKY_LEFT_TD_BASE, left: meta.leftOffset ?? 0 };
    if (meta.sticky === 'right') return STICKY_RIGHT_TD;
    return {};
  }

  /* Total column count for colSpan */
  const totalColCount = columns.length;

  /* ---------------------------------------------------------------- */
  /*  Render                                                           */
  /* ---------------------------------------------------------------- */

  /* Loading */
  if (loading) {
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <div
              key={i}
              className="bg-[var(--surface-card)] border border-[var(--border-subtle)] rounded-2xl p-4 animate-pulse"
            >
              <div className="h-3 bg-[var(--border-subtle)] rounded w-16 mb-2" />
              <div className="h-6 bg-[var(--border-subtle)] rounded w-20" />
            </div>
          ))}
        </div>
        <div className="flex items-center justify-center py-20 text-[var(--text-muted)]">
          <Loader2 size={24} className="animate-spin mr-2" />
          {t('attendance.grid.loading', 'Loading attendance grid...')}
        </div>
      </div>
    );
  }

  /* Error */
  if (error) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-[var(--text-muted)] gap-3">
        <AlertCircle size={32} className="text-red-500" />
        <p className="text-sm">{error}</p>
      </div>
    );
  }

  if (!data) return null;

  return (
    <div className="space-y-5">
      {/* KPI Cards — driven by filteredKPIs so they reflect active filters */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        <KpiCard
          icon={Users}
          label={t('attendance.grid.totalMembers', 'Total Members')}
          value={filteredKPIs.total}
        />
        <KpiCard
          icon={Percent}
          label={t('attendance.grid.overallRate', 'Overall Rate')}
          value={`${filteredKPIs.avgRate.toFixed(1)}%`}
          accent={filteredKPIs.avgRate < 75 ? 'text-amber-500' : 'text-green-500'}
        />
        <KpiCard
          icon={Clock}
          label={t('attendance.grid.totalHours', 'Total Hours')}
          value={Math.round(filteredKPIs.totalHours)}
          suffix="h"
        />
        {!isChapterBoard() && (
          <KpiCard
            icon={ShieldAlert}
            label={t('attendance.grid.detractors', 'Detractors')}
            value={filteredKPIs.detractors}
            accent="text-red-500"
          />
        )}
        {!isChapterBoard() && (
          <KpiCard
            icon={AlertTriangle}
            label={t('attendance.grid.atRisk', 'At Risk')}
            value={filteredKPIs.atRisk}
            accent="text-amber-500"
          />
        )}
        <KpiCard
          icon={Trophy}
          label={t('attendance.grid.bestTribe', 'Best Tribe')}
          value={bestTribe ? bestTribe.tribe_name : '-'}
          suffix={bestTribe ? `${bestTribe.avg_rate_pct.toFixed(1)}%` : ''}
          accent="text-[var(--color-teal)]"
        />
      </div>

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center gap-3 bg-[var(--surface-card)] border border-[var(--border-subtle)] rounded-xl p-3">
        {/* Tribe */}
        <select
          value={tribeFilter}
          onChange={(e) => setTribeFilter(e.target.value)}
          className="bg-[var(--surface-base)] border border-[var(--border-default)] rounded-lg px-3 py-1.5 text-sm text-[var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--color-teal)]"
        >
          <option value="all">{t('attendance.grid.allTribes', 'All Tribes')}</option>
          {data.tribes.map((tr) => (
            <option key={tr.tribe_id} value={tr.tribe_id}>
              {tr.tribe_name}
            </option>
          ))}
        </select>

        {/* Event Type */}
        <select
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value)}
          className="bg-[var(--surface-base)] border border-[var(--border-default)] rounded-lg px-3 py-1.5 text-sm text-[var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--color-teal)]"
        >
          <option value="all">{t('attendance.grid.allTypes', 'All Types')}</option>
          <option value="geral">{t('attendance.grid.typeGeral', 'Geral')}</option>
          <option value="tribo">{t('attendance.grid.typeTribo', 'Tribo')}</option>
          <option value="lideranca">{t('attendance.grid.typeLideranca', 'Lideranca')}</option>
          <option value="kickoff">{t('attendance.grid.typeKickoff', 'Kickoff')}</option>
          <option value="comms">{t('attendance.grid.typeComms', 'Comms')}</option>
        </select>

        {/* Event Nature */}
        <select
          value={natureFilter}
          onChange={(e) => setNatureFilter(e.target.value)}
          className="bg-[var(--surface-base)] border border-[var(--border-default)] rounded-lg px-3 py-1.5 text-sm text-[var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--color-teal)]"
          title={t('attendance.grid.allNatures', 'All Natures')}
        >
          <option value="all">{t('attendance.grid.allNatures', 'Todas naturezas')}</option>
          <option value="recorrente">{t('attendance.grid.natureRecorrente', 'Recorrente')}</option>
          <option value="avulsa">{t('attendance.grid.natureAvulsa', 'Avulsa')}</option>
          <option value="workshop">{t('attendance.grid.natureWorkshop', 'Workshop')}</option>
          <option value="kickoff">{t('attendance.grid.natureKickoff', 'Kickoff')}</option>
          <option value="encerramento">{t('attendance.grid.natureEncerramento', 'Encerramento')}</option>
        </select>

        {/* FIX 7: Detractor Status Filter — hidden for chapter_board */}
        {!isChapterBoard() && (
          <select
            value={detractorFilter}
            onChange={(e) => setDetractorFilter(e.target.value as DetractorFilter)}
            className="bg-[var(--surface-base)] border border-[var(--border-default)] rounded-lg px-3 py-1.5 text-sm text-[var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--color-teal)]"
          >
            <option value="all">{t('attendance.grid.filterAll', 'Todos')}</option>
            <option value="detractor">{t('attendance.grid.filterDetractors', 'Detratores')}</option>
            <option value="at_risk">{t('attendance.grid.filterAtRisk', 'Em Risco')}</option>
            <option value="regular">{t('attendance.grid.filterRegular', 'Regulares')}</option>
          </select>
        )}

        {/* Search */}
        <div className="relative flex-1 min-w-[180px]">
          <Search
            size={14}
            className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
          />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('attendance.grid.search', 'Search member...')}
            className="w-full bg-[var(--surface-base)] border border-[var(--border-default)] rounded-lg pl-8 pr-3 py-1.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:ring-2 focus:ring-[var(--color-teal)]"
          />
        </div>

        {/* Smart filter toggle — GP only */}
        {canManageAttendance() && (
          <label className="inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)] cursor-pointer select-none whitespace-nowrap">
            <input
              type="checkbox"
              checked={showAllEvents}
              onChange={(e) => setShowAllEvents(e.target.checked)}
              className="rounded border-[var(--border-default)] accent-[var(--color-teal)]"
            />
            {t('attendance.grid.showAllEvents', 'Show all events')}
          </label>
        )}

        {/* CSV Export */}
        <button
          onClick={exportCsv}
          className="inline-flex items-center gap-1.5 bg-[var(--color-teal)] text-white text-sm font-semibold px-4 py-1.5 rounded-lg hover:opacity-90 transition-opacity"
        >
          <Download size={14} />
          {t('attendance.grid.export', 'Export CSV')}
        </button>

        {/* Bulk Excused */}
        {canManageAttendance() && (
          <button
            onClick={() => setShowBulkExcused(prev => !prev)}
            className="inline-flex items-center gap-1.5 bg-amber-500 text-white text-sm font-semibold px-4 py-1.5 rounded-lg hover:opacity-90 transition-opacity"
          >
            <AlertTriangle size={14} />
            {t('attendance.grid.bulkExcused', 'Marcar Off')}
          </button>
        )}
      </div>

      {/* Bulk Excused Form */}
      {showBulkExcused && canManageAttendance() && (
        <BulkExcusedForm members={flatRows} t={t} onDone={() => { setShowBulkExcused(false); window.location.reload(); }} />
      )}

      {/* FIX 3: Legend bar */}
      <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--text-muted)] bg-[var(--surface-card)] border border-[var(--border-subtle)] rounded-lg px-3 py-2">
        <span className="font-semibold text-[var(--text-primary)]">
          {t('attendance.grid.legend', 'Legenda')}:
        </span>
        <span>✅ {t('attendance.legend_present', 'Presente')}</span>
        <span>❌ {t('attendance.legend_absent', 'Ausente')}</span>
        <span>⚠️ {t('attendance.legend_excused', 'Falta justificada')}</span>
        <span title={t('attendance.legend_excused_reason_hint', 'Asterisco indica motivo registrado')}>⚠️* {t('attendance.legend_excused_reason', 'com motivo')}</span>
        <span>— {t('attendance.legend_not_required', 'Não convocado')}</span>
        <span className="text-[var(--border-default)]">|</span>
        <span>🌐 <strong>G</strong> = {t('attendance.grid.legendGeral', 'Geral')}</span>
        <span>🔬 <strong>T</strong> = {t('attendance.grid.legendTribo', 'Tribo')}</span>
        <span>🚀 <strong>K</strong> = {t('attendance.grid.legendKickoff', 'Kickoff')}</span>
        <span>👥 <strong>L</strong> = {t('attendance.grid.legendLideranca', 'Liderança')}</span>
        <span>📢 <strong>C</strong> = {t('attendance.grid.legendComms', 'Comms')}</span>
      </div>

      {/* p87 Sprint UX: help banner explaining cycle + long-press */}
      {canManageAttendance() && (
        <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg px-3 py-2 flex items-start gap-2 text-[11px] text-blue-800 dark:text-blue-200">
          <span className="text-base leading-none">💡</span>
          <div>
            <strong>{t('attendance.helpTitle', 'Como marcar presença')}:</strong>{' '}
            {t('attendance.helpClick', 'Clique rápido alterna entre Presente ✅ e Ausente ❌.')}{' '}
            <strong>{t('attendance.helpExcuse', 'O botão ⋮ na célula (ou toque longo)')}</strong>{' '}
            {t('attendance.helpExcuseDetail', 'abre o menu com Falta Justificada ⚠️ + campo de motivo (opcional, recomendado).')}
          </div>
        </div>
      )}

      {/* Grid / Mobile */}
      {isMobile ? (
        <MobileCardList rows={table.getRowModel().rows} events={filteredEvents} t={t} excuseReasons={excuseReasons} />
      ) : !showAllEvents ? (
        /* Smart mode: each tribe section has its own table with only relevant event columns */
        <div className="bg-[var(--surface-card)] border border-[var(--border-subtle)] rounded-xl overflow-hidden">
          {groupedByTribe.length > 0 ? (
            groupedByTribe.map(({ tribe, rows: tribeRows }) => (
              <SmartTribeSection
                key={tribe.tribe_id}
                tribe={tribe}
                rows={tribeRows}
                allEvents={filteredEvents}
                isExpanded={expandedTribes.has(tribe.tribe_id)}
                onToggle={() => toggleTribe(tribe.tribe_id)}
                t={t}
                excuseReasons={excuseReasons}
              />
            ))
          ) : (
            <p className="px-4 py-12 text-center text-[var(--text-muted)] text-sm">
              {t('attendance.grid.noResults', 'No members found.')}
            </p>
          )}
        </div>
      ) : (
        /* Full mode: original single table with all event columns */
        <div className="bg-[var(--surface-card)] border border-[var(--border-subtle)] rounded-xl overflow-auto">
          <table className="w-full text-sm border-collapse">
            <thead>
              {/* Week group header row */}
              {weekGroups.length > 0 && (
                <tr className="border-b border-[var(--border-subtle)]">
                  <th
                    colSpan={3}
                    className="px-2 py-1 text-left text-xs font-bold text-[var(--text-muted)] bg-[var(--surface-base)]"
                    style={{ ...STICKY_LEFT_BASE, left: 0 }}
                  />
                  {weekGroups.map(({ week, evts }) => (
                    <th
                      key={`wk-${week}`}
                      colSpan={evts.length}
                      className="px-2 py-1 text-center text-xs font-bold text-[var(--color-teal)] bg-[var(--surface-base)] border-l border-[var(--border-subtle)]"
                    >
                      {t('attendance.grid.week', 'Sem')} {week}
                    </th>
                  ))}
                  <th
                    className="px-2 py-1 bg-[var(--surface-base)]"
                    style={STICKY_RIGHT}
                  />
                </tr>
              )}

              {/* Date sub-group header row */}
              {weekGroups.length > 0 && (
                <tr className="border-b border-[var(--border-subtle)]">
                  <th
                    colSpan={3}
                    className="px-2 py-0.5 bg-[var(--surface-base)]"
                    style={{ ...STICKY_LEFT_BASE, left: 0 }}
                  />
                  {weekGroups.flatMap(({ dateGroups }) =>
                    dateGroups.map(([date, dateEvts]) => (
                      <th
                        key={`dt-${date}`}
                        colSpan={dateEvts.length}
                        className="px-1 py-0.5 text-center text-[10px] font-semibold text-[var(--text-muted)] bg-[var(--surface-base)] border-l border-[var(--border-subtle)] whitespace-nowrap"
                      >
                        {fmtDate(date)}
                      </th>
                    ))
                  )}
                  <th
                    className="px-2 py-0.5 bg-[var(--surface-base)]"
                    style={STICKY_RIGHT}
                  />
                </tr>
              )}

              {/* Column headers */}
              {table.getHeaderGroups().map((hg) => (
                <tr key={hg.id} className="border-b border-[var(--border-subtle)]">
                  {hg.headers.map((header) => {
                    const meta = header.column.columnDef.meta as any;
                    return (
                      <th
                        key={header.id}
                        className="px-2 py-2 text-left text-xs font-bold text-[var(--text-muted)] bg-[var(--surface-base)] whitespace-nowrap sticky top-0 select-none"
                        style={{
                          width: header.getSize(),
                          ...getStickyThStyle(meta),
                        }}
                        onClick={
                          header.column.getCanSort()
                            ? header.column.getToggleSortingHandler()
                            : undefined
                        }
                      >
                        <span
                          className={`inline-flex items-center gap-1 ${header.column.getCanSort() ? 'cursor-pointer hover:text-[var(--text-primary)]' : ''}`}
                        >
                          {flexRender(header.column.columnDef.header, header.getContext())}
                          {header.column.getIsSorted() === 'asc' && <ChevronUp size={12} />}
                          {header.column.getIsSorted() === 'desc' && <ChevronDown size={12} />}
                        </span>
                      </th>
                    );
                  })}
                </tr>
              ))}
            </thead>
            <tbody>
              {groupedByTribe.length > 0 ? (
                groupedByTribe.map(({ tribe, rows: tribeRows }) => {
                  const isExpanded = expandedTribes.has(tribe.tribe_id);
                  return (
                    <TribeGroup
                      key={tribe.tribe_id}
                      tribe={tribe}
                      rows={tribeRows}
                      isExpanded={isExpanded}
                      onToggle={() => toggleTribe(tribe.tribe_id)}
                      totalColCount={totalColCount}
                      getStickyTdStyle={getStickyTdStyle}
                      t={t}
                    />
                  );
                })
              ) : (
                <tr>
                  <td
                    colSpan={totalColCount}
                    className="px-4 py-12 text-center text-[var(--text-muted)] text-sm"
                  >
                    {t('attendance.grid.noResults', 'No members found.')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* Row count */}
      <p className="text-xs text-[var(--text-muted)]">
        {t('attendance.grid.showing', 'Showing')} {table.getRowModel().rows.length}{' '}
        {t('attendance.grid.of', 'of')} {flatRows.length} {t('attendance.grid.members', 'members')}
      </p>

      {/* p87 Sprint UX: Excused state modal (long-press / right-click trigger) */}
      {excusedModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="excused-modal-title"
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
          onClick={(e) => { if (e.target === e.currentTarget) setExcusedModal(null); }}
        >
          <div className="bg-[var(--surface-card)] dark:bg-gray-800 rounded-2xl p-5 max-w-md w-full shadow-2xl border border-[var(--border-default)]">
            <h3 id="excused-modal-title" className="text-base font-bold mb-1 text-[var(--text-primary)]">
              {t('attendance.grid.modal.title', 'Marcar presença')}
            </h3>
            <p className="text-sm text-[var(--text-muted)] mb-4">
              {excusedModal.memberName}
            </p>
            <div className="space-y-2">
              <button
                type="button"
                autoFocus
                onClick={() => handleSetState('present')}
                className="w-full bg-green-50 hover:bg-green-100 dark:bg-green-900/20 dark:hover:bg-green-900/40 text-green-800 dark:text-green-200 px-4 py-3 rounded-lg flex items-center gap-2 font-semibold border border-green-200 dark:border-green-800 transition-colors"
              >
                ✅ {t('attendance.grid.modal.present', 'Presente')}
              </button>

              <div className="border-2 border-blue-200 dark:border-blue-800 bg-blue-50/50 dark:bg-blue-900/10 rounded-lg p-3">
                <button
                  type="button"
                  onClick={() => handleSetState('excused', reasonDraft.trim())}
                  className="w-full bg-blue-100 hover:bg-blue-200 dark:bg-blue-900/40 dark:hover:bg-blue-900/60 text-blue-800 dark:text-blue-200 px-4 py-3 rounded-lg flex items-center gap-2 font-semibold border border-blue-300 dark:border-blue-700 transition-colors mb-2"
                >
                  ⚠️ {t('attendance.grid.modal.excused', 'Falta justificada')}
                </button>
                <input
                  type="text"
                  value={reasonDraft}
                  onChange={(e) => setReasonDraft(e.target.value)}
                  placeholder={t('attendance.grid.modal.reasonPlaceholder', 'Motivo (recomendado)')}
                  aria-label={t('attendance.grid.modal.reasonAriaLabel', 'Motivo da falta justificada')}
                  aria-describedby="excused-reason-hint"
                  className="w-full text-sm border border-blue-300 dark:border-blue-700 rounded px-3 py-2 bg-white dark:bg-gray-900 text-[var(--text-primary)]"
                />
                <p id="excused-reason-hint" className="text-[11px] text-[var(--text-muted)] mt-1">
                  {t('attendance.grid.modal.reasonHint', 'Recomendado para registro de auditoria. Não obrigatório.')}
                </p>
              </div>

              <button
                type="button"
                onClick={() => handleSetState('absent')}
                className="w-full bg-red-50 hover:bg-red-100 dark:bg-red-900/20 dark:hover:bg-red-900/40 text-red-800 dark:text-red-200 px-4 py-3 rounded-lg flex items-center gap-2 font-semibold border border-red-200 dark:border-red-800 transition-colors"
              >
                ❌ {t('attendance.grid.modal.absent', 'Ausente')}
              </button>
            </div>
            <button
              type="button"
              onClick={() => setExcusedModal(null)}
              className="mt-4 text-sm text-[var(--text-muted)] hover:text-[var(--text-primary)] underline"
            >
              {t('attendance.grid.modal.cancel', 'Cancelar')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Tribe Group (collapsible)                                          */
/* ------------------------------------------------------------------ */

function TribeGroup({
  tribe,
  rows,
  isExpanded,
  onToggle,
  totalColCount,
  getStickyTdStyle,
  t,
}: {
  tribe: GridTribe;
  rows: any[];
  isExpanded: boolean;
  onToggle: () => void;
  totalColCount: number;
  getStickyTdStyle: (meta: any) => React.CSSProperties;
  t: (key: string, fb?: string) => string;
}) {
  const chevronClass = isExpanded
    ? 'transform rotate-90 transition-transform'
    : 'transition-transform';

  return (
    <>
      {/* Tribe header row */}
      <tr
        className="border-b border-[var(--border-subtle)] bg-[var(--surface-base)] cursor-pointer hover:bg-[var(--border-subtle)] transition-colors"
        onClick={onToggle}
      >
        <td
          colSpan={totalColCount}
          className="px-3 py-2 text-sm font-bold text-[var(--text-primary)]"
        >
          <span className="inline-flex items-center gap-2">
            <ChevronRight size={14} className={chevronClass} />
            <span>{tribe.tribe_name}</span>
            {tribe.leader_name && (
              <span className="text-[var(--text-muted)] font-normal text-xs">
                ({t('attendance.grid.leader', 'Líder')}: {tribe.leader_name})
              </span>
            )}
            <span className="text-xs font-semibold text-[var(--color-teal)]">
              — {t('attendance.grid.avg', 'Média')}: {tribe.avg_rate_pct.toFixed(1)}%
            </span>
            <span className="text-xs text-[var(--text-muted)] font-normal">
              ({rows.length} {t('attendance.grid.members', 'members')})
            </span>
          </span>
        </td>
      </tr>

      {/* Member rows */}
      {isExpanded &&
        rows.map((row: any) => (
          <tr
            key={row.id}
            className={`border-b border-[var(--border-subtle)] hover:bg-[var(--surface-base)] transition-colors ${rowTint(row.original.rate)}`}
          >
            {row.getVisibleCells().map((cell: any) => {
              const meta = cell.column.columnDef.meta as any;
              return (
                <td
                  key={cell.id}
                  className="px-2 py-1.5 whitespace-nowrap text-[var(--text-primary)]"
                  style={getStickyTdStyle(meta)}
                >
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </td>
              );
            })}
          </tr>
        ))}
    </>
  );
}

/* ------------------------------------------------------------------ */
/*  Smart Tribe Section (filtered columns per tribe)                   */
/* ------------------------------------------------------------------ */

function SmartTribeSection({
  tribe,
  rows,
  allEvents,
  isExpanded,
  onToggle,
  t,
  excuseReasons,
}: {
  tribe: GridTribe;
  rows: any[];
  allEvents: GridEvent[];
  isExpanded: boolean;
  onToggle: () => void;
  t: (key: string, fb?: string) => string;
  excuseReasons: Record<string, string>;
}) {
  const relevantEvents = useMemo(
    // #546: retain cancelled events even when all cells are 'na' — otherwise the
    // (now correctly all-'na') cancelled column vanishes entirely from the smart grid.
    // 29/09/2026: only a cancelled event of THIS tribe, or an org-wide one (no tribe). Otherwise every tribe's
    // section showed every other tribe's cancelled series (Tribe 2 on Mondays, Tribe 6 on Wednesdays), which read
    // as phantom and duplicated meetings to the Tribe 5 leader.
    () => allEvents.filter((evt) =>
      (evt.is_cancelled && (evt.tribe_id == null || String(evt.tribe_id) === String(tribe.tribe_id)))
      || rows.some((row) => row.original.attendance[evt.id] !== 'na')),
    [allEvents, rows, tribe.tribe_id],
  );

  const sectionWeekGroups = useMemo(() => {
    const weekMap = new Map<number, GridEvent[]>();
    relevantEvents.forEach((e) => {
      if (!weekMap.has(e.week_number)) weekMap.set(e.week_number, []);
      weekMap.get(e.week_number)!.push(e);
    });
    return Array.from(weekMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([week, evts]) => {
        const dateMap = new Map<string, GridEvent[]>();
        evts.forEach((e) => {
          if (!dateMap.has(e.date)) dateMap.set(e.date, []);
          dateMap.get(e.date)!.push(e);
        });
        return {
          week,
          evts,
          dateGroups: Array.from(dateMap.entries()).sort(([a], [b]) => a.localeCompare(b)),
        };
      });
  }, [relevantEvents]);

  const manage = canManageAttendance();
  const chevronClass = isExpanded ? 'transform rotate-90 transition-transform' : 'transition-transform';

  return (
    <div className="border-b border-[var(--border-subtle)] last:border-b-0">
      {/* Tribe header */}
      <div
        className="px-3 py-2 text-sm font-bold text-[var(--text-primary)] bg-[var(--surface-base)] cursor-pointer hover:bg-[var(--border-subtle)] transition-colors"
        onClick={onToggle}
      >
        <span className="inline-flex items-center gap-2">
          <ChevronRight size={14} className={chevronClass} />
          <span>{tribe.tribe_name}</span>
          {tribe.leader_name && (
            <span className="text-[var(--text-muted)] font-normal text-xs">
              ({t('attendance.grid.leader', 'Líder')}: {tribe.leader_name})
            </span>
          )}
          <span className="text-xs font-semibold text-[var(--color-teal)]">
            — {t('attendance.grid.avg', 'Média')}: {tribe.avg_rate_pct.toFixed(1)}%
          </span>
          <span className="text-xs text-[var(--text-muted)] font-normal">
            ({rows.length} {t('attendance.grid.members', 'members')})
          </span>
          <span className="text-xs text-[var(--text-muted)] font-normal">
            · {relevantEvents.length} {t('attendance.grid.events', 'events')}
          </span>
        </span>
      </div>

      {isExpanded && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm border-collapse">
            <thead>
              {/* Week headers */}
              {sectionWeekGroups.length > 0 && (
                <tr className="border-b border-[var(--border-subtle)]">
                  <th
                    colSpan={3}
                    className="px-2 py-1 text-left text-xs font-bold text-[var(--text-muted)] bg-[var(--surface-base)]"
                    style={{ ...STICKY_LEFT_BASE, left: 0 }}
                  />
                  {sectionWeekGroups.map(({ week, evts }) => (
                    <th
                      key={`wk-${week}`}
                      colSpan={evts.length}
                      className="px-2 py-1 text-center text-xs font-bold text-[var(--color-teal)] bg-[var(--surface-base)] border-l border-[var(--border-subtle)]"
                    >
                      {t('attendance.grid.week', 'Sem')} {week}
                    </th>
                  ))}
                  <th className="px-2 py-1 bg-[var(--surface-base)]" style={STICKY_RIGHT} />
                </tr>
              )}

              {/* Date headers */}
              {sectionWeekGroups.length > 0 && (
                <tr className="border-b border-[var(--border-subtle)]">
                  <th
                    colSpan={3}
                    className="px-2 py-0.5 bg-[var(--surface-base)]"
                    style={{ ...STICKY_LEFT_BASE, left: 0 }}
                  />
                  {sectionWeekGroups.flatMap(({ dateGroups }) =>
                    dateGroups.map(([date, dateEvts]) => (
                      <th
                        key={`dt-${date}`}
                        colSpan={dateEvts.length}
                        className="px-1 py-0.5 text-center text-[10px] font-semibold text-[var(--text-muted)] bg-[var(--surface-base)] border-l border-[var(--border-subtle)] whitespace-nowrap"
                      >
                        {fmtDate(date)}
                      </th>
                    )),
                  )}
                  <th className="px-2 py-0.5 bg-[var(--surface-base)]" style={STICKY_RIGHT} />
                </tr>
              )}

              {/* Column headers */}
              <tr className="border-b border-[var(--border-subtle)]">
                <th
                  className="px-2 py-2 text-left text-xs font-bold text-[var(--text-muted)] bg-[var(--surface-base)] whitespace-nowrap"
                  style={{ ...STICKY_LEFT_BASE, left: 0, width: 36 }}
                />
                <th
                  className="px-2 py-2 text-left text-xs font-bold text-[var(--text-muted)] bg-[var(--surface-base)] whitespace-nowrap"
                  style={{ ...STICKY_LEFT_BASE, left: 36, width: 160 }}
                >
                  {t('attendance.grid.name', 'Name')}
                </th>
                <th
                  className="px-2 py-2 text-left text-xs font-bold text-[var(--text-muted)] bg-[var(--surface-base)] whitespace-nowrap"
                  style={{ ...STICKY_LEFT_BASE, left: 196, width: 100 }}
                >
                  {t('attendance.grid.chapter', 'Chapter')}
                </th>
                {relevantEvents.map((ev) => {
                  const abbr = TYPE_ABBR[ev.type] || ev.type.charAt(0).toUpperCase();
                  const fullTypeName = getTypeFull(t)[abbr] || ev.type;
                  // #1710: o cadeado nomeia o que separa 'unrecorded' de 'absent'. Sem ele a grade
                  // mostra os dois estados lado a lado sem dizer que o que muda e o ato de selar.
                  const selado = !ev.is_cancelled && !!ev.roster_sealed_at;
                  const tituloSelo = ev.is_cancelled
                    ? t('attendance.roster.cancelled', 'Meeting cancelled — no attendance tracking')
                    : `${fullTypeName} — ${ev.title}\n` + (selado
                        ? t('comp.attendance.seal.gridSealed', 'Roster sealed on {d} - no record counts as absent.')
                            .replace('{d}', new Date(ev.roster_sealed_at as string).toLocaleDateString())
                        : t('comp.attendance.seal.gridUnsealed', 'Roster open - no record does not count as absent.'));
                  return (
                    <th
                      key={ev.id}
                      className="px-2 py-2 text-center text-xs font-bold text-[var(--text-muted)] bg-[var(--surface-base)] whitespace-nowrap"
                      style={{ width: 52 }}
                    >
                      <span
                        title={tituloSelo}
                        className={`cursor-help font-extrabold${ev.is_cancelled ? ' line-through opacity-60' : ''}`}
                      >
                        {abbr}
                        {selado && <span className="ml-0.5 opacity-70" aria-hidden="true">🔒</span>}
                      </span>
                    </th>
                  );
                })}
                <th
                  className="px-2 py-2 text-left text-xs font-bold text-[var(--text-muted)] bg-[var(--surface-base)] whitespace-nowrap"
                  style={{ ...STICKY_RIGHT, width: 80 }}
                >
                  {t('attendance.grid.rate', 'Rate %')}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row: any) => {
                const r: FlatRow = row.original;
                const rateColor = rateColorFor(r.rate, r.eligibleCount);
                return (
                  <tr
                    key={row.id}
                    className={`border-b border-[var(--border-subtle)] hover:bg-[var(--surface-base)] transition-colors ${rowTint(r.rate)}`}
                  >
                    <td
                      className="px-2 py-1.5 whitespace-nowrap text-[var(--text-primary)]"
                      style={{ ...STICKY_LEFT_TD_BASE, left: 0 }}
                    >
                      {r.detractorStatus === 'detractor' ? (
                        <span title={t('attendance.grid.detractor', 'Detractor')}>🔴</span>
                      ) : r.detractorStatus === 'at_risk' ? (
                        <span title={t('attendance.grid.atRisk', 'At risk')}>🟡</span>
                      ) : null}
                    </td>
                    <td
                      className="px-2 py-1.5 whitespace-nowrap text-[var(--text-primary)]"
                      style={{ ...STICKY_LEFT_TD_BASE, left: 36 }}
                    >
                      <span className={r.memberStatus && r.memberStatus !== 'active' ? 'opacity-60' : ''}>{r.name}</span>
                      {r.memberStatus && r.memberStatus !== 'active' && (
                        <span
                          className="ml-1.5 align-middle text-[10px] font-semibold uppercase text-[var(--text-muted)] px-1 py-0.5 rounded bg-[var(--surface-section-cool)]"
                          title={t('attendance.grid.historicalMemberHint', 'Former participant — shown because they attended this tribe')}
                        >
                          {r.memberStatus === 'alumni'
                            ? t('attendance.grid.statusAlumni', 'Alumni')
                            : r.memberStatus === 'inactive'
                              ? t('attendance.grid.statusInactive', 'Inactive')
                              : t('attendance.grid.statusObserver', 'Observer')}
                        </span>
                      )}
                    </td>
                    <td
                      className="px-2 py-1.5 whitespace-nowrap text-[var(--text-primary)]"
                      style={{ ...STICKY_LEFT_TD_BASE, left: 196 }}
                    >
                      {r.chapter}
                    </td>
                    {relevantEvents.map((ev) => {
                      // #546: cancelled events have no attendance state (all 'na') — render a
                      // non-clickable 🚫 with no toggle/⋮ affordance so rates stay unaffected.
                      if (ev.is_cancelled) {
                        return (
                          <td key={ev.id} className="px-2 py-1.5 whitespace-nowrap text-[var(--text-primary)]">
                            <span
                              className="inline-flex items-center justify-center w-full h-full text-xs opacity-50"
                              aria-label={t('attendance.roster.cancelled', 'Meeting cancelled — no attendance tracking')}
                              title={t('attendance.roster.cancelled', 'Meeting cancelled — no attendance tracking')}
                            >🚫</span>
                          </td>
                        );
                      }
                      const cellKey = `${ev.id}:${r.memberId}`;
                      const reason = r.attendance[ev.id] === 'excused' ? excuseReasons[cellKey] : undefined;
                      const st = statusCell(r.attendance[ev.id], !!reason);
                      const titleText = reason
                        ? `⚠️ ${reason}`
                        : manage
                          ? `${ev.title} — clique para alternar / segurar para menu`
                          : ev.title;
                      return (
                        <td key={ev.id} className="px-2 py-1.5 whitespace-nowrap text-[var(--text-primary)]">
                          <span
                            className={`relative inline-flex items-center justify-center w-full h-full text-xs ${st.bg} rounded px-1 ${manage ? 'cursor-pointer hover:ring-2 hover:ring-navy/30 select-none focus-visible:ring-2 focus-visible:ring-navy/50 focus:outline-none' : ''}`}
                            title={titleText}
                            {...(manage
                              ? {
                                  'data-toggle-event': ev.id,
                                  'data-toggle-member': r.memberId,
                                  'data-toggle-member-name': r.name,
                                  'data-toggle-current': r.attendance[ev.id] || 'none',
                                  role: 'button',
                                  tabIndex: 0,
                                }
                              : {})}
                          >
                            {st.label}
                            {manage && (
                              <span data-excuse-affordance role="button" tabIndex={0}
                                aria-label={t('attendance.grid.cellMenu', 'Marcar: Presente / Ausente / Falta justificada (com motivo)')}
                                title={t('attendance.grid.cellMenu', 'Marcar: Presente / Ausente / Falta justificada (com motivo)')}
                                className="absolute top-0 right-0 px-0.5 text-[10px] leading-none font-bold text-[var(--text-muted)] hover:text-navy cursor-pointer select-none rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-navy/50">⋮</span>
                            )}
                          </span>
                        </td>
                      );
                    })}
                    <td
                      className="px-2 py-1.5 whitespace-nowrap text-[var(--text-primary)]"
                      style={STICKY_RIGHT_TD}
                    >
                      <span className={`font-bold ${rateColor}`}>{formatRate(r.rate, r.eligibleCount)}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Mobile Card List                                                   */
/* ------------------------------------------------------------------ */

function MobileCardList({
  rows,
  events,
  t,
  excuseReasons,
}: {
  rows: any[];
  events: GridEvent[];
  t: (key: string, fb?: string) => string;
  excuseReasons: Record<string, string>;
}) {
  if (rows.length === 0) {
    return (
      <p className="text-center text-sm text-[var(--text-muted)] py-12">
        {t('attendance.grid.noResults', 'No members found.')}
      </p>
    );
  }

  return (
    <div className="space-y-3">
      {rows.map((row: any) => {
        const r: FlatRow = row.original;
        const rateColor = rateColorFor(r.rate, r.eligibleCount);
        const statusPrefix =
          r.detractorStatus === 'detractor'
            ? '🔴 '
            : r.detractorStatus === 'at_risk'
              ? '🟡 '
              : '';

        return (
          <div
            key={r.memberId}
            className={`bg-[var(--surface-card)] border border-[var(--border-subtle)] rounded-xl p-3 ${rowTint(r.rate)}`}
          >
            <div className="flex items-center justify-between mb-2">
              <div>
                <p className="text-sm font-bold text-[var(--text-primary)]">
                  {statusPrefix}
                  {r.name}
                </p>
                <p className="text-xs text-[var(--text-muted)]">
                  {r.tribeName} &middot; {r.chapter}
                </p>
              </div>
              <span className={`text-lg font-extrabold ${rateColor}`}>{formatRate(r.rate, r.eligibleCount)}</span>
            </div>

            {/* Scrollable attendance strip with date headers — only show eligible events */}
            {(() => {
              const myEvents = events.filter((ev) => r.attendance[ev.id] !== 'na');
              return (
            <div className="overflow-x-auto -mx-1 px-1 pb-1">
              <table className="border-collapse" style={{ minWidth: `${myEvents.length * 2.25}rem` }}>
                <thead>
                  <tr>
                    {myEvents.map((ev) => (
                      <th
                        key={`h-${ev.id}`}
                        className="text-[7px] leading-tight text-center text-[var(--text-muted)] font-medium px-0.5 pb-0.5 whitespace-nowrap"
                        title={ev.title}
                      >
                        {fmtDate(ev.date)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    {myEvents.map((ev) => {
                      const cellKey = `${ev.id}:${r.memberId}`;
                      const reason = r.attendance[ev.id] === 'excused' ? excuseReasons[cellKey] : undefined;
                      const st = statusCell(r.attendance[ev.id], !!reason);
                      const manage = canManageAttendance();
                      const titleText = reason
                        ? `⚠️ ${reason}`
                        : manage
                          ? `${fmtDate(ev.date)} ${ev.title} — toque para alternar / segure para menu`
                          : `${fmtDate(ev.date)} ${ev.title}`;
                      return (
                        <td key={ev.id} className="px-0.5 text-center">
                          <span
                            title={titleText}
                            className={`relative inline-flex items-center justify-center w-9 h-8 text-[10px] rounded ${st.bg} ${manage ? 'cursor-pointer hover:ring-2 hover:ring-navy/30 select-none focus-visible:ring-2 focus-visible:ring-navy/50 focus:outline-none active:scale-95 transition-transform' : ''}`}
                            {...(manage
                              ? {
                                  'data-toggle-event': ev.id,
                                  'data-toggle-member': r.memberId,
                                  'data-toggle-member-name': r.name,
                                  'data-toggle-current': r.attendance[ev.id] || 'none',
                                  role: 'button',
                                  tabIndex: 0,
                                }
                              : {})}
                          >
                            {st.label}
                            {manage && (
                              <span data-excuse-affordance role="button" tabIndex={0}
                                aria-label={t('attendance.grid.cellMenu', 'Marcar: Presente / Ausente / Falta justificada (com motivo)')}
                                title={t('attendance.grid.cellMenu', 'Marcar: Presente / Ausente / Falta justificada (com motivo)')}
                                className="absolute top-0 right-0 px-0.5 text-[10px] leading-none font-bold text-[var(--text-muted)] hover:text-navy cursor-pointer select-none rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-navy/50">⋮</span>
                            )}
                          </span>
                        </td>
                      );
                    })}
                  </tr>
                </tbody>
              </table>
            </div>
              );
            })()}
          </div>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Bulk Excused Form                                                  */
/* ------------------------------------------------------------------ */

function BulkExcusedForm({ members, t, onDone }: { members: FlatRow[]; t: (k: string, fb?: string) => string; onDone: () => void }) {
  const [memberId, setMemberId] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [reason, setReason] = useState('');
  const [overrideExisting, setOverrideExisting] = useState(false);
  const [loading, setLoading] = useState(false);

  const uniqueMembers = useMemo(() => {
    const seen = new Set<string>();
    return members.filter(m => { if (seen.has(m.memberId)) return false; seen.add(m.memberId); return true; }).sort((a, b) => a.name.localeCompare(b.name));
  }, [members]);

  const handleSubmit = async () => {
    if (!memberId || !dateFrom || !dateTo) return;
    const sb = getSb();
    if (!sb) return;
    setLoading(true);
    try {
      const { data, error } = await sb.rpc('bulk_mark_excused', {
        p_member_id: memberId,
        p_date_from: dateFrom,
        p_date_to: dateTo,
        p_reason: reason || null,
        p_override_existing: overrideExisting,
      });
      if (error) throw error;
      // p87 Sprint UX: differentiated toast when 0 marked + skipped > 0
      const marked = data?.events_marked || 0;
      const skipped = data?.events_skipped || 0;
      if (marked === 0 && skipped > 0) {
        (window as any).toast?.(
          t('attendance.grid.bulkSkippedAll', 'Nenhum evento alterado — {n} eventos já têm presença marcada. Marque "Sobrescrever existentes" para forçar.').replace('{n}', String(skipped)),
          'warning'
        );
      } else if (marked === 0) {
        (window as any).toast?.(t('attendance.grid.bulkNoEvents', 'Nenhum evento elegível encontrado no período.'), 'warning');
      } else {
        (window as any).toast?.(
          t('attendance.grid.bulkSuccess', '{n} eventos marcados como falta justificada').replace('{n}', String(marked))
            + (skipped > 0
                ? t('attendance.grid.bulkSuccessPreserved', ' ({skipped} preservados)').replace('{skipped}', String(skipped))
                : ''),
          'success'
        );
      }
      onDone();
    } catch (e: any) {
      (window as any).toast?.(e?.message || 'Erro', 'error');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 space-y-3">
      <h4 className="text-sm font-bold text-amber-800">{t('attendance.grid.bulkExcusedTitle', 'Marcar Falta Justificada em Lote')}</h4>
      <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
        <label className="text-sm" aria-label={t('attendance.grid.selectMemberLabel', 'Membro')}>
          <span className="block text-[10px] uppercase tracking-wide text-amber-700 mb-0.5 font-bold">{t('attendance.grid.selectMemberLabel', 'Membro')}</span>
          <select value={memberId} onChange={e => setMemberId(e.target.value)}
            aria-label={t('attendance.grid.selectMemberLabel', 'Membro')}
            className="w-full text-sm rounded-lg border border-amber-300 px-3 py-2 bg-white">
            <option value="">{t('attendance.grid.selectMember', 'Selecione membro...')}</option>
            {uniqueMembers.map(m => <option key={m.memberId} value={m.memberId}>{m.name}</option>)}
          </select>
        </label>
        <label className="text-sm">
          <span className="block text-[10px] uppercase tracking-wide text-amber-700 mb-0.5 font-bold">{t('attendance.grid.bulkDateFrom', 'De')}</span>
          <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)}
            aria-label={t('attendance.grid.bulkDateFrom', 'De')}
            className="w-full text-sm rounded-lg border border-amber-300 px-3 py-2" />
        </label>
        <label className="text-sm">
          <span className="block text-[10px] uppercase tracking-wide text-amber-700 mb-0.5 font-bold">{t('attendance.grid.bulkDateTo', 'Até')}</span>
          <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)}
            aria-label={t('attendance.grid.bulkDateTo', 'Até')}
            className="w-full text-sm rounded-lg border border-amber-300 px-3 py-2" />
        </label>
        <label className="text-sm">
          <span className="block text-[10px] uppercase tracking-wide text-amber-700 mb-0.5 font-bold">{t('attendance.grid.excuseReasonLabel', 'Motivo')}</span>
          <input type="text" value={reason} onChange={e => setReason(e.target.value)}
            aria-label={t('attendance.grid.excuseReasonLabel', 'Motivo')}
            className="w-full text-sm rounded-lg border border-amber-300 px-3 py-2" placeholder={t('attendance.grid.excuseReason', 'Opcional')} />
        </label>
      </div>
      <label className="flex items-center gap-2 text-xs text-amber-800 cursor-pointer">
        <input type="checkbox" checked={overrideExisting} onChange={e => setOverrideExisting(e.target.checked)}
          className="rounded border-amber-300" />
        <span>{t('attendance.grid.overrideExisting', 'Sobrescrever marcações existentes (presente/ausente já registrados)')}</span>
      </label>
      <button onClick={handleSubmit} disabled={loading || !memberId || !dateFrom || !dateTo}
        className="bg-amber-600 text-white text-sm font-semibold px-4 py-2 rounded-lg border-0 cursor-pointer hover:bg-amber-700 disabled:opacity-50 disabled:cursor-not-allowed">
        {loading ? '...' : t('attendance.grid.bulkExcusedSubmit', 'Marcar como Falta Justificada')}
      </button>
    </div>
  );
}
