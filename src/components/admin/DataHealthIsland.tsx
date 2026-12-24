import { useState, useEffect, useCallback, useRef } from 'react';
import { usePageI18n } from '../../i18n/usePageI18n';
import { rpcBodyError } from '../../lib/rpc-checked';

interface LiveRule {
  rule: string;
  severity: string;
  description: string;
  count: number;
}

interface AnomalyItem {
  id: string;
  anomaly_type: string;
  severity: string;
  description: string;
  detected_at: string;
}

// Contrato de admin_get_anomaly_report (#3428): leitura ao vivo. Nenhum botão desta tela corrige dado em lote.
interface AnomalyReport {
  checked_at: string;
  live_detection: LiveRule[];
  pending: AnomalyItem[];
  summary: {
    total_live: number;
    live_critical: number;
    live_warning: number;
    live_info: number;
    total_logged_pending: number;
    total_fixed: number;
  };
}

interface InvariantAlert {
  invariant_name: string;
  description: string;
  severity: string;
  violation_count: number;
  sample_ids: string[];
  first_seen_at: string;
  age_hours: number;
  persistent: boolean;
}

interface InvariantAlertsPayload {
  alerts: InvariantAlert[];
  alert_count: number;
  has_persistent: boolean;
  checked_at: string;
}

interface SuggestedApplication {
  application_id: string;
  applicant_name: string;
  email: string;
  chapter: string | null;
  status: string;
  cycle_code: string | null;
  similarity_score: number;
}

interface OrphanInterviewEvent {
  event_id: string;
  title: string;
  event_date: string | null;
  time_start: string | null;
  duration_minutes: number;
  calendar_event_id: string | null;
  source: string;
  status: string;
  suggested_applications: SuggestedApplication[];
}

const SEVERITY_COLORS: Record<string, { bg: string; text: string; border: string }> = {
  critical: { bg: 'bg-red-50', text: 'text-red-700', border: 'border-red-200' },
  warning: { bg: 'bg-amber-50', text: 'text-amber-700', border: 'border-amber-200' },
  info: { bg: 'bg-blue-50', text: 'text-blue-700', border: 'border-blue-200' },
};

export default function DataHealthIsland() {
  const t = usePageI18n();
  const [report, setReport] = useState<AnomalyReport | null>(null);
  const [invariants, setInvariants] = useState<InvariantAlertsPayload | null>(null);
  const [orphans, setOrphans] = useState<OrphanInterviewEvent[]>([]);
  const [linkingId, setLinkingId] = useState<string | null>(null);
  const [pickerSelection, setPickerSelection] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [resolveId, setResolveId] = useState<string | null>(null);
  const [resolveDesc, setResolveDesc] = useState('');
  const [resolveNotes, setResolveNotes] = useState('');

  const getSb = useCallback(() => (window as any).navGetSb?.(), []);
  const toast = useCallback((msg: string, type = '') => (window as any).toast?.(msg, type), []);

  const fetchReport = useCallback(async () => {
    const sb = getSb();
    if (!sb) return;
    setLoading(true);
    const [anomalyRes, invariantRes, orphansRes] = await Promise.all([
      sb.rpc('admin_get_anomaly_report'),
      sb.rpc('get_invariant_alerts'),
      sb.rpc('list_orphan_interview_events'),
    ]);
    const refused = anomalyRes.error?.message || rpcBodyError(anomalyRes.data);
    setLoadError(refused || null);
    if (!refused && anomalyRes.data) setReport(anomalyRes.data);
    if (!invariantRes.error && invariantRes.data) setInvariants(invariantRes.data);
    if (!orphansRes.error && Array.isArray(orphansRes.data)) setOrphans(orphansRes.data);
    setLoading(false);
  }, [getSb, t, toast]);

  const handleLinkOrphan = useCallback(async (eventId: string, applicationId: string) => {
    const sb = getSb();
    if (!sb || !applicationId) return;
    setLinkingId(eventId);
    const { error } = await sb.rpc('link_interview_event', { p_event_id: eventId, p_application_id: applicationId });
    setLinkingId(null);
    if (error) {
      toast(t('comp.dataHealth.orphanInterviews.linkingError', 'Erro ao vincular entrevista: ') + error.message, 'error');
      return;
    }
    toast(t('comp.dataHealth.orphanInterviews.linkedSuccess', 'Entrevista vinculada com sucesso.'), 'success');
    setPickerSelection(prev => {
      const next = { ...prev };
      delete next[eventId];
      return next;
    });
    fetchReport();
  }, [getSb, t, toast]);

  // p190 BUG-190.B: useEffect must run once on mount. fetchReport identity changes
  // every render (usePageI18n returns a new `t` closure) — using fetchReport directly
  // in deps caused listener accumulation + retry storm (ERR_INSUFFICIENT_RESOURCES).
  // Fix: stable effect via ref + cleanup on unmount.
  const fetchReportRef = useRef(fetchReport);
  fetchReportRef.current = fetchReport;
  useEffect(() => {
    let cancelled = false;
    const boot = () => {
      if (cancelled) return;
      if (getSb()) fetchReportRef.current();
      else setTimeout(boot, 300);
    };
    boot();
    const handler = () => fetchReportRef.current();
    window.addEventListener('nav:member', handler);
    return () => {
      cancelled = true;
      window.removeEventListener('nav:member', handler);
    };
  }, [getSb]);

  const handleResolve = async () => {
    if (!resolveId) return;
    const sb = getSb();
    if (!sb) return;
    const { data, error } = await sb.rpc('admin_resolve_anomaly', { p_anomaly_id: resolveId, p_notes: resolveNotes });
    const refused = rpcBodyError(data);
    if (error || refused) toast(refused || t('comp.dataHealth.errorResolve', 'Erro ao resolver anomalia.'), 'error');
    else toast(t('comp.dataHealth.resolvedSuccess', 'Anomalia resolvida com sucesso.'), 'success');
    setResolveId(null);
    setResolveNotes('');
    fetchReport();
  };

  if (loading && !report) {
    return <div className="text-center py-8 text-[var(--text-muted)] text-sm animate-pulse">{t('comp.dataHealth.loading', 'Carregando data health...')}</div>;
  }

  const live = report?.live_detection || [];
  const pending = report?.pending || [];
  const severityLabel = (sev: string) => t(`comp.dataHealth.severity.${sev}`, sev);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-lg font-extrabold text-navy">{t('comp.dataHealth.title', 'Saúde dos dados')}</h2>
          <p className="text-xs text-[var(--text-secondary)]">{t('comp.dataHealth.subtitle', 'O que está inconsistente nos dados agora. Esta tela só mostra: a correção é feita na tela de cada assunto.')}</p>
        </div>
        <div className="flex items-center gap-3">
          {report && (
            <span className="text-[11px] text-[var(--text-muted)]">
              {t('comp.dataHealth.checkedAt', 'Lido em')} {new Date(report.checked_at).toLocaleString()}
            </span>
          )}
          <button onClick={() => fetchReport()} disabled={loading}
            className="px-3 py-2 rounded-lg border border-[var(--border-default)] text-[var(--text-primary)] text-xs font-semibold hover:bg-[var(--surface-hover)] cursor-pointer bg-transparent disabled:opacity-50">
            {loading ? t('comp.dataHealth.refreshing', 'Lendo...') : t('comp.dataHealth.refresh', 'Ler de novo')}
          </button>
        </div>
      </div>

      {loadError && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700">
          {t('comp.dataHealth.errorLoad', 'Erro ao carregar relatório: ')}{loadError}
        </div>
      )}

      {/* Schema Invariants (P168 R6) */}
      {invariants && invariants.alert_count > 0 && (
        <div className={`rounded-xl border p-3 ${invariants.has_persistent ? 'border-red-300 bg-red-50' : 'border-amber-300 bg-amber-50'}`}>
          <div className="flex items-center justify-between mb-2">
            <h3 className={`text-sm font-bold ${invariants.has_persistent ? 'text-red-700' : 'text-amber-700'}`}>
              {invariants.has_persistent ? '🚨 ' : '⚠️ '}
              {t('comp.dataHealth.invariantsTitle', 'Invariantes de Schema')}
              <span className="ml-2 text-[10px] font-semibold">
                {invariants.alert_count} {invariants.alert_count === 1 ? 'violação' : 'violações'}
                {invariants.has_persistent && ' · persistente >24h'}
              </span>
            </h3>
          </div>
          <div className="space-y-2">
            {invariants.alerts.map(a => {
              const isPersistent = a.persistent;
              const sevColor = a.severity === 'critical' ? 'text-red-700' : a.severity === 'high' ? 'text-red-600' : a.severity === 'medium' ? 'text-amber-600' : 'text-blue-600';
              return (
                <div key={a.invariant_name} className="rounded-lg bg-white/70 border border-[var(--border-default)] p-2.5">
                  <div className="flex items-start gap-2 flex-wrap">
                    <span className={`text-[10px] font-bold uppercase tracking-wide ${sevColor}`}>{a.severity}</span>
                    <span className="text-xs font-bold text-[var(--text-primary)]">{a.invariant_name}</span>
                    <span className="text-[10px] font-semibold text-[var(--text-secondary)]">×{a.violation_count}</span>
                    {isPersistent && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full font-semibold text-red-700 bg-red-100 border border-red-200">
                        persistente {a.age_hours.toFixed(0)}h
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-[var(--text-secondary)] mt-1">{a.description}</p>
                  {a.sample_ids && a.sample_ids.length > 0 && (
                    <p className="text-[10px] text-[var(--text-muted)] mt-1 font-mono">
                      sample: {a.sample_ids.slice(0, 3).join(', ')}{a.sample_ids.length > 3 ? ` +${a.sample_ids.length - 3}` : ''}
                    </p>
                  )}
                  <p className="text-[10px] text-[var(--text-muted)] mt-1">
                    {t('comp.dataHealth.invariantsFirstSeen', 'Detectado:')} {new Date(a.first_seen_at).toLocaleString('pt-BR')}
                  </p>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {invariants && invariants.alert_count === 0 && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-2.5 text-xs text-emerald-700 font-semibold">
          ✓ {t('comp.dataHealth.invariantsClean', 'Invariantes de schema: tudo limpo')}
        </div>
      )}

      {/* Orphan Interview Events (p170 ATT-2) */}
      {orphans.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3">
          <div className="mb-2">
            <h3 className="text-sm font-bold text-amber-700">
              🔗 {t('comp.dataHealth.orphanInterviews.title', 'Entrevistas Sem Vínculo')}
              <span className="ml-2 text-[10px] font-semibold text-amber-600">{orphans.length}</span>
            </h3>
            <p className="text-[11px] text-amber-700/80 mt-0.5">
              {t('comp.dataHealth.orphanInterviews.subtitle', 'Eventos de entrevista sem aplicação vinculada — link manualmente para fechar histórico.')}
            </p>
          </div>
          <div className="space-y-2">
            {orphans.map(o => {
              const selectedAppId = pickerSelection[o.event_id] || (o.suggested_applications[0]?.application_id ?? '');
              const isLinking = linkingId === o.event_id;
              return (
                <div key={o.event_id} className="rounded-lg bg-white/70 border border-amber-200 p-2.5">
                  <div className="text-xs font-bold text-[var(--text-primary)]">{o.title}</div>
                  <div className="text-[10px] text-[var(--text-muted)] mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5">
                    {o.event_date && <span>📅 {new Date(o.event_date).toLocaleDateString('pt-BR')}</span>}
                    {o.time_start && <span>🕐 {o.time_start.slice(0, 5)}</span>}
                    <span className="font-mono opacity-70">{o.source}</span>
                    <span>{o.status}</span>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {o.suggested_applications.length > 0 ? (
                      <select
                        value={selectedAppId}
                        onChange={e => setPickerSelection(prev => ({ ...prev, [o.event_id]: e.target.value }))}
                        className="flex-1 min-w-[200px] px-2 py-1 rounded-md border border-amber-300 text-[11px] bg-white text-[var(--text-primary)]"
                      >
                        <option value="">{t('comp.dataHealth.orphanInterviews.selectApplication', 'Selecionar aplicação...')}</option>
                        {o.suggested_applications.map(s => (
                          <option key={s.application_id} value={s.application_id}>
                            {s.applicant_name} · {s.chapter || 'sem chapter'} · {s.cycle_code || '?'} · sim {(s.similarity_score * 100).toFixed(0)}%
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="text-[11px] text-[var(--text-muted)] italic flex-1 min-w-[200px]">
                        {t('comp.dataHealth.orphanInterviews.noSuggestions', 'Nenhuma sugestão automática (link manual via console SQL).')}
                      </span>
                    )}
                    <button
                      onClick={() => handleLinkOrphan(o.event_id, selectedAppId)}
                      disabled={isLinking || !selectedAppId}
                      className="px-3 py-1 rounded-md bg-amber-600 text-white text-[11px] font-semibold cursor-pointer disabled:opacity-50 hover:opacity-90 border-0"
                    >
                      {isLinking ? '...' : t('comp.dataHealth.orphanInterviews.linkButton', 'Vincular')}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Leitura ao vivo */}
      {report && (
        <>
          <div className="grid grid-cols-3 gap-3">
            {([
              ['critical', report.summary.live_critical, 'text-red-600'],
              ['warning', report.summary.live_warning, 'text-amber-600'],
              ['info', report.summary.live_info, 'text-blue-600'],
            ] as const).map(([sev, value, accent]) => (
              <div key={sev} className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-base)] p-3">
                <div className="text-[10px] uppercase tracking-wide font-semibold text-[var(--text-secondary)]">{severityLabel(sev)}</div>
                <div className={`text-2xl font-extrabold ${value > 0 ? accent : 'text-[var(--text-primary)]'}`}>{value}</div>
              </div>
            ))}
          </div>

          <div>
            <h3 className="text-sm font-bold text-navy mb-2">{t('comp.dataHealth.live', 'Encontrado agora')}</h3>
            <div className="space-y-2">
              {live.length === 0 && <p className="text-xs text-emerald-700 font-semibold">✓ {t('comp.dataHealth.liveClean', 'Nenhuma inconsistência encontrada.')}</p>}
              {live.map(r => {
                const sc = SEVERITY_COLORS[r.severity] || SEVERITY_COLORS.info;
                return (
                  <div key={r.rule} className={`flex items-center gap-3 p-3 rounded-xl border ${sc.border} ${sc.bg}`}>
                    <span className={`text-xl font-extrabold min-w-[2.5rem] text-right ${sc.text}`}>{r.count}</span>
                    <p className="flex-1 text-xs text-gray-900">{t(`comp.dataHealth.rule.${r.rule}`, r.description)}</p>
                    <span className={`text-[10px] font-bold uppercase tracking-wide ${sc.text}`}>{severityLabel(r.severity)}</span>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}

      {/* Registradas por rotina, à espera de decisão de uma pessoa */}
      {pending.length > 0 && (
        <div>
          <h3 className="text-sm font-bold text-navy mb-2">{t('comp.dataHealth.pending', 'Registradas, à espera de decisão')}</h3>
          <div className="space-y-2">
            {pending.map(a => {
              const sc = SEVERITY_COLORS[a.severity] || SEVERITY_COLORS.info;
              return (
                <div key={a.id} className={`flex items-start gap-3 p-3 rounded-xl border ${sc.border} ${sc.bg}`}>
                  <div className="flex-1">
                    <span className={`text-[10px] font-bold uppercase tracking-wide ${sc.text}`}>{severityLabel(a.severity)}</span>
                    <p className="text-xs text-gray-900">{a.description}</p>
                    <p className="text-[10px] text-gray-600 mt-1">{new Date(a.detected_at).toLocaleString()}</p>
                  </div>
                  <button onClick={() => { setResolveId(a.id); setResolveDesc(a.description); setResolveNotes(''); }}
                    className="px-2 py-1 rounded-lg border border-gray-300 text-[10px] font-semibold cursor-pointer bg-transparent text-gray-900">
                    {t('comp.dataHealth.resolve', 'Resolver')}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Resolve Modal */}
      {resolveId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => setResolveId(null)}>
          <div className="bg-[var(--surface-card)] rounded-2xl shadow-xl w-full max-w-md mx-4 p-5" onClick={e => e.stopPropagation()}>
            <h3 className="text-sm font-bold text-navy mb-2">{t('comp.dataHealth.resolveTitle', 'Resolver Anomalia')}</h3>
            <p className="text-xs text-[var(--text-secondary)] mb-3">{resolveDesc}</p>
            <textarea value={resolveNotes} onChange={e => setResolveNotes(e.target.value)}
              placeholder={t('comp.dataHealth.resolveNotesPlaceholder', 'Notas de resolução (opcional)')}
              className="w-full border border-[var(--border-default)] rounded-lg px-3 py-2 text-xs bg-[var(--surface-card)] text-[var(--text-primary)] mb-3" rows={3} />
            <div className="flex gap-2 justify-end">
              <button onClick={() => setResolveId(null)}
                className="px-3 py-2 rounded-lg border border-[var(--border-default)] text-xs font-semibold cursor-pointer bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
                {t('comp.dataHealth.cancel', 'Cancelar')}
              </button>
              <button onClick={handleResolve}
                className="px-3 py-2 rounded-lg bg-emerald-600 text-white text-xs font-semibold hover:opacity-90 cursor-pointer border-0">
                {t('comp.dataHealth.confirmResolve', 'Confirmar Resolução')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
