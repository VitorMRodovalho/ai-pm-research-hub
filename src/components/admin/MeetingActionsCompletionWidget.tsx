import { useEffect, useState } from 'react';
import { useResolvedMember } from '../../hooks/useResolvedMember';

/**
 * #1947 - taxa de conclusao das acoes de reuniao, por grupo e por mes, sem nome de pessoa.
 * "Feitas" e "encerradas sem fazer" nunca se somam: limpar a lista nao e entrega.
 * Quem pode ver e a funcao do banco (gestao); para os demais o quadro nao aparece.
 */

interface Conta { total: number; done: number; cancelled: number; open: number; overdue: number; }
interface Grupo extends Conta { name: string | null; meeting_type: string | null; }
interface Mes { month: string; registered: number; done: number; cancelled: number; }
interface Dados { totals: Conta; by_group: Grupo[]; by_month: Mes[]; }

const L: Record<string, Record<string, string>> = {
  'pt-BR': {
    title: 'Ações de reunião: taxa de conclusão', doneRate: 'feitas', dropRate: 'encerradas sem fazer', of: 'de',
    open: 'abertas', overdue: 'vencidas', group: 'Grupo', total: 'Total', done: 'Feitas', cancelled: 'Sem fazer',
    colOpen: 'Abertas', colOverdue: 'Vencidas', rate: '% feitas', month: 'Mês', registered: 'Registradas',
    byGroup: 'Por grupo', byMonth: 'Por mês', monthNote: 'Registradas contam no mês da reunião. Feitas e sem fazer, no mês em que foram encerradas.',
    lideranca: 'Reuniões de Liderança', geral: 'Reuniões Gerais', loadError: 'Não foi possível carregar a taxa de conclusão das ações.',
  },
  'en-US': {
    title: 'Meeting actions: completion rate', doneRate: 'done', dropRate: 'closed without doing', of: 'of',
    open: 'open', overdue: 'overdue', group: 'Group', total: 'Total', done: 'Done', cancelled: 'Not done',
    colOpen: 'Open', colOverdue: 'Overdue', rate: '% done', month: 'Month', registered: 'Registered',
    byGroup: 'By group', byMonth: 'By month', monthNote: 'Registered counts in the month of the meeting. Done and not done, in the month they were closed.',
    lideranca: 'Leadership meetings', geral: 'General meetings', loadError: 'Could not load the action completion rate.',
  },
  'es-LATAM': {
    title: 'Acciones de reunión: tasa de finalización', doneRate: 'hechas', dropRate: 'cerradas sin hacer', of: 'de',
    open: 'abiertas', overdue: 'vencidas', group: 'Grupo', total: 'Total', done: 'Hechas', cancelled: 'Sin hacer',
    colOpen: 'Abiertas', colOverdue: 'Vencidas', rate: '% hechas', month: 'Mes', registered: 'Registradas',
    byGroup: 'Por grupo', byMonth: 'Por mes', monthNote: 'Registradas cuentan en el mes de la reunión. Hechas y sin hacer, en el mes en que se cerraron.',
    lideranca: 'Reuniones de Liderazgo', geral: 'Reuniones Generales', loadError: 'No se pudo cargar la tasa de finalización de las acciones.',
  },
};

export default function MeetingActionsCompletionWidget({ lang = 'pt-BR' }: { lang?: string }) {
  const t = L[lang] || L['pt-BR'];
  const { memberId } = useResolvedMember();
  const [dados, setDados] = useState<Dados | null>(null);
  const [falhou, setFalhou] = useState(false);

  useEffect(() => {
    if (!memberId) return;
    let vivo = true;
    (async () => {
      try {
        const { data, error } = await (window as any).navGetSb().rpc('get_meeting_actions_completion');
        if (!vivo || data?.error === 'forbidden') return;
        if (error || !data?.totals) { setFalhou(true); return; }
        setDados(data);
      } catch {
        if (vivo) setFalhou(true);
      }
    })();
    return () => { vivo = false; };
  }, [memberId]);

  if (falhou) return <p className="text-xs text-[var(--text-muted)]">{t.loadError}</p>;
  if (!dados) return null;

  const pct = (n: number, total: number) => (total > 0
    ? `${new Intl.NumberFormat(lang === 'es-LATAM' ? 'es' : lang, { maximumFractionDigits: 1 }).format((100 * n) / total)}%` : '–');
  const { totals } = dados;
  const nome = (g: Grupo) => g.name ?? t[g.meeting_type ?? ''] ?? g.meeting_type ?? '–';
  const th = 'px-2 py-1 text-right font-semibold text-[var(--text-secondary)]';
  const td = 'px-2 py-1 text-right tabular-nums text-[var(--text-primary)]';
  const esq = ' !text-left';

  return (
    <section className="rounded-2xl border border-[var(--border-default)] bg-[var(--surface-card)] p-5 shadow-sm">
      <h3 className="mb-3 text-sm font-extrabold text-navy">🗣️ {t.title}</h3>
      <div className="flex flex-wrap gap-x-8 gap-y-3">
        <div>
          <div className="text-2xl font-extrabold text-navy">{pct(totals.done, totals.total)}</div>
          <div className="text-xs text-[var(--text-secondary)]">{totals.done} {t.of} {totals.total} {t.doneRate}</div>
        </div>
        <div>
          <div className="text-2xl font-extrabold text-[var(--text-secondary)]">{pct(totals.cancelled, totals.total)}</div>
          <div className="text-xs text-[var(--text-secondary)]">{totals.cancelled} {t.of} {totals.total} {t.dropRate}</div>
        </div>
        <div>
          <div className="text-2xl font-extrabold text-[var(--text-secondary)]">{totals.open}</div>
          <div className="text-xs text-[var(--text-secondary)]">{t.open}, {totals.overdue} {t.overdue}</div>
        </div>
      </div>
      <details className="mt-4">
        <summary className="cursor-pointer text-xs font-semibold text-navy">{t.byGroup}</summary>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-xs">
            <thead><tr>
              <th scope="col" className={th + esq}>{t.group}</th><th scope="col" className={th}>{t.total}</th><th scope="col" className={th}>{t.done}</th>
              <th scope="col" className={th}>{t.rate}</th><th scope="col" className={th}>{t.cancelled}</th><th scope="col" className={th}>{t.colOpen}</th><th scope="col" className={th}>{t.colOverdue}</th>
            </tr></thead>
            <tbody>{dados.by_group.map((g) => (
              <tr key={nome(g)} className="border-t border-[var(--border-subtle)]">
                <td className={td + esq}>{nome(g)}</td><td className={td}>{g.total}</td><td className={td}>{g.done}</td>
                <td className={td}>{pct(g.done, g.total)}</td><td className={td}>{g.cancelled}</td><td className={td}>{g.open}</td><td className={td}>{g.overdue}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      </details>
      <details className="mt-2">
        <summary className="cursor-pointer text-xs font-semibold text-navy">{t.byMonth}</summary>
        <p className="mt-2 text-[11px] text-[var(--text-muted)]">{t.monthNote}</p>
        <div className="mt-1 overflow-x-auto">
          <table className="w-full text-xs">
            <thead><tr>
              <th scope="col" className={th + esq}>{t.month}</th><th scope="col" className={th}>{t.registered}</th><th scope="col" className={th}>{t.done}</th><th scope="col" className={th}>{t.cancelled}</th>
            </tr></thead>
            <tbody>{dados.by_month.map((m) => (
              <tr key={m.month} className="border-t border-[var(--border-subtle)]">
                <td className={td + esq}>{m.month.slice(5)}/{m.month.slice(0, 4)}</td><td className={td}>{m.registered}</td><td className={td}>{m.done}</td><td className={td}>{m.cancelled}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      </details>
    </section>
  );
}
