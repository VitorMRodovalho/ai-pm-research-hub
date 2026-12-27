import { useState } from 'react';
import { useResolvedMember } from '../../hooks/useResolvedMember';
import { formatDateOnly, isOverdueDateOnly, daysUntilDateOnly } from '../../lib/date-only';

/**
 * #1947 - encerrar uma acao de reuniao, por execucao ou sem execucao (motivo obrigatorio).
 * O dono usa `close_my_action_item`; quem gere a reuniao de origem, `close_group_action_item`.
 * Quem decide se pode e a funcao do banco.
 */

type Desfecho = 'done' | 'cancelled';
type Rpc = 'close_my_action_item' | 'close_group_action_item';

const L: Record<string, Record<string, string>> = {
  'pt-BR': {
    overdue: 'Vencida', today: 'Vence hoje', tomorrow: 'Vence amanhã', inDays: 'Vence em {n} dias', noDue: 'Sem prazo',
    doneMine: 'Concluí', doneGroup: 'Concluída', drop: 'Não será mais feita',
    doneNote: 'O que foi feito (opcional)', dropReason: 'Por que não será mais feita?',
    confirmDone: 'Confirmar conclusão', confirmDrop: 'Encerrar sem fazer', back: 'Voltar', saving: 'Salvando...',
    okDone: 'Ação concluída.', okDrop: 'Ação encerrada sem execução.',
    errReason: 'Escreva o motivo para encerrar.',
    errGoneMine: 'Esta ação já foi encerrada ou mudou de responsável.',
    errGoneGroup: 'Esta ação já foi encerrada ou você não gere a reunião dela.',
    errGeneric: 'Não foi possível salvar. Tente de novo.',
  },
  'en-US': {
    overdue: 'Overdue', today: 'Due today', tomorrow: 'Due tomorrow', inDays: 'Due in {n} days', noDue: 'No due date',
    doneMine: 'Done', doneGroup: 'Done', drop: 'No longer needed',
    doneNote: 'What was done (optional)', dropReason: 'Why is it no longer needed?',
    confirmDone: 'Confirm completion', confirmDrop: 'Close without doing it', back: 'Back', saving: 'Saving...',
    okDone: 'Action completed.', okDrop: 'Action closed without being done.',
    errReason: 'Write the reason to close it.',
    errGoneMine: 'This action was already closed or has a new owner.',
    errGoneGroup: 'This action was already closed or you do not manage its meeting.',
    errGeneric: 'Could not save. Try again.',
  },
  'es-LATAM': {
    overdue: 'Vencida', today: 'Vence hoy', tomorrow: 'Vence mañana', inDays: 'Vence en {n} días', noDue: 'Sin plazo',
    doneMine: 'La terminé', doneGroup: 'Terminada', drop: 'Ya no se hará',
    doneNote: 'Qué se hizo (opcional)', dropReason: '¿Por qué ya no se hará?',
    confirmDone: 'Confirmar finalización', confirmDrop: 'Cerrar sin hacerla', back: 'Volver', saving: 'Guardando...',
    okDone: 'Acción terminada.', okDrop: 'Acción cerrada sin ejecución.',
    errReason: 'Escribe el motivo para cerrarla.',
    errGoneMine: 'Esta acción ya fue cerrada o cambió de responsable.',
    errGoneGroup: 'Esta acción ya fue cerrada o no gestionas su reunión.',
    errGeneric: 'No se pudo guardar. Inténtalo de nuevo.',
  },
};

// #1511 - `due_date` e coluna `date`: o prazo so vence depois do fim do dia LOCAL.
export function ActionDue({ due, lang }: { due: string | null; lang: string }) {
  const t = L[lang] || L['pt-BR'];
  const vencida = isOverdueDateOnly(due);
  const d = due ? daysUntilDateOnly(due) : null;
  const texto = !due ? t.noDue
    : vencida ? `${t.overdue}: ${formatDateOnly(due, {}, lang === 'en-US' ? 'en-US' : lang === 'es-LATAM' ? 'es' : 'pt-BR')}`
    : d === 0 ? t.today : d === 1 ? t.tomorrow : t.inDays.replace('{n}', String(d));
  const cor = vencida ? 'text-red-500' : d !== null && d <= 3 ? 'text-amber-600' : 'text-[var(--text-muted)]';
  return <span className={`text-[10px] font-semibold ${cor}`}>{vencida ? '⚠️ ' : ''}{texto}</span>;
}

export default function ActionCloseControls({ id, rpc, lang, onClosed }: { id: string; rpc: Rpc; lang: string; onClosed: (id: string) => void }) {
  const t = L[lang] || L['pt-BR'];
  const { memberId } = useResolvedMember();
  const minha = rpc === 'close_my_action_item';
  const [desfecho, setDesfecho] = useState<Desfecho | null>(null);
  const [nota, setNota] = useState('');
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState('');

  const escolher = (d: Desfecho) => { setDesfecho(d); setNota(''); setErro(''); };

  const encerrar = async () => {
    if (!desfecho || salvando) return;
    if (desfecho === 'cancelled' && !nota.trim()) { setErro(t.errReason); return; }
    setSalvando(true);
    setErro('');
    try {
      const { data, error } = await (window as any).navGetSb().rpc(rpc, {
        p_action_item_id: id, p_outcome: desfecho, p_note: nota.trim() || null,
      });
      if (error || !data?.success) {
        setErro(data?.error === 'not_found_or_closed' ? (minha ? t.errGoneMine : t.errGoneGroup) : data?.error === 'reason_required' ? t.errReason : t.errGeneric);
        return;
      }
      (window as any).toast?.(desfecho === 'done' ? t.okDone : t.okDrop, 'success');
      onClosed(id);
    } catch {
      setErro(t.errGeneric);
    } finally {
      setSalvando(false);
    }
  };

  if (!memberId) return null;
  if (!desfecho) {
    return (
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" onClick={() => escolher('done')}
          className="rounded-lg border border-[var(--border-default)] px-3 py-1.5 text-[11px] font-semibold text-[var(--text-primary)] hover:bg-[var(--surface-hover)]">
          ✓ {minha ? t.doneMine : t.doneGroup}
        </button>
        <button type="button" onClick={() => escolher('cancelled')}
          className="rounded-lg px-3 py-1.5 text-[11px] font-semibold text-[var(--text-muted)] hover:bg-[var(--surface-hover)]">
          {t.drop}
        </button>
      </div>
    );
  }
  return (
    <div className="mt-2 space-y-2">
      <label className="block text-[11px] font-semibold text-[var(--text-secondary)]">
        {desfecho === 'done' ? t.doneNote : t.dropReason}
        <textarea
          value={nota}
          onChange={(e) => { setNota(e.target.value); setErro(''); }}
          maxLength={500}
          rows={2}
          autoFocus
          className="mt-1 w-full rounded-lg border border-[var(--border-default)] bg-[var(--surface-base)] p-2 text-[12px] font-normal text-[var(--text-primary)]"
        />
      </label>
      {erro && <p role="alert" className="text-[11px] font-semibold text-red-500">{erro}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={encerrar} disabled={salvando}
          className="rounded-lg bg-navy px-3 py-1.5 text-[11px] font-semibold text-white disabled:opacity-60">
          {salvando ? t.saving : desfecho === 'done' ? t.confirmDone : t.confirmDrop}
        </button>
        <button type="button" onClick={() => setDesfecho(null)} disabled={salvando}
          className="rounded-lg border border-[var(--border-default)] px-3 py-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">
          {t.back}
        </button>
      </div>
    </div>
  );
}
