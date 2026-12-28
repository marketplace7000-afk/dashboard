/**
 * Карточка «Товары по выручке» на главной: сколько артикулов WB и Ozon попало в каждую
 * ступень суммы заказов; нажатие на число открывает список со ссылками на карточки.
 * Период — всегда тот, что выбран вверху страницы (решение владельца 28.12.2026).
 * Данные — поле sold из /api/rnp/summary (база РНП, новых запросов к площадкам нет),
 * расчёт — shared/revenueTiers.ts, оформление — .db-rt-* в styles.css.
 * Площадки загружаются независимо: сбой или задержка одной не прячет вторую.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { XIcon } from '@phosphor-icons/react';
import { apiGet } from '../api/http';
import { noteSwallowed } from '../utils/log';
import { mskDate } from '../utils/mskDate';
import type { RnpSummary, RnpSoldProduct } from '../../shared/rnp';
import { REVENUE_TIERS, revenueTiers, type RevenueTiersResult, type TierKey } from '../../shared/revenueTiers';
import { fmtRub, fmtRange } from './DashCharts';

type Mp = 'wb' | 'ozon';
type RowKey = TierKey | 'all' | 'strong';
type Load = { key: string; state: 'ok' | 'error'; data: RnpSummary | null };
type View = { state: 'loading' | 'ok' | 'error' | 'nodata'; data: RnpSummary | null; calc: RevenueTiersResult<RnpSoldProduct> | null };

const MPS: Mp[] = ['wb', 'ozon'];
const MP_NAME: Record<Mp, string> = { wb: 'Wildberries', ozon: 'Ozon' };
const listLabel = (k: RowKey) => k === 'strong' ? 'Товары от 300 тыс. ₽' : k === 'all' ? 'Все SKU с заказами' : REVENUE_TIERS.find(t => t.key === k)!.label;
const pct2 = (v: number) => `${v.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %`;
const articles = (n: number) => {
  const a = n % 10, b = n % 100;
  return `${n.toLocaleString('ru-RU')} ${a === 1 && b !== 11 ? 'артикул' : a >= 2 && a <= 4 && (b < 12 || b > 14) ? 'артикула' : 'артикулов'}`;
};

function useSold(mp: Mp, from: string, to: string, tick: number): View {
  const key = `${from}|${to}`;
  const [load, setLoad] = useState<Load | null>(null);
  useEffect(() => {
    let alive = true;
    apiGet<RnpSummary>(`/api/rnp/summary?mp=${mp}&from=${from}&to=${to}`)
      .then(r => { if (alive) setLoad({ key, state: 'ok', data: r.data }); })
      .catch(e => { noteSwallowed('dashboard', `товары по выручке ${mp} не получены`, e); if (alive) setLoad({ key, state: 'error', data: null }); });
    return () => { alive = false; };
  }, [mp, from, to, key, tick]);
  return useMemo(() => {
    // Ответ за прошлый период под новыми датами не показываем.
    if (!load || load.key !== key) return { state: 'loading', data: null, calc: null };
    if (!load.data?.sold) return { state: 'error', data: null, calc: null };
    // Ни одной строки заказов в базе — это «данных нет», а не ноль продаж.
    if (load.data.amount.every(v => v === null)) return { state: 'nodata', data: load.data, calc: null };
    return { state: 'ok', data: load.data, calc: revenueTiers(load.data.sold) };
  }, [load, key]);
}

function ListWindow({ title, sub, items, onClose }: { title: string; sub: string; items: RnpSoldProduct[]; onClose: () => void }) {
  const closeBtn = useRef<HTMLButtonElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close.current(); };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); before?.focus?.(); };
  }, []);
  return createPortal(
    <div className="db db-rt-back" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="db-rt-win" role="dialog" aria-modal="true" aria-label={title}>
        <div className="db-rt-head">
          <div><h2>{title}</h2><span className="db-sub">{sub}</span></div>
          <button ref={closeBtn} type="button" className="db-rt-close" onClick={onClose} aria-label="Закрыть" title="Закрыть"><XIcon size={20} /></button>
        </div>
        <div className="db-rt-list">
          {items.map(p => (
            <div key={p.sku} className="db-rt-row">
              {p.photo ? <img src={p.photo} alt="" loading="lazy" /> : <span className="db-prod-ph" />}
              <div className="db-rt-n">
                {p.link ? <a href={p.link} target="_blank" rel="noopener noreferrer">{p.article}</a> : <><b>{p.article}</b> <span style={{ display: 'inline' }}>· нет ссылки</span></>}
                {p.name && <span>{p.name}</span>}
              </div>
              <div className="db-rt-s"><b>{fmtRub(p.rub)}</b><span>{p.cnt.toLocaleString('ru-RU')} шт</span></div>
            </div>
          ))}
        </div>
      </div>
    </div>, document.body);
}

export function RevenueTiers({ from, to, tick }: { from: string; to: string; tick: number }) {
  const [open, setOpen] = useState<{ mp: Mp; row: RowKey } | null>(null);
  const wb = useSold('wb', from, to, tick);
  const ozon = useSold('ozon', from, to, tick);
  const views: Record<Mp, View> = { wb, ozon };
  // Сервер может укоротить слишком длинный период — показываем тот, за который посчитано.
  const shown = wb.data ?? ozon.data ?? { from, to };
  const range = fmtRange(shown.from, shown.to);
  const today = mskDate(0);

  const itemsOf = (mp: Mp, row: RowKey): RnpSoldProduct[] => {
    const c = views[mp].calc;
    return !c ? [] : row === 'all' ? c.all : row === 'strong' ? c.strong : c.tiers[row];
  };
  const openList = (mp: Mp, row: RowKey) => () => setOpen({ mp, row });
  const hint = (mp: Mp, row: RowKey, text: string) => `${MP_NAME[mp]}, ${listLabel(row)}: ${text}. Показать список`;
  /** Крупная цифра вверху половины: «Всего SKU» или доля; с товарами — кнопка, ноль — обычный текст. */
  const stat = (mp: Mp, row: 'all' | 'strong') => {
    const v = views[mp];
    if (!v.calc || (row === 'strong' && v.calc.strongPct === null)) return <b>{v.state === 'loading' ? '…' : '—'}</b>;
    const n = itemsOf(mp, row).length;
    const text = row === 'strong' ? pct2(v.calc.strongPct!) : n.toLocaleString('ru-RU');
    return n ? <button type="button" className="db-rt-num" onClick={openList(mp, row)} aria-label={hint(mp, row, text)}>{text}</button>
      : <b className="db-rt-zero">{text}</b>;
  };
  /** Строка ступени: подпись, полоса (доля от всех SKU площадки), число. Нажимается вся строка. */
  const tierRow = (mp: Mp, key: TierKey, label: string) => {
    const v = views[mp];
    const n = itemsOf(mp, key).length;
    const body = (<>
      <span className="db-rt-l">{label}</span>
      <span className="db-rt-bar" aria-hidden="true"><i className={mp} style={{ width: v.calc?.all.length ? `${n / v.calc.all.length * 100}%` : 0 }} /></span>
      <span className="db-rt-c">{v.calc ? n.toLocaleString('ru-RU') : v.state === 'loading' ? '…' : '—'}</span>
    </>);
    return n ? <button key={key} type="button" className="db-rt-tier" onClick={openList(mp, key)} aria-label={hint(mp, key, String(n))}>{body}</button>
      : <div key={key} className="db-rt-tier off">{body}</div>;
  };

  const failed = MPS.filter(mp => views[mp].state === 'error');
  const nodata = MPS.filter(mp => views[mp].state === 'nodata');
  // Дни без единой строки заказов: сумма за период занижена — говорим об этом.
  const gaps = MPS.map(mp => {
    const { data, calc } = views[mp];
    const n = data && calc ? data.dates.filter((d, i) => data.amount[i] === null && d !== today).length : 0;
    return { mp, n };
  }).filter(g => g.n > 0);
  const opened = open ? itemsOf(open.mp, open.row) : [];

  return (
    <section className="db-card db-rt">
      <div className="db-card-h">
        <h2>Товары по выручке</h2>
        <span className="db-sub">{range}{shown.to === today && ' · с сегодняшним днём'}</span>
      </div>
      <div className="db-rt-cols">
        {MPS.map(mp => (
          <div key={mp} className="db-rt-col">
            <h3><i className={`db-dot ${mp}`} />{MP_NAME[mp]}</h3>
            <div className="db-rt-stats">
              <div><span>Средний чек</span><b>{views[mp].calc?.avgCheck != null ? fmtRub(views[mp].calc!.avgCheck!) : views[mp].state === 'loading' ? '…' : '—'}</b></div>
              <div><span>Всего SKU с заказами</span>{stat(mp, 'all')}</div>
              <div><span>Доля товаров от 300 тыс. ₽</span>{stat(mp, 'strong')}</div>
            </div>
            {REVENUE_TIERS.map(t => tierRow(mp, t.key, t.label))}
          </div>
        ))}
      </div>
      {failed.map(mp => <div key={mp} className="db-rt-err" role="alert">Данные {MP_NAME[mp]} не получены. Нажмите «Обновить» вверху страницы или зайдите позже.</div>)}
      {nodata.map(mp => <div key={mp} className="db-rt-err">{MP_NAME[mp]}: за этот период в базе ещё нет данных о заказах.</div>)}
      {gaps.map(g => <div key={g.mp} className="db-rt-err">{MP_NAME[g.mp]}: нет данных о заказах за {g.n} дн. периода — суммы товаров занижены.</div>)}
      <div className="db-note">
        Выручка — сумма заказов по цене продавца, до СПП, без вычета отмен и возвратов.
        Товары без себестоимости в таблице «Склад» не учитываются. Полоса — доля ступени среди всех товаров площадки. Нажмите на строку или число, чтобы увидеть список товаров.
      </div>
      {open && opened.length > 0 && (
        <ListWindow title={`${MP_NAME[open.mp]} · ${listLabel(open.row)}`} items={opened} onClose={() => setOpen(null)}
          sub={`${articles(opened.length)} · ${fmtRub(opened.reduce((s, p) => s + p.rub, 0))} · ${range}`} />
      )}
    </section>
  );
}
