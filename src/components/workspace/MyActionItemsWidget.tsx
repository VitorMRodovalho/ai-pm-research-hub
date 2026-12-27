import { useState, useEffect, useCallback } from 'react';
import { useResolvedMember } from '../../hooks/useResolvedMember';
import { formatDateOnly, isOverdueDateOnly, daysUntilDateOnly } from '../../lib/date-only';

/**
 * #1942 - as acoes de reuniao atribuidas a mim.
 *
 * Esta e a unica superficie que nao aparecia em lugar nenhum: card ja vem no MyCardsWidget e
 * checklist no MyTasksIsland, mas acao de reuniao que nunca virou card ficava invisivel para quem
 * responde por ela. Medido em 23/08/2026: 138 acoes abertas na plataforma, 45 delas vencidas.
 *
 * Le `get_my_responsibilities()`, que resolve o chamador por auth.uid() e por isso nao pode ser
 * apontada para outra pessoa. Renderiza SO `surfaces.action_items`, para nao duplicar o que os
 * dois vizinhos ja mostram.
 *
 * #1947 - a pessoa encerra a propria acao aqui, por execucao ou sem execucao (motivo obrigatorio).
 * Quem decide e `close_my_action_item`: so o dono, so acao aberta.
 */

interface ActionItem {
  id: string;
  description: string;
  event_id: string | null;
  due_date: string | null;
}

type Desfecho = 'done' | 'cancelled';

interface Props { lang?: string; }

const L: Record<string, Record<string, string>> = {
  'pt-BR': {
    title: 'Minhas ações de reunião',
    empty: 'Nenhuma ação de reunião aberta para você.',
    overdue: 'Vencida',
    today: 'Vence hoje',
    tomorrow: 'Vence amanhã',
    inDays: 'Vence em {n} dias',
    noDue: 'Sem prazo',
    viewMeetings: 'Ver reuniões',
    done: 'Concluí',
    drop: 'Não será mais feita',
    doneNote: 'O que foi feito (opcional)',
    dropReason: 'Por que não será mais feita?',
    confirmDone: 'Confirmar conclusão',
    confirmDrop: 'Encerrar sem fazer',
    back: 'Voltar',
    saving: 'Salvando...',
    okDone: 'Ação concluída.',
    okDrop: 'Ação encerrada sem execução.',
    errReason: 'Escreva o motivo para encerrar.',
    errGone: 'Esta ação já foi encerrada ou mudou de responsável.',
    errGeneric: 'Não foi possível salvar. Tente de novo.',
  },
  'en-US': {
    title: 'My meeting actions',
    empty: 'No open meeting actions for you.',
    overdue: 'Overdue',
    today: 'Due today',
    tomorrow: 'Due tomorrow',
    inDays: 'Due in {n} days',
    noDue: 'No due date',
    viewMeetings: 'View meetings',
    done: 'Done',
    drop: 'No longer needed',
    doneNote: 'What was done (optional)',
    dropReason: 'Why is it no longer needed?',
    confirmDone: 'Confirm completion',
    confirmDrop: 'Close without doing it',
    back: 'Back',
    saving: 'Saving...',
    okDone: 'Action completed.',
    okDrop: 'Action closed without being done.',
    errReason: 'Write the reason to close it.',
    errGone: 'This action was already closed or has a new owner.',
    errGeneric: 'Could not save. Try again.',
  },
  'es-LATAM': {
    title: 'Mis acciones de reunión',
    empty: 'Ninguna acción de reunión abierta.',
    overdue: 'Vencida',
    today: 'Vence hoy',
    tomorrow: 'Vence mañana',
    inDays: 'Vence en {n} días',
    noDue: 'Sin plazo',
    viewMeetings: 'Ver reuniones',
    done: 'La terminé',
    drop: 'Ya no se hará',
    doneNote: 'Qué se hizo (opcional)',
    dropReason: '¿Por qué ya no se hará?',
    confirmDone: 'Confirmar finalización',
    confirmDrop: 'Cerrar sin hacerla',
    back: 'Volver',
    saving: 'Guardando...',
    okDone: 'Acción terminada.',
    okDrop: 'Acción cerrada sin ejecución.',
    errReason: 'Escribe el motivo para cerrarla.',
    errGone: 'Esta acción ya fue cerrada o cambió de responsable.',
    errGeneric: 'No se pudo guardar. Inténtalo de nuevo.',
  },
};

export default function MyActionItemsWidget({ lang = 'pt-BR' }: Props) {
  const t = L[lang] || L['pt-BR'];
  // p123: link interno preserva o idioma do usuario; `/rota` seco derruba o contexto.
  const lp = lang === 'en-US' ? '/en' : lang === 'es-LATAM' ? '/es' : '';
  const { memberId } = useResolvedMember();
  const [items, setItems] = useState<ActionItem[] | null>(null);
  const [aberto, setAberto] = useState<{ id: string; desfecho: Desfecho } | null>(null);
  const [nota, setNota] = useState('');
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState('');

  const load = useCallback(async () => {
    // #2974 (F2): a primeira chamada espera o membro resolvido (useResolvedMember), sem prazo e sem laço próprio.
    const sb = (window as any).navGetSb?.();
    if (!sb) return;
    const { data } = await sb.rpc('get_my_responsibilities');
    const lista = data?.surfaces?.action_items?.items;
    setItems(Array.isArray(lista) ? lista : []);
  }, []);

  useEffect(() => { if (memberId) load(); }, [load, memberId]);

  const escolher = (id: string, desfecho: Desfecho) => { setAberto({ id, desfecho }); setNota(''); setErro(''); };

  const encerrar = async () => {
    if (!aberto || salvando) return;
    if (aberto.desfecho === 'cancelled' && !nota.trim()) { setErro(t.errReason); return; }
    setSalvando(true);
    setErro('');
    try {
      const { data, error } = await (window as any).navGetSb().rpc('close_my_action_item', {
        p_action_item_id: aberto.id, p_outcome: aberto.desfecho, p_note: nota.trim() || null,
      });
      if (error || !data?.success) {
        setErro(data?.error === 'not_found_or_closed' ? t.errGone : data?.error === 'reason_required' ? t.errReason : t.errGeneric);
        return;
      }
      (window as any).toast?.(aberto.desfecho === 'done' ? t.okDone : t.okDrop, 'success');
      setAberto(null);
      setItems((atual) => (atual ?? []).filter((i) => i.id !== aberto.id));
    } catch {
      setErro(t.errGeneric);
    } finally {
      setSalvando(false);
    }
  };

  // Mesma convencao do MyCardsWidget: nada de esqueleto e nada de bloco vazio.
  if (!memberId || items === null) return null;
  if (items.length === 0) return null;

  // #1511 - `due_date` e coluna `date`: o prazo so vence depois do fim do dia LOCAL.
  const prazo = (due: string | null) => {
    if (!due) return { texto: t.noDue, urgente: false, vencida: false };
    if (isOverdueDateOnly(due)) return { texto: `${t.overdue}: ${formatDateOnly(due)}`, urgente: true, vencida: true };
    const d = daysUntilDateOnly(due);
    if (d === 0) return { texto: t.today, urgente: true, vencida: false };
    if (d === 1) return { texto: t.tomorrow, urgente: true, vencida: false };
    return { texto: t.inDays.replace('{n}', String(d)), urgente: d !== null && d <= 3, vencida: false };
  };

  const vencidas = items.filter((i) => isOverdueDateOnly(i.due_date)).length;

  return (
    <div className="rounded-2xl border border-[var(--border-default)] bg-[var(--surface-card)] p-5">
      <h3 className="text-sm font-extrabold text-[var(--text-primary)] mb-3 flex items-center gap-2">
        <span>🗣️</span> {t.title}
        {vencidas > 0 && (
          <span className="text-[9px] font-bold px-2 py-0.5 rounded-full bg-red-100 text-red-700">
            {vencidas} {t.overdue.toLowerCase()}{vencidas > 1 ? 's' : ''}
          </span>
        )}
        <span className="ml-auto text-[10px] font-semibold bg-navy text-white rounded-full px-2 py-0.5">{items.length}</span>
      </h3>
      <div className="space-y-2">
        {items.map((it) => {
          const p = prazo(it.due_date);
          return (
            <div
              key={it.id}
              className="rounded-xl border border-[var(--border-subtle)] p-3"
            >
              <div className="text-[13px] text-[var(--text-primary)] leading-snug">{it.description}</div>
              <div
                className={`text-[10px] mt-1 font-semibold ${
                  p.vencida ? 'text-red-500' : p.urgente ? 'text-amber-600' : 'text-[var(--text-muted)]'
                }`}
              >
                {p.vencida ? '⚠️ ' : ''}{p.texto}
              </div>
              {aberto?.id === it.id ? (
                <div className="mt-2 space-y-2">
                  <label className="block text-[11px] font-semibold text-[var(--text-secondary)]">
                    {aberto.desfecho === 'done' ? t.doneNote : t.dropReason}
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
                      {salvando ? t.saving : aberto.desfecho === 'done' ? t.confirmDone : t.confirmDrop}
                    </button>
                    <button type="button" onClick={() => setAberto(null)} disabled={salvando}
                      className="rounded-lg border border-[var(--border-default)] px-3 py-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">
                      {t.back}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" onClick={() => escolher(it.id, 'done')} disabled={salvando}
                    className="rounded-lg border border-[var(--border-default)] px-3 py-1.5 text-[11px] font-semibold text-[var(--text-primary)] hover:bg-[var(--surface-hover)]">
                    ✓ {t.done}
                  </button>
                  <button type="button" onClick={() => escolher(it.id, 'cancelled')} disabled={salvando}
                    className="rounded-lg px-3 py-1.5 text-[11px] font-semibold text-[var(--text-muted)] hover:bg-[var(--surface-hover)]">
                    {t.drop}
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <a
        href={`${lp}/meetings`}
        className="mt-3 inline-block text-[11px] font-semibold text-navy hover:underline"
      >
        {t.viewMeetings} →
      </a>
    </div>
  );
}
