import { useEffect, useState } from 'react';
import { useResolvedMember } from '../../hooks/useResolvedMember';
import { formatDateOnly } from '../../lib/date-only';
import ActionCloseControls, { ActionDue } from '../shared/ActionCloseControls';

/**
 * #1947 - acoes abertas do grupo ate a data desta reuniao, para revisar no encontro.
 * Nada e copiado de uma reuniao para outra: a acao e uma so, com a data de origem.
 */

interface Item {
  id: string;
  description: string;
  due_date: string | null;
  assignee_name: string | null;
  event_date: string;
}

const L: Record<string, Record<string, string>> = {
  'pt-BR': { title: 'Pendências do grupo', from: 'Reunião de', noOwner: 'Sem responsável', loadError: 'Não foi possível carregar as pendências do grupo.' },
  'en-US': { title: 'Group open actions', from: 'Meeting of', noOwner: 'No one assigned', loadError: 'Could not load the group open actions.' },
  'es-LATAM': { title: 'Pendientes del grupo', from: 'Reunión del', noOwner: 'Sin responsable', loadError: 'No se pudieron cargar los pendientes del grupo.' },
};

export default function GroupPendingActions({ eventId, lang }: { eventId: string; lang: string }) {
  const t = L[lang] || L['pt-BR'];
  const locale = lang === 'en-US' ? 'en-US' : lang === 'es-LATAM' ? 'es' : 'pt-BR';
  const { memberId } = useResolvedMember();
  const [items, setItems] = useState<Item[]>([]);
  const [podeEncerrar, setPodeEncerrar] = useState(false);
  const [falhou, setFalhou] = useState(false);

  useEffect(() => {
    if (!memberId) return;
    let vivo = true;
    setItems([]);
    setFalhou(false);
    (async () => {
      try {
        const { data, error } = await (window as any).navGetSb().rpc('get_group_pending_actions', { p_event_id: eventId });
        if (!vivo) return;
        if (error || !Array.isArray(data?.items)) { setFalhou(true); return; }
        setItems(data.items);
        setPodeEncerrar(data.can_close === true);
      } catch {
        if (vivo) setFalhou(true);
      }
    })();
    return () => { vivo = false; };
  }, [eventId, memberId]);

  if (falhou) return <p className="text-[11px] text-[var(--text-muted)]">{t.loadError}</p>;
  if (items.length === 0) return null;

  return (
    <details open className="rounded-lg border border-[var(--border-default)] p-3">
      <summary className="cursor-pointer text-sm font-bold text-navy">
        📌 {t.title} <span className="ml-1 rounded-full bg-navy px-2 py-0.5 text-[10px] font-semibold text-white">{items.length}</span>
      </summary>
      <ul className="mt-2 max-h-80 list-none space-y-2 overflow-y-auto p-0">
        {items.map((it) => (
          <li key={it.id} className="rounded-xl border border-[var(--border-subtle)] p-3">
            <div className="text-[13px] leading-snug text-[var(--text-primary)]">{it.description}</div>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 text-[10px] text-[var(--text-secondary)]">
              <span className="font-semibold">{it.assignee_name || t.noOwner}</span>
              <ActionDue due={it.due_date} lang={lang} />
              <span>{t.from} {formatDateOnly(it.event_date, {}, locale)}</span>
            </div>
            {podeEncerrar && (
              <ActionCloseControls id={it.id} rpc="close_group_action_item" lang={lang}
                onClosed={(id) => setItems((atual) => atual.filter((i) => i.id !== id))} />
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
