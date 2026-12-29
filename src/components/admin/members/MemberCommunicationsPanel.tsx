import { useEffect, useState, useCallback } from 'react';
import { usePageI18n } from '../../../i18n/usePageI18n';

// #2586: histórico de comunicação por pessoa. Lê get_member_communications (manage_member ou manage_platform);
// mostra tema, assunto, quando e o que aconteceu com o e-mail. Nunca o corpo da mensagem.

interface Row {
  send_id: string;
  created_at: string;
  sent_at: string | null;
  theme: string | null;
  subject: string | null;
  source: string | null;
  send_status: string;
  delivered: boolean | null; // aceito pelo provedor
  delivered_at: string | null; // entrega confirmada
  first_opened_at: string | null;
  clicked_at: string | null;
  bounce_type: string | null;
  bounced_at: string | null;
  complained_at: string | null;
  suppressed_at: string | null;
  unsubscribed: boolean | null;
  deferred_until: string | null;
}

interface Block { blocked: boolean; since?: string; reason?: 'complained' | 'provider' | 'bounced'; can_release?: boolean }

type Status = 'complained' | 'bounced' | 'suppressed' | 'unsubscribed' | 'failed' | 'clicked' | 'opened' | 'delivered' | 'sent' | 'deferred' | 'pending';

// A ordem decide: o que impede a entrega vem antes de qualquer sinal de leitura, e "falhou" nunca vira "na fila".
function statusOf(r: Row): Status {
  if (r.complained_at) return 'complained';
  if (r.bounced_at) return 'bounced';
  if (r.suppressed_at) return 'suppressed';
  if (r.unsubscribed) return 'unsubscribed';
  if (!r.delivered && r.send_status === 'failed') return 'failed';
  if (r.clicked_at) return 'clicked';
  if (r.first_opened_at) return 'opened';
  if (r.delivered_at) return 'delivered';
  if (r.delivered) return 'sent';
  if (r.deferred_until) return 'deferred';
  return 'pending';
}

const STATUS_STYLE: Record<string, string> = {
  complained: 'bg-red-50 text-red-700', bounced: 'bg-red-50 text-red-700', suppressed: 'bg-amber-50 text-amber-800',
  unsubscribed: 'bg-amber-50 text-amber-800', failed: 'bg-red-50 text-red-700',
  clicked: 'bg-emerald-50 text-emerald-700', opened: 'bg-emerald-50 text-emerald-700', delivered: 'bg-sky-50 text-sky-700', sent: 'bg-gray-100 text-gray-700',
  deferred: 'bg-amber-50 text-amber-800', pending: 'bg-gray-100 text-gray-700',
};

export default function MemberCommunicationsPanel({ memberId }: { memberId: string }) {
  const t = usePageI18n();
  const lp: string = (typeof window !== 'undefined' && (window as any).__LANG_PREFIX) || '';
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [block, setBlock] = useState<Block | 'error' | null>(null);
  const [reason, setReason] = useState('');
  const [release, setRelease] = useState<'idle' | 'saving' | 'done' | 'error'>('idle');
  const getSb = useCallback(() => (window as any).navGetSb?.(), []);

  useEffect(() => {
    let cancelled = false;
    let tries = 0;
    async function load() {
      const sb = getSb();
      if (!sb) { if (tries++ < 20) setTimeout(load, 300); return; }
      const { data, error: err } = await sb.rpc('get_member_communications', { p_member_id: memberId });
      if (cancelled) return;
      if (err) { setError(err.code === '42501' ? 'forbidden' : 'error'); return; }
      setRows(Array.isArray(data) ? data : []);
      const res = await sb.rpc('get_member_email_block', { p_member_id: memberId });
      if (cancelled) return;
      setBlock(res.error || !res.data ? 'error' : res.data);
    }
    load();
    return () => { cancelled = true; };
  }, [memberId, getSb]);

  async function releaseEmail() {
    const sb = getSb();
    if (!sb || reason.trim().length < 5 || release === 'saving') return;
    setRelease('saving');
    const { error: err } = await sb.rpc('admin_release_member_email', { p_member_id: memberId, p_reason: reason.trim() });
    if (err) { setRelease('error'); return; }
    setBlock({ blocked: false });
    setRelease('done');
  }

  const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');

  return (
    <div className="bg-[var(--surface-card)] border border-[var(--border-default)] rounded-2xl overflow-hidden">
      <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border-default)]">
        <span className="text-sm font-semibold text-[var(--text-primary)]">{t('comp.memberDetail.comms.title', 'Comunicações enviadas')}</span>
        <a href={`${lp}/admin/campaigns?tab=oneoff&member=${encodeURIComponent(memberId)}`}
          className="text-xs font-semibold text-teal-600 no-underline hover:underline">
          {t('comp.memberDetail.comms.send', 'Enviar mensagem')} →
        </a>
      </div>
      {block === 'error' && (
        <p role="status" className="m-0 px-4 py-3 text-sm text-[var(--text-muted)] border-b border-[var(--border-default)]">
          {t('comp.memberDetail.comms.block.unreadable', 'Não foi possível verificar se o endereço está bloqueado.')}
        </p>
      )}
      {block && block !== 'error' && block.blocked && (
        <div className="px-4 py-3 border-b border-[var(--border-default)] bg-amber-50 text-amber-900 text-sm">
          <p className="m-0 font-semibold">{t('comp.memberDetail.comms.block.title', 'E-mail bloqueado: nenhum aviso sai para este endereço')}</p>
          <p className="m-0 mt-1">
            {t(`comp.memberDetail.comms.block.reason.${block.reason}`, block.reason ?? '')} · {fmt(block.since ?? null)}
          </p>
          {block.can_release && (
            <div className="mt-3">
              <label htmlFor="release-reason" className="block text-xs font-semibold">{t('comp.memberDetail.comms.block.reasonLabel', 'Motivo da liberação')}</label>
              <div className="flex flex-wrap gap-2 mt-1">
                <input id="release-reason" type="text" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)}
                  placeholder={t('comp.memberDetail.comms.block.reasonPlaceholder', 'Ex.: a pessoa confirmou que a caixa voltou')}
                  className="flex-1 min-w-[14rem] px-3 py-2 rounded-lg border border-amber-300 bg-white text-gray-900 text-sm" />
                <button type="button" onClick={releaseEmail} disabled={reason.trim().length < 5 || release === 'saving'}
                  className="px-4 py-2 rounded-lg border-0 bg-amber-800 text-white text-sm font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed">
                  {t('comp.memberDetail.comms.block.release', 'Liberar endereço')}
                </button>
              </div>
              <p className="m-0 mt-2 text-xs">{t('comp.memberDetail.comms.block.hint', 'Libere só depois de confirmar com a pessoa. Se a mensagem voltar de novo, o bloqueio retorna.')}</p>
              {release === 'error' && <p role="alert" className="m-0 mt-2 font-semibold">{t('comp.memberDetail.comms.block.error', 'Não foi possível liberar o endereço.')}</p>}
            </div>
          )}
        </div>
      )}
      {release === 'done' && (
        <p role="status" className="m-0 px-4 py-3 text-sm border-b border-[var(--border-default)] bg-emerald-50 text-emerald-800">
          {t('comp.memberDetail.comms.block.done', 'Endereço liberado. O próximo aviso sai normalmente.')}
        </p>
      )}
      {error ? (
        <div className="px-4 py-8 text-center text-[var(--text-muted)]" role="status">
          {error === 'forbidden'
            ? t('comp.memberDetail.comms.forbidden', 'Você não tem permissão para ver as comunicações deste membro.')
            : t('comp.memberDetail.comms.error', 'Não foi possível carregar as comunicações.')}
        </div>
      ) : rows === null ? (
        <div className="px-4 py-8 text-center text-[var(--text-muted)]">…</div>
      ) : rows.length === 0 ? (
        <div className="px-4 py-8 text-center text-[var(--text-muted)]">{t('comp.memberDetail.comms.empty', 'Nenhuma comunicação registrada para este membro.')}</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[.72rem] uppercase tracking-wide text-[var(--text-muted)]">
                <th scope="col" className="px-4 py-2">{t('comp.memberDetail.comms.when', 'Quando')}</th>
                <th scope="col" className="px-4 py-2">{t('comp.memberDetail.comms.theme', 'Tema')}</th>
                <th scope="col" className="px-4 py-2">{t('comp.memberDetail.comms.subject', 'Assunto')}</th>
                <th scope="col" className="px-4 py-2">{t('comp.memberDetail.comms.status', 'Situação')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-default)]">
              {rows.map((r) => {
                const st = statusOf(r);
                return (
                  <tr key={r.send_id}>
                    <td className="px-4 py-2 whitespace-nowrap text-[var(--text-secondary)]">{fmt(r.sent_at ?? r.created_at)}</td>
                    <td className="px-4 py-2 text-[var(--text-secondary)]">{r.theme ? t(`comp.memberDetail.comms.themes.${r.theme}`, r.theme) : '—'}</td>
                    <td className="px-4 py-2 text-[var(--text-primary)]">{r.subject || '—'}</td>
                    <td className="px-4 py-2">
                      <span className={`inline-block px-2 py-0.5 rounded text-[.72rem] font-semibold ${STATUS_STYLE[st]}`}>
                        {t(`comp.memberDetail.comms.st.${st}`, st)}
                      </span>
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
