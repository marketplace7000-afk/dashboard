/**
 * «Финансы» (19.11.2026) — платёжный календарь, инвесторы и кредиты вместо Google-таблицы
 * «Платежный календарь 2026–2027». Только владелец: сервер закрывает /api/finance всем остальным.
 *
 * Четыре листа: Сводка · Календарь (месяц по дням, строки добавляются у нужного дня) ·
 * Инвесторы (вклады по людям: новый вклад, выплата %, возврат, пролонгация) · Кредиты.
 * Все расчёты — на сервере и в shared/finance.ts; экран только показывает и отправляет правки.
 */
import { Fragment, useCallback, useEffect, useMemo, useState, type DragEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CaretLeftIcon, CaretRightIcon, PlusIcon, PencilSimpleIcon, TrashIcon, CheckIcon, ArrowClockwiseIcon, XIcon, CaretDownIcon, CaretUpIcon, DotsSixVerticalIcon } from '@phosphor-icons/react';
import { Area, AreaChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import '../finance.css';
import { BalanceTab, GrowthTab, ItogiTab, TaxTab } from './FinanceReport';
import { apiGet, apiPost, errText } from '../api/http';
import {
  OP_STATUSES, addMonths, dayNum, dayStr, isGuardedKey, isPurchaseOp, itemsLabel, shiftMonth,
  type DealCalc, type FinOp, type FinSummary, type LoanCalc, type MonthView, type OpItem, type OpStatus, type OpType,
} from '../../shared/finance';

/**
 * Ссылка из «Закупок» (21.11): e-avtovibe.ru/#finance?new=purchase&article=S2000-PRO&qty=60[&name=…][&date=2026-11-25]
 * открывает «Календарь» и окно новой операции «Закупка товара — поставщик» с уже вписанным товаром.
 * Сумму и дату владелец пишет сам.
 */
const PURCHASE_CAT = 'Закупка товара — поставщик';
function formFromHash(): Partial<FinOp> | null {
  if (typeof location === 'undefined' || !location.hash.startsWith('#finance?')) return null;
  const q = new URLSearchParams(location.hash.slice('#finance?'.length));
  if (q.get('new') !== 'purchase') return null;
  const items: OpItem[] = [];
  const arts = q.getAll('article'), qtys = q.getAll('qty'), names = q.getAll('name');
  arts.forEach((a, i) => { const n = Math.round(Number(qtys[i])); if (a.trim()) items.push({ article: a.trim(), name: names[i] ?? '', qty: n > 0 ? n : 1 }); });
  const date = q.get('date');
  return { type: 'out', status: 'План', cat: PURCHASE_CAT, items, ...(date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? { date } : {}) };
}

type Meta = { settings: { balance: number; balanceDate: string; minBalance: number }; balanceAt?: string | null; today: string; categories: Array<{ name: string; type: OpType }>; accounts: string[]; people: string[]; parties: string[]; lastMonth: string };
type Tab = 'summary' | 'itogi' | 'growth' | 'balance' | 'tax' | 'calendar' | 'tpl' | 'investors' | 'loans' | 'lists';

const nf0 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const rub = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? '–' : `${nf0.format(v)} ₽`);
const mln = (v: number) => `${(v / 1e6).toLocaleString('ru-RU', { maximumFractionDigits: 2, minimumFractionDigits: 2 })} млн`;
const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const monthTitle = (m: string) => { const t = MONTHS[Number(m.slice(5, 7)) - 1]; return `${t[0].toUpperCase()}${t.slice(1)} ${m.slice(0, 4)}`; };
const ddmm = (d: string | null | undefined) => (d ? `${d.slice(8, 10)}.${d.slice(5, 7)}` : '–');
const ddmmyy = (d: string | null | undefined) => (d ? `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}` : '–');
const wd = (d: string) => WD[new Date(d + 'T00:00:00Z').getUTCDay()];
const isWeekend = (d: string) => { const n = new Date(d + 'T00:00:00Z').getUTCDay(); return n === 0 || n === 6; };
const sigClass = (v: number | null, min: number) => (v === null ? '' : v < 0 ? 'bad' : v < min ? 'warn' : 'good');
const STATUS_CLASS: Record<OpStatus, string> = { 'План': 'plan', 'Прогноз': 'fc', 'Подтверждено': 'conf', 'Исполнено': 'done', 'Перенесено': 'moved', 'Отменено': 'cancel' };

function useLoad<T>(url: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const reload = useCallback(async () => {
    if (!url) return;
    setBusy(true);
    try { const r = await apiGet<T>(url); setData(r.data); setErr(''); } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  }, [url]);
  useEffect(() => { void reload(); }, [reload]);
  return { data, err, busy, reload, setData };
}

/**
 * Перетаскивание строк мышкой внутри одного дня / блока (30.11). Тянуть за «⠿» слева.
 * group — день календаря или блок справочника: между ними строки не переезжают (для этого есть «Переместить»).
 */
function useRowDrag(onReorder: (group: string, ids: number[]) => void) {
  const [drag, setDrag] = useState<{ id: number; group: string } | null>(null);
  const [over, setOver] = useState<{ id: number; after: boolean } | null>(null);
  const isAfter = (e: DragEvent<HTMLElement>) => { const r = e.currentTarget.getBoundingClientRect(); return e.clientY > r.top + r.height / 2; };
  const grip = (id: number, group: string) => ({
    draggable: true,
    onDragStart: (e: DragEvent<HTMLElement>) => {
      setDrag({ id, group }); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(id));
      const row = e.currentTarget.closest('.fin-op'); if (row) e.dataTransfer.setDragImage(row, 24, 20);
    },
    onDragEnd: () => { setDrag(null); setOver(null); },
  });
  const row = (id: number, group: string, list: number[]) => ({
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!drag || drag.group !== group) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'move';
      const after = isAfter(e); if (!over || over.id !== id || over.after !== after) setOver({ id, after });
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      if (!drag || drag.group !== group) return;
      e.preventDefault();
      const after = isAfter(e), moving = drag.id;
      setDrag(null); setOver(null);
      if (moving === id) return;
      const rest = list.filter(x => x !== moving); let i = rest.indexOf(id); if (i < 0) return; if (after) i++;
      rest.splice(i, 0, moving);
      if (rest.join() !== list.join()) onReorder(group, rest);
    },
  });
  const cls = (id: number) => (drag?.id === id ? 'dragging' : over && drag && over.id === id && drag.id !== id ? (over.after ? 'drop-after' : 'drop-before') : '');
  return { grip, row, cls };
}

/**
 * Перетаскивание в календаре (10.12): строку (или общую строку процентов инвестора — несколько id) можно бросить
 * в любое место любого дня месяца, в том числе на строку с датой (встанет последней). Из другого дня строка переезжает
 * на новую дату — статус и ключ не меняются.
 */
function useCalDrag(onDrop: (date: string, ids: number[], moving: number[]) => void) {
  const [drag, setDrag] = useState<{ ids: number[]; date: string } | null>(null);
  const [over, setOver] = useState<{ key: string; after: boolean } | null>(null);
  const isAfter = (e: DragEvent<HTMLElement>) => { const r = e.currentTarget.getBoundingClientRect(); return e.clientY > r.top + r.height / 2; };
  const grip = (ids: number[], date: string) => ({
    draggable: true,
    onDragStart: (e: DragEvent<HTMLElement>) => {
      setDrag({ ids, date }); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', ids.join(','));
      const row = e.currentTarget.closest('.fin-op'); if (row) e.dataTransfer.setDragImage(row, 24, 20);
    },
    onDragEnd: () => { setDrag(null); setOver(null); },
  });
  const finish = (date: string, list: number[], at: number[] | null, after: boolean) => {
    if (!drag) return;
    const moving = drag.ids, from = drag.date; setDrag(null); setOver(null);
    if (at && at.some(id => moving.includes(id))) return;
    const rest = list.filter(x => !moving.includes(x));
    let i = rest.length;
    if (at) { const k = rest.indexOf(after ? at[at.length - 1] : at[0]); if (k >= 0) i = after ? k + 1 : k; }
    rest.splice(i, 0, ...moving);
    if (from !== date || rest.join() !== list.join()) onDrop(date, rest, moving);
  };
  const row = (key: string, date: string, ids: number[], list: number[]) => ({
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!drag) return;
      e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'move';
      const after = isAfter(e); if (!over || over.key !== key || over.after !== after) setOver({ key, after });
    },
    onDrop: (e: DragEvent<HTMLElement>) => { if (!drag) return; e.preventDefault(); e.stopPropagation(); finish(date, list, ids, isAfter(e)); },
  });
  // строка с датой (и свёрнутый день): бросить в конец дня
  const day = (date: string, list: number[]) => ({
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!drag) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'move';
      if (!over || over.key !== 'day:' + date) setOver({ key: 'day:' + date, after: true });
    },
    onDrop: (e: DragEvent<HTMLElement>) => { if (!drag) return; e.preventDefault(); finish(date, list, null, true); },
  });
  const cls = (key: string, ids: number[]) => (drag && ids.every(id => drag.ids.includes(id)) ? 'dragging' : over && drag && over.key === key ? (over.after ? 'drop-after' : 'drop-before') : '');
  const dayCls = (date: string) => (drag && over?.key === 'day:' + date ? 'drop-in' : '');
  return { grip, row, day, cls, dayCls };
}

/** 10.12: проценты одного инвестора в один день по разным вкладам — одной строкой (общая сумма и расшифровка по вкладам). */
type CalRow = { key: string; ops: FinOp[]; who?: string };
const invWho = (o: FinOp) => (o.cat === 'Инвестор — проценты' && /^INV-/.test(o.key ?? '') ? (o.descr.split(' · ')[0] || '').trim() : '');
function calRows(ops: FinOp[]): CalRow[] {
  const out: CalRow[] = []; const at = new Map<string, CalRow>();
  for (const o of ops) {
    const who = invWho(o);
    if (!who) { out.push({ key: `op:${o.id}`, ops: [o] }); continue; }
    const r = at.get(who);
    if (r) { r.ops.push(o); continue; }
    const n: CalRow = { key: `op:${o.id}`, ops: [o], who }; at.set(who, n); out.push(n);
  }
  return out;
}
const opShown = (o: FinOp) => (o.status === 'Исполнено' && o.fact !== null ? o.fact : o.plan);
const dealOf = (o: FinOp) => (o.key ?? '').split('#')[0];
// свёрнутые дни календаря — в браузере; день остаётся свёрнутым, пока владелец сам его не развернёт
const COLLAPSE_KEY = 'fin.collapsedDays';
const readCollapsed = (): Set<string> => { try { return new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '[]') as string[]); } catch (e) { console.warn('[finance] свёрнутые дни не прочитались:', e); return new Set(); } };
const saveCollapsed = (s: Set<string>) => { try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...s].sort().slice(-1500))); } catch (e) { console.warn('[finance] свёрнутые дни не запомнились:', e); } };

export function Finance() {
  const [tab, setTab] = useState<Tab>(() => { try { return (localStorage.getItem('fin.tab') as Tab) || 'calendar'; } catch { return 'calendar'; } });
  const [month, setMonth] = useState<string>(() => new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 7));
  const meta = useLoad<Meta & { ok: boolean }>('/api/finance/meta');
  const go = (t: Tab) => { setTab(t); try { localStorage.setItem('fin.tab', t); } catch { /* вкладка просто не запомнится */ } };
  const openMonth = (m: string) => { setMonth(m); go('calendar'); };
  // окно новой закупки по ссылке из «Закупок»; ссылка срабатывает один раз и убирается из адреса
  const [linkForm, setLinkForm] = useState<Partial<FinOp> | null>(null);
  useEffect(() => {
    const take = () => {
      const f = formFromHash(); if (!f) return;
      setLinkForm(f); go('calendar');
      if (f.date) setMonth(f.date.slice(0, 7));
      try { history.replaceState(null, '', location.pathname + location.search + '#finance'); } catch (e) { console.warn('[finance] адрес не очистился:', e); }
    };
    take(); window.addEventListener('hashchange', take); return () => window.removeEventListener('hashchange', take);
  }, []);

  return (
    <div className="sa fin">
      <div className="fin-tabs" role="tablist">
        {([['summary', 'Сводка'], ['itogi', 'Итоги'], ['growth', 'Рост'], ['balance', 'Баланс'], ['tax', 'Налоги'], ['calendar', 'Календарь'], ['investors', 'Инвесторы'], ['loans', 'Кредиты'], ['tpl', 'Справочник дней'], ['lists', 'Статьи и счета']] as Array<[Tab, string]>).map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => go(k)}>{l}</button>
        ))}
      </div>
      {meta.err && <div className="fin-alert">Не удалось загрузить раздел: {meta.err}</div>}
      {meta.data && tab === 'summary' && <SummaryTab onOpenMonth={openMonth} meta={meta.data} onMetaChange={meta.reload} />}
      {tab === 'itogi' && <ItogiTab />}
      {tab === 'growth' && <GrowthTab />}
      {tab === 'balance' && <BalanceTab />}
      {tab === 'tax' && <TaxTab />}
      {meta.data && tab === 'calendar' && <CalendarTab month={month} setMonth={setMonth} meta={meta.data} linkForm={linkForm} onLinkFormUsed={() => setLinkForm(null)} onMetaChange={meta.reload} />}
      {meta.data && tab === 'tpl' && <TplTab meta={meta.data} onOpenMonth={openMonth} />}
      {meta.data && tab === 'investors' && <InvestorsTab meta={meta.data} onOpenMonth={openMonth} />}
      {meta.data && tab === 'loans' && <LoansTab meta={meta.data} onOpenMonth={openMonth} />}
      {meta.data && tab === 'lists' && <ListsTab onChange={meta.reload} />}
    </div>
  );
}

// ═══ Сводка ════════════════════════════════════════════════════════════════
function SummaryTab({ onOpenMonth, meta, onMetaChange }: { onOpenMonth: (m: string) => void; meta: Meta; onMetaChange: () => void }) {
  const { data, err, reload } = useLoad<{ summary: FinSummary }>('/api/finance/summary');
  const [edit, setEdit] = useState(false);
  if (err) return <div className="fin-alert">Сводка не загрузилась: {err}</div>;
  if (!data) return <div className="card muted">Загружаю сводку…</div>;
  const s = data.summary, min = s.settings.minBalance;
  const gapEnd = s.firstGap ? s.series.find(c => c.date > s.firstGap! && c.end >= 0)?.date : null;
  return (
    <div className="fin-col">
      {s.firstGap ? (
        <div className="fin-alert big">
          <b>Кассовый разрыв с {ddmm(s.firstGap)}</b>{s.minNext30 && s.minNext30.end < 0 ? ` · самая низкая точка ${rub(s.minNext30.end)} ${ddmm(s.minNext30.date)}` : ''}
          {gapEnd ? ` · закрывается ${ddmm(gapEnd)}` : ' · в ближайшие 2,5 месяца не закрывается'}
        </div>
      ) : <div className="fin-ok big">Кассовых разрывов в ближайшие 2,5 месяца нет.</div>}

      <div className="fin-kpis">
        <BalanceCard meta={meta} onRefreshed={() => { void reload(); onMetaChange(); }} onEdit={() => setEdit(true)} />
        <div className="fin-kpi"><span className="l">Минимум за 30 дней</span><b className={sigClass(s.minNext30?.end ?? null, min)}>{rub(s.minNext30?.end)}</b><span className="n">{s.minNext30 ? `${ddmm(s.minNext30.date)}, ${wd(s.minNext30.date)}` : ''}</span></div>
        <div className="fin-kpi"><span className="l">Платежи по кредитам впереди</span><b>{rub(s.loansLeft)}</b><span className="n">за 30 дней: {rub(s.loansNext30)}</span></div>
        <div className="fin-kpi"><span className="l">Должны инвесторам</span><b>{rub(s.investors.owed)}</b><span className="n">тело {rub(s.investors.body)} · % {rub(s.investors.remInt)}</span></div>
      </div>

      <div className="card">
        <h2>Остаток на счетах по дням</h2>
        <div className="fin-chart">
          <ResponsiveContainer width="100%" height={300}>
            <AreaChart data={s.series.map(c => ({ d: ddmm(c.date), v: Math.round(c.end) }))} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
              <defs><linearGradient id="finFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#1f5fd1" stopOpacity={0.25} /><stop offset="100%" stopColor="#1f5fd1" stopOpacity={0.02} /></linearGradient></defs>
              <CartesianGrid stroke="#e9edf2" vertical={false} />
              <XAxis dataKey="d" tick={{ fontSize: 15 }} interval={6} tickLine={false} axisLine={false} />
              <YAxis tick={{ fontSize: 15 }} tickFormatter={(v: number) => `${(v / 1e6).toFixed(0)} млн`} width={70} tickLine={false} axisLine={false} />
              <Tooltip formatter={(v: number) => [rub(v), 'Остаток']} labelStyle={{ fontSize: 15 }} contentStyle={{ fontSize: 15, borderRadius: 8 }} />
              <ReferenceLine y={0} stroke="#c62828" strokeWidth={1.5} />
              <ReferenceLine y={min} stroke="#b45309" strokeDasharray="4 4" />
              <Area type="stepAfter" dataKey="v" stroke="#1f5fd1" strokeWidth={2} fill="url(#finFill)" />
            </AreaChart>
          </ResponsiveContainer>
        </div>
        <div className="muted fin-note">Красная линия — ноль, жёлтая — порог «мало денег» {rub(min)}. Закупки на будущие месяцы в календарь ещё не внесены: растущий остаток — это деньги, свободные под закупки.</div>
      </div>

      <div className="card">
        <h2>По месяцам</h2>
        <div className="fin-scroll">
          <table className="fin-table">
            <thead><tr><th>Месяц</th><th className="r">Приход</th><th className="r">Расход</th><th className="r">Сальдо</th><th className="r">Остаток на конец</th><th className="r">Минимум</th><th>Когда</th></tr></thead>
            <tbody>{s.months.map(m => (
              <tr key={m.month} className="click" onClick={() => onOpenMonth(m.month)}>
                <td><b>{monthTitle(m.month)}</b></td><td className="r in">{rub(m.in)}</td><td className="r">{rub(m.out)}</td>
                <td className={`r ${m.net < 0 ? 'bad' : ''}`}>{rub(m.net)}</td><td className={`r ${sigClass(m.end, min)}`}>{rub(m.end)}</td>
                <td className={`r ${sigClass(m.min, min)}`}><b>{rub(m.min)}</b></td><td>{m.min !== null && m.min < 0 ? <span className="fin-pill bad">разрыв {ddmm(m.minDate)}</span> : m.minDate ? ddmm(m.minDate) : ''}</td>
              </tr>))}</tbody>
          </table>
        </div>
      </div>
      {edit && <SettingsForm meta={meta} onClose={() => setEdit(false)} onSaved={() => { setEdit(false); void reload(); onMetaChange(); }} />}
    </div>
  );
}

/**
 * Остаток на счетах (21.11): главная цифра раздела. Берётся из финучёта (лист «ДДС») раз в час и агентом;
 * «Обновить» тянет его из таблицы сразу.
 */
function BalanceCard({ meta, onRefreshed, onEdit }: { meta: Meta; onRefreshed: () => void; onEdit?: () => void }) {
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const at = meta.balanceAt ? new Date(meta.balanceAt) : null;
  const atText = at ? at.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(',', ' в') : ddmm(meta.settings.balanceDate);
  const refresh = async () => {
    setBusy(true); setErr('');
    try { await apiPost('/api/finance/balance/refresh', {}); onRefreshed(); } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="fin-kpi main fin-balcard">
      <span className="l">Остаток на счетах</span>
      <b>{rub(meta.settings.balance)}</b>
      <span className="n">из финучёта · сверено {atText}</span>
      <div className="fin-balbtns">
        <button className="btn btn-sm" disabled={busy} onClick={() => void refresh()} title="Забрать остаток из таблицы финучёта прямо сейчас">
          <ArrowClockwiseIcon className={busy ? 'spin' : ''} /> {busy ? 'Обновляю…' : 'Обновить'}
        </button>
        {onEdit && <button className="fin-link" onClick={onEdit}>изменить вручную</button>}
      </div>
      {err && <span className="n bad">Не обновилось: {err}</span>}
    </div>
  );
}

function SettingsForm({ meta, onClose, onSaved }: { meta: Meta; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ balance: String(meta.settings.balance), balanceDate: meta.settings.balanceDate, minBalance: String(meta.settings.minBalance) });
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try { await apiPost('/api/finance/settings', { balance: Number(f.balance.replace(/\s/g, '')), balanceDate: f.balanceDate, minBalance: Number(f.minBalance.replace(/\s/g, '')) }); onSaved(); }
    catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <Modal title="Остаток на счетах" onClose={onClose}>
      <p className="muted">Обычно его каждое утро ставит агент из финучёта. Меняйте вручную, только если знаете точную сумму.</p>
      <div className="fin-grid2">
        <Field label="Остаток, ₽"><input className="input" inputMode="decimal" value={f.balance} onChange={e => setF({ ...f, balance: e.target.value })} /></Field>
        <Field label="На дату"><input className="input" type="date" value={f.balanceDate} onChange={e => setF({ ...f, balanceDate: e.target.value })} /></Field>
        <Field label="Порог «мало денег», ₽"><input className="input" inputMode="decimal" value={f.minBalance} onChange={e => setF({ ...f, minBalance: e.target.value })} /></Field>
      </div>
      {err && <div className="fin-alert">{err}</div>}
      <div className="fin-actions"><button className="btn" onClick={onClose}>Отмена</button><button className="btn btn-primary" disabled={busy} onClick={save}><CheckIcon /> Сохранить</button></div>
    </Modal>
  );
}

// ═══ Календарь ═════════════════════════════════════════════════════════════
type Filter = 'all' | 'in' | 'out' | 'open';
function CalendarTab({ month, setMonth, meta, linkForm, onLinkFormUsed, onMetaChange }: { month: string; setMonth: (m: string) => void; meta: Meta; linkForm?: Partial<FinOp> | null; onLinkFormUsed?: () => void; onMetaChange?: () => void }) {
  const { data, err, busy, reload, setData } = useLoad<{ view: MonthView }>(`/api/finance/month?m=${month}`);
  // 10.12: дни сворачиваются нажатием на строку с датой; запоминается в браузере
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsed);
  const setDays = (dates: string[], fold: boolean) => setCollapsed(s => { const n = new Set(s); for (const d of dates) { if (fold) n.add(d); else n.delete(d); } saveCollapsed(n); return n; });
  const toggleDay = (date: string) => setDays([date], !collapsed.has(date));
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());
  const toggleGroup = (k: string) => setOpenGroups(s => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  // 30.11: порядок строк внутри дня — перетащить мышкой за «⠿»; 10.12 — и в любой другой день месяца
  const dnd = useCalDrag((date, ids, moving) => {
    setData(cur => {
      if (!cur) return cur;
      const all = new Map(cur.view.days.flatMap(d => d.ops).map(o => [o.id, o] as const));
      return { ...cur, view: { ...cur.view, days: cur.view.days.map(d => d.date === date
        ? { ...d, ops: ids.map(id => all.get(id)).filter((o): o is FinOp => !!o).map(o => ({ ...o, date })) }
        : { ...d, ops: d.ops.filter(o => !moving.includes(o.id)) }) } };
    });
    setDays([date], false);
    apiPost('/api/finance/op/order', { date, ids })
      .then(() => { setToast(`Перенесено на ${ddmm(date)}`); void reload(); })
      .catch(e => { setToast('Не перенеслось: ' + errText(e)); void reload(); });
  });
  const [toTpl, setToTpl] = useState(false);
  // 30.11: «Выплаты и кредиты» — сразу забрать выплаты Ozon/WB из кабинетов и поставить недостающие платежи по кредитам и вкладам
  const [syncBusy, setSyncBusy] = useState(false);
  const syncNow = async () => {
    setSyncBusy(true);
    try {
      const r = await apiPost<{ loans: number; payouts: number; investors: number; restored: number; ozon: string; wb: string }>('/api/finance/sync', {});
      const d = r.data;
      setToast(`Кредиты: +${d.loans} · инвесторы: +${d.investors} · прогноз выплат: +${d.payouts}${d.restored ? ` · возвращено ${d.restored}` : ''} · Ozon: ${d.ozon} · WB: ${d.wb}`);
      void reload(); onMetaChange?.();
    } catch (e) { setToast('Не обновилось: ' + errText(e)); } finally { setSyncBusy(false); }
  };
  const [form, setForm] = useState<Partial<FinOp> | null>(null);
  useEffect(() => { if (linkForm) { setForm({ date: meta.today, ...linkForm }); onLinkFormUsed?.(); } }, [linkForm]);
  // выбранные строки (21.11): копировать / переместить в другой день
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [toDate, setToDate] = useState('');
  const [copyBusy, setCopyBusy] = useState(false);
  const [jumpTo, setJumpTo] = useState<string | null>(null);
  useEffect(() => { if (!jumpTo) setSel(new Set()); }, [month]);
  // 10.12: дата «куда копировать» не запоминается — после каждого копирования и снятия выбора поле снова пустое
  useEffect(() => { if (!sel.size) setToDate(''); }, [sel.size]);
  const toggle = (ids: number[], on: boolean) => setSel(s => { const n = new Set(s); for (const id of ids) { if (on) n.add(id); else n.delete(id); } return n; });
  useEffect(() => { // после копирования — открыть тот день
    if (!jumpTo || !data?.view || data.view.month !== jumpTo.slice(0, 7)) return;
    const t = setTimeout(() => { document.getElementById(`fin-d-${jumpTo}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }); setJumpTo(null); }, 200);
    return () => clearTimeout(t);
  }, [jumpTo, data]);
  const deleteSel = async (chosen: FinOp[]) => {
    if (!sel.size) return;
    const sum = chosen.reduce((s, o) => s + o.plan, 0);
    const back = chosen.filter(o => isGuardedKey(o.key) && o.date >= meta.today && o.status !== 'Исполнено').length;
    const days = [...new Set(chosen.map(o => ddmm(o.date)))];
    if (!window.confirm(`Удалить ${sel.size} ${sel.size === 1 ? 'строку' : 'строк(и)'}${days.length ? ` (${days.length > 8 ? `${days.length} дней` : days.join(', ')})` : ''} на ${rub(sum)}?`
      + (back ? `\n\n${back} из них — платежи Альт1 / Ко-Фи, инвесторам и выплаты WB/Ozon. Сайт вернёт их при ближайшей сверке (08:06, 12:06 или 18:06), чтобы они не потерялись. Убрать такой платёж насовсем — статус «Отменено».` : '')
      + (sel.size - back > 0 ? '\n\nОстальные строки вернуть будет нельзя.' : ''))) return;
    setCopyBusy(true);
    try {
      const r = await apiPost<{ deleted: number }>('/api/finance/op/delete', { ids: [...sel] });
      setToast(`Удалено строк: ${r.data.deleted}`); setSel(new Set()); void reload();
    } catch (e) { setToast('Не удалилось: ' + errText(e)); } finally { setCopyBusy(false); }
  };
  const copySel = async (mode: 'copy' | 'move', target: { to?: string; shift?: 'week' | 'month' }) => {
    if (!sel.size) return;
    if (!target.shift && !target.to) { setToast('Выберите дату'); return; }
    setCopyBusy(true);
    try {
      const r = await apiPost<{ dates: string[] }>('/api/finance/op/copy', { ids: [...sel], mode, ...target });
      const dates = r.data.dates; const first = dates[0];
      setToast(`${mode === 'copy' ? 'Скопировано' : 'Перенесено'}: ${sel.size} — ${dates.map(ddmm).join(', ')}${mode === 'copy' ? '. Поправьте суммы в копиях' : ''}`);
      setSel(new Set()); setToDate(''); setDays(dates, false);
      if (first) { setJumpTo(first); if (first.slice(0, 7) !== month) setMonth(first.slice(0, 7)); else void reload(); } else void reload();
    } catch (e) { setToast('Не получилось: ' + errText(e)); } finally { setCopyBusy(false); }
  };
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [showEmpty, setShowEmpty] = useState(false);
  const [menu, setMenu] = useState<number | null>(null);
  // 23.11: список статусов — поверх всей страницы (fixed), а не внутри строки: в низких строках и у прошедших дней его обрезало.
  // Не влезает вниз — открывается вверх. При прокрутке и изменении окна закрывается.
  const [menuAt, setMenuAt] = useState<{ left: number; top?: number; bottom?: number } | null>(null);
  const openMenu = (id: number, el: HTMLElement) => {
    if (menu === id) { setMenu(null); return; }
    const r = el.getBoundingClientRect(), need = OP_STATUSES.length * 46 + 16;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - 220));
    setMenuAt(window.innerHeight - r.bottom >= need || r.top < need ? { left, top: r.bottom + 4 } : { left, bottom: window.innerHeight - r.top + 4 });
    setMenu(id);
  };
  useEffect(() => {
    if (menu === null) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('resize', close); window.addEventListener('scroll', close, true); window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('resize', close); window.removeEventListener('scroll', close, true); window.removeEventListener('keydown', onKey); };
  }, [menu]);
  const [toast, setToast] = useState('');
  const v = data?.view; const min = v?.settings.minBalance ?? 0;

  useEffect(() => { // открыть сегодняшний день
    if (!v || v.month !== v.today.slice(0, 7)) return;
    const t = setTimeout(() => document.getElementById(`fin-d-${v.today}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 150);
    return () => clearTimeout(t);
  }, [v?.month]);

  const match = (o: FinOp) => {
    if (filter === 'in' && o.type !== 'in') return false;
    if (filter === 'out' && o.type !== 'out') return false;
    if (filter === 'open' && (o.status === 'Исполнено' || o.status === 'Отменено' || o.status === 'Перенесено')) return false;
    const s = q.trim().toLowerCase(); return !s || `${o.cat} ${o.descr} ${o.comment} ${o.account}`.toLowerCase().includes(s);
  };
  const setStatus = async (o: FinOp, status: OpStatus) => {
    setMenu(null);
    let fact = o.fact;
    if (status === 'Исполнено' && fact === null) fact = o.plan;
    try { await apiPost('/api/finance/op', { op: { ...o, status, fact } }); setToast(`${o.cat || o.descr}: ${status.toLowerCase()}`); void reload(); }
    catch (e) { setToast('Не сохранилось: ' + errText(e)); }
  };
  // 10.12: общая строка процентов инвестора — статус и удаление сразу для всех её вкладов
  const setStatusMany = async (list: FinOp[], status: OpStatus) => {
    setMenu(null);
    try {
      for (const o of list) await apiPost('/api/finance/op', { op: { ...o, status, fact: status === 'Исполнено' && o.fact === null ? o.plan : o.fact } });
      setToast(`${invWho(list[0])}: проценты по ${list.length} вкладам — ${status.toLowerCase()}`);
    } catch (e) { setToast('Не всё сохранилось: ' + errText(e)); }
    void reload();
  };
  const removeMany = async (list: FinOp[]) => {
    if (!window.confirm(`Удалить проценты ${invWho(list[0])} по ${list.length} вкладам на ${rub(list.reduce((s, o) => s + o.plan, 0))}?`)) return;
    try { await apiPost('/api/finance/op/delete', { ids: list.map(o => o.id) }); setToast('Строки удалены'); void reload(); } catch (e) { setToast('Не удалилось: ' + errText(e)); }
  };
  // 04.12 / 07.12: строка возврата вклада → «Продлить»: окно с выбором срока (по умолчанию 12 мес.) и «прибавить проценты»
  const [dealDlg, setDealDlg] = useState<DealDialog | null>(null);
  const prolongYear = async (o: FinOp) => {
    const id = (o.key ?? '').split('#')[0];
    try {
      const r = await apiGet<{ deals: DealCalc[] }>('/api/finance/investors');
      const d = r.data.deals.find(x => x.id === id); if (!d) { setToast('Вклад не найден — обновите страницу'); return; }
      setDealDlg({ kind: 'quick', d });
    } catch (e) { setToast('Вклад не прочитался: ' + errText(e)); }
  };
  const remove = async (o: FinOp) => {
    if (!window.confirm(`Удалить строку «${o.cat || o.descr}» на ${rub(o.plan)}?`)) return;
    try { await apiPost('/api/finance/op/delete', { id: o.id }); setToast('Строка удалена'); void reload(); } catch (e) { setToast('Не удалилась: ' + errText(e)); }
  };
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(''), 3500); return () => clearTimeout(t); }, [toast]);

  // ── строка операции. 10.12: сумма, статус и кнопки — в столбцах постоянной ширины, поэтому суммы всех строк стоят ровно друг под другом
  const opRow = (o: FinOp, date: string, list: number[], sub = false) => {
    const key = `op:${o.id}`;
    const rest = [o.cat ? o.descr : '', o.account, o.items?.length ? '📦 ' + itemsLabel(o.items) : '', o.comment].filter(Boolean);
    const a = opShown(o);
    return (
      <div key={o.id} className={`fin-op ${o.type} st-${STATUS_CLASS[o.status]} ${sel.has(o.id) ? 'sel' : ''} ${sub ? 'fin-sub' : ''} ${dnd.cls(key, [o.id])}`} {...dnd.row(key, date, [o.id], list)}>
        <span className="fin-mark">
          <span className="fin-grip" title="Потяните мышкой: вверх-вниз — порядок в дне, на другой день — перенос на ту дату" {...dnd.grip([o.id], date)}><DotsSixVerticalIcon /></span>
          <input type="checkbox" checked={sel.has(o.id)} onChange={e => toggle([o.id], e.target.checked)} aria-label={`Выбрать «${o.cat || o.descr}»`} />
          <span className={`fin-dot ${o.type}`} aria-hidden />
        </span>
        {/* 21.11: всё в одну строку — операция жирным, дальше описание · счёт · товары · комментарий; целиком — в подсказке и в окне */}
        <div className="fin-what" onClick={() => setForm(o)} role="button" tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') setForm(o); }}
          title={[o.cat || o.descr, ...rest].join('\n')}>
          <b>{o.cat || o.descr}</b>{rest.length ? <span className="fin-rest"> · {rest.join(' · ')}</span> : null}
        </div>
        <div className={`fin-sum ${o.type}`}>
          {`${a ? (o.type === 'in' ? '+' : '−') : ''}${rub(a)}`}
          {o.status === 'Исполнено' && o.fact !== null && o.fact !== o.plan && <span className="muted">план {rub(o.plan)}</span>}
        </div>
        <div className="fin-st">
          <button className={`fin-pill ${STATUS_CLASS[o.status]}`} onClick={e => openMenu(o.id, e.currentTarget)}>{o.status} <CaretDownIcon size={14} /></button>
          {menu === o.id && menuAt && createPortal(<>
            <div className="fin-menu-back" onClick={() => setMenu(null)} />
            <div className="fin-menu fin-menu-float" style={menuAt} role="menu">
              {OP_STATUSES.map(s => <button key={s} className={s === o.status ? 'on' : ''} onClick={() => void setStatus(o, s)}>{s}</button>)}
            </div>
          </>, document.body)}
        </div>
        <div className="fin-tools">
          {o.key && /^INV-[^#]+#(body|%end)$/.test(o.key) && o.status !== 'Исполнено' && o.status !== 'Отменено' &&
            <button className="btn btn-sm fin-prolong" title="Не возвращаем в этом месяце — продлить вклад: срок, ставка, проценты каждый месяц или в конце" onClick={() => void prolongYear(o)}>Продлить</button>}
          <button className="btn btn-sm" aria-label="Изменить" onClick={() => setForm(o)}><PencilSimpleIcon /></button>
          <button className="btn btn-sm" aria-label="Удалить" onClick={() => void remove(o)}><TrashIcon /></button>
        </div>
      </div>
    );
  };
  // ── 10.12: проценты одного инвестора в этот день по нескольким вкладам — одной строкой; стрелка показывает вклады по отдельности
  const groupRow = (r: CalRow, date: string, list: number[]) => {
    const gk = `${date}|${r.who}`; const open = openGroups.has(gk); const ids = r.ops.map(o => o.id);
    const total = r.ops.reduce((s, o) => s + opShown(o), 0);
    const st = r.ops.every(o => o.status === r.ops[0].status) ? r.ops[0].status : null;
    const mid = -r.ops[0].id;
    const parts = r.ops.map(o => `${rub(opShown(o))} (${dealOf(o)})`).join(' + ');
    return (
      <Fragment key={gk}>
        <div className={`fin-op out fin-grp st-${st ? STATUS_CLASS[st] : 'plan'} ${ids.every(id => sel.has(id)) ? 'sel' : ''} ${dnd.cls(gk, ids)}`} {...dnd.row(gk, date, ids, list)}>
          <span className="fin-mark">
            <span className="fin-grip" title="Потяните мышкой: вверх-вниз — порядок в дне, на другой день — перенос на ту дату" {...dnd.grip(ids, date)}><DotsSixVerticalIcon /></span>
            <input type="checkbox" checked={ids.every(id => sel.has(id))} onChange={e => toggle(ids, e.target.checked)} aria-label={`Выбрать проценты ${r.who}`} />
            <span className="fin-dot out" aria-hidden />
          </span>
          <div className="fin-what" onClick={() => toggleGroup(gk)} role="button" tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') toggleGroup(gk); }}
            title={`Проценты ${r.who} по ${r.ops.length} вкладам одним переводом:\n${r.ops.map(o => `${dealOf(o)} — ${rub(opShown(o))}`).join('\n')}`}>
            <b>Проценты · {r.who}</b><span className="fin-rest"> · {r.ops.length} вклада одним переводом: {parts}</span>
          </div>
          <div className="fin-sum out">−{rub(total)}</div>
          <div className="fin-st">
            <button className={`fin-pill ${st ? STATUS_CLASS[st] : 'plan'}`} onClick={e => openMenu(mid, e.currentTarget)}>{st ?? 'Разные'} <CaretDownIcon size={14} /></button>
            {menu === mid && menuAt && createPortal(<>
              <div className="fin-menu-back" onClick={() => setMenu(null)} />
              <div className="fin-menu fin-menu-float" style={menuAt} role="menu">
                {OP_STATUSES.map(s => <button key={s} className={s === st ? 'on' : ''} onClick={() => void setStatusMany(r.ops, s)}>{s}</button>)}
              </div>
            </>, document.body)}
          </div>
          <div className="fin-tools">
            <button className="btn btn-sm" aria-expanded={open} aria-label={open ? 'Скрыть вклады' : 'Показать вклады по отдельности'} title={open ? 'Скрыть вклады' : 'Показать вклады по отдельности'} onClick={() => toggleGroup(gk)}>
              {open ? <CaretUpIcon /> : <CaretDownIcon />}</button>
            <button className="btn btn-sm" aria-label="Удалить" onClick={() => void removeMany(r.ops)}><TrashIcon /></button>
          </div>
        </div>
        {open && r.ops.map(o => opRow(o, date, list, true))}
      </Fragment>
    );
  };


  return (
    <div className="fin-col">
      {/* 21.11: на ПК месяц, кнопка «Операция» и цифры месяца закреплены сверху при прокрутке (на телефоне — нет) */}
      <div className="fin-caltop">
      <div className="fin-bar">
        <div className="fin-month">
          <button className="btn" aria-label="Предыдущий месяц" onClick={() => setMonth(shiftMonth(month, -1))}><CaretLeftIcon /></button>
          <h2>{monthTitle(month)}</h2>
          <button className="btn" aria-label="Следующий месяц" onClick={() => setMonth(shiftMonth(month, 1))}><CaretRightIcon /></button>
          {v && month !== v.today.slice(0, 7) && <button className="btn btn-sm" onClick={() => setMonth(v.today.slice(0, 7))}>Сегодня</button>}
        </div>
        <span className="fin-spacer" />
        <button className="btn" onClick={() => void reload()} disabled={busy} title="Обновить"><ArrowClockwiseIcon /></button>
        <button className="btn fin-sync" onClick={() => void syncNow()} disabled={syncBusy}
          title="Забрать выплаты Ozon и WB из кабинетов сейчас и поставить недостающие будущие платежи Альт1, Ко-Фи, инвесторам и прогноз выплат до конца следующего года (сайт делает это и сам в 08:06, 12:06, 18:06)">
          <ArrowClockwiseIcon className={syncBusy ? 'spin' : ''} /> {syncBusy ? 'Обновляю…' : 'Выплаты и кредиты'}
        </button>
        <button className="btn btn-primary" onClick={() => setForm({ date: v && month === v.today.slice(0, 7) ? v.today : `${month}-01`, type: 'out', status: 'План' })}><PlusIcon /> Операция</button>
      </div>
      {err && <div className="fin-alert">Месяц не загрузился: {err}</div>}
      {v && (
        <div className="fin-kpis">
          <BalanceCard meta={meta} onRefreshed={() => { void reload(); onMetaChange?.(); }} />
          <div className="fin-kpi"><span className="l">Приход за месяц</span><b className="in">{rub(v.totals.in)}</b></div>
          <div className="fin-kpi"><span className="l">Расход за месяц</span><b>{rub(v.totals.out)}</b></div>
          <div className="fin-kpi"><span className="l">Сальдо</span><b className={v.totals.net < 0 ? 'bad' : 'good'}>{rub(v.totals.net)}</b></div>
          <div className="fin-kpi"><span className="l">Остаток на конец месяца</span><b className={sigClass(v.totals.end, min)}>{rub(v.totals.end)}</b></div>
          <div className="fin-kpi"><span className="l">Самый низкий остаток</span><b className={sigClass(v.totals.min, min)}>{rub(v.totals.min)}</b><span className="n">{v.totals.minDate ? `${ddmm(v.totals.minDate)}, ${wd(v.totals.minDate)}` : 'месяц уже прошёл'}</span></div>
        </div>
      )}
      </div>
      <div className="fin-bar">
        <div className="fin-seg">
          {([['all', 'Все'], ['in', 'Приходы'], ['out', 'Расходы'], ['open', 'Не исполнено']] as Array<[Filter, string]>).map(([k, l]) => (
            <button key={k} className={filter === k ? 'on' : ''} onClick={() => setFilter(k)}>{l}</button>))}
        </div>
        <input className="input fin-search" placeholder="Поиск: статья, контрагент, комментарий" value={q} onChange={e => setQ(e.target.value)} />
        <label className="fin-check"><input type="checkbox" checked={showEmpty} onChange={e => setShowEmpty(e.target.checked)} /> Пустые дни</label>
        {v && (() => {
          // 10.12: свернуть / развернуть все дни месяца; «Свернуть исполненные» — дни, где всё уже исполнено
          const dates = v.days.filter(d => d.ops.some(match)).map(d => d.date);
          const anyOpen = dates.some(x => !collapsed.has(x));
          const doneDates = v.days.filter(d => { const o = d.ops.filter(match); return o.length > 0 && o.every(x => x.status === 'Исполнено' || x.status === 'Отменено' || x.status === 'Перенесено'); }).map(d => d.date);
          return dates.length > 0 && <>
            {doneDates.some(x => !collapsed.has(x)) && <button className="btn" onClick={() => setDays(doneDates, true)} title="Свернуть дни, где все операции исполнены">Свернуть исполненные</button>}
            <button className="btn" onClick={() => setDays(dates, anyOpen)} title="Свёрнутые дни остаются свёрнутыми и после перезахода">{anyOpen ? 'Свернуть все дни' : 'Развернуть все дни'}</button>
          </>;
        })()}
        {v && (() => {
          // 30.11: выбрать все строки месяца (с учётом фильтра и поиска) — чтобы удалить или перенести одним махом
          const visible = v.days.flatMap(d => d.ops.filter(match)).map(o => o.id);
          const all = visible.length > 0 && visible.every(id => sel.has(id));
          return visible.length > 0 && (
            <button className="btn" onClick={() => toggle(visible, !all)} title="Выбрать все строки, которые сейчас видны на листе">
              {all ? <><XIcon /> Снять выбор</> : <><CheckIcon /> Выбрать все ({visible.length})</>}
            </button>);
        })()}
      </div>

      {v && <div className="fin-days">
        {v.days.map(d => {
          const ops = d.ops.filter(match);
          const filtered = filter !== 'all' || q.trim();
          if (!ops.length && (!showEmpty || filtered) && d.date !== v.today) return null;
          const past = d.date < v.settings.balanceDate;
          const folded = ops.length > 0 && collapsed.has(d.date);
          const list = d.ops.map(x => x.id);
          const closedN = ops.filter(o => o.status === 'Исполнено' || o.status === 'Отменено' || o.status === 'Перенесено').length;
          return (
            <section key={d.date} id={`fin-d-${d.date}`} className={`fin-day ${d.date === v.today ? 'today' : ''} ${isWeekend(d.date) ? 'we' : ''} ${past ? 'past' : ''} ${folded ? 'folded' : ''} ${dnd.dayCls(d.date)}`}>
              {/* 10.12: нажатие на строку с датой сворачивает / разворачивает день (запоминается); сюда же можно бросить строку из другого дня */}
              <header {...dnd.day(d.date, list)} className={ops.length ? 'fin-fold-h' : ''} title={ops.length ? (folded ? 'Развернуть день' : 'Свернуть день') : undefined}
                onClick={e => { if (ops.length && !(e.target as HTMLElement).closest('button, input, label, a')) toggleDay(d.date); }}>
                <div className="fin-dhead">
                <div className="fin-date">
                  {ops.length > 0 && <button type="button" className="fin-fold" aria-expanded={!folded} aria-label={folded ? `Развернуть ${ddmm(d.date)}` : `Свернуть ${ddmm(d.date)}`} onClick={() => toggleDay(d.date)}>
                    {folded ? <CaretRightIcon size={18} weight="bold" /> : <CaretDownIcon size={18} weight="bold" />}</button>}
                  {ops.length > 0 && (() => { const all = ops.every(o => sel.has(o.id)); return (
                    <label className="fin-day-all" title="Выбрать все операции дня — чтобы скопировать или перенести">
                      <input type="checkbox" checked={all} onChange={e => toggle(ops.map(o => o.id), e.target.checked)} aria-label={`Выбрать все операции ${ddmm(d.date)}`} />
                    </label>); })()}
                  <b>{Number(d.date.slice(8, 10))}</b><span>{MONTHS_GEN[Number(d.date.slice(5, 7)) - 1]}, {wd(d.date)}{d.date === v.today ? ' · сегодня' : ''}</span>
                </div>
                {/* 10.12: у свёрнутого дня — сколько операций; свой столбец, чтобы не налезать на суммы */}
                <div className={`fin-fold-n ${folded && closedN === ops.length ? 'done' : ''}`} title={folded ? `${ops.length} операций, исполнено ${closedN}` : undefined}>
                  {folded && <>{ops.length} {ops.length % 10 === 1 && ops.length % 100 !== 11 ? 'операция' : [2, 3, 4].includes(ops.length % 10) && ![12, 13, 14].includes(ops.length % 100) ? 'операции' : 'операций'}{closedN === ops.length ? ' · ✓ все' : closedN ? ` · ✓ ${closedN}` : ''}</>}
                </div>
                </div>
                <div className="fin-daysum">
                  <span className="in">{d.in > 0 ? `+${rub(d.in)}` : ''}</span>
                  <span>{d.out > 0 ? `−${rub(d.out)}` : ''}</span>
                </div>
                <div className={`fin-end ${d.signal ?? ''}`} title="Остаток на счетах на вечер этого дня">
                  {d.end !== null ? <>на вечер <b>{rub(d.end)}</b></> : <span className="muted">прошло</span>}
                </div>
                <button className="btn btn-sm fin-add" aria-label="Добавить операцию в этот день" onClick={() => setForm({ date: d.date, type: 'out', status: 'План' })}><PlusIcon /></button>
              </header>
              {!folded && calRows(ops).map(r => (r.ops.length === 1 ? opRow(r.ops[0], d.date, list) : groupRow(r, d.date, list)))}
              {!ops.length && <div className="fin-empty muted">Нет операций</div>}
            </section>
          );
        })}
      </div>}
      {sel.size > 0 && (() => {
        const chosen = (v?.days ?? []).flatMap(d => d.ops).filter(o => sel.has(o.id));
        const sum = chosen.reduce((s, o) => s + (o.type === 'out' ? -o.plan : o.plan), 0);
        const one = chosen.length && chosen.every(o => o.date === chosen[0].date) ? chosen[0].date : null;
        return (
          <div className="fin-selbar" role="region" aria-label="Выбранные операции">
            <span>Выбрано <b>{sel.size}</b>{chosen.length ? <> · {sum < 0 ? '−' : '+'}{rub(Math.abs(sum))}</> : null}</span>
            <button className="btn fin-del" disabled={copyBusy} onClick={() => void deleteSel(chosen)} title="Удалить выбранные строки"><TrashIcon /> Удалить</button>
            <span className="fin-spacer" />
            <span className="muted">Копия:</span>
            <div className="fin-seg">
              <button disabled={copyBusy} onClick={() => void copySel('copy', { shift: 'week' })} title={one ? `на ${ddmm(dayStr(dayNum(one) + 7))}` : 'каждую строку на неделю вперёд'}>+1 неделя</button>
              <button disabled={copyBusy} onClick={() => void copySel('copy', { shift: 'month' })} title={one ? `на ${ddmm(addMonths(one, 1))}` : 'каждую строку на месяц вперёд, то же число'}>+1 месяц</button>
            </div>
            <input className="input" type="date" value={toDate} onChange={e => setToDate(e.target.value)} aria-label="Дата, куда копировать или переносить" />
            <button className="btn btn-primary" disabled={copyBusy || !toDate} onClick={() => void copySel('copy', { to: toDate })}>Копировать</button>
            <button className="btn" disabled={copyBusy || !toDate} onClick={() => void copySel('move', { to: toDate })} title="Перенести выбранные строки на эту дату (статус не меняется)">Переместить</button>
            <button className="btn" disabled={copyBusy} onClick={() => setToTpl(true)} title="Сохранить выбранные строки блоком в «Справочник дней»">В справочник</button>
            <button className="btn" onClick={() => setSel(new Set())} aria-label="Снять выбор"><XIcon /></button>
          </div>
        );
      })()}
      {toTpl && <ToTplForm ids={[...sel]} onClose={() => setToTpl(false)} onSaved={(m) => { setToTpl(false); setToast(m); setSel(new Set()); }} />}
      {form && <OpForm op={form} meta={meta} onClose={() => setForm(null)} onSaved={(m) => { setForm(null); setToast(m); void reload(); }} />}
      {toast && <div className="fin-toast">{toast}</div>}
      {dealDlg && <DealForm dlg={dealDlg} meta={meta} today={meta.today} onClose={() => setDealDlg(null)} onSaved={() => { setDealDlg(null); setToast("Вклад продлён — новый график в календаре"); void reload(); }} />}
    </div>
  );
}

function OpForm({ op, meta, onClose, onSaved, tplBlock }: { op: Partial<FinOp>; meta: Meta; onClose: () => void; onSaved: (msg: string) => void; tplBlock?: number }) {
  const [f, setF] = useState({
    date: op.date ?? meta.today, type: (op.type ?? 'out') as OpType, cat: op.cat ?? '', descr: op.descr ?? '', plan: op.plan !== undefined ? String(op.plan) : '',
    fact: op.fact !== null && op.fact !== undefined ? String(op.fact) : '', status: (op.status ?? 'План') as OpStatus, account: op.account ?? '', resp: op.resp ?? '', comment: op.comment ?? '',
  });
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  // товары закупки (21.11): артикул + штук; сумма от них не считается
  const [items, setItems] = useState<Array<{ article: string; name: string; qty: string }>>(() => (op.items ?? []).map(i => ({ article: i.article, name: i.name, qty: String(i.qty) })));
  const showItems = !tplBlock && (isPurchaseOp(f) || items.some(i => i.article.trim()));
  useEffect(() => { if (showItems && !items.length) setItems([{ article: '', name: '', qty: '' }]); }, [showItems]);
  const cat = useLoad<{ items: Array<{ article: string; name: string }>; error?: string }>(showItems ? '/api/finance/catalog' : null);
  const known = useMemo(() => new Map((cat.data?.items ?? []).map(i => [i.article.toUpperCase(), i])), [cat.data]);
  const setItem = (i: number, p: Partial<{ article: string; name: string; qty: string }>) => setItems(l => l.map((x, k) => (k === i ? { ...x, ...p } : x)));
  const cats = meta.categories.filter(c => c.type === f.type);
  const num = (s: string) => Number(s.replace(/\s/g, '').replace(',', '.'));
  const save = async () => {
    if (!f.plan.trim() || !Number.isFinite(num(f.plan))) { setErr('Укажите сумму'); return; }
    const filled = items.filter(i => i.article.trim());
    const bad = filled.find(i => !(Math.round(num(i.qty)) > 0));
    if (bad) { setErr(`Укажите, сколько штук «${bad.article}»`); return; }
    const outItems: OpItem[] = filled.map(i => ({ article: i.article.trim(), name: i.name.trim() || known.get(i.article.trim().toUpperCase())?.name || '', qty: Math.round(num(i.qty)) }));
    setBusy(true);
    if (tplBlock) {   // строка справочника дней: без даты, статуса и факта
      try {
        await apiPost('/api/finance/tpl/op', { id: op.id, blockId: tplBlock, type: f.type, cat: f.cat, descr: f.descr, plan: num(f.plan), account: f.account, resp: f.resp, comment: f.comment });
        onSaved(op.id ? 'Строка справочника сохранена' : 'Добавлено в блок');
      } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
      return;
    }
    try {
      await apiPost('/api/finance/op', { op: { ...op, ...f, plan: num(f.plan), fact: f.fact.trim() ? num(f.fact) : null, items: outItems } });
      onSaved(op.id ? 'Строка сохранена' : `Добавлено на ${ddmm(f.date)}`);
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <Modal title={tplBlock ? (op.id ? 'Строка справочника' : 'Новая строка справочника') : op.id ? 'Изменить операцию' : 'Новая операция'} onClose={onClose}>
      <div className="fin-seg wide">
        <button className={f.type === 'in' ? 'on in' : ''} onClick={() => setF({ ...f, type: 'in' })}>Приход</button>
        <button className={f.type === 'out' ? 'on out' : ''} onClick={() => setF({ ...f, type: 'out' })}>Расход</button>
      </div>
      <div className="fin-grid2">
        {!tplBlock && <Field label="Дата"><input className="input" type="date" value={f.date} onChange={e => setF({ ...f, date: e.target.value })} /></Field>}
        <Field label="Статья">
          <input className="input" list="fin-cats" value={f.cat} placeholder="выберите или впишите" onChange={e => setF({ ...f, cat: e.target.value })} />
          <datalist id="fin-cats">{cats.map(c => <option key={c.name} value={c.name} />)}</datalist>
        </Field>
        <Field label="Контрагент / описание" wide>
          <input className="input" list="fin-parties" value={f.descr} placeholder="выберите или впишите" onChange={e => setF({ ...f, descr: e.target.value })} />
          <datalist id="fin-parties">{meta.parties.map(p => <option key={p} value={p} />)}</datalist>
        </Field>
        <Field label="Сумма, ₽"><input className="input" inputMode="decimal" value={f.plan} onChange={e => setF({ ...f, plan: e.target.value })} autoFocus={!op.id} /></Field>
        {!tplBlock && <Field label="Статус">
          <select className="input" value={f.status} onChange={e => setF({ ...f, status: e.target.value as OpStatus, fact: e.target.value === 'Исполнено' && !f.fact ? f.plan : f.fact })}>
            {OP_STATUSES.map(s => <option key={s}>{s}</option>)}
          </select>
        </Field>}
        {!tplBlock && f.status === 'Исполнено' && <Field label="Сумма по факту, ₽"><input className="input" inputMode="decimal" value={f.fact} onChange={e => setF({ ...f, fact: e.target.value })} /></Field>}
        <Field label="Счёт">
          <input className="input" list="fin-acc" value={f.account} onChange={e => setF({ ...f, account: e.target.value })} />
          <datalist id="fin-acc">{meta.accounts.map(a => <option key={a} value={a} />)}</datalist>
        </Field>
        <Field label="Ответственный">
          <select className="input" value={f.resp} onChange={e => setF({ ...f, resp: e.target.value })}>
            <option value="">— не выбран —</option>
            {[...RESP_PEOPLE, ...(f.resp && !RESP_PEOPLE.includes(f.resp) ? [f.resp] : [])].map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </Field>
        {showItems && (
          <div className="fin-items-box">
            <span>Товары — чтобы «Закупки» видели эту оплату и не советовали те же штуки ещё раз. Сумма от штук не считается.</span>
            {items.map((it, i) => {
              const k = known.get(it.article.trim().toUpperCase());
              return (
                <div key={i} className="fin-item-row">
                  <input className="input" list="fin-catalog" placeholder="артикул — начните вводить" value={it.article} aria-label="Артикул"
                    onChange={e => setItem(i, { article: e.target.value, name: '' })} />
                  <input className="input" inputMode="numeric" placeholder="штук" value={it.qty} aria-label="Штук" onChange={e => setItem(i, { qty: e.target.value })} />
                  <button className="btn btn-sm" aria-label="Убрать товар" onClick={() => setItems(l => l.filter((_, x) => x !== i))}><XIcon /></button>
                  {it.article.trim() && (it.name || k?.name ? <small>{it.name || k?.name}</small> : !k && cat.data ? <small>нет в каталоге «Склада» — проверьте артикул (сохранить можно)</small> : null)}
                </div>
              );
            })}
            <datalist id="fin-catalog">{(cat.data?.items ?? []).map(c => <option key={c.article} value={c.article}>{c.name}</option>)}</datalist>
            <div><button className="btn btn-sm" onClick={() => setItems(l => [...l, { article: '', name: '', qty: '' }])}><PlusIcon /> товар</button></div>
            {cat.err && <small className="muted">Каталог «Склада» не загрузился: {cat.err}. Артикул можно вписать вручную.</small>}
            {cat.data?.error && <small className="muted">Каталог «Склада» прочитан не полностью: {cat.data.error}</small>}
          </div>
        )}
        <Field label="Комментарий" wide><textarea className="input" rows={2} value={f.comment} onChange={e => setF({ ...f, comment: e.target.value })} /></Field>
      </div>
      {op.key && <p className="muted fin-note">Эту строку поставил агент ({op.source}). Сумму и дату можно поправить — агент её не перезапишет.</p>}
      {err && <div className="fin-alert">{err}</div>}
      <div className="fin-actions"><button className="btn" onClick={onClose}>Отмена</button><button className="btn btn-primary" disabled={busy} onClick={save}><CheckIcon /> Сохранить</button></div>
    </Modal>
  );
}

// ═══ Инвесторы ═════════════════════════════════════════════════════════════
type DealDialog = { kind: 'new' } | { kind: 'edit'; d: DealCalc } | { kind: 'pay'; d: DealCalc } | { kind: 'return'; d: DealCalc } | { kind: 'prolong'; d: DealCalc } | { kind: 'quick'; d: DealCalc } | { kind: 'payout'; d: DealCalc };
type InvSort = 'owed' | 'date' | 'new' | 'abc';
const INV_SORTS: Array<[InvSort, string]> = [['owed', 'По сумме'], ['date', 'По дате возврата'], ['new', 'Новые сверху'], ['abc', 'А–Я']];
function InvestorsTab({ meta, onOpenMonth }: { meta: Meta; onOpenMonth: (m: string) => void }) {
  const { data, err, reload } = useLoad<{ deals: DealCalc[]; today: string }>('/api/finance/investors');
  const opsLoad = useLoad<{ ops: FinOp[]; today: string }>('/api/finance/ops');
  const [sort, setSortRaw] = useState<InvSort>(() => { try { return (localStorage.getItem('fin.invSort') as InvSort) || 'owed'; } catch { return 'owed'; } });
  const setSort = (v: InvSort) => { setSortRaw(v); try { localStorage.setItem('fin.invSort', v); } catch { /* не запомнится */ } };
  const [closed, setClosed] = useState(false);
  const [dlg, setDlg] = useState<DealDialog | null>(null);
  const [hist, setHist] = useState<DealCalc | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const groups = useMemo(() => {
    const m = new Map<string, DealCalc[]>();
    for (const d of data?.deals ?? []) if (closed || d.status === 'Действует') { if (!m.has(d.person)) m.set(d.person, []); m.get(d.person)!.push(d); }
    const cmpStr = (a: string | null, b: string | null) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1);
    const dealOrder = (a: DealCalc, b: DealCalc) => sort === 'date' ? cmpStr(a.end, b.end) : sort === 'new' ? cmpStr(b.start, a.start) : sort === 'owed' ? b.owed - a.owed : cmpStr(a.start, b.start);
    const gs = [...m.entries()].map(([p, list]) => ({ p, list: [...list].sort(dealOrder), owed: list.reduce((s, d) => s + d.owed, 0),
      next: list.filter(d => d.status === 'Действует').map(d => d.end).sort()[0] ?? null, last: list.map(d => d.start).sort().reverse()[0] ?? null }));
    return gs.sort((a, b) => sort === 'owed' ? b.owed - a.owed : sort === 'date' ? cmpStr(a.next, b.next) : sort === 'new' ? cmpStr(b.last, a.last) : a.p.localeCompare(b.p, 'ru'));
  }, [data, closed, sort]);
  const [invToast, setInvToast] = useState('');
  useEffect(() => { if (!invToast) return; const t = setTimeout(() => setInvToast(''), 5000); return () => clearTimeout(t); }, [invToast]);
  // 07.12: «Отменить продление» — пока по новому вкладу ничего не выплачено
  const unprolong = async (d: DealCalc) => {
    if (!window.confirm(`Отменить продление? Вклад ${d.id} на ${rub(d.amount)} удалится, прежний ${d.fromId} снова станет «Действует» со своими выплатами в календаре.`)) return;
    try {
      const n = await apiPost<{ deal: DealCalc }>('/api/finance/investors/unprolong', { id: d.id });
      setInvToast(`Продление отменено: ${n.data.deal.id} снова действует до ${ddmmyy(n.data.deal.end)}`); void reload(); void opsLoad.reload();
    } catch (e) { setInvToast('Не отменилось: ' + errText(e)); }
  };
  if (err) return <div className="fin-alert">Инвесторы не загрузились: {err}</div>;
  if (!data) return <div className="card muted">Загружаю инвесторов…</div>;
  const act = data.deals.filter(d => d.status === 'Действует');
  const tot = { body: act.reduce((s, d) => s + d.remBody, 0), int: act.reduce((s, d) => s + d.remInt, 0), monthly: act.reduce((s, d) => s + d.monthly, 0) };
  const soon = act.filter(d => d.end <= new Date(Date.parse(data.today) + 60 * 86_400_000).toISOString().slice(0, 10));
  return (
    <div className="fin-col">
      <div className="fin-kpis">
        <div className="fin-kpi main"><span className="l">Всего должны инвесторам</span><b>{rub(tot.body + tot.int)}</b><span className="n">{act.length} действующих вкладов</span></div>
        <div className="fin-kpi"><span className="l">Тело в работе</span><b>{rub(tot.body)}</b></div>
        <div className="fin-kpi"><span className="l">Проценты к выплате</span><b>{rub(tot.int)}</b><span className="n">ежемесячно {rub(tot.monthly)}</span></div>
        <div className="fin-kpi"><span className="l">Возвраты за 60 дней</span><b className={soon.length ? 'warn' : ''}>{rub(soon.reduce((s, d) => s + d.owed, 0))}</b><span className="n">{soon.length} вкладов</span></div>
      </div>
      {opsLoad.data && <InvPayouts ops={opsLoad.data.ops} today={data.today} onOpenMonth={onOpenMonth} />}
      <div className="fin-bar">
        <button className="btn btn-primary" onClick={() => setDlg({ kind: 'new' })}><PlusIcon /> Новый вклад</button>
        <div className="fin-seg" role="group" aria-label="Порядок инвесторов">{INV_SORTS.map(([k, t]) => <button key={k} className={sort === k ? 'on' : ''} onClick={() => setSort(k)}>{t}</button>)}</div>
        <label className="fin-check"><input type="checkbox" checked={closed} onChange={e => setClosed(e.target.checked)} /> Показывать закрытые</label>
      </div>
      <p className="muted fin-inv-hint">Жёлтым — вклады, у которых срок кончается в ближайший месяц, красным — срок уже прошёл. «Отменить продление» есть только у вклада, созданного кнопкой «Продлить», пока по нему ничего не выплачено.</p>
      {groups.map(g => (
        <div key={g.p} className="card fin-person">
          <div className="fin-person-h"><h2>{g.p}</h2><span className="muted">{g.list.length} вкл.</span><span className="fin-spacer" />
            {g.owed > 0 && <span>должны <b>{rub(g.owed)}</b></span>}{g.next && <span className="muted">ближайший возврат {ddmmyy(g.next)}</span>}</div>
          {/* 07.12: вклады столбцами — сумма, дата вклада, срок, ставка, дата возврата, остаток; ниже — проценты, выплачено, комментарий и кнопки */}
          <div className="fin-deals">
            <div className="fin-deal-head" aria-hidden="true">
              <span>Вклад</span><span>Сумма вклада</span><span>Дата вклада</span><span>Срок</span><span>Ставка</span><span>Дата возврата</span><span>Осталось</span>
            </div>
            {g.list.map(d => {
            const act = d.status === 'Действует';
            const left = Math.round((Date.parse(d.end) - Date.parse(data.today)) / 86_400_000);
            const late = act && left < 0;
            const soon = act && !late && left <= 31;
            const parent = d.fromId ? data.deals.find(x => x.id === d.fromId) : undefined;
            const canUndo = act && !!parent && parent.status === 'Пролонгирован' && d.moves.every(m => m.kind === 'Вклад получен');
            return (
              <div key={d.id} className={`fin-deal ${act ? '' : 'closed'} ${late ? 'late' : ''} ${soon ? 'soon' : ''}`}>
                <div className="fin-deal-name">
                  <button className="fin-link" onClick={() => setOpen(open === d.id ? null : d.id)}>{open === d.id ? <CaretUpIcon size={14} /> : <CaretDownIcon size={14} />} {d.name}</button>
                  <span className="muted">{d.id}{d.fromId ? ` · продление ${d.fromId}` : ''}</span>
                  {late && <span className="fin-badge bad">срок прошёл {ddmmyy(d.end)}</span>}
                  {soon && <span className="fin-badge warn">{left === 0 ? 'срок кончается сегодня' : `до конца срока ${left} дн.`}</span>}
                </div>
                <div className="fin-dc num"><span className="l">Сумма вклада</span><b>{rub(d.amount)}</b></div>
                <div className="fin-dc"><span className="l">Дата вклада</span>{ddmmyy(d.start)}</div>
                <div className="fin-dc"><span className="l">Срок</span>{d.term} мес.</div>
                <div className="fin-dc"><span className="l">Ставка</span>{d.rate}%</div>
                <div className={`fin-dc ${late ? 'bad' : soon ? 'warn' : ''}`}><span className="l">Дата возврата</span>{ddmmyy(d.end)}</div>
                <div className="fin-dc num"><span className="l">Осталось</span><b>{rub(d.owed)}</b><span className={`fin-pill ${act ? 'conf' : 'done'}`}>{d.status}</span></div>
                <div className="fin-deal-foot">
                  <div className="fin-deal-info">
                    <span>{d.mode === 'Ежемесячно' ? `Проценты ежемесячно по ${rub(d.monthly)}${d.payDay ? `, ${d.payDay}-го числа` : ''}` : `Проценты в конце срока: ${rub(d.totalInt)}`}</span>
                    <span>Выплачено процентов: <b>{rub(d.paidInt)}</b>{d.returned > 0 ? <> · возвращено тела: <b>{rub(d.returned)}</b></> : null}</span>
                    {d.comment && <span className="muted">{d.comment}</span>}
                  </div>
                  {/* 10.12: понятные кнопки — выплата (проценты / тело / всё), продление, правка условий, история с отменой */}
                  <div className="fin-deal-act">
                    {act && <button className="btn btn-sm btn-primary" title="Выплатить проценты, тело вклада или всё сразу — строки календаря станут «Исполнено», при полной выплате вклад закроется" onClick={() => setDlg({ kind: 'payout', d })}>Выплата по вкладу</button>}
                    {act && <button className="btn btn-sm" title="Новый вклад после окончания этого: срок, ставка, проценты каждый месяц или в конце; проценты можно прибавить к телу" onClick={() => setDlg({ kind: 'quick', d })}>Продлить</button>}
                    {act && <button className="btn btn-sm" title="Исправить условия этого вклада: сумму, дату, срок, ставку, порядок процентов" onClick={() => setDlg({ kind: 'edit', d })}><PencilSimpleIcon /> Изменить вклад</button>}
                    <button className="btn btn-sm" title="Все действия с вкладом; нажали что-то по ошибке — «Отменить»" onClick={() => setHist(d)}>История</button>
                    {canUndo && <button className="btn btn-sm" title={`Этот вклад — продление ${d.fromId}. Нажали «Продлить» по ошибке — вернуть ${d.fromId} как был`} onClick={() => void unprolong(d)}>Отменить продление</button>}
                  </div>
                </div>
                {open === d.id && <div className="fin-deal-moves">
                  {d.moves.length ? <ul>{d.moves.map(m => <li key={m.id}><span>{ddmmyy(m.date)}</span><span>{m.kind}</span><b>{rub(m.amount)}</b><span className="muted">{m.comment}</span></li>)}</ul> : <span className="muted">Движений нет</span>}
                </div>}
              </div>);
          })}</div>
        </div>
      ))}
      {invToast && <div className="fin-toast">{invToast}</div>}
      {dlg && dlg.kind === 'payout' && <PayForm d={dlg.d} today={data.today} onClose={() => setDlg(null)} onSaved={m => { setDlg(null); setInvToast(m); void reload(); void opsLoad.reload(); }} />}
      {dlg && dlg.kind !== 'payout' && <DealForm dlg={dlg} meta={meta} today={data.today} onClose={() => setDlg(null)} onSaved={() => { setDlg(null); void reload(); void opsLoad.reload(); }} />}
      {hist && <DealHistory d={hist} onClose={() => setHist(null)} onChanged={m => { setInvToast(m); void reload(); void opsLoad.reload(); }} />}
    </div>
  );
}

/** 10.12: выплата по вкладу — проценты, тело или всё сразу. Больше остатка не даст (сервер тоже проверяет). */
function PayForm({ d, today, onClose, onSaved }: { d: DealCalc; today: string; onClose: () => void; onSaved: (msg: string) => void }) {
  type What = 'int' | 'body' | 'all';
  const intDef = Math.round(d.mode === 'Ежемесячно' && d.monthly > 0 ? Math.min(d.monthly, d.remInt) : d.remInt);
  const [what, setWhatRaw] = useState<What>(d.remInt > 0.5 ? 'int' : 'body');
  const [amount, setAmount] = useState(String(d.remInt > 0.5 ? intDef : Math.round(d.remBody)));
  const [date, setDate] = useState(today); const [comment, setComment] = useState('');
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const setWhat = (w: What) => { setWhatRaw(w); setErr(''); setAmount(String(w === 'int' ? intDef : w === 'body' ? Math.round(d.remBody) : Math.round(d.remBody + d.remInt))); };
  const num = (s: string) => Number(s.replace(/\s/g, '').replace(',', '.'));
  const a = num(amount);
  const int = what === 'int' ? a : what === 'all' ? d.remInt : 0, bod = what === 'body' ? a : what === 'all' ? d.remBody : 0;
  const leftInt = Math.max(0, d.remInt - int), leftBody = Math.max(0, d.remBody - bod);
  const over = what === 'int' ? a > d.remInt + 1 : what === 'body' ? a > d.remBody + 1 : false;
  const save = async () => {
    if (!(int + bod > 0)) { setErr('Укажите сумму'); return; }
    if (over) { setErr(`Больше остатка выплатить нельзя: осталось ${rub(what === 'int' ? d.remInt : d.remBody)}`); return; }
    setBusy(true);
    try {
      await apiPost('/api/finance/investors/pay', { dealId: d.id, date, interest: Math.round(int * 100) / 100, body: Math.round(bod * 100) / 100, comment });
      onSaved(leftInt + leftBody <= 1 ? `${d.name}: выплачено всё, вклад закрыт` : `${d.name}: выплата ${rub(int + bod)} записана`);
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  const opt = (w: What, label: string, left: number) => (
    <button type="button" className={`fin-payopt ${what === w ? 'on' : ''}`} disabled={left <= 0.5} onClick={() => setWhat(w)}>
      <b>{label}</b><span>{left > 0.5 ? `осталось ${rub(left)}` : 'уже выплачено'}</span>
    </button>);
  return (
    <Modal title={`Выплата по вкладу · ${d.name}`} onClose={onClose}>
      <p className="muted">{d.id} · {rub(d.amount)} · {d.rate}% · {d.mode === 'Ежемесячно' ? `проценты ежемесячно по ${rub(d.monthly)}` : 'проценты в конце срока'} · до {ddmmyy(d.end)}.
        Уже выплачено: проценты {rub(d.paidInt)}{d.returned > 0 ? <>, тело {rub(d.returned)}</> : null}.</p>
      <div className="fin-payopts" role="group" aria-label="Что выплачиваем">
        {opt('int', 'Проценты', d.remInt)}
        {opt('body', 'Тело вклада', d.remBody)}
        {opt('all', 'Всё и закрыть вклад', d.remBody + d.remInt)}
      </div>
      <div className="fin-grid2">
        <Field label="Сумма, ₽">{what === 'all'
          ? <input className="input" value={`${nf0.format(Math.round(d.remBody + d.remInt))}`} disabled />
          : <input className="input" inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} />}</Field>
        <Field label="Дата выплаты"><input className="input" type="date" value={date} onChange={e => setDate(e.target.value)} /></Field>
        <Field label="Комментарий" wide><input className="input" value={comment} onChange={e => setComment(e.target.value)} /></Field>
      </div>
      <p className="fin-quick-sum">{leftInt + leftBody <= 1 ? <>После выплаты вклад <b>закроется</b> — всё выплачено.</> : <>После выплаты останется: тело <b>{rub(leftBody)}</b>, проценты <b>{rub(leftInt)}</b>.</>}</p>
      <p className="muted">Строки этого вклада в календаре станут «Исполнено». Нажали по ошибке — «История» у вклада → «Отменить».</p>
      {over && <div className="fin-alert">Больше остатка выплатить нельзя: осталось {rub(what === 'int' ? d.remInt : d.remBody)}.</div>}
      {err && <div className="fin-alert">{err}</div>}
      <div className="fin-actions"><button className="btn" onClick={onClose}>Отмена</button><button className="btn btn-primary" disabled={busy || over} onClick={save}><CheckIcon /> Выплатить</button></div>
    </Modal>
  );
}

/** 10.12: история вклада — все действия (выплаты, правки, продления, отметки в календаре) и «Отменить». */
type DealEvent = { id: number; ts: string; who: string; action: string; text: string; canUndo: boolean; undone: boolean; why?: string };
function DealHistory({ d, onClose, onChanged }: { d: DealCalc; onClose: () => void; onChanged: (msg: string) => void }) {
  const h = useLoad<{ events: DealEvent[] }>(`/api/finance/investors/history?id=${encodeURIComponent(d.id)}`);
  const [err, setErr] = useState(''); const [busy, setBusy] = useState<number | null>(null);
  const undo = async (ev: DealEvent) => {
    if (!window.confirm(`Отменить действие?\n\n${ev.text}\n\nВклад и строки календаря вернутся как были до него.`)) return;
    setBusy(ev.id); setErr('');
    try { await apiPost('/api/finance/investors/undo', { dealId: d.id, logId: ev.id }); onChanged(`Отменено: ${ev.text}`); void h.reload(); }
    catch (e) { setErr(errText(e)); } finally { setBusy(null); }
  };
  const when = (ts: string) => new Date(ts).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).replace(',', '');
  return (
    <Modal title={`История · ${d.name} (${d.id})`} onClose={onClose}>
      <p className="muted">Сверху — последние действия. «Отменить» возвращает вклад и строки календаря как было до этого действия; сама отмена тоже остаётся в истории.</p>
      {h.err && <div className="fin-alert">История не загрузилась: {h.err}</div>}
      {err && <div className="fin-alert">{err}</div>}
      {!h.data ? <div className="muted">Загружаю…</div> : !h.data.events.length ? <div className="muted">Действий пока нет.</div> : (
        <ul className="fin-hist">{h.data.events.map(ev => (
          <li key={ev.id} className={ev.undone ? 'undone' : ''}>
            <span className="t">{when(ev.ts)}<small>{ev.who}</small></span>
            <span className="x">{ev.text}{ev.why && <small>{ev.why}</small>}</span>
            <span className="b">{ev.undone ? <span className="fin-pill done">отменено</span>
              : ev.canUndo ? <button className="btn btn-sm" disabled={busy !== null} onClick={() => void undo(ev)}>{busy === ev.id ? 'Отменяю…' : 'Отменить'}</button> : null}</span>
          </li>))}</ul>)}
      <div className="fin-actions"><button className="btn" onClick={onClose}>Закрыть</button></div>
    </Modal>
  );
}

function DealForm({ dlg, meta, today, onClose, onSaved }: { dlg: DealDialog; meta: Meta; today: string; onClose: () => void; onSaved: () => void }) {
  const d = dlg.kind === 'new' ? null : dlg.d;
  const [f, setF] = useState({
    person: d?.person ?? '', name: dlg.kind === 'prolong' ? '' : d?.name ?? '', start: dlg.kind === 'prolong' ? d!.end : dlg.kind === 'edit' ? d!.start : today,
    amount: String(dlg.kind === 'prolong' ? d!.remBody : dlg.kind === 'return' ? d!.remBody : dlg.kind === 'pay' ? (d!.monthly || d!.remInt) : d?.amount ?? ''),
    rate: String(d?.rate ?? ''), term: String(d?.term ?? 12), mode: d?.mode ?? 'Ежемесячно', comment: dlg.kind === 'edit' ? d!.comment : '', date: today, addInt: false,
    payDay: d?.payDay ? String(d.payDay) : '',
  });
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const num = (s: string) => Number(s.replace(/\s/g, '').replace(',', '.'));
  const title = { new: 'Новый вклад', edit: `Изменить вклад ${d?.id}`, pay: `Выплата процентов · ${d?.name}`, return: `Возврат вклада · ${d?.name}`, prolong: `Продлить вклад · ${d?.name}`, quick: `Продлить вклад · ${d?.person}`, payout: '' }[dlg.kind];
  const [months, setMonths] = useState('12'); const [qInt, setQInt] = useState(true);
  // 10.12: при продлении можно сменить ставку и порядок выплаты процентов
  const [qRate, setQRate] = useState(String(d?.rate ?? '')); const [qMode, setQMode] = useState<DealCalc['mode']>(d?.mode ?? 'Ежемесячно');
  const save = async () => {
    setBusy(true);
    try {
      if (dlg.kind === 'new' || dlg.kind === 'edit') await apiPost('/api/finance/investors/deal', { deal: { id: d?.id, status: d?.status, fromId: d?.fromId, person: f.person, name: f.name, start: f.start, amount: num(f.amount), rate: num(f.rate), term: num(f.term), mode: f.mode, comment: f.comment, payDay: f.mode === 'Ежемесячно' && f.payDay.trim() ? num(f.payDay) : null } });
      else if (dlg.kind === 'pay') await apiPost('/api/finance/investors/move', { move: { dealId: d!.id, kind: 'Проценты', date: f.date, amount: num(f.amount), comment: f.comment } });
      else if (dlg.kind === 'return') await apiPost('/api/finance/investors/move', { move: { dealId: d!.id, kind: 'Возврат тела', date: f.date, amount: num(f.amount), comment: f.comment } });
      else if (dlg.kind === 'quick') {
        const m = num(months); if (!(m >= 1 && m <= 60)) { setErr('Срок — от 1 до 60 месяцев'); return; }
        const rt = num(qRate); if (!(rt > 0 && rt <= 100)) { setErr('Ставка — от 0 до 100 % годовых'); return; }
        await apiPost('/api/finance/investors/prolong-year', { id: d!.id, months: m, addInt: qInt, rate: rt, mode: qMode });
      }
      else await apiPost('/api/finance/investors/prolong', { id: d!.id, name: f.name, start: f.start, amount: num(f.amount) + (f.addInt ? d!.remInt : 0), rate: num(f.rate), term: num(f.term), mode: f.mode, comment: f.comment });
      onSaved();
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  const dealFields = dlg.kind === 'new' || dlg.kind === 'edit' || dlg.kind === 'prolong';
  if (dlg.kind === 'quick') {
    const q = d!; const start = q.end >= today ? q.end : today; const m = num(months);
    const amt = Math.round(q.remBody + (qInt ? q.remInt : 0));
    const end = m >= 1 && m <= 60 ? addMonths(start, m) : null;
    const rt = num(qRate); const perMonth = rt > 0 ? Math.round(amt * rt / 100 / 12) : 0;
    return (
      <Modal title={title} onClose={onClose}>
        <p className="muted">{q.id} · {rub(q.amount)} · {q.rate}% · {q.mode === 'Ежемесячно' ? '% ежемесячно' : '% в конце срока'} · до {ddmmyy(q.end)}. Новый вклад начнётся с {ddmmyy(start)}; старый станет «Пролонгирован».</p>
        <div className="fin-grid2">
          <Field label="На сколько месяцев">
            <div className="fin-seg" role="group" aria-label="Срок продления">
              {[1, 2, 3, 6, 12].map(n => <button key={n} type="button" className={months === String(n) ? 'on' : ''} onClick={() => setMonths(String(n))}>{n}</button>)}
              <input className="input fin-months" inputMode="numeric" value={months} onChange={e => setMonths(e.target.value)} aria-label="Другой срок, месяцев" />
            </div>
          </Field>
          <Field label="Ставка, % годовых"><input className="input" inputMode="decimal" value={qRate} onChange={e => setQRate(e.target.value)} /></Field>
          <Field label="Проценты">
            <select className="input" value={qMode} onChange={e => setQMode(e.target.value as DealCalc['mode'])}><option>Ежемесячно</option><option>В конце срока</option></select>
          </Field>
          {q.remInt > 0 && <label className="fin-check wide"><input type="checkbox" checked={qInt} onChange={e => setQInt(e.target.checked)} /> Прибавить проценты {rub(q.remInt)} к сумме вклада{qInt ? '' : ' (иначе — выплатить их ' + ddmmyy(start) + ')'}</label>}
        </div>
        <p className="fin-quick-sum">Новый вклад: <b>{rub(amt)}</b>{end ? <> с {ddmmyy(start)} по {ddmmyy(end)}</> : ''} · {qRate}% · {qMode === 'Ежемесячно' ? `проценты каждый месяц по ${rub(perMonth)}, тело в конце` : `проценты ${rub(Math.round(perMonth * m || 0))} и тело в конце срока`}</p>
        <p className="muted">Поменять срок этого же вклада (дали на 2 месяца, решили на 6) — кнопка «Изменить срок» у вклада. Нажали по ошибке — у нового вклада будет кнопка «Отменить продление».</p>
        {err && <div className="fin-alert">{err}</div>}
        <div className="fin-actions"><button className="btn" onClick={onClose}>Отмена</button><button className="btn btn-primary" disabled={busy || !end} onClick={save}><CheckIcon /> Продлить</button></div>
      </Modal>
    );
  }
  return (
    <Modal title={title} onClose={onClose}>
      {dlg.kind === 'prolong' && <p className="muted">Старый вклад станет «Пролонгирован», его будущие выплаты уберутся из календаря. Новый вклад получит свой номер и график.</p>}
      {(dlg.kind === 'pay' || dlg.kind === 'return') && <p className="muted">Осталось: тело {rub(d!.remBody)}, проценты {rub(d!.remInt)}. Ближайшая строка в календаре станет «Исполнено»; при полном возврате вклад закроется.</p>}
      <div className="fin-grid2">
        {(dlg.kind === 'new' || dlg.kind === 'edit') && <Field label="Инвестор">
          <input className="input" list="fin-people" value={f.person} onChange={e => setF({ ...f, person: e.target.value })} autoFocus />
          <datalist id="fin-people">{meta.people.map(p => <option key={p} value={p} />)}</datalist>
        </Field>}
        {dealFields && <Field label="Название вклада (необязательно)"><input className="input" value={f.name} onChange={e => setF({ ...f, name: e.target.value })} placeholder="например: Лидия 200к 2027" /></Field>}
        {dealFields && <Field label={dlg.kind === 'prolong' ? 'Новый вклад с даты' : 'Дата получения'}><input className="input" type="date" value={f.start} onChange={e => setF({ ...f, start: e.target.value })} /></Field>}
        {!dealFields && <Field label="Дата выплаты"><input className="input" type="date" value={f.date} onChange={e => setF({ ...f, date: e.target.value })} /></Field>}
        <Field label="Сумма, ₽"><input className="input" inputMode="decimal" value={f.amount} onChange={e => setF({ ...f, amount: e.target.value })} /></Field>
        {dealFields && <>
          <Field label="Ставка, % годовых"><input className="input" inputMode="decimal" value={f.rate} onChange={e => setF({ ...f, rate: e.target.value })} /></Field>
          <Field label="Срок, месяцев"><input className="input" inputMode="numeric" value={f.term} onChange={e => setF({ ...f, term: e.target.value })} /></Field>
          <Field label="Проценты">
            <select className="input" value={f.mode} onChange={e => setF({ ...f, mode: e.target.value as DealCalc['mode'] })}><option>Ежемесячно</option><option>В конце срока</option></select>
          </Field>
          {f.mode === 'Ежемесячно' && <Field label="День выплаты процентов">
            <input className="input" inputMode="numeric" value={f.payDay} placeholder={`1 (или ${Number(f.start.slice(8, 10)) || 1} — как день вклада)`} onChange={e => setF({ ...f, payDay: e.target.value.replace(/\D/g, '').slice(0, 2) })} />
          </Field>}
        </>}
        {dlg.kind === 'prolong' && d!.remInt > 0 && <label className="fin-check wide"><input type="checkbox" checked={f.addInt} onChange={e => setF({ ...f, addInt: e.target.checked })} /> Прибавить невыплаченные проценты {rub(d!.remInt)} к сумме нового вклада</label>}
        <Field label="Комментарий" wide><input className="input" value={f.comment} onChange={e => setF({ ...f, comment: e.target.value })} /></Field>
      </div>
      {err && <div className="fin-alert">{err}</div>}
      <div className="fin-actions"><button className="btn" onClick={onClose}>Отмена</button><button className="btn btn-primary" disabled={busy} onClick={save}><CheckIcon /> Сохранить</button></div>
    </Modal>
  );
}

// ─── полоса «Выплаты инвесторам» (19.11): 6 месяцев столбиками + список ближайших ───
const PAY_DONE = new Set(['Исполнено', 'Отменено', 'Перенесено']);
const shortRub = (n: number) => (n >= 1e6 ? `${(n / 1e6).toLocaleString('ru-RU', { maximumFractionDigits: n >= 1e7 ? 1 : 2 })} млн` : n >= 1000 ? `${Math.round(n / 1000)} тыс` : rub(n));
const capMonth = (m: string) => { const t = MONTHS[Number(m.slice(5, 7)) - 1]; return t[0].toUpperCase() + t.slice(1); };
function InvPayouts({ ops, today, onOpenMonth }: { ops: FinOp[]; today: string; onOpenMonth: (m: string) => void }) {
  const [sel, setSel] = useState<string | null>(null);
  const pays = useMemo(() => ops
    .filter(o => o.type === 'out' && o.cat.startsWith('Инвестор') && !PAY_DONE.has(o.status))
    .map(o => ({ ...o, when: o.date < today ? today : o.date, late: o.date < today, body: o.cat.includes('тела'), who: o.descr.split(' · ')[0] || o.descr }))
    .sort((a, b) => (a.when < b.when ? -1 : a.when > b.when ? 1 : b.plan - a.plan)), [ops, today]);
  const months = Array.from({ length: 6 }, (_, i) => shiftMonth(today.slice(0, 7), i));
  const per = months.map(m => {
    const list = pays.filter(p => p.when.slice(0, 7) === m);
    return { m, list, int: list.filter(p => !p.body).reduce((s, p) => s + p.plan, 0), body: list.filter(p => p.body).reduce((s, p) => s + p.plan, 0) };
  });
  const max = Math.max(1, ...per.map(p => p.int + p.body));
  const cur = sel ? per.find(p => p.m === sel) : null;
  const shown = cur ? cur.list : pays.slice(0, 5);
  return (
    <div className="card fin-pay">
      <div className="fin-pay-h">
        <h2>Выплаты инвесторам</h2>
        <span className="fin-legend"><i className="int" /> проценты <i className="body" /> возврат вклада</span>
      </div>
      <div className="fin-pay-grid">
        <div className="fin-pay-months">{per.map(p => (
          <button key={p.m} className={`fin-pay-m ${sel === p.m ? 'on' : ''}`} onClick={() => setSel(sel === p.m ? null : p.m)}
            title={`${capMonth(p.m)}: проценты ${rub(p.int)}, возврат вкладов ${rub(p.body)}`}>
            <span className="fin-pay-bar"><i className="int" style={{ height: `${(p.int / max) * 100}%` }} /><i className="body" style={{ height: `${(p.body / max) * 100}%` }} /></span>
            <b>{p.int + p.body ? shortRub(p.int + p.body) : '—'}</b>
            <span className="muted">{capMonth(p.m)}</span>
          </button>))}
        </div>
        <div className="fin-pay-list">
          <div className="fin-pay-lh">
            <b>{cur ? `${capMonth(cur.m)} · ${rub(cur.int + cur.body)}` : 'Ближайшие выплаты'}</b>
            {cur && <button className="fin-link" onClick={() => onOpenMonth(cur.m)}>открыть в календаре</button>}
          </div>
          {shown.length ? <ul>{shown.map(p => (
            <li key={p.id} className={p.late ? 'late' : ''}>
              <span className="d">{ddmm(p.when)}</span>
              <span className="w">{p.who}<small>{p.body ? 'возврат вклада' : 'проценты'}{p.late ? ` · не выплачено с ${ddmm(p.date)}` : ''}</small></span>
              <b className={p.body ? 'warn' : ''}>{rub(p.plan)}</b>
            </li>))}</ul> : <div className="muted">Выплат нет</div>}
          {!cur && <div className="muted fin-note">Нажмите на месяц, чтобы увидеть все его выплаты.</div>}
        </div>
      </div>
    </div>
  );
}

// ═══ Кредиты ═══════════════════════════════════════════════════════════════
function LoansTab({ meta, onOpenMonth }: { meta: Meta; onOpenMonth: (m: string) => void }) {
  const { data, err, reload } = useLoad<{ loans: LoanCalc[]; today: string }>('/api/finance/loans');
  const [open, setOpen] = useState<string | null>(null);
  const [form, setForm] = useState<LoanCalc | 'new' | null>(null);
  if (err) return <div className="fin-alert">Кредиты не загрузились: {err}</div>;
  if (!data) return <div className="card muted">Загружаю кредиты…</div>;
  const act = data.loans.filter(l => l.status === 'Действует');
  return (
    <div className="fin-col">
      <div className="fin-kpis">
        <div className="fin-kpi main"><span className="l">Впереди платежей по графикам</span><b>{rub(act.reduce((s, l) => s + l.leftSum, 0))}</b><span className="n">{act.length} кредитов и займов</span></div>
        <div className="fin-kpi"><span className="l">Остаток долга (по договорам)</span><b>{rub(act.reduce((s, l) => s + l.debt, 0))}</b></div>
        <div className="fin-kpi"><span className="l">Уже выплачено по графикам</span><b>{rub(act.reduce((s, l) => s + l.paidSum, 0))}</b></div>
      </div>
      <div className="fin-bar"><button className="btn btn-primary" onClick={() => setForm('new')}><PlusIcon /> Новый кредит</button></div>
      {data.loans.map(l => {
        const total = l.paidCount + l.leftCount; const pct = total ? Math.round(l.paidCount / total * 100) : 0;
        return (
          <div key={l.id} className="card fin-loan">
            <div className="fin-person-h">
              <h2>{l.lender}</h2><span className="muted">{l.contract}</span><span className="fin-spacer" />
              <button className="btn btn-sm" onClick={() => setForm(l)} aria-label="Изменить кредит"><PencilSimpleIcon /></button>
            </div>
            <div className="fin-loan-grid">
              <div><span className="l">Сумма</span><b>{rub(l.amount)}</b>{l.issued && <span className="muted">от {ddmmyy(l.issued)}</span>}</div>
              <div><span className="l">Цена</span><b>{l.price || '–'}</b></div>
              <div><span className="l">Ближайший платёж</span>{l.next ? <><b>{rub(l.next.plan)}</b><button className="fin-link" onClick={() => onOpenMonth(l.next!.date.slice(0, 7))}>{ddmmyy(l.next.date)}</button></> : <b>–</b>}</div>
              <div><span className="l">Впереди по графику</span><b>{rub(l.leftSum)}</b><span className="muted">{l.leftCount} платежей</span></div>
              <div><span className="l">Последний платёж</span><b>{ddmmyy(l.schedule[l.schedule.length - 1]?.date ?? l.lastDate)}</b></div>
            </div>
            {l.paidCount > 0 && <div className="fin-progress" title={`В календаре исполнено ${l.paidCount} из ${total}`}><i style={{ width: `${pct}%` }} /></div>}
            <dl className="fin-loan-info">
              <dt>В календаре</dt><dd>{l.paidCount > 0 ? `исполнено ${l.paidCount} из ${total} · ${rub(l.paidSum)}` : `${total} платежей, первый — ${ddmmyy(l.next?.date)}`}</dd>
              {l.how && <><dt>Как платим</dt><dd>{l.how}</dd></>}
              {l.comment && <><dt>Заметка</dt><dd className="muted">{l.comment}</dd></>}
            </dl>
            <button className="btn btn-sm fin-loan-sch" onClick={() => setOpen(open === l.id ? null : l.id)}>{open === l.id ? <CaretUpIcon /> : <CaretDownIcon />} {open === l.id ? 'Скрыть график' : 'Показать график'}</button>
            {open === l.id && <div className="fin-scroll"><table className="fin-table">
              <thead><tr><th>Дата</th><th>Платёж</th><th className="r">Сумма</th><th>Статус</th></tr></thead>
              <tbody>{l.schedule.map(o => <tr key={o.id} className={o.status === 'Исполнено' ? 'closed' : ''}><td>{ddmmyy(o.date)}, {wd(o.date)}</td><td>{o.descr}</td><td className="r">{rub(o.status === 'Исполнено' && o.fact !== null ? o.fact : o.plan)}</td><td><span className={`fin-pill ${STATUS_CLASS[o.status]}`}>{o.status}</span></td></tr>)}</tbody>
            </table></div>}
          </div>
        );
      })}
      {form && <LoanForm loan={form === 'new' ? null : form} meta={meta} onClose={() => setForm(null)} onSaved={() => { setForm(null); void reload(); }} />}
    </div>
  );
}

function LoanForm({ loan, meta, onClose, onSaved }: { loan: LoanCalc | null; meta: Meta; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({
    lender: loan?.lender ?? '', contract: loan?.contract ?? '', issued: loan?.issued ?? meta.today, amount: String(loan?.amount ?? ''), received: String(loan?.received ?? ''),
    price: loan?.price ?? '', term: loan?.term ?? '', how: loan?.how ?? '', debt: String(loan?.debt ?? ''), status: loan?.status ?? 'Действует', comment: loan?.comment ?? '',
    first: meta.today, count: '12', payment: '', every: 'month', account: '',
  });
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const num = (s: string) => Number(String(s).replace(/\s/g, '').replace(',', '.')) || 0;
  const save = async () => {
    setBusy(true);
    try {
      await apiPost('/api/finance/loans', {
        loan: { ...(loan ?? {}), schedule: undefined, lender: f.lender, contract: f.contract, issued: f.issued, amount: num(f.amount), received: num(f.received), price: f.price, term: f.term, how: f.how, debt: num(f.debt), status: f.status, comment: f.comment, payment: loan ? loan.payment : num(f.payment), lastDate: loan?.lastDate ?? '' },
        schedule: loan ? undefined : { first: f.first, count: num(f.count), payment: num(f.payment), every: f.every, account: f.account },
      });
      onSaved();
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <Modal title={loan ? `Кредит ${loan.id}` : 'Новый кредит'} onClose={onClose}>
      <div className="fin-grid2">
        <Field label="Кредитор"><input className="input" value={f.lender} onChange={e => setF({ ...f, lender: e.target.value })} autoFocus={!loan} /></Field>
        <Field label="Договор"><input className="input" value={f.contract} onChange={e => setF({ ...f, contract: e.target.value })} /></Field>
        <Field label="Дата выдачи"><input className="input" type="date" value={f.issued} onChange={e => setF({ ...f, issued: e.target.value })} /></Field>
        <Field label="Сумма, ₽"><input className="input" inputMode="decimal" value={f.amount} onChange={e => setF({ ...f, amount: e.target.value })} /></Field>
        <Field label="Получено на счёт, ₽"><input className="input" inputMode="decimal" value={f.received} onChange={e => setF({ ...f, received: e.target.value })} /></Field>
        <Field label="Остаток долга, ₽"><input className="input" inputMode="decimal" value={f.debt} onChange={e => setF({ ...f, debt: e.target.value })} /></Field>
        <Field label="Цена (ставка, комиссия)"><input className="input" value={f.price} onChange={e => setF({ ...f, price: e.target.value })} /></Field>
        <Field label="Срок"><input className="input" value={f.term} onChange={e => setF({ ...f, term: e.target.value })} /></Field>
        <Field label="Как платим" wide><input className="input" value={f.how} onChange={e => setF({ ...f, how: e.target.value })} /></Field>
        {loan && <Field label="Статус"><select className="input" value={f.status} onChange={e => setF({ ...f, status: e.target.value as LoanCalc['status'] })}><option>Действует</option><option>Погашен</option></select></Field>}
        <Field label="Комментарий" wide><input className="input" value={f.comment} onChange={e => setF({ ...f, comment: e.target.value })} /></Field>
      </div>
      {!loan && <>
        <h3 className="fin-h3">График платежей — встанет в календарь</h3>
        <div className="fin-grid2">
          <Field label="Первый платёж"><input className="input" type="date" value={f.first} onChange={e => setF({ ...f, first: e.target.value })} /></Field>
          <Field label="Платёж, ₽"><input className="input" inputMode="decimal" value={f.payment} onChange={e => setF({ ...f, payment: e.target.value })} /></Field>
          <Field label="Сколько платежей"><input className="input" inputMode="numeric" value={f.count} onChange={e => setF({ ...f, count: e.target.value })} /></Field>
          <Field label="Как часто"><select className="input" value={f.every} onChange={e => setF({ ...f, every: e.target.value })}><option value="month">раз в месяц</option><option value="week">раз в неделю</option></select></Field>
          <Field label="Со счёта"><input className="input" list="fin-acc2" value={f.account} onChange={e => setF({ ...f, account: e.target.value })} /><datalist id="fin-acc2">{meta.accounts.map(a => <option key={a} value={a} />)}</datalist></Field>
        </div>
        <p className="muted fin-note">Если платежи неравные — поставьте примерный график, а потом поправьте суммы прямо в календаре.</p>
      </>}
      {err && <div className="fin-alert">{err}</div>}
      <div className="fin-actions"><button className="btn" onClick={onClose}>Отмена</button><button className="btn btn-primary" disabled={busy} onClick={save}><CheckIcon /> Сохранить</button></div>
    </Modal>
  );
}

// ═══ Статьи и счета (подсказки полей) ══════════════════════════════════════════════════════════
type ListKind = 'cat' | 'account' | 'party';
type ListItem = { name: string; type?: OpType; used: number };
const LIST_TITLES: Record<ListKind, { title: string; hint: string; add: string }> = {
  cat: { title: 'Статьи', hint: 'Подсказки в поле «Статья». Приходные и расходные — отдельно.', add: 'Новая статья' },
  party: { title: 'Контрагенты', hint: 'Подсказки в поле «Контрагент / описание»: поставщики, подрядчики, сотрудники.', add: 'Новый контрагент' },
  account: { title: 'Счета', hint: 'Подсказки в поле «Счёт».', add: 'Новый счёт' },
};
function ListsTab({ onChange }: { onChange: () => void }) {
  const { data, err, reload } = useLoad<{ lists: Record<ListKind, ListItem[]> }>('/api/finance/lists');
  const [kind, setKind] = useState<ListKind>('cat');
  const [name, setName] = useState(''); const [type, setType] = useState<OpType>('out');
  const [edit, setEdit] = useState<{ name: string; to: string; type: OpType } | null>(null);
  const [q, setQ] = useState(''); const [msg, setMsg] = useState('');
  const send = async (body: Record<string, unknown>, ok: string) => {
    try { await apiPost('/api/finance/lists', { kind, ...body }); setMsg(ok); setEdit(null); void reload(); onChange(); return true; }
    catch (e) { setMsg('Не сохранилось: ' + errText(e)); return false; }
  };
  const add = async () => { if (!name.trim()) return; if (await send({ action: 'add', name: name.trim(), type }, `Добавлено: ${name.trim()}`)) setName(''); };
  const del = (it: ListItem) => {
    if (!window.confirm(`Убрать «${it.name}» из подсказок?${it.used ? ` Строки календаря (${it.used}) останутся как есть.` : ''}`)) return;
    void send({ action: 'delete', name: it.name }, `Убрано: ${it.name}`);
  };
  if (err) return <div className="fin-alert">Статьи и счета не загрузились: {err}</div>;
  if (!data) return <div className="card muted">Загружаю статьи и счета…</div>;
  const t = LIST_TITLES[kind];
  const items = data.lists[kind].filter(i => !q.trim() || i.name.toLowerCase().includes(q.trim().toLowerCase()));
  const groups: Array<[string, ListItem[]]> = kind === 'cat'
    ? [['Приходы', items.filter(i => i.type === 'in')], ['Расходы', items.filter(i => i.type !== 'in')]]
    : [['', items]];
  return (
    <div className="fin-col">
      <div className="fin-bar">
        <div className="fin-seg">
          {(Object.keys(LIST_TITLES) as ListKind[]).map(k => <button key={k} className={kind === k ? 'on' : ''} onClick={() => { setKind(k); setEdit(null); setQ(''); }}>{LIST_TITLES[k].title} · {data.lists[k].length}</button>)}
        </div>
        <input className="input fin-search" placeholder="Найти" value={q} onChange={e => setQ(e.target.value)} />
      </div>
      <div className="card">
        <p className="muted fin-note fin-lists-hint">{t.hint} Если впишете в операцию новое название статьи или счёта, оно добавится сюда само. Убранное из списка в старых строках календаря остаётся.</p>
        <div className="fin-lists-add">
          <input className="input" placeholder={t.add} value={name} onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void add(); }} />
          {kind === 'cat' && <div className="fin-seg"><button className={type === 'in' ? 'on in' : ''} onClick={() => setType('in')}>Приход</button><button className={type === 'out' ? 'on out' : ''} onClick={() => setType('out')}>Расход</button></div>}
          <button className="btn btn-primary" onClick={() => void add()} disabled={!name.trim()}><PlusIcon /> Добавить</button>
        </div>
        {msg && <div className="muted fin-note">{msg}</div>}
        {groups.map(([g, list]) => (
          <div key={g || 'all'} className="fin-lists-group">
            {g && <h3 className="fin-h3">{g} · {list.length}</h3>}
            {!list.length && <div className="muted fin-note">Пусто</div>}
            <ul className="fin-lists">{list.map(it => (
              <li key={it.name}>
                {edit?.name === it.name ? <>
                  <input className="input" value={edit.to} autoFocus onChange={e => setEdit({ ...edit, to: e.target.value })}
                    onKeyDown={e => { if (e.key === 'Enter') void send({ action: 'rename', name: it.name, to: edit.to, type: edit.type }, 'Переименовано'); if (e.key === 'Escape') setEdit(null); }} />
                  {kind === 'cat' && <select className="input fin-lists-type" value={edit.type} onChange={e => setEdit({ ...edit, type: e.target.value as OpType })}><option value="in">приход</option><option value="out">расход</option></select>}
                  <button className="btn btn-sm btn-primary" aria-label="Сохранить" onClick={() => void send({ action: 'rename', name: it.name, to: edit.to, type: edit.type }, 'Переименовано')}><CheckIcon /></button>
                  <button className="btn btn-sm" aria-label="Отмена" onClick={() => setEdit(null)}><XIcon /></button>
                </> : <>
                  <span className="fin-lists-name">{it.name}</span>
                  <span className="muted">{it.used ? `в календаре: ${it.used}` : 'не используется'}</span>
                  <button className="btn btn-sm" aria-label={`Переименовать ${it.name}`} title="Переименовать — изменится и во всех строках календаря" onClick={() => setEdit({ name: it.name, to: it.name, type: it.type ?? 'out' })}><PencilSimpleIcon /></button>
                  <button className="btn btn-sm" aria-label={`Убрать ${it.name}`} title="Убрать из подсказок" onClick={() => del(it)}><TrashIcon /></button>
                </>}
              </li>))}</ul>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Кто отвечает за операцию — выбор в форме (19.11, просьба владельца). Старое значение не из списка сохраняется. */
// ═══ Справочник дней (30.11) ═══════════════════════════════════════════════
// Блоки частых операций, которые владелец с партнёром собирают сами («День 1», «Аренда и зарплаты»…).
// Выглядят как дни календаря; блок целиком или отдельные строки копируются на выбранную дату (статус «План»).
type TplOp = { id: number; blockId: number; pos: number; type: OpType; cat: string; descr: string; plan: number; account: string; resp: string; comment: string };
type TplBlock = { id: number; name: string; pos: number; ops: TplOp[] };

function TplTab({ meta, onOpenMonth }: { meta: Meta; onOpenMonth: (m: string) => void }) {
  const { data, err, busy, reload, setData } = useLoad<{ blocks: TplBlock[] }>('/api/finance/tpl');
  const [toast, setToast] = useState('');
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(''), 4500); return () => clearTimeout(t); }, [toast]);
  const [form, setForm] = useState<{ blockId: number; op: Partial<FinOp> } | null>(null);
  const [nameDlg, setNameDlg] = useState<{ id?: number; name: string } | null>(null);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [dates, setDates] = useState<Record<number, string>>({});
  const [selDate, setSelDate] = useState('');
  const [done, setDone] = useState<string | null>(null);   // дата, куда только что скопировали — кнопка «Открыть»
  const [work, setWork] = useState(false);
  const toggle = (ids: number[], on: boolean) => setSel(s => { const n = new Set(s); for (const id of ids) { if (on) n.add(id); else n.delete(id); } return n; });
  const take = (blocks: TplBlock[]) => setData({ blocks });
  const dnd = useRowDrag((group, ids) => {
    const blockId = Number(group);
    setData(cur => cur && { blocks: cur.blocks.map(b => b.id !== blockId ? b : { ...b, ops: ids.map(id => b.ops.find(o => o.id === id)!).filter(Boolean) }) });
    apiPost<{ blocks: TplBlock[] }>('/api/finance/tpl/order', { blockId, ids }).then(r => take(r.data.blocks)).catch(e => { setToast('Порядок не сохранился: ' + errText(e)); void reload(); });
  });
  const apply = async (body: { blockIds?: number[]; ids?: number[] }, to: string, label: string) => {
    if (!to) { setToast('Выберите день, куда копировать'); return; }
    setWork(true);
    try {
      const r = await apiPost<{ ops: FinOp[] }>('/api/finance/tpl/apply', { ...body, to });
      setToast(`${label}: ${r.data.ops.length} ${r.data.ops.length === 1 ? 'строка' : 'строк(и)'} → ${ddmmyy(to)}, статус «План»`); setDone(to);
    } catch (e) { setToast('Не скопировалось: ' + errText(e)); } finally { setWork(false); }
  };
  const delBlock = async (b: TplBlock) => {
    if (!window.confirm(`Удалить блок «${b.name}»${b.ops.length ? ` и ${b.ops.length} строк(и) в нём` : ''}? В календаре ничего не изменится.`)) return;
    try { take((await apiPost<{ blocks: TplBlock[] }>('/api/finance/tpl/block', { id: b.id, delete: true })).data.blocks); } catch (e) { setToast('Не удалился: ' + errText(e)); }
  };
  const delOps = async (ids: number[]) => {
    if (!ids.length || !window.confirm(`Удалить из справочника ${ids.length} ${ids.length === 1 ? 'строку' : 'строк(и)'}? В календаре ничего не изменится.`)) return;
    try { take((await apiPost<{ blocks: TplBlock[] }>('/api/finance/tpl/op', { ids, delete: true })).data.blocks); setSel(new Set()); } catch (e) { setToast('Не удалилось: ' + errText(e)); }
  };
  if (err) return <div className="fin-alert">Справочник не загрузился: {err}</div>;
  if (!data) return <div className="card muted">Загружаю справочник…</div>;
  const blocks = data.blocks;
  const allOps = blocks.flatMap(b => b.ops);
  return (
    <div className="fin-col">
      <div className="fin-bar">
        <h2 className="fin-tpl-h">Справочник дней</h2>
        <span className="fin-spacer" />
        <button className="btn" onClick={() => void reload()} disabled={busy} title="Обновить"><ArrowClockwiseIcon /></button>
        <button className="btn btn-primary" onClick={() => setNameDlg({ name: `День ${blocks.length + 1}` })}><PlusIcon /> Блок</button>
      </div>
      <div className="muted fin-note">
        Соберите сюда частые операции блоками: «День 1», «Аренда и зарплаты» и т. п. Потом выберите дату у блока и нажмите «В календарь» — строки встанут
        в этот день со статусом «План». Строки можно отметить галочками и скопировать только их. Блок из готовых строк календаря: выберите их в календаре → «В справочник».
      </div>
      {!blocks.length && <div className="card muted">Пока нет ни одного блока. Нажмите «Блок», чтобы создать первый.</div>}
      <div className="fin-days">
        {blocks.map(b => {
          const inn = b.ops.filter(o => o.type === 'in').reduce((s, o) => s + o.plan, 0), out = b.ops.filter(o => o.type === 'out').reduce((s, o) => s + o.plan, 0);
          const all = b.ops.length > 0 && b.ops.every(o => sel.has(o.id));
          return (
            <section key={b.id} className="fin-day fin-tpl">
              <header>
                <div className="fin-date">
                  {b.ops.length > 0 && <label className="fin-day-all" title="Выбрать все строки блока">
                    <input type="checkbox" checked={all} onChange={e => toggle(b.ops.map(o => o.id), e.target.checked)} aria-label={`Выбрать все строки блока «${b.name}»`} />
                  </label>}
                  <b className="fin-tpl-name">{b.name}</b>
                  <button className="fin-link" onClick={() => setNameDlg({ id: b.id, name: b.name })} aria-label="Переименовать блок"><PencilSimpleIcon /></button>
                </div>
                <div className="fin-daysum">
                  {inn > 0 && <span className="in">+{rub(inn)}</span>}
                  {out > 0 && <span>−{rub(out)}</span>}
                </div>
                <div className="fin-tpl-go">
                  <input className="input" type="date" value={dates[b.id] ?? ''} onChange={e => setDates({ ...dates, [b.id]: e.target.value })} aria-label={`Дата, куда копировать блок «${b.name}»`} />
                  <button className="btn btn-primary btn-sm" disabled={work || !b.ops.length || !dates[b.id]} onClick={() => void apply({ blockIds: [b.id] }, dates[b.id], `Блок «${b.name}»`)}>В календарь</button>
                  <button className="btn btn-sm" aria-label="Удалить блок" title="Удалить блок" onClick={() => void delBlock(b)}><TrashIcon /></button>
                </div>
                <button className="btn btn-sm fin-add" aria-label="Добавить строку в блок" onClick={() => setForm({ blockId: b.id, op: { type: 'out' } })}><PlusIcon /></button>
              </header>
              {b.ops.map(o => {
                const rest = [o.cat ? o.descr : '', o.account, o.resp, o.comment].filter(Boolean);
                const asOp: Partial<FinOp> = { id: o.id, type: o.type, cat: o.cat, descr: o.descr, plan: o.plan, account: o.account, resp: o.resp, comment: o.comment };
                return (
                  <div key={o.id} className={`fin-op ${o.type} ${sel.has(o.id) ? 'sel' : ''} ${dnd.cls(o.id)}`} {...dnd.row(o.id, String(b.id), b.ops.map(x => x.id))}>
                    <span className="fin-mark">
                      {b.ops.length > 1 ? <span className="fin-grip" title="Потяните мышкой вверх или вниз, чтобы поменять порядок" {...dnd.grip(o.id, String(b.id))}><DotsSixVerticalIcon /></span> : <span className="fin-grip off" />}
                      <input type="checkbox" checked={sel.has(o.id)} onChange={e => toggle([o.id], e.target.checked)} aria-label={`Выбрать «${o.cat || o.descr}»`} />
                      <span className={`fin-dot ${o.type}`} aria-hidden />
                    </span>
                    <div className="fin-what" onClick={() => setForm({ blockId: b.id, op: asOp })} role="button" tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') setForm({ blockId: b.id, op: asOp }); }}
                      title={[o.cat || o.descr, ...rest].join('\n')}>
                      <b>{o.cat || o.descr}</b>{rest.length ? <span className="fin-rest"> · {rest.join(' · ')}</span> : null}
                    </div>
                    <div className={`fin-sum ${o.type}`}>{`${o.plan ? (o.type === 'in' ? '+' : '−') : ''}${rub(o.plan)}`}</div>
                    <div className="fin-st" />
                    <div className="fin-tools">
                      <button className="btn btn-sm" aria-label="Изменить" onClick={() => setForm({ blockId: b.id, op: asOp })}><PencilSimpleIcon /></button>
                      <button className="btn btn-sm" aria-label="Удалить" onClick={() => void delOps([o.id])}><TrashIcon /></button>
                    </div>
                  </div>
                );
              })}
              {!b.ops.length && <div className="fin-empty muted">Пусто — добавьте строку кнопкой «+»</div>}
            </section>
          );
        })}
      </div>
      {sel.size > 0 && (() => {
        const chosen = allOps.filter(o => sel.has(o.id));
        const sum = chosen.reduce((s, o) => s + (o.type === 'out' ? -o.plan : o.plan), 0);
        return (
          <div className="fin-selbar" role="region" aria-label="Выбранные строки справочника">
            <span>Выбрано <b>{chosen.length}</b> · {sum < 0 ? '−' : '+'}{rub(Math.abs(sum))}</span>
            <button className="btn fin-del" onClick={() => void delOps(chosen.map(o => o.id))}><TrashIcon /> Удалить</button>
            <span className="fin-spacer" />
            <input className="input" type="date" value={selDate} onChange={e => setSelDate(e.target.value)} aria-label="Дата, куда копировать выбранные строки" />
            <button className="btn btn-primary" disabled={work || !selDate} onClick={() => void apply({ ids: chosen.map(o => o.id) }, selDate, 'Скопировано').then(() => setSel(new Set()))}>В календарь</button>
            <button className="btn" onClick={() => setSel(new Set())} aria-label="Снять выбор"><XIcon /></button>
          </div>
        );
      })()}
      {done && <div className="fin-ok fin-tpl-done">Скопировано на {ddmmyy(done)}. <button className="btn btn-sm" onClick={() => onOpenMonth(done.slice(0, 7))}>Открыть календарь</button> <button className="fin-link" onClick={() => setDone(null)}>скрыть</button></div>}
      {form && <OpForm op={form.op} meta={meta} tplBlock={form.blockId} onClose={() => setForm(null)} onSaved={(m) => { setForm(null); setToast(m); void reload(); }} />}
      {nameDlg && <BlockNameForm init={nameDlg} onClose={() => setNameDlg(null)} onSaved={(bl) => { setNameDlg(null); take(bl); }} />}
      {toast && <div className="fin-toast">{toast}</div>}
    </div>
  );
}

function BlockNameForm({ init, onClose, onSaved }: { init: { id?: number; name: string }; onClose: () => void; onSaved: (b: TplBlock[]) => void }) {
  const [name, setName] = useState(init.name); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try { onSaved((await apiPost<{ blocks: TplBlock[] }>('/api/finance/tpl/block', { id: init.id, name })).data.blocks); } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <Modal title={init.id ? 'Переименовать блок' : 'Новый блок'} onClose={onClose}>
      <Field label="Название блока" wide><input className="input" value={name} autoFocus onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void save(); }} /></Field>
      {err && <div className="fin-alert">{err}</div>}
      <div className="fin-actions"><button className="btn" onClick={onClose}>Отмена</button><button className="btn btn-primary" disabled={busy || !name.trim()} onClick={() => void save()}><CheckIcon /> Сохранить</button></div>
    </Modal>
  );
}

/** Календарь → справочник: выбранные строки встают в конец блока (дата, статус и факт не переносятся). */
function ToTplForm({ ids, onClose, onSaved }: { ids: number[]; onClose: () => void; onSaved: (msg: string) => void }) {
  const { data, err: loadErr } = useLoad<{ blocks: TplBlock[] }>('/api/finance/tpl');
  const [blockId, setBlockId] = useState(0); const [name, setName] = useState('');
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => { if (data && !name) setName(`День ${data.blocks.length + 1}`); }, [data]);
  const save = async () => {
    setBusy(true);
    try {
      const r = await apiPost<{ blocks: TplBlock[] }>('/api/finance/tpl/from', { ids, blockId: blockId || undefined, newName: blockId ? undefined : name });
      const b = blockId ? r.data.blocks.find(x => x.id === blockId) : r.data.blocks[r.data.blocks.length - 1];
      onSaved(`В справочник «${b?.name ?? name}»: ${ids.length} ${ids.length === 1 ? 'строка' : 'строк(и)'}`);
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <Modal title={`В справочник дней: ${ids.length} ${ids.length === 1 ? 'строка' : 'строк(и)'}`} onClose={onClose}>
      <p className="muted">Строки встанут в конец блока без даты и статуса. Календарь не меняется.</p>
      {loadErr && <div className="fin-alert">Справочник не загрузился: {loadErr}</div>}
      <div className="fin-grid2">
        <Field label="Блок">
          <select className="input" value={blockId} onChange={e => setBlockId(Number(e.target.value))}>
            <option value={0}>+ новый блок</option>
            {(data?.blocks ?? []).map(b => <option key={b.id} value={b.id}>{b.name} ({b.ops.length})</option>)}
          </select>
        </Field>
        {!blockId && <Field label="Название нового блока"><input className="input" value={name} onChange={e => setName(e.target.value)} /></Field>}
      </div>
      {err && <div className="fin-alert">{err}</div>}
      <div className="fin-actions"><button className="btn" onClick={onClose}>Отмена</button><button className="btn btn-primary" disabled={busy || (!blockId && !name.trim())} onClick={() => void save()}><CheckIcon /> Сохранить</button></div>
    </Modal>
  );
}


const RESP_PEOPLE = ['Александр', 'Дмитрий', 'Бухгалтер'];

// ═══ мелочи ════════════════════════════════════════════════════════════════
function Modal({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [onClose]);
  return (
    <div className="fin-overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="fin-modal sa" role="dialog" aria-modal="true" aria-label={title}>
        <div className="fin-modal-h"><h2>{title}</h2><button className="btn btn-sm" aria-label="Закрыть" onClick={onClose}><XIcon /></button></div>
        {children}
      </div>
    </div>
  );
}
function Field({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return <label className={`fin-field ${wide ? 'wide' : ''}`}><span>{label}</span>{children}</label>;
}
