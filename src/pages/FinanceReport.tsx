/**
 * «Финансы» → Итоги · Рост · Баланс · Налоги (17.12.2026).
 * Заказы и выручка — из кабинетов (API), прибыль, дивиденды и баланс — из отчёта финансиста
 * (пункты ищутся по названиям). Все расчёты — на сервере (api/_lib/finAnalytics.ts) и в shared/.
 * Макет — по разбору дизайнера 17.12: WB малиновый, Ozon синий, «Всего» тёмный; свои деньги бирюзовые,
 * заёмные — тёплые; факт сплошной, план пунктиром, коридор — светлая полоса.
 */
import { Fragment, useCallback, useEffect, useState } from 'react';
import { CaretLeftIcon, CaretRightIcon, ArrowClockwiseIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import {
  Area, Bar, CartesianGrid, Cell, ComposedChart, Line, Pie, PieChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts';
import { apiGet, apiPost, errText } from '../api/http';
import type { MonthVals, RepMetric, BsPoint } from '../../shared/finReport';
import type { Assumptions, FinEvent, HealthSignal, MonthPL, PlanInputs, PlanRow, Scenario } from '../../shared/finPlan';
import type { Crossing, TaxMonth, TaxSettings, VatStep } from '../../shared/finTax';

// ─── общее ──────────────────────────────────────────────────────────────────
const C = { wb: '#cb11ab', ozon: '#005bff', total: '#121820', own: '#0f766e', credits: '#c2410c', investors: '#ea580c', suppliers: '#f59e0b', taxes: '#a16207', other: '#9ca3af' };
const nf0 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const rub = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v < 0 ? '−' : ''}${nf0.format(Math.abs(v))} ₽`);
const mln = (v: number | null | undefined, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v < 0 ? '−' : ''}${(Math.abs(v) / 1e6).toLocaleString('ru-RU', { maximumFractionDigits: d, minimumFractionDigits: d })} млн`);
const pct = (v: number | null | undefined, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '' : `${(v * 100).toLocaleString('ru-RU', { maximumFractionDigits: d, minimumFractionDigits: d })} %`);
const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
const MON3 = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
const ymLabel = (ym: string) => `${MON3[Number(ym.slice(5, 7)) - 1]} ${ym.slice(2, 4)}`;
const ddmm = (d: string | null | undefined) => (d ? `${d.slice(8, 10)}.${d.slice(5, 7)}` : '—');
const atText = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(',', ' в') : '—');
const tip = { contentStyle: { fontSize: 15, borderRadius: 8 }, labelStyle: { fontSize: 15 } };
const axisMln = (v: number) => `${Math.round(v / 1e6)}`;

function useLoad<T>(url: string) {
  const [data, setData] = useState<T | null>(null); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const reload = useCallback(async (u?: string) => {
    setBusy(true);
    try { const r = await apiGet<T>(u ?? url); setData(r.data); setErr(''); } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  }, [url]);
  useEffect(() => { void reload(); }, [reload]);
  return { data, err, busy, reload };
}

// ─── ответы сервера ─────────────────────────────────────────────────────────
type ApiMp = { ordersCnt: number | null; ordersRub: number | null; rev: number | null; revBuyer: number | null; ordersTo: string | null; revTo: string | null };
type ReportResp = {
  ok: boolean; error?: string | null; today: string; year: number; readAt: string; changedAt: Record<number, string>;
  rows: Record<RepMetric, number | null>; missing: RepMetric[]; filled: number[]; months: Record<number, MonthVals>;
  api: Record<number, { wb: ApiMp; ozon: ApiMp }>; failed: string[]; bs: BsPoint[]; bsMissing: string[];
};
type PlanResp = {
  ok: boolean; error?: string | null; today: string; year: number; readAt: string; hist: MonthPL[]; bs: BsPoint[];
  start: { date: string; equity: number; credits: number; investors: number; otherLiab: number; stock: number; recv: number; cash: number };
  assumptions: Assumptions; defaults: Assumptions; inputs: PlanInputs; rows: Record<Scenario, PlanRow[]>;
  need: { ym: string; amount: number } | null; needLow: { ym: string; amount: number } | null; events: FinEvent[];
  health: HealthSignal[]; planOf: Record<string, { ym: string; rev: number; mp: number; ebitda: number; np: number; equity: number; snapAt: string }>;
};
type TaxResp = {
  ok: boolean; error?: string; today: string; year: number; settings: TaxSettings; ratio: number; source: Array<'fin' | 'api' | null>;
  fact: Array<number | null>; doneDay: number; failed: string[]; months: TaxMonth[]; crossings: Crossing[]; totalBase: number;
};

function SrcLine({ apiAt, finAt, extra }: { apiAt?: string | null; finAt?: string | null; extra?: string }) {
  return (
    <div className="fin-src">
      {apiAt !== undefined && <span className="fin-src-tag api"><i />Заказы и выручка — из кабинетов WB и Ozon{apiAt ? `, по ${ddmm(apiAt)}` : ''}</span>}
      {finAt !== undefined && <span className="fin-src-tag fin"><i />Прибыль и баланс — из отчёта финансиста{finAt ? `, менялся ${atText(finAt)}` : ''}</span>}
      <span>{extra ?? 'Финансист вносит неделю по понедельникам–вторникам, месяц закрывает в первых числах следующего.'}</span>
    </div>
  );
}

// ═══ Итоги ══════════════════════════════════════════════════════════════════
type Cell3 = { wb: number | null; ozon: number | null; total: number | null };
export function ItogiTab() {
  const { data, err, busy, reload } = useLoad<ReportResp>('/api/finance/report');
  const [m, setM] = useState<number | null>(null);
  const [ytd, setYtd] = useState(false);
  if (err) return <div className="fin-alert">Цифры не загрузились: {err}. Обновите страницу через минуту.</div>;
  if (!data) return <div className="card muted">Загружаю отчёт финансиста и кабинеты…</div>;
  if (!data.ok) return <div className="fin-alert">Отчёт финансиста не прочитан: {data.error}</div>;
  const curM = Number(data.today.slice(5, 7));
  const maxM = Number(data.today.slice(0, 4)) > data.year ? 12 : curM;
  const sel = m ?? maxM;
  const months = ytd ? Array.from({ length: sel }, (_, i) => i + 1) : [sel];
  const isCur = sel === curM && Number(data.today.slice(0, 4)) === data.year;

  const fin = (k: RepMetric, mp: 'wb' | 'ozon' | 'total') => months.reduce<number | null>((s, mm) => {
    const v = data.months[mm]?.[mp]?.[k]; return v === undefined ? s : (s ?? 0) + v;
  }, null);
  // продажи: месяц из кабинетов, если там он есть целиком, иначе — из отчёта финансиста
  const sales = (apiK: keyof ApiMp, finK: RepMetric) => {
    let src = new Set<string>();
    const one = (mp: 'wb' | 'ozon') => months.reduce<number | null>((s, mm) => {
      const a = data.api[mm]?.[mp]?.[apiK] as number | null | undefined;
      if (a !== null && a !== undefined) { src.add('api'); return (s ?? 0) + a; }
      const f = data.months[mm]?.[mp]?.[finK];
      if (f !== undefined) { src.add('fin'); return (s ?? 0) + f; }
      return s;
    }, null);
    const wb = one('wb'), ozon = one('ozon');
    const cell: Cell3 = { wb, ozon, total: wb === null && ozon === null ? null : (wb ?? 0) + (ozon ?? 0) };
    return { cell, src: src.size === 2 ? 'смешанно' : src.has('api') ? 'кабинеты' : 'финансист' };
  };
  // «Всего» прибыли — итог финансиста: в нём есть расходы, не разнесённые по площадкам (ФОТ, косвенные)
  const finCell = (k: RepMetric): Cell3 => { const wb = fin(k, 'wb'), ozon = fin(k, 'ozon'), t = fin(k, 'total'); return { wb, ozon, total: t ?? (wb === null && ozon === null ? null : (wb ?? 0) + (ozon ?? 0)) }; };
  const unalloc = (c: Cell3) => (c.total === null ? 0 : c.total - (c.wb ?? 0) - (c.ozon ?? 0));
  const finRev = finCell('revenue');
  const ordersCnt = sales('ordersCnt', 'ordersCnt'), ordersRub = sales('ordersRub', 'ordersRub');
  const rev = sales('rev', 'revenue'), revB = sales('revBuyer', 'taxBase');
  const profit: Array<{ k: RepMetric; l: string; hint: string; key?: boolean }> = [
    { k: 'margin', l: 'Маржинальная прибыль', hint: 'Выручка минус товар, логистика и комиссии' },
    { k: 'marginAfterTax', l: 'Маржа после налога', hint: 'Маржинальная прибыль минус УСН и НДС' },
    { k: 'ebitda', l: 'Операционная прибыль (EBITDA)', hint: 'Прибыль до процентов, налогов и износа' },
    { k: 'netProfit', l: 'Чистая прибыль', hint: 'Что осталось после всех расходов', key: true },
  ];
  const np = fin('netProfit', 'total');
  const divD = fin('divD', 'total'), divA = fin('divA', 'total'), ret = fin('retained', 'total');
  const apiTo = [data.api[sel]?.wb.revTo, data.api[sel]?.ozon.revTo].filter(Boolean).sort()[0] ?? null;
  const finChanged = data.changedAt[sel] ?? null;
  const finEmpty = !data.filled.includes(sel);
  const share = (v: number | null, base: number | null) => (v === null || !base ? '' : pct(v / base));

  const row3 = (label: string, c: Cell3, sub: (mp: keyof Cell3) => string, hint?: string, cls = '') => (
    <tr className={cls}>
      <td title={hint}><span className="fin-rl">{label}</span>{hint && <span className="fin-pct">{hint}</span>}</td>
      {(['wb', 'ozon', 'total'] as const).map(mp => (
        <td key={mp} className={`r ${mp === 'total' ? 'all' : ''} ${(c[mp] ?? 0) < 0 ? 'bad' : ''}`}><b>{rub(c[mp])}</b><span className="fin-pct">{sub(mp)}</span></td>
      ))}
    </tr>
  );
  const takeaways: string[] = [];
  const mpT = fin('margin', 'total'), revT = fin('revenue', 'total');
  if (mpT !== null && revT) takeaways.push(`Маржа ${pct(mpT / revT, 0)}`);
  if (finRev.ozon !== null && finRev.total) takeaways.push(`Ozon — ${pct((finRev.ozon ?? 0) / finRev.total, 0)} выручки`);
  const tax = (fin('vat', 'total') ?? 0) + (fin('usn', 'total') ?? 0);
  if (tax && revT) takeaways.push(`Налоги — ${pct(tax / revT)} выручки`);
  if (np !== null && revT) takeaways.push(`Чистыми — ${pct(np / revT)}`);

  return (
    <div className="fin-col">
      <div className="fin-bar">
        <div className="fin-month">
          <button className="btn btn-sm" disabled={sel <= 1} onClick={() => setM(sel - 1)} aria-label="Прошлый месяц"><CaretLeftIcon /></button>
          <h2>{ytd ? `Январь–${MONTHS[sel - 1]}` : cap(MONTHS[sel - 1])} {data.year}</h2>
          <button className="btn btn-sm" disabled={sel >= maxM} onClick={() => setM(sel + 1)} aria-label="Следующий месяц"><CaretRightIcon /></button>
        </div>
        <div className="fin-seg"><button className={!ytd ? 'on' : ''} onClick={() => setYtd(false)}>Месяц</button><button className={ytd ? 'on' : ''} onClick={() => setYtd(true)}>С начала года</button></div>
        <button className="btn btn-sm" disabled={busy} onClick={() => void reload('/api/finance/report?force=1')} title="Перечитать отчёт финансиста сейчас"><ArrowClockwiseIcon className={busy ? 'spin' : ''} /> Обновить</button>
      </div>
      <SrcLine apiAt={apiTo} finAt={finChanged} />
      {data.error && <div className="fin-alert">Отчёт финансиста сейчас не читается ({data.error}) — показана копия от {atText(data.readAt)}.</div>}
      {data.missing.length > 0 && <div className="fin-alert">В отчёте финансиста не нашёл пункты: {data.missing.join(', ')}. Возможно, их переименовали.</div>}
      {data.failed.length > 0 && <div className="fin-alert">Не прочитано: {data.failed.join('; ')}.</div>}
      {finEmpty && !ytd && <div className="fin-ok">За этот месяц финансист ещё не внёс отчёт — показываем только заказы и выручку.</div>}

      <div className="card">
        <div className="fin-scroll">
          <table className="fin-table fin-sum-table">
            <thead><tr><th>Показатель</th>
              <th className="r mp" style={{ ['--mp' as string]: C.wb }}>WB</th><th className="r mp" style={{ ['--mp' as string]: C.ozon }}>Ozon</th><th className="r mp all" style={{ ['--mp' as string]: C.total }}>Всего</th></tr></thead>
            <tbody>
              <tr className="fin-grp"><td colSpan={4}>Продажи{isCur && !ytd ? ' — на сегодня' : ''}</td></tr>
              {row3('Заказы', ordersRub.cell, mp => ordersCnt.cell[mp] === null ? '' : `${nf0.format(ordersCnt.cell[mp]!)} шт`, `источник: ${ordersRub.src}`)}
              {row3('Выручка после возвратов', rev.cell, mp => share(rev.cell[mp], rev.cell.total), `до СПП · источник: ${rev.src}`)}
              {row3('Выручка после СПП', revB.cell, mp => share(revB.cell[mp], rev.cell[mp]) && `${share(revB.cell[mp], rev.cell[mp])} от выручки`, `сколько заплатили покупатели — база налога · ${revB.src}`)}
              <tr className="fin-grp"><td colSpan={4}>Прибыль — отчёт финансиста{finChanged ? `, менялся ${ddmm(finChanged.slice(0, 10))}` : ''}</td></tr>
              {profit.map(p => { const c = finCell(p.k), u = unalloc(c); return <Fragment key={p.k}>{row3(p.l, c, mp => (share(c[mp], finRev[mp]) && `${share(c[mp], finRev[mp])} выручки`) + (mp === 'total' && Math.abs(u) > 1000 ? ` · общие ${rub(u)}` : ''), p.hint, p.key ? 'key' : '')}</Fragment>; })}
              <tr className="fin-grp"><td colSpan={4}>Распределение — по бизнесу целиком</td></tr>
              {([['Дивиденды Дмитрия', divD], ['Дивиденды Александра', divA], ['Нераспределённая прибыль', ret]] as Array<[string, number | null]>).map(([l, v]) => (
                <tr key={l}><td><span className="fin-rl">{l}</span></td><td className="r muted">—</td><td className="r muted">—</td>
                  <td className={`r all ${(v ?? 0) < 0 ? 'bad' : ''}`}><b>{rub(v)}</b><span className="fin-pct">{share(v, np) && `${share(v, np)} чистой прибыли`}</span></td></tr>
              ))}
            </tbody>
          </table>
        </div>
        {takeaways.length > 0 && <div className="fin-takeaways">{takeaways.join(' · ')}</div>}
        <div className="muted fin-note">«Всего» продаж — сумма WB и Ozon (второй кабинет Ozon входит в Ozon); «Всего» прибыли — итог финансиста: в нём и общие расходы, не разнесённые по площадкам (ФОТ, косвенные), — они подписаны «общие». Проценты прибыли — от выручки финансиста по той же площадке. Пункты отчёта ищутся по названиям, поэтому новые строки у финансиста ничего не ломают.</div>
      </div>
    </div>
  );
}

// ═══ Рост ═══════════════════════════════════════════════════════════════════
type GrowthMetric = 'rev' | 'orders' | 'mp' | 'ebitda' | 'np' | 'equity' | 'mpPct';
const G_LABEL: Record<GrowthMetric, string> = { rev: 'Выручка', orders: 'Заказы, ₽', mp: 'Маржа', ebitda: 'EBITDA', np: 'Чистая прибыль', equity: 'Свои деньги', mpPct: 'Маржа, %' };

export function GrowthTab() {
  const plan = useLoad<PlanResp>('/api/finance/plan');
  const rep = useLoad<ReportResp>('/api/finance/report');
  const [metric, setMetric] = useState<GrowthMetric>('rev');
  const [split, setSplit] = useState(false);
  const err = plan.err || rep.err;
  if (err) return <div className="fin-alert">Цифры не загрузились: {err}</div>;
  if (!plan.data || !rep.data) return <div className="card muted">Считаю рост…</div>;
  if (!plan.data.ok || !rep.data.ok) return <div className="fin-alert">Отчёт финансиста не прочитан: {plan.data.error ?? rep.data.error}</div>;
  const p = plan.data, r = rep.data;
  const isPct = metric === 'mpPct';
  const canSplit = ['rev', 'orders', 'mp', 'ebitda', 'np'].includes(metric);
  const finKey: Record<string, RepMetric> = { rev: 'revenue', orders: 'ordersRub', mp: 'margin', ebitda: 'ebitda', np: 'netProfit' };
  const factOf = (h: MonthPL, mp?: 'wb' | 'ozon'): number | null => {
    const mm = Number(h.ym.slice(5, 7));
    if (metric === 'equity') {
      const pts = p.bs.filter(b => b.date.slice(0, 7) === h.ym || b.date.slice(0, 7) === nextYm(h.ym));
      const after = p.bs.find(b => b.date >= `${nextYm(h.ym)}-01`); return (after ?? pts.slice(-1)[0])?.equity ?? null;
    }
    if (metric === 'mpPct') return h.rev ? h.mp / h.rev : null;
    const v = mp ? r.months[mm]?.[mp]?.[finKey[metric]] : r.months[mm]?.total?.[finKey[metric]];
    return v ?? null;
  };
  const planVal = (row: { rev: number; mp: number; ebitda: number; np: number; equity: number } | undefined): number | null => {
    if (!row) return null;
    if (metric === 'mpPct') return row.rev ? row.mp / row.rev : null;
    if (metric === 'orders') return null;
    return (row as any)[metric] ?? null;
  };
  const data: any[] = p.hist.map(h => {
    const pl = p.planOf[h.ym];
    return {
      ym: h.ym, x: ymLabel(h.ym), partial: !!h.partial,
      fact: split && canSplit ? null : factOf(h), wb: split ? factOf(h, 'wb') : null, ozon: split ? factOf(h, 'ozon') : null,
      plan: planVal(pl as any),
    };
  });
  for (const row of p.rows.base.slice(0, 6)) {
    const lo = p.rows.low.find(x => x.ym === row.ym), hi = p.rows.high.find(x => x.ym === row.ym);
    const v = planVal(row), vl = planVal(lo), vh = planVal(hi);
    data.push({ ym: row.ym, x: ymLabel(row.ym), fc: v, band: vl !== null && vh !== null ? [Math.min(vl, vh), Math.max(vl, vh)] : null });
  }
  const closed = p.hist.filter(h => !h.partial);
  const last = closed.slice(-1)[0], prev = closed.slice(-2)[0];
  const lastV = last ? factOf(last) : null, prevV = prev ? factOf(prev) : null;
  const lastPlan = last ? planVal(p.planOf[last.ym] as any) : null;
  const fmt = (v: number | null) => (isPct ? pct(v) : mln(v));
  const order = { r: 0, y: 1, g: 2 } as const;
  const word = { g: 'норма', y: 'внимание', r: 'плохо' } as const;

  return (
    <div className="fin-col">
      <div className="fin-bar">
        <div className="fin-seg fin-metric">{(Object.keys(G_LABEL) as GrowthMetric[]).map(k => <button key={k} className={metric === k ? 'on' : ''} onClick={() => setMetric(k)}>{G_LABEL[k]}</button>)}</div>
        {canSplit && <div className="fin-seg"><button className={!split ? 'on' : ''} onClick={() => setSplit(false)}>Всего</button><button className={split ? 'on' : ''} onClick={() => setSplit(true)}>WB и Ozon</button></div>}
      </div>
      <SrcLine finAt={r.changedAt[Number(r.today.slice(5, 7))] ?? r.readAt} extra="План — пунктир, пересчитывается в начале месяца по факту; полоса — от осторожного до смелого варианта." />
      <div className="fin-kpis">
        <div className="fin-kpi"><span className="l">{last ? cap(MONTHS[Number(last.ym.slice(5, 7)) - 1]) : 'Прошлый месяц'}</span><b>{fmt(lastV)}</b><span className="n">последний закрытый месяц</span></div>
        <div className="fin-kpi"><span className="l">К месяцу раньше</span><b className={lastV !== null && prevV !== null && lastV < prevV ? 'bad' : 'good'}>{lastV !== null && prevV ? (isPct ? `${((lastV - prevV) * 100).toFixed(1).replace('.', ',')} п.п.` : `${lastV >= prevV ? '+' : '−'}${Math.abs(Math.round((lastV / prevV - 1) * 100))} %`) : '—'}</b><span className="n">{prev ? MONTHS[Number(prev.ym.slice(5, 7)) - 1] : ''}: {fmt(prevV)}</span></div>
        <div className="fin-kpi"><span className="l">К плану</span><b>{lastV !== null && lastPlan ? (isPct ? `${((lastV - lastPlan) * 100).toFixed(1).replace('.', ',')} п.п.` : `${Math.round(lastV / lastPlan * 100)} %`) : '—'}</b><span className="n">{lastPlan ? `план ${fmt(lastPlan)}` : 'план ведём с декабря 2026'}</span></div>
      </div>
      <div className="card">
        <h2>Динамика: {G_LABEL[metric].toLowerCase()}</h2>
        <div className="fin-chart">
          <ResponsiveContainer width="100%" height={360}>
            <ComposedChart data={data} margin={{ top: 16, right: 16, bottom: 0, left: 0 }}>
              <defs><pattern id="finHatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="#d7dde5" /><line x1="0" y1="0" x2="0" y2="6" stroke="#9aa5b1" strokeWidth="2" /></pattern></defs>
              <CartesianGrid stroke="#e9edf2" vertical={false} />
              <XAxis dataKey="x" tick={{ fontSize: 15 }} tickLine={false} axisLine={false} />
              <YAxis tick={{ fontSize: 15 }} width={64} tickLine={false} axisLine={false} tickFormatter={isPct ? (v: number) => `${Math.round(v * 100)} %` : axisMln} label={isPct ? undefined : { value: 'млн ₽', angle: -90, position: 'insideLeft', fontSize: 15 }} />
              <Tooltip {...tip} formatter={(v: any, n: string) => [Array.isArray(v) ? `${fmt(v[0])} – ${fmt(v[1])}` : fmt(v), ({ fact: 'Факт', wb: 'WB', ozon: 'Ozon', plan: 'План', fc: 'Прогноз', band: 'Коридор' } as any)[n] ?? n]} />
              <ReferenceLine y={0} stroke="#c62828" strokeWidth={1} />
              <Area dataKey="band" stroke="none" fill={C.total} fillOpacity={0.1} isAnimationActive={false} />
              {!split && <Bar dataKey="fact" barSize={26} radius={[4, 4, 0, 0]} fill={C.total}>
                {data.map((d, i) => <Cell key={i} fill={d.partial ? 'url(#finHatch)' : (d.fact ?? 0) < 0 ? '#c62828' : C.total} />)}
              </Bar>}
              {split && <Line dataKey="wb" stroke={C.wb} strokeWidth={2.5} dot={{ r: 3 }} connectNulls />}
              {split && <Line dataKey="ozon" stroke={C.ozon} strokeWidth={2.5} dot={{ r: 3 }} connectNulls />}
              <Line dataKey="plan" stroke="#6b7280" strokeWidth={2} strokeDasharray="6 5" dot={false} connectNulls />
              <Line dataKey="fc" stroke={C.total} strokeWidth={2} strokeDasharray="6 5" dot={{ r: 3 }} connectNulls />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
        <div className="muted fin-note">Столбцы — факт финансиста, штриховка — месяц ещё не закрыт. Серый пунктир — план, каким он был в начале месяца; чёрный пунктир с полосой — прогноз на полгода вперёд.{metric === 'orders' ? ' Для заказов план не считается.' : ''}</div>
      </div>
      <div className="card">
        <h2>Диагностика роста</h2>
        {p.health.length === 0 ? <div className="muted">Для диагностики нужно хотя бы 3 закрытых месяца.</div> : (
          <ul className="fin-diag">{p.health.slice().sort((a, b) => order[a.level] - order[b.level]).map(s => (
            <li key={s.id}><span className={`fin-light ${s.level}`} aria-hidden /><div><b>{s.title}</b> — {s.value}<div className="muted">{s.text}</div></div><span className={`fin-lw ${s.level}`}>{word[s.level]}</span></li>
          ))}</ul>
        )}
      </div>
    </div>
  );
}
const nextYm = (ym: string) => { const [y, m] = ym.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };

// ═══ Баланс ═════════════════════════════════════════════════════════════════
export function BalanceTab() {
  const { data, err, reload } = useLoad<PlanResp>('/api/finance/plan');
  const [view, setView] = useState<'pass' | 'act'>('pass');
  const [edit, setEdit] = useState(false);
  if (err) return <div className="fin-alert">Баланс не загрузился: {err}</div>;
  if (!data) return <div className="card muted">Считаю баланс…</div>;
  if (!data.ok) return <div className="fin-alert">Баланс не прочитан: {data.error}</div>;
  const b = data.bs.slice(-1)[0];
  if (!b) return <div className="card muted">Финансист ещё не внёс баланс. Как только появится — здесь будет видно, сколько денег наших, а сколько чужих.</div>;
  const parts = [
    { k: 'own', l: 'Собственные деньги', v: b.equity, c: C.own },
    { k: 'credits', l: 'Кредиты', v: b.credits, c: C.credits },
    { k: 'investors', l: 'Займы инвесторов', v: b.investors, c: C.investors },
    { k: 'suppliers', l: 'Долг поставщикам', v: b.suppliers, c: C.suppliers },
    { k: 'taxes', l: 'Налоги к уплате', v: b.taxes, c: C.taxes },
    { k: 'other', l: 'Прочие долги', v: Math.max(0, b.liab - b.credits - b.investors - b.suppliers - b.taxes), c: C.other },
  ].filter(x => x.v >= 1000);
  const total = parts.reduce((s, x) => s + x.v, 0);
  const borrowed = total - b.equity;
  // ряд: факт — снимки баланса ближе к 1-му числу, план — базовый сценарий с коридором
  const factPts = data.bs.filter((x, i, arr) => i === arr.length - 1 || x.date.slice(0, 7) !== arr[i + 1]?.date.slice(0, 7));
  const series: any[] = factPts.map(x => ({ x: ddmm(x.date) + '.' + x.date.slice(2, 4), equity: x.equity, debt: x.credits + x.investors, stock: x.stock, recv: x.recvMp, cash: x.cash }));
  const lastFact = series.slice(-1)[0];
  if (lastFact) { lastFact.pEquity = lastFact.equity; lastFact.pDebt = lastFact.debt; lastFact.pStock = lastFact.stock; lastFact.pRecv = lastFact.recv; lastFact.pCash = lastFact.cash; lastFact.band = [lastFact.equity, lastFact.equity]; }
  for (const r of data.rows.base) {
    const lo = data.rows.low.find(x => x.ym === r.ym)!, hi = data.rows.high.find(x => x.ym === r.ym)!;
    series.push({ x: ymLabel(r.ym), pEquity: r.equity, pDebt: r.credits + r.investors, pStock: r.stock, pRecv: r.recv, pCash: r.cash, band: [Math.min(lo.equity, hi.equity), Math.max(lo.equity, hi.equity)], gap: r.gap > 0, ev: r.events });
  }
  const in12 = data.rows.base[11];
  const peakDebt = Math.max(...data.rows.base.map(r => r.credits + r.investors), b.credits + b.investors);
  const evRows = data.rows.base.filter(r => r.events.length);

  return (
    <div className="fin-col">
      <SrcLine finAt={null} extra={`Баланс финансиста на ${ddmm(b.date)}.${b.date.slice(0, 4)} (лист «BS»). План пересчитывается по факту в начале каждого месяца.`} />
      <div className="card fin-bal-top">
        <div className="fin-donut">
          <ResponsiveContainer width="100%" height={300}>
            <PieChart>
              <Pie data={parts} dataKey="v" nameKey="l" innerRadius="62%" outerRadius="96%" paddingAngle={1} startAngle={90} endAngle={-270} isAnimationActive={false}>
                {parts.map(x => <Cell key={x.k} fill={x.c} />)}
              </Pie>
              <Tooltip {...tip} formatter={(v: number, n: string) => [`${rub(v)} · ${pct(v / total, 0)}`, n]} />
            </PieChart>
          </ResponsiveContainer>
          <div className="fin-donut-c"><span>Собственные</span><b>{pct(b.equity / total, 0)}</b></div>
        </div>
        <div className="fin-bal-list">
          <div className="own"><i style={{ background: C.own }} /><span>Собственные деньги</span><b>{rub(b.equity)}</b><em>{pct(b.equity / total, 0)}</em></div>
          <div className="sub"><i /><span>Заёмные — {pct(borrowed / total, 0)}</span><b>{rub(borrowed)}</b><em /></div>
          {parts.filter(x => x.k !== 'own').map(x => <div key={x.k} className="part"><i style={{ background: x.c }} /><span>{x.l}</span><b>{rub(x.v)}</b><em>{pct(x.v / total, 0)}</em></div>)}
          <div className="tot"><i /><span>Всего в деле (активы)</span><b>{rub(b.assets)}</b><em /></div>
          <div className="muted fin-note">Деньги в деле: товар {mln(b.stock)}, ждём от площадок {mln(b.recvMp)}, на счетах {mln(b.cash)}.</div>
        </div>
      </div>

      <div className="fin-kpis">
        <div className="fin-kpi"><span className="l">Свои деньги через 12 мес.</span><b>{mln(in12?.equity)}</b><span className="n">{in12 ? `${in12.equity >= b.equity ? '+' : '−'}${Math.abs(Math.round((in12.equity / b.equity - 1) * 100))} % · ${ymLabel(in12.ym)}` : ''}</span></div>
        <div className="fin-kpi"><span className="l">Пик долга по плану</span><b>{mln(peakDebt)}</b><span className="n">кредиты + инвесторы</span></div>
        <div className={`fin-kpi ${data.need ? 'warnk' : ''}`}><span className="l">Нужно привлечь</span><b className={data.need ? 'bad' : 'good'}>{data.need ? mln(data.need.amount) : 'не нужно'}</b><span className="n">{data.need ? `с ${ymLabel(data.need.ym)} денег на счетах меньше ${mln(data.assumptions.minCash)}` : data.needLow ? `в осторожном варианте — ${mln(data.needLow.amount)} с ${ymLabel(data.needLow.ym)}` : 'деньги не падают ниже минимума'}</span></div>
      </div>

      <div className="card">
        <div className="fin-bar fin-bar-sp"><h2>Как растёт баланс</h2>
          <div className="fin-seg"><button className={view === 'pass' ? 'on' : ''} onClick={() => setView('pass')}>Чьи деньги</button><button className={view === 'act' ? 'on' : ''} onClick={() => setView('act')}>Где деньги</button></div>
        </div>
        <div className="fin-chart">
          <ResponsiveContainer width="100%" height={340}>
            <ComposedChart data={series} margin={{ top: 24, right: 16, bottom: 0, left: 0 }}>
              <CartesianGrid stroke="#e9edf2" vertical={false} />
              <XAxis dataKey="x" tick={{ fontSize: 15 }} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={18} />
              <YAxis tick={{ fontSize: 15 }} width={56} tickLine={false} axisLine={false} tickFormatter={axisMln} label={{ value: 'млн ₽', angle: -90, position: 'insideLeft', fontSize: 15 }} />
              <Tooltip {...tip} formatter={(v: any, n: string) => [Array.isArray(v) ? `${mln(v[0])} – ${mln(v[1])}` : mln(v), ({ equity: 'Свои (факт)', pEquity: 'Свои (план)', debt: 'Долг (факт)', pDebt: 'Долг (план)', band: 'Свои: коридор', stock: 'Товар', pStock: 'Товар (план)', recv: 'Ждём от площадок', pRecv: 'Ждём (план)', cash: 'На счетах', pCash: 'На счетах (план)' } as any)[n] ?? n]} />
              <ReferenceLine y={0} stroke="#c62828" />
              {lastFact && <ReferenceLine x={lastFact.x} stroke="#6b7280" strokeDasharray="3 3" label={{ value: 'сейчас', position: 'top', fontSize: 15, fill: '#6b7280' }} />}
              {evRows.map(r => <ReferenceLine key={r.ym} x={ymLabel(r.ym)} stroke="#9ca3af" strokeDasharray="2 4" label={{ value: r.events.map(e => `${e.amount >= 0 ? '▲' : '▼'} ${mln(Math.abs(e.amount))}`).join(' '), position: 'insideTopLeft', fontSize: 15, fill: '#374151' }} />)}
              {view === 'pass' ? <>
                <Area dataKey="band" stroke="none" fill={C.own} fillOpacity={0.12} isAnimationActive={false} />
                <Line dataKey="equity" stroke={C.own} strokeWidth={2.5} dot={{ r: 3 }} connectNulls />
                <Line dataKey="pEquity" stroke={C.own} strokeWidth={2} strokeDasharray="6 5" dot={false} connectNulls />
                <Line dataKey="debt" stroke={C.credits} strokeWidth={2} dot={{ r: 2 }} connectNulls />
                <Line dataKey="pDebt" stroke={C.credits} strokeWidth={1.5} strokeDasharray="6 5" dot={false} connectNulls />
              </> : <>
                <Line dataKey="stock" stroke="#6d28d9" strokeWidth={2.5} dot={{ r: 2 }} connectNulls />
                <Line dataKey="pStock" stroke="#6d28d9" strokeWidth={2} strokeDasharray="6 5" dot={false} connectNulls />
                <Line dataKey="recv" stroke={C.ozon} strokeWidth={2.5} dot={{ r: 2 }} connectNulls />
                <Line dataKey="pRecv" stroke={C.ozon} strokeWidth={2} strokeDasharray="6 5" dot={false} connectNulls />
                <Line dataKey="cash" stroke={C.own} strokeWidth={2.5} dot={{ r: 2 }} connectNulls />
                <Line dataKey="pCash" stroke={C.own} strokeWidth={2} strokeDasharray="6 5" dot={false} connectNulls />
              </>}
            </ComposedChart>
          </ResponsiveContainer>
        </div>
        <div className="fin-legend">
          {view === 'pass' ? <><span><i style={{ background: C.own }} />свои деньги</span><span><i style={{ background: C.credits }} />долг: кредиты + инвесторы</span><span><i className="band" />коридор: от осторожного до смелого</span></>
            : <><span><i style={{ background: '#6d28d9' }} />товар</span><span><i style={{ background: C.ozon }} />ждём от площадок</span><span><i style={{ background: C.own }} />на счетах (по плану — что останется)</span></>}
          <span className="muted">сплошная — факт, пунктир — план</span>
        </div>
        <div className="muted fin-note">Свои деньги растут на прибыль минус дивиденды. Долг падает по графикам кредитов и вкладов из «Календаря», растёт на новые займы (▲). «На счетах» в плане — то, что останется после товара и выплат площадок; если меньше минимума — нужно привлечь деньги или сократить закупку.</div>
      </div>

      <div className="card">
        <div className="fin-bar fin-bar-sp"><h2>Допущения плана</h2><button className="btn btn-sm" onClick={() => setEdit(!edit)}>{edit ? 'Свернуть' : 'Изменить'}</button></div>
        <Assume data={data} edit={edit} onSaved={() => { setEdit(false); void reload(); }} />
      </div>
    </div>
  );
}

function Assume({ data, edit, onSaved }: { data: PlanResp; edit: boolean; onSaved: () => void }) {
  const a = data.assumptions, d = data.defaults;
  const [f, setF] = useState(() => ({
    g: String(+(a.g * 100).toFixed(2)), mpPct: String(+(a.mpPct * 100).toFixed(1)), opex: String(Math.round(a.opex)), divPct: String(Math.round(a.divPct * 100)),
    minCash: String(Math.round(a.minCash)), stockMonths: String(a.stockMonths), seasonStrength: String(Math.round(a.seasonStrength * 100)),
  }));
  const [events, setEvents] = useState<FinEvent[]>(() => (data.inputs.events ?? []));
  const [msg, setMsg] = useState(''); const [busy, setBusy] = useState(false);
  const items: Array<[keyof typeof f, string, string]> = [
    ['g', 'Рост продаж в месяц, %', `по данным ${(d.g * 100).toFixed(1)} % (≈ +${Math.round(((1 + d.g) ** 12 - 1) * 100)} % в год)`],
    ['mpPct', 'Маржа, % выручки', `за 6 месяцев ${(d.mpPct * 100).toFixed(1)} %`],
    ['opex', 'Постоянные расходы в месяц, ₽', `за 3 месяца ${rub(d.opex)}, растут на 2 % в месяц`],
    ['divPct', 'Дивиденды, % чистой прибыли', 'сейчас 40 % (по 20 % каждому)'],
    ['minCash', 'Минимум денег на счетах, ₽', 'ниже — «нужно привлечь»'],
    ['stockMonths', 'Запас товара, месяцев продаж', `сейчас ${d.stockMonths}`],
    ['seasonStrength', 'Учитывать сезонность, %', 'история всего год — берём половину'],
  ];
  const show = (k: keyof typeof f) => k === 'opex' || k === 'minCash' ? rub(Number(f[k])) : k === 'stockMonths' ? f[k] : `${f[k]} %`;
  const save = async () => {
    setBusy(true); setMsg('');
    try {
      const inputs: PlanInputs = {
        g: Number(f.g) / 100, mpPct: Number(f.mpPct) / 100, opex: Number(f.opex), divPct: Number(f.divPct) / 100, minCash: Number(f.minCash),
        stockMonths: Number(f.stockMonths), seasonStrength: Number(f.seasonStrength) / 100, events,
      };
      await apiPost('/api/finance/plan/inputs', { inputs }); onSaved();
    } catch (e) { setMsg(errText(e)); } finally { setBusy(false); }
  };
  if (!edit) return (
    <div className="fin-assume">
      {items.map(([k, l]) => <div key={k}><span className="muted">{l}</span><b>{show(k)}</b></div>)}
      <div><span className="muted">Приходы займов и вкладов</span><b>{data.events.length ? data.events.map(e => `${ddmm(e.date)} ${mln(e.amount)}`).join(', ') : 'нет'}</b></div>
    </div>
  );
  return (
    <div className="fin-col">
      <div className="fin-assume edit">
        {items.map(([k, l, hint]) => (
          <label key={k}><span className="muted">{l}</span><input className="input" inputMode="decimal" value={f[k]} onChange={e => setF({ ...f, [k]: e.target.value.replace(',', '.') })} /><span className="fin-pct">{hint}</span></label>
        ))}
      </div>
      <div>
        <div className="fin-h3">Новые деньги в план (займы, вклады) — кроме тех, что уже в «Календаре»</div>
        {events.map((e, i) => (
          <div key={i} className="fin-ev">
            <input className="input" type="date" value={e.date} onChange={x => setEvents(events.map((y, j) => j === i ? { ...y, date: x.target.value } : y))} />
            <select className="input" value={e.kind} onChange={x => setEvents(events.map((y, j) => j === i ? { ...y, kind: x.target.value as FinEvent['kind'] } : y))}><option value="investor">вклад инвестора</option><option value="credit">кредит</option></select>
            <input className="input" inputMode="numeric" placeholder="сумма, ₽ (минус — возврат)" value={e.amount || ''} onChange={x => setEvents(events.map((y, j) => j === i ? { ...y, amount: Number(x.target.value.replace(/\s/g, '')) || 0 } : y))} />
            <input className="input" placeholder="подпись" value={e.label} onChange={x => setEvents(events.map((y, j) => j === i ? { ...y, label: x.target.value } : y))} />
            <button className="btn btn-sm" onClick={() => setEvents(events.filter((_, j) => j !== i))} aria-label="Убрать"><TrashIcon /></button>
          </div>
        ))}
        <button className="btn btn-sm" onClick={() => setEvents([...events, { date: data.today, kind: 'investor', amount: 0, label: '', source: 'manual' }])}><PlusIcon /> Добавить</button>
      </div>
      <div className="fin-bar"><button className="btn btn-primary" disabled={busy} onClick={() => void save()}>{busy ? 'Сохраняю…' : 'Сохранить и пересчитать'}</button>{msg && <span className="bad">{msg}</span>}</div>
    </div>
  );
}

// ═══ Налоги ═════════════════════════════════════════════════════════════════
export function TaxTab() {
  const { data, err, reload } = useLoad<TaxResp>('/api/finance/tax');
  const [edit, setEdit] = useState(false);
  if (err) return <div className="fin-alert">Налоги не загрузились: {err}</div>;
  if (!data) return <div className="card muted">Считаю налоги…</div>;
  if (!data.ok) return <div className="fin-alert">Не посчитать: {data.error}</div>;
  const s = data.settings;
  const curM = Number(data.today.slice(5, 7));
  const doneNow = data.fact.reduce<number>((x, v) => x + (v ?? 0), 0);
  const scaleMax = Math.max(data.totalBase, ...(s.vatSteps.map(x => x.from)), s.yearLimit ?? 0) * 1.05 || 1;
  const ticks = [...s.vatSteps.filter(x => x.from > 0 && x.pct > s.vatStartPct).map(x => ({ v: x.from, l: `${mln(x.from, 1)} · НДС ${x.pct} %` })), ...(s.yearLimit ? [{ v: s.yearLimit, l: `${mln(s.yearLimit, 1)} · конец УСН` }] : [])];
  const next = data.crossings[0];
  const daysTo = next ? Math.round((Date.parse(next.date) - Date.parse(data.today)) / 86_400_000) : null;
  const curVat = data.months[curM - 1]?.vatPct ?? s.vatStartPct;
  const tot = data.months.reduce((x, m) => ({ usn: x.usn + m.usn, vat: x.vat + m.vat, pu: x.pu + (m.planUsn ?? 0), pv: x.pv + (m.planVat ?? 0) }), { usn: 0, vat: 0, pu: 0, pv: 0 });

  return (
    <div className="fin-col">
      <div className="fin-src">
        <span className={`fin-src-tag ${data.source[curM - 1] === 'api' ? 'api' : 'fin'}`}><i />{cap(MONTHS[curM - 1])}: {data.source[curM - 1] === 'api' ? 'из кабинетов WB и Ozon' : 'из отчёта финансиста (данные кабинетов ещё догружаются)'}{data.doneDay ? `, по ${data.doneDay}.${String(curM).padStart(2, '0')}` : ''}</span>
        <span>База налога — сколько заплатили покупатели (цена после СПП) за выкупленный товар минус возвраты; отмены не входят. Закрытые месяцы — из отчёта финансиста.</span>
      </div>
      {next && daysTo !== null ? (
        <div className={daysTo <= s.warnDays || next.date.slice(0, 4) === data.today.slice(0, 4) ? 'fin-alert big' : 'fin-ok big'}>
          При таком темпе с учётом сезонности выручка перейдёт <b>{mln(next.amount, 1)}</b> примерно <b>{ddmm(next.date)}.{next.date.slice(0, 4)}</b> (через {daysTo} дн.) — {next.pct !== undefined ? `со следующего месяца НДС ${next.pct} %` : 'дальше УСН применять нельзя'}. Цены и договоры стоит пересчитать заранее.
        </div>
      ) : <div className="fin-ok big">До следующего порога в этом году не дойдём: прогноз на год — {mln(data.totalBase, 1)}. Сейчас НДС {curVat} %, УСН {s.usnPct} %.</div>}

      <div className="card">
        <h2>Сколько набрали за {data.year} год</h2>
        <div className="fin-tax-meter">
          <div className="bar">
            <div className="fill" style={{ width: `${Math.min(100, doneNow / scaleMax * 100)}%` }} />
            <div className="fc" style={{ left: `${Math.min(100, doneNow / scaleMax * 100)}%`, width: `${Math.max(0, Math.min(100, data.totalBase / scaleMax * 100) - doneNow / scaleMax * 100)}%` }} />
            {ticks.map(t => <span key={t.v} className="fin-tax-tick" style={{ left: `${Math.min(100, t.v / scaleMax * 100)}%` }}><em>{t.l}</em></span>)}
          </div>
          <div className="fin-progress-l"><span>Набрано <b>{mln(doneNow, 1)}</b>{data.doneDay ? ` (по ${data.doneDay}.${String(curM).padStart(2, '0')})` : ''}</span><span>Прогноз на год <b>{mln(data.totalBase, 1)}</b></span></div>
        </div>
      </div>

      <div className="card">
        <h2>Налог по месяцам — план и факт</h2>
        <div className="fin-scroll">
          <table className="fin-table fin-tax-table">
            <thead><tr><th>Месяц</th><th className="r">База налога</th><th className="r">НДС</th><th className="r">Налог — план</th><th className="r">Налог — факт</th><th className="r">Разница</th></tr></thead>
            <tbody>{data.months.map(m => {
              const plan = m.planUsn !== null && m.planVat !== null ? m.planUsn + m.planVat : null;
              const fact = m.usn + m.vat;
              const isFc = m.kind === 'forecast' && m.m >= curM;
              return (
                <tr key={m.m} className={isFc ? 'fc' : ''}>
                  <td><b>{cap(MONTHS[m.m - 1])}</b>{m.kind === 'partial' && <span className="fin-pill fc">неполный</span>}{isFc && <span className="fin-pill plan">прогноз</span>}<span className="fin-pct">{data.source[m.m - 1] === 'api' ? 'из кабинетов' : data.source[m.m - 1] === 'fin' ? 'финансист' : ''}</span></td>
                  <td className="r">{rub(m.base)}<span className="fin-pct">с начала года {mln(m.cum, 1)}</span></td>
                  <td className="r">{m.vatPct} %</td>
                  <td className="r muted">{plan === null ? '—' : rub(plan)}{plan !== null && <span className="fin-pct">УСН {nf0.format(Math.round(m.planUsn!))} · НДС {nf0.format(Math.round(m.planVat!))}</span>}</td>
                  <td className="r">{isFc ? <span className="muted">{rub(fact)}</span> : <b>{rub(fact)}</b>}<span className="fin-pct">УСН {nf0.format(Math.round(m.usn))} · НДС {nf0.format(Math.round(m.vat))}</span></td>
                  <td className={`r ${plan !== null && !isFc && fact > plan ? 'bad' : ''}`}>{plan === null || isFc ? '—' : `${fact >= plan ? '+' : '−'}${nf0.format(Math.abs(Math.round(fact - plan)))} ₽`}</td>
                </tr>
              );
            })}
              <tr className="tot"><td><b>Итого за год</b></td><td className="r"><b>{rub(data.totalBase)}</b></td><td /><td className="r muted">{rub(tot.pu + tot.pv)}</td><td className="r"><b>{rub(tot.usn + tot.vat)}</b><span className="fin-pct">УСН {nf0.format(Math.round(tot.usn))} · НДС {nf0.format(Math.round(tot.vat))}</span></td><td /></tr>
            </tbody>
          </table>
        </div>
        <div className="muted fin-note">НДС считается «внутри цены»: база × {curVat}/{100 + curVat}; УСН — с базы без НДС (так считает финансист, ноябрь совпал до рубля). План месяца запоминается в его начале; для месяцев до декабря 2026 плана нет. Будущие месяцы — прогноз по темпу и сезонности, в «Всего» за год входят.</div>
      </div>

      <div className="card">
        <div className="fin-bar fin-bar-sp"><h2>Ставки и пороги</h2><button className="btn btn-sm" onClick={() => setEdit(!edit)}>{edit ? 'Свернуть' : 'Изменить'}</button></div>
        {edit ? <TaxForm s={s} onSaved={() => { setEdit(false); void reload(); }} /> : (
          <div className="fin-assume">
            <div><span className="muted">УСН</span><b>{s.usnPct} %</b></div>
            <div><span className="muted">НДС с 1 января</span><b>{s.vatStartPct} %</b></div>
            {s.vatSteps.map((st, i) => <div key={i}><span className="muted">{mln(st.from, 1)} – {st.to === null ? 'и выше' : mln(st.to, 1)}</span><b>НДС {st.pct} %</b></div>)}
            <div><span className="muted">Лимит на год</span><b>{s.yearLimit ? mln(s.yearLimit, 1) : 'не задан'}</b></div>
            <div><span className="muted">Предупреждать за</span><b>{s.warnDays} дн.</b></div>
          </div>
        )}
        <div className="muted fin-note">По закону на 2026: до 20 млн — без НДС, 20–272,5 млн — 5 %, 272,5–490,5 млн — 7 % (со следующего месяца после порога), выше 490,5 млн — конец УСН. Порог можно поменять здесь, если финансист скажет иначе.</div>
      </div>
    </div>
  );
}

function TaxForm({ s, onSaved }: { s: TaxSettings; onSaved: () => void }) {
  const [usn, setUsn] = useState(String(s.usnPct)); const [vs, setVs] = useState(String(s.vatStartPct));
  const [steps, setSteps] = useState<Array<{ from: string; to: string; pct: string }>>(s.vatSteps.map(x => ({ from: String(x.from / 1e6), to: x.to === null ? '' : String(x.to / 1e6), pct: String(x.pct) })));
  const [lim, setLim] = useState(s.yearLimit ? String(s.yearLimit / 1e6) : ''); const [warn, setWarn] = useState(String(s.warnDays));
  const [msg, setMsg] = useState(''); const [busy, setBusy] = useState(false);
  const num = (v: string) => Number(v.replace(',', '.').replace(/\s/g, ''));
  const save = async () => {
    setBusy(true); setMsg('');
    try {
      const vatSteps: VatStep[] = steps.filter(x => x.from !== '').map(x => ({ from: Math.round(num(x.from) * 1e6), to: x.to === '' ? null : Math.round(num(x.to) * 1e6), pct: num(x.pct) }));
      await apiPost('/api/finance/tax/settings', { settings: { usnPct: num(usn), vatStartPct: num(vs), vatSteps, yearLimit: lim === '' ? null : Math.round(num(lim) * 1e6), warnDays: num(warn) } });
      onSaved();
    } catch (e) { setMsg(errText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="fin-col">
      <div className="fin-assume edit">
        <label><span className="muted">УСН, %</span><input className="input" inputMode="decimal" value={usn} onChange={e => setUsn(e.target.value)} /></label>
        <label><span className="muted">НДС с 1 января, %</span><input className="input" inputMode="decimal" value={vs} onChange={e => setVs(e.target.value)} /><span className="fin-pct">по доходу прошлого года</span></label>
        <label><span className="muted">Лимит на год, млн ₽</span><input className="input" inputMode="decimal" value={lim} onChange={e => setLim(e.target.value)} /></label>
        <label><span className="muted">Предупреждать за, дней</span><input className="input" inputMode="numeric" value={warn} onChange={e => setWarn(e.target.value)} /></label>
      </div>
      <div>
        <div className="fin-h3">Ступени НДС (накопленная с 1 января база, млн ₽)</div>
        <div className="fin-tax-steps">
          <span className="muted">от</span><span className="muted">до</span><span className="muted">НДС, %</span><span />
          {steps.map((x, i) => (
            <Fragment key={i}>
              <input className="input" inputMode="decimal" value={x.from} onChange={e => setSteps(steps.map((y, j) => j === i ? { ...y, from: e.target.value } : y))} />
              <input className="input" inputMode="decimal" placeholder="и выше" value={x.to} onChange={e => setSteps(steps.map((y, j) => j === i ? { ...y, to: e.target.value } : y))} />
              <input className="input" inputMode="decimal" value={x.pct} onChange={e => setSteps(steps.map((y, j) => j === i ? { ...y, pct: e.target.value } : y))} />
              <button className="btn btn-sm" onClick={() => setSteps(steps.filter((_, j) => j !== i))} aria-label="Убрать ступень"><TrashIcon /></button>
            </Fragment>
          ))}
        </div>
        <button className="btn btn-sm" onClick={() => setSteps([...steps, { from: '', to: '', pct: '' }])}><PlusIcon /> ступень</button>
      </div>
      <div className="fin-bar"><button className="btn btn-primary" disabled={busy} onClick={() => void save()}>{busy ? 'Сохраняю…' : 'Сохранить'}</button>{msg && <span className="bad">{msg}</span>}</div>
    </div>
  );
}

