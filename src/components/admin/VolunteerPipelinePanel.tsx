// #2107: a esteira do voluntário para a diretoria de voluntariado. Uma linha por pessoa, da aprovação na seleção à
// saída, com a etapa, desde quando e os passos obrigatórios em aberto. A leitura e o portão são de
// get_volunteer_pipeline (o mesmo de get_volunteer_agreement_status): sem acesso, a RPC devolve erro e a aba fica vazia.
// Ninguém é rotulado "parado": a tela mostra o tempo e o passo, e quem coordena julga.
import { useState, useEffect, useCallback, useMemo } from 'react';
import { useResolvedMember } from '../../hooks/useResolvedMember';

type Stage = 'awaiting_engagement' | 'awaiting_term' | 'awaiting_countersign' | 'onboarding' | 'complete' | 'left_open';
type OpenStep = { key: string; label: string; closed_by: string | null; since: string };
type Row = {
  member_id: string; name: string; chapter: string | null; stage: Stage; from_selection: boolean;
  approved_at: string | null; member_created_at: string | null; signed_at: string | null; counter_signed_at: string | null;
  reissue_pending: boolean; steps_total: number; steps_done: number; last_completed_at: string | null;
  open_steps: OpenStep[]; stage_since: string | null; stage_since_source: 'approval' | 'member_created' | 'signature' | 'open_step' | null;
};
type Props = { lang?: string };

const STAGES: Stage[] = ['awaiting_engagement', 'awaiting_term', 'awaiting_countersign', 'onboarding', 'left_open', 'complete'];

const L: Record<string, Record<string, string>> = {
  'pt-BR': {
    intro: 'Cada pessoa aprovada na seleção ou com engajamento de voluntário ativo, da aprovação até a saída. A tela mostra a etapa, desde quando e os passos obrigatórios em aberto; quem coordena decide o que fazer.',
    loading: 'Carregando a esteira...',
    inProgress: 'Em andamento', all: 'Todos', allChapters: 'Todos os capítulos', search: 'Buscar por nome',
    leftClosed: 'Saíram com tudo fechado: {n} (só na contagem).',
    stage_awaiting_engagement: 'Sem engajamento ativo', stage_awaiting_term: 'Sem Termo assinado',
    stage_awaiting_countersign: 'Aguardando contra-assinatura', stage_onboarding: 'Onboarding em aberto',
    stage_complete: 'Completo', stage_left_open: 'Saiu com Termo sem contra-assinatura',
    colName: 'Nome', colChapter: 'Capítulo', colStage: 'Etapa', colSince: 'Desde', colSteps: 'Passos', colOpen: 'Em aberto',
    days: 'há {n} dias', today: 'hoje',
    src_approval: 'aprovação', src_member_created: 'cadastro (aprovação sem data)', src_signature: 'assinatura', src_open_step: 'passo em aberto',
    byFact: 'fecha pelo fato', byMember: 'a pessoa fecha', reissue: 'Termo reemitido, aguardando nova assinatura',
    empty: 'Ninguém nesta etapa.',
  },
  'en-US': {
    intro: 'Everyone approved in selection or with an active volunteer engagement, from approval to exit. The screen shows the stage, since when, and the required steps still open; the coordinators decide what to do.',
    loading: 'Loading the pipeline...',
    inProgress: 'In progress', all: 'All', allChapters: 'All chapters', search: 'Search by name',
    leftClosed: 'Left with everything closed: {n} (count only).',
    stage_awaiting_engagement: 'No active engagement', stage_awaiting_term: 'No signed agreement',
    stage_awaiting_countersign: 'Awaiting counter-signature', stage_onboarding: 'Onboarding open',
    stage_complete: 'Complete', stage_left_open: 'Left with agreement not counter-signed',
    colName: 'Name', colChapter: 'Chapter', colStage: 'Stage', colSince: 'Since', colSteps: 'Steps', colOpen: 'Open',
    days: '{n} days ago', today: 'today',
    src_approval: 'approval', src_member_created: 'sign-up (approval without date)', src_signature: 'signature', src_open_step: 'open step',
    byFact: 'closes by fact', byMember: 'the person closes it', reissue: 'Agreement reissued, awaiting new signature',
    empty: 'Nobody at this stage.',
  },
  'es-LATAM': {
    intro: 'Cada persona aprobada en la selección o con compromiso de voluntario activo, desde la aprobación hasta la salida. La pantalla muestra la etapa, desde cuándo y los pasos obligatorios abiertos; quien coordina decide qué hacer.',
    loading: 'Cargando el flujo...',
    inProgress: 'En curso', all: 'Todos', allChapters: 'Todos los capítulos', search: 'Buscar por nombre',
    leftClosed: 'Salieron con todo cerrado: {n} (solo en el conteo).',
    stage_awaiting_engagement: 'Sin compromiso activo', stage_awaiting_term: 'Sin Término firmado',
    stage_awaiting_countersign: 'Esperando contrafirma', stage_onboarding: 'Onboarding abierto',
    stage_complete: 'Completo', stage_left_open: 'Salió con Término sin contrafirma',
    colName: 'Nombre', colChapter: 'Capítulo', colStage: 'Etapa', colSince: 'Desde', colSteps: 'Pasos', colOpen: 'Abiertos',
    days: 'hace {n} días', today: 'hoy',
    src_approval: 'aprobación', src_member_created: 'registro (aprobación sin fecha)', src_signature: 'firma', src_open_step: 'paso abierto',
    byFact: 'se cierra por el hecho', byMember: 'la persona lo cierra', reissue: 'Término reemitido, esperando nueva firma',
    empty: 'Nadie en esta etapa.',
  },
};

function useLang(p?: string): string {
  if (p) return p;
  if (typeof window !== 'undefined') {
    if (location.pathname.startsWith('/en')) return 'en-US';
    if (location.pathname.startsWith('/es')) return 'es-LATAM';
  }
  return 'pt-BR';
}

function fmtDate(d: string | null, lang: string): string {
  if (!d) return '—';
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return String(d);
  return dt.toLocaleDateString(lang === 'en-US' ? 'en-US' : lang === 'es-LATAM' ? 'es' : 'pt-BR',
    { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'America/Sao_Paulo' });
}

function daysSince(d: string | null): number | null {
  if (!d) return null;
  const t = new Date(d).getTime();
  if (isNaN(t)) return null;
  return Math.max(0, Math.floor((Date.now() - t) / 86400000));
}

export default function VolunteerPipelinePanel({ lang: propLang }: Props) {
  const lang = useLang(propLang);
  const t = L[lang] || L['pt-BR'];
  const { memberId } = useResolvedMember();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [summary, setSummary] = useState<Record<string, number>>({});
  const [authorized, setAuthorized] = useState(false);
  const [stageFilter, setStageFilter] = useState<Stage | 'in_progress' | 'all'>('in_progress');
  const [chapterFilter, setChapterFilter] = useState('');
  const [search, setSearch] = useState('');

  const load = useCallback(async () => {
    const sb = (window as any).navGetSb?.();
    if (!sb) return;
    const { data, error } = await sb.rpc('get_volunteer_pipeline');
    // O portão é da RPC: sem acesso, ela devolve { error } e a aba não mostra nada.
    if (error || !data || data.error) { setAuthorized(false); setRows([]); return; }
    setAuthorized(true);
    setRows(data.rows || []);
    setSummary(data.summary || {});
  }, []);

  useEffect(() => { if (memberId) load(); }, [memberId, load]);

  const chapters = useMemo(() => [...new Set((rows || []).map(r => r.chapter).filter(Boolean) as string[])].sort(), [rows]);
  const visible = useMemo(() => (rows || []).filter(r => {
    if (stageFilter === 'in_progress' && r.stage === 'complete') return false;
    if (stageFilter !== 'in_progress' && stageFilter !== 'all' && r.stage !== stageFilter) return false;
    if (chapterFilter && r.chapter !== chapterFilter) return false;
    if (search && !r.name.toLowerCase().includes(search.toLowerCase())) return false;
    return true;
  }), [rows, stageFilter, chapterFilter, search]);

  if (rows === null) return <div className="text-center py-8 text-[var(--text-muted)] text-sm">{t.loading}</div>;
  if (!authorized) return null;

  const chip = (key: Stage | 'in_progress' | 'all', label: string, n?: number) => (
    <button key={key} type="button" onClick={() => setStageFilter(key)} data-stage={key}
      className={`text-[11px] px-2.5 py-1 rounded-full border ${stageFilter === key
        ? 'bg-navy text-white border-navy' : 'bg-[var(--surface-base)] text-[var(--text-secondary)] border-[var(--border-default)] hover:bg-[var(--surface-hover)]'}`}>
      {label}{typeof n === 'number' ? ` (${n})` : ''}
    </button>
  );
  const inProgressCount = (rows || []).filter(r => r.stage !== 'complete').length;

  return (
    <div className="space-y-4" data-testid="volunteer-pipeline">
      <p className="text-[11px] text-[var(--text-muted)] bg-[var(--surface-section-cool)] rounded-lg px-3 py-1.5">{t.intro}</p>
      <div className="flex flex-wrap gap-1.5">
        {chip('in_progress', t.inProgress, inProgressCount)}
        {STAGES.map(s => chip(s, t[`stage_${s}`], summary[s] ?? 0))}
        {chip('all', t.all, (rows || []).length)}
      </div>
      {(summary.left ?? 0) > 0 && (
        <p className="text-[11px] text-[var(--text-muted)]">{t.leftClosed.replace('{n}', String(summary.left))}</p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <select value={chapterFilter} onChange={e => setChapterFilter(e.target.value)}
          className="text-[11px] px-2 py-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--surface-base)] text-[var(--text-primary)]">
          <option value="">{t.allChapters}</option>
          {chapters.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
        <input type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder={t.search}
          className="text-[11px] px-2 py-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--surface-base)] text-[var(--text-primary)]" />
      </div>
      {visible.length === 0 ? (
        <div className="text-center py-6 text-[var(--text-muted)] text-sm">{t.empty}</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-[11px]">
            <thead>
              <tr className="text-left text-[var(--text-muted)] border-b border-[var(--border-default)]">
                <th className="py-1.5 pr-2">{t.colName}</th><th className="py-1.5 pr-2">{t.colChapter}</th>
                <th className="py-1.5 pr-2">{t.colStage}</th><th className="py-1.5 pr-2">{t.colSince}</th>
                <th className="py-1.5 pr-2">{t.colSteps}</th><th className="py-1.5">{t.colOpen}</th>
              </tr>
            </thead>
            <tbody>
              {visible.map(r => {
                const n = daysSince(r.stage_since);
                return (
                  <tr key={r.member_id} className="border-b border-[var(--border-subtle)] align-top" data-row-stage={r.stage}>
                    <td className="py-1.5 pr-2 text-[var(--text-primary)]">{r.name}</td>
                    <td className="py-1.5 pr-2">{r.chapter || '—'}</td>
                    <td className="py-1.5 pr-2">
                      {t[`stage_${r.stage}`]}
                      {r.reissue_pending && <div className="text-[10px] text-[var(--text-muted)]">{t.reissue}</div>}
                    </td>
                    <td className="py-1.5 pr-2 whitespace-nowrap">
                      {r.stage_since ? (<>
                        {fmtDate(r.stage_since, lang)}
                        <div className="text-[10px] text-[var(--text-muted)]">
                          {n === 0 ? t.today : t.days.replace('{n}', String(n))}
                          {r.stage_since_source ? ` · ${t[`src_${r.stage_since_source}`]}` : ''}
                        </div>
                      </>) : '—'}
                    </td>
                    <td className="py-1.5 pr-2 whitespace-nowrap">{r.steps_total > 0 ? `${r.steps_done}/${r.steps_total}` : '—'}</td>
                    <td className="py-1.5">
                      {r.open_steps.length === 0 ? '—' : (
                        <ul className="space-y-0.5">
                          {r.open_steps.map(s => (
                            <li key={s.key}>
                              {s.label}
                              <span className="text-[10px] text-[var(--text-muted)]">
                                {' · '}{s.closed_by === 'fact' ? t.byFact : t.byMember}{' · '}{fmtDate(s.since, lang)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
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
