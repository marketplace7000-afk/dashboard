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
import type { Crossing, TaxMonth, TaxRegime, TaxSettings, VatStep } from '../../shared/finTax';
import { STATUS_LABEL, type Forecast, type ForecastParams } from '../../shared/finForecast';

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
  /** Прогноз по категориям (31.12.2026); null — не посчитался, тогда в плане старый общий тренд. */
  forecast: (Forecast & { failed: string[]; defaults: ForecastParams }) | null;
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
type RangeResp = { ok: boolean; error?: string; today: string; from: string; to: string; year: number; share: Record<number, number>; api: { wb: ApiMp; ozon: ApiMp }; failed: string[] };
type Mode = 'month' | 'ytd' | 'range';
const isIso = (x: string) => /^\d{4}-\d{2}-\d{2}$/.test(x);
const dmy = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;

export function ItogiTab() {
  const { data, err, busy, reload } = useLoad<ReportResp>('/api/finance/report');
  const [m, setM] = useState<number | null>(null);
  const [mode, setMode] = useState<Mode>('month');
  const [from, setFrom] = useState(''); const [to, setTo] = useState('');
  const [rng, setRng] = useState<RangeResp | null>(null); const [rngErr, setRngErr] = useState(''); const [rngBusy, setRngBusy] = useState(false);
  useEffect(() => {
    if (mode !== 'range' || !isIso(from) || !isIso(to)) return;
    let alive = true; setRngBusy(true);
    apiGet<RangeResp>(`/api/finance/report/range?from=${from}&to=${to}`)
      .then(r => { if (alive) { setRng(r.data); setRngErr(''); } })
      .catch(e => { if (alive) setRngErr(errText(e)); })
      .finally(() => { if (alive) setRngBusy(false); });
    return () => { alive = false; };
  }, [mode, from, to]);
  if (err) return <div className="fin-alert">Цифры не загрузились: {err}. Обновите страницу через минуту.</div>;
  if (!data) return <div className="card muted">Загружаю отчёт финансиста и кабинеты…</div>;
  if (!data.ok) return <div className="fin-alert">Отчёт финансиста не прочитан: {data.error}</div>;
  const curM = Number(data.today.slice(5, 7));
  const maxM = Number(data.today.slice(0, 4)) > data.year ? 12 : curM;
  const sel = m ?? maxM;
  const isRange = mode === 'range';
  const rOk = isRange && rng?.ok ? rng : null;
  const fromV = from || `${data.today.slice(0, 8)}01`, toV = to || data.today;
  const minD = `${data.year}-01-01`, maxD = Number(data.today.slice(0, 4)) > data.year ? `${data.year}-12-31` : data.today;
  const setRange = (f: string, t: string) => { setFrom(f); setTo(t); setMode('range'); };
  // какие месяцы финансиста входят и какой долей (у месяца и «с начала года» — целиком)
  const pieces: Array<[number, number]> = isRange
    ? (rOk ? Object.entries(rOk.share).map(([k, v]) => [Number(k), v] as [number, number]) : [])
    : mode === 'ytd' ? Array.from({ length: sel }, (_, i) => [i + 1, 1] as [number, number]) : [[sel, 1]];
  const months = pieces.map(x => x[0]);
  const isCur = !isRange && sel === curM && Number(data.today.slice(0, 4)) === data.year;

  const fin = (k: RepMetric, mp: 'wb' | 'ozon' | 'total') => pieces.reduce<number | null>((s, [mm, sh]) => {
    const v = data.months[mm]?.[mp]?.[k]; return v === undefined || !sh ? s : (s ?? 0) + v * sh;
  }, null);
  // продажи: из кабинетов, если там период есть целиком, иначе — из отчёта финансиста
  const sales = (apiK: keyof ApiMp, finK: RepMetric) => {
    const src = new Set<string>();
    const one = (mp: 'wb' | 'ozon'): number | null => {
      if (isRange) {
        const a = rOk?.api[mp]?.[apiK] as number | null | undefined;
        if (a !== null && a !== undefined) { src.add('api'); return a; }
        const f = fin(finK, mp); if (f !== null) src.add('fin'); return f;
      }
      return months.reduce<number | null>((s, mm) => {
        const a = data.api[mm]?.[mp]?.[apiK] as number | null | undefined;
        if (a !== null && a !== undefined) { src.add('api'); return (s ?? 0) + a; }
        const f = data.months[mm]?.[mp]?.[finK];
        if (f !== undefined) { src.add('fin'); return (s ?? 0) + f; }
        return s;
      }, null);
    };
    const wb = one('wb'), ozon = one('ozon');
    const cell: Cell3 = { wb, ozon, total: wb === null && ozon === null ? null : (wb ?? 0) + (ozon ?? 0) };
    return { cell, src: src.size === 2 ? 'кабинеты и финансист' : src.has('api') ? 'кабинеты WB и Ozon' : 'отчёт финансиста' };
  };
  // «Всего» прибыли — итог финансиста: в нём есть расходы, не разнесённые по площадкам (ФОТ, косвенные)
  const finCell = (k: RepMetric): Cell3 => { const wb = fin(k, 'wb'), ozon = fin(k, 'ozon'), t = fin(k, 'total'); return { wb, ozon, total: t ?? (wb === null && ozon === null ? null : (wb ?? 0) + (ozon ?? 0)) }; };
  const unalloc = (c: Cell3) => (c.total === null ? 0 : c.total - (c.wb ?? 0) - (c.ozon ?? 0));
  const finRev = finCell('revenue');
  const ordersCnt = sales('ordersCnt', 'ordersCnt'), ordersRub = sales('ordersRub', 'ordersRub');
  const rev = sales('rev', 'revenue'), revB = sales('revBuyer', 'taxBase');
  // Прибыль лесенкой (решение владельца 17.12): каждый итог = итог выше + вычет между ними.
  // Вычеты — разницы соседних итогов финансиста, поэтому всё сходится до рубля.
  const mpC = finCell('margin'), matC = finCell('marginAfterTax'), ebC = finCell('ebitda'), npC = finCell('netProfit');
  const minus = (a: Cell3, b: Cell3): Cell3 => {
    const d = (x: number | null, y: number | null) => (x === null || y === null ? null : x - y);
    return { wb: d(a.wb, b.wb), ozon: d(a.ozon, b.ozon), total: d(a.total, b.total) };
  };
  const common = unalloc(ebC) - unalloc(matC);
  const np = npC.total;
  const divD = fin('divD', 'total'), divA = fin('divA', 'total'), retFin = fin('retained', 'total');
  // нераспределённая = чистая прибыль − дивиденды; если у финансиста иначе — одна строка под таблицей
  const ret = np === null ? null : np - (divD ?? 0) - (divA ?? 0);
  const retGap = ret !== null && retFin !== null && Math.abs(ret - retFin) > 1000 ? retFin - ret : 0;
  const lastM = months.length ? Math.max(...months) : sel;
  const apiTo = isRange ? ([rOk?.api.wb.revTo, rOk?.api.ozon.revTo].filter(Boolean).sort()[0] ?? null) : ([data.api[lastM]?.wb.revTo, data.api[lastM]?.ozon.revTo].filter(Boolean).sort()[0] ?? null);
  const finChanged = data.changedAt[lastM] ?? null;
  const finEmpty = mode === 'month' && !data.filled.includes(sel);
  const share = (v: number | null, base: number | null) => (v === null || !base ? '' : pct(v / base));
  const partial = isRange ? pieces.filter(([, sh]) => sh > 0 && sh < 0.999).map(([mm]) => MONTHS[mm - 1]) : [];
  const notIn = isRange ? pieces.filter(([, sh]) => sh === 0).map(([mm]) => MONTHS[mm - 1]) : [];

  // полоска под суммой: её длина — тот же процент, что подписан под цифрой (17.12, просьба владельца)
  const bar = (frac: number | null | undefined, mp: keyof Cell3) => (frac === null || frac === undefined || !Number.isFinite(frac) ? null
    : <span className={`fin-cbar ${mp} ${frac < 0 ? 'neg' : ''}`}><i style={{ width: `${Math.min(100, Math.abs(frac) * 100)}%` }} /></span>);
  const ratio = (v: number | null, base: number | null) => (v === null || !base ? null : v / base);
  const row3 = (label: string, c: Cell3, sub: (mp: keyof Cell3) => string, hint?: string, frac?: (mp: keyof Cell3) => number | null) => (
    <tr>
      <td><span className="fin-rl">{label}</span>{hint && <span className="fin-pct">{hint}</span>}</td>
      {(['wb', 'ozon', 'total'] as const).map(mp => (
        <td key={mp} className={`c col-${mp} ${(c[mp] ?? 0) < 0 ? 'bad' : ''}`}><b>{rub(c[mp])}</b>{frac && bar(frac(mp), mp)}<span className="fin-pct">{sub(mp)}</span></td>
      ))}
    </tr>
  );
  const MP3 = ['wb', 'ozon', 'total'] as const;
  // итог лесенки: крупно, с долей от выручки
  const res = (label: string, c: Cell3, cls = '', sub?: (v: number | null) => string) => (
    <tr className={`fin-step ${cls}`}>
      <td><span className="fin-rl">{label}</span></td>
      {MP3.map(mp => c[mp] === null && cls === 'last' && mp !== 'total' ? <td key={mp} className={`c col-${mp} muted`}>—</td> : (
        <td key={mp} className={`c col-${mp} ${(c[mp] ?? 0) < 0 ? 'bad' : ''}`}><b>{rub(c[mp])}</b>{bar(sub ? ratio(c[mp], np) : ratio(c[mp], finRev[mp]), mp)}
          <span className="fin-pct">{sub ? sub(c[mp]) : share(c[mp], finRev[mp]) && `${share(c[mp], finRev[mp])} от выручки`}</span></td>
      ))}
    </tr>
  );
  // вычет между итогами: со знаком, мельче
  const ded = (label: string, c: Cell3, hint?: string) => (
    <tr className="fin-ded">
      <td><span className="fin-rl">{label}</span>{hint && <span className="fin-pct">{hint}</span>}</td>
      {MP3.map(mp => <td key={mp} className={`c col-${mp}`}>{c[mp] === null ? <span className="muted">—</span> : `${c[mp]! > 0 ? '+' : c[mp]! < 0 ? '−' : ''}${nf0.format(Math.abs(Math.round(c[mp]!)))} ₽`}</td>)}
    </tr>
  );
  const takeaways: string[] = [];
  const mpT = fin('margin', 'total'), revT = fin('revenue', 'total');
  if (mpT !== null && revT) takeaways.push(`Маржа ${pct(mpT / revT, 0)}`);
  if (finRev.ozon !== null && finRev.total) takeaways.push(`Ozon — ${pct((finRev.ozon ?? 0) / finRev.total, 0)} выручки`);
  const tax = (fin('vat', 'total') ?? 0) + (fin('usn', 'total') ?? 0);
  if (tax && revT) takeaways.push(`Налоги — ${pct(tax / revT)} выручки`);
  if (np !== null && revT) takeaways.push(`Чистыми — ${pct(np / revT)}`);
  const rF = rOk?.from ?? fromV, rT = rOk?.to ?? toV;
  const title = isRange ? `${rF.slice(0, 4) === rT.slice(0, 4) ? ddmm(rF) : dmy(rF)} – ${dmy(rT)}` : `${mode === 'ytd' ? `Январь–${MONTHS[sel - 1]}` : cap(MONTHS[sel - 1])} ${data.year}`;

  return (
    <div className="fin-col">
      <div className="fin-bar fin-itogi-bar">
        <div className="fin-month">
          {!isRange && <button className="btn btn-sm" disabled={sel <= 1} onClick={() => setM(sel - 1)} aria-label="Прошлый месяц"><CaretLeftIcon /></button>}
          <h2>{title}</h2>
          {!isRange && <button className="btn btn-sm" disabled={sel >= maxM} onClick={() => setM(sel + 1)} aria-label="Следующий месяц"><CaretRightIcon /></button>}
        </div>
        <div className="fin-seg">
          <button className={mode === 'month' ? 'on' : ''} onClick={() => setMode('month')}>Месяц</button>
          <button className={mode === 'ytd' ? 'on' : ''} onClick={() => setMode('ytd')}>С начала года</button>
          <button className={isRange ? 'on' : ''} onClick={() => setRange(fromV, toV)}>Свой период</button>
        </div>
        {isRange && <div className="fin-range on">
          <span>с</span><input className="input" type="date" min={minD} max={maxD} value={fromV} onChange={e => { if (e.target.value) setRange(e.target.value, toV); }} aria-label="Начало периода" />
          <span>по</span><input className="input" type="date" min={minD} max={maxD} value={toV} onChange={e => { if (e.target.value) setRange(fromV, e.target.value); }} aria-label="Конец периода" />
        </div>}
        <button className="btn btn-sm" disabled={busy} onClick={() => void reload('/api/finance/report?force=1')} title="Обновить — перечитать отчёт финансиста сейчас" aria-label="Обновить"><ArrowClockwiseIcon className={busy || rngBusy ? 'spin' : ''} />{isRange ? '' : ' Обновить'}</button>
      </div>
      <SrcLine apiAt={apiTo} finAt={finChanged} />
      {data.error && <div className="fin-alert">Отчёт финансиста сейчас не читается ({data.error}) — показана копия от {atText(data.readAt)}.</div>}
      {data.missing.length > 0 && <div className="fin-alert">В отчёте финансиста не нашёл пункты: {data.missing.join(', ')}. Возможно, их переименовали.</div>}
      {data.failed.length > 0 && <div className="fin-alert">Не прочитано: {data.failed.join('; ')}.</div>}
      {isRange && rngErr && <div className="fin-alert">Период не посчитан: {rngErr}</div>}
      {isRange && rng && !rng.ok && <div className="fin-alert">Период не посчитан: {rng.error}</div>}
      {rOk && rOk.failed.length > 0 && <div className="fin-alert">Не прочитано: {rOk.failed.join('; ')}.</div>}
      {finEmpty && <div className="fin-ok">За этот месяц финансист ещё не внёс отчёт — показываем только заказы и выручку.</div>}
      {partial.length > 0 && <div className="fin-ok">Прибыль финансист ведёт по месяцам. За неполный {partial.join(', ')} она взята долей по дням — это оценка; продажи — точно за выбранные даты.</div>}
      {notIn.length > 0 && <div className="fin-ok">За {notIn.join(', ')} финансист ещё не внёс прибыль — в периоде её нет, продажи есть.</div>}

      <div className={`card ${isRange && rngBusy ? 'fin-loading' : ''}`}>
        <div className="fin-scroll fin-white">
          <table className="fin-table fin-sum-table">
            <thead><tr><th>Показатель</th>
              <th className="c mp col-wb" style={{ ['--mp' as string]: C.wb }}>WB</th><th className="c mp col-ozon" style={{ ['--mp' as string]: C.ozon }}>Ozon</th><th className="c mp col-total" style={{ ['--mp' as string]: C.total }}>Всего</th></tr></thead>
            <tbody>
              <tr className="fin-grp"><td colSpan={4}>Продажи{isCur && mode === 'month' ? ' — на сегодня' : ''}</td></tr>
              {row3('Заказы', ordersRub.cell, mp => ordersCnt.cell[mp] === null ? '' : `${nf0.format(ordersCnt.cell[mp]!)} шт`, `все заказы, включая будущие отмены · ${ordersRub.src}`, mp => ratio(ordersRub.cell[mp], ordersRub.cell.total))}
              {row3('Выручка после возвратов', rev.cell, mp => share(rev.cell[mp], rev.cell.total) && `${share(rev.cell[mp], rev.cell.total)} всей выручки`, `по цене продавца, до СПП и скидок площадки · ${rev.src}`, mp => ratio(rev.cell[mp], rev.cell.total))}
              {row3('Выручка после СПП', revB.cell, mp => share(revB.cell[mp], rev.cell[mp]) && `${share(revB.cell[mp], rev.cell[mp])} от выручки до СПП`, `сколько заплатили покупатели — база налога · ${revB.src}`, mp => ratio(revB.cell[mp], rev.cell[mp]))}
              <tr className="fin-grp"><td colSpan={4}>Прибыль — каждая строка = строка выше минус вычет · финансист{finChanged ? `, менялся ${ddmm(finChanged.slice(0, 10))}` : ''}</td></tr>
              {res('Маржинальная прибыль', mpC)}
              {ded('Налоги — УСН и НДС', minus(matC, mpC))}
              {res('Маржа после налога', matC)}
              {ded('Расходы компании', minus(ebC, matC), Math.abs(common) > 1000 ? `во «Всего» — с общими ${mln(Math.abs(common), 1)}: зарплаты, офис` : undefined)}
              {res('Операционная прибыль (EBITDA)', ebC)}
              {ded('Проценты по займам и прочее', minus(npC, ebC))}
              {res('Чистая прибыль', npC, 'key')}
              {ded('Дивиденды Дмитрия', { wb: null, ozon: null, total: divD === null ? null : -divD })}
              {ded('Дивиденды Александра', { wb: null, ozon: null, total: divA === null ? null : -divA })}
              {res('Нераспределённая прибыль', { wb: null, ozon: null, total: ret }, 'last', v => share(v, np) && `${share(v, np)} чистой прибыли`)}
            </tbody>
          </table>
        </div>
        {takeaways.length > 0 && <div className="fin-takeaways">{takeaways.join(' · ')}</div>}
        {retGap !== 0 && <div className="fin-note bad">У финансиста нераспределённая прибыль {rub(retFin)} — на {mln(Math.abs(retGap), 2)} {retGap > 0 ? 'больше' : 'меньше'}, чем чистая прибыль минус дивиденды. Стоит уточнить у него.</div>}
        <div className="muted fin-note">Проценты — от выручки после возвратов (по цене продавца, до СПП) той же площадки. Дивиденды — по бизнесу целиком, поэтому у WB и Ozon лесенка кончается на чистой прибыли.</div>
      </div>
    </div>
  );
}

// ═══ Рост ═══════════════════════════════════════════════════════════════════
type GrowthMetric = 'rev' | 'orders' | 'mp' | 'ebitda' | 'np' | 'equity' | 'mpPct' | 'all';
type OneMetric = Exclude<GrowthMetric, 'all'>;
const G_LABEL: Record<GrowthMetric, string> = { rev: 'Выручка', orders: 'Заказы, ₽', mp: 'Маржа', ebitda: 'EBITDA', np: 'Чистая прибыль', equity: 'Свои деньги', mpPct: 'Маржа, %', all: 'Всё вместе' };
const ALL_SERIES: Array<{ k: OneMetric; c: string }> = [
  { k: 'orders', c: '#94a3b8' }, { k: 'rev', c: '#121820' }, { k: 'mp', c: '#7c3aed' }, { k: 'np', c: '#16a34a' }, { k: 'equity', c: '#0891b2' },
];
const HORIZONS = [6, 12, 18] as const;

export function GrowthTab() {
  const plan = useLoad<PlanResp>('/api/finance/plan');
  const rep = useLoad<ReportResp>('/api/finance/report');
  const [metric, setMetric] = useState<GrowthMetric>('rev');
  const [split, setSplit] = useState(false);
  const [horizon, setHorizon] = useState<number>(12);
  const err = plan.err || rep.err;
  if (err) return <div className="fin-alert">Цифры не загрузились: {err}</div>;
  if (!plan.data || !rep.data) return <div className="card muted">Считаю рост…</div>;
  if (!plan.data.ok || !rep.data.ok) return <div className="fin-alert">Отчёт финансиста не прочитан: {plan.data.error ?? rep.data.error}</div>;
  const p = plan.data, r = rep.data;
  const isAll = metric === 'all';
  const km: OneMetric = isAll ? 'rev' : metric;
  const isPct = km === 'mpPct';
  const canSplit = ['rev', 'orders', 'mp', 'ebitda', 'np'].includes(metric);
  const finKey: Record<string, RepMetric> = { rev: 'revenue', orders: 'ordersRub', mp: 'margin', ebitda: 'ebitda', np: 'netProfit' };
  const factOf = (h: MonthPL, met: OneMetric, mp?: 'wb' | 'ozon'): number | null => {
    const mm = Number(h.ym.slice(5, 7));
    if (met === 'equity') {
      const pts = p.bs.filter(b => b.date.slice(0, 7) === h.ym || b.date.slice(0, 7) === nextYm(h.ym));
      const after = p.bs.find(b => b.date >= `${nextYm(h.ym)}-01`); return (after ?? pts.slice(-1)[0])?.equity ?? null;
    }
    if (met === 'mpPct') return h.rev ? h.mp / h.rev : null;
    const v = mp ? r.months[mm]?.[mp]?.[finKey[met]] : r.months[mm]?.total?.[finKey[met]];
    return v ?? null;
  };
  const planVal = (row: { rev: number; mp: number; ebitda: number; np: number; equity: number } | undefined, met: OneMetric): number | null => {
    if (!row) return null;
    if (met === 'mpPct') return row.rev ? row.mp / row.rev : null;
    if (met === 'orders') return (row as PlanRow).orders ?? null;
    return (row as any)[met] ?? null;
  };
  const data: any[] = p.hist.map(h => {
    const o: any = { ym: h.ym, x: ymLabel(h.ym), partial: !!h.partial };
    // неполный текущий месяц на общем графике дал бы ложный провал — его там нет
    if (isAll) { for (const sr of ALL_SERIES) o[sr.k] = h.partial ? null : factOf(h, sr.k); return o; }
    o.fact = split && canSplit ? null : factOf(h, km);
    o.wb = split ? factOf(h, km, 'wb') : null; o.ozon = split ? factOf(h, km, 'ozon') : null;
    o.plan = planVal(p.planOf[h.ym] as any, km);
    return o;
  });
  const fcRows = p.rows.base.slice(0, horizon);
  for (const row of fcRows) {
    const o: any = { ym: row.ym, x: ymLabel(row.ym) };
    if (isAll) { for (const sr of ALL_SERIES) o[`fc_${sr.k}`] = planVal(row, sr.k); data.push(o); continue; }
    const lo = p.rows.low.find(x => x.ym === row.ym), hi = p.rows.high.find(x => x.ym === row.ym);
    const v = planVal(row, km), vl = planVal(lo, km), vh = planVal(hi, km);
    o.fc = v; o.band = vl !== null && vh !== null ? [Math.min(vl, vh), Math.max(vl, vh)] : null;
    data.push(o);
  }
  // прогноз продолжает линию от последнего закрытого месяца — без разрыва
  const lastHist = data.slice(0, p.hist.length).reverse().find(d => !d.partial);
  if (lastHist) {
    if (isAll) { for (const sr of ALL_SERIES) lastHist[`fc_${sr.k}`] = lastHist[sr.k]; }
    // за неполным месяцем линия прогноза не тянется от прошлого — иначе она «перепрыгивает» его
    else if (!split && lastHist.fact !== null && lastHist === data[p.hist.length - 1]) lastHist.fc = lastHist.fact;
  }
  const closed = p.hist.filter(h => !h.partial);
  const last = closed.slice(-1)[0], prev = closed.slice(-2)[0];
  const lastV = last ? factOf(last, km) : null, prevV = prev ? factOf(prev, km) : null;
  const lastPlan = last ? planVal(p.planOf[last.ym] as any, km) : null;
  const fmt = (v: number | null) => (isPct ? pct(v) : mln(v));
  const order = { r: 0, y: 1, g: 2 } as const;
  const word = { g: 'норма', y: 'внимание', r: 'плохо' } as const;
  const names: Record<string, string> = { fact: 'Факт', wb: 'WB', ozon: 'Ozon', plan: 'План', fc: 'Прогноз', band: 'Коридор' };
  for (const sr of ALL_SERIES) { names[sr.k] = G_LABEL[sr.k]; names[`fc_${sr.k}`] = `${G_LABEL[sr.k]} — прогноз`; }
  const lastFc = fcRows.slice(-1)[0];
  const tick = { fontSize: 18, fill: '#374151' };

  return (
    <div className="fin-col">
      <div className="fin-bar">
        <div className="fin-seg fin-metric">{(Object.keys(G_LABEL) as GrowthMetric[]).map(k => <button key={k} className={metric === k ? 'on' : ''} onClick={() => setMetric(k)}>{G_LABEL[k]}</button>)}</div>
        {canSplit && <div className="fin-seg"><button className={!split ? 'on' : ''} onClick={() => setSplit(false)}>Всего</button><button className={split ? 'on' : ''} onClick={() => setSplit(true)}>WB и Ozon</button></div>}
        <div className="fin-seg"><span className="fin-seg-l">Прогноз на</span>{HORIZONS.map(h => <button key={h} className={horizon === h ? 'on' : ''} onClick={() => setHorizon(h)}>{h} мес.</button>)}</div>
      </div>
      <SrcLine finAt={r.changedAt[Number(r.today.slice(5, 7))] ?? r.readAt} extra="Прогноз — пунктир, пересчитывается в начале каждого месяца по факту; полоса — от осторожного до смелого варианта." />
      <div className="fin-kpis big">
        <div className="fin-kpi"><span className="l">{last ? cap(MONTHS[Number(last.ym.slice(5, 7)) - 1]) : 'Прошлый месяц'}{isAll ? ' · выручка' : ''}</span><b>{fmt(lastV)}</b><span className="n">последний закрытый месяц</span></div>
        <div className="fin-kpi"><span className="l">К месяцу раньше</span><b className={lastV !== null && prevV !== null && lastV < prevV ? 'bad' : 'good'}>{lastV !== null && prevV ? (isPct ? `${((lastV - prevV) * 100).toFixed(1).replace('.', ',')} п.п.` : `${lastV >= prevV ? '+' : '−'}${Math.abs(Math.round((lastV / prevV - 1) * 100))} %`) : '—'}</b><span className="n">{prev ? `${cap(MONTHS[Number(prev.ym.slice(5, 7)) - 1])} — ${fmt(prevV)}` : ''}</span></div>
        <div className="fin-kpi"><span className="l">Выполнение плана</span><b>{lastV !== null && lastPlan ? (isPct ? `${((lastV - lastPlan) * 100).toFixed(1).replace('.', ',')} п.п.` : `${Math.round(lastV / lastPlan * 100)} %`) : 'пока нет'}</b><span className="n">{lastPlan ? `факт ÷ план, план был ${fmt(lastPlan)}` : 'сайт запоминает план с декабря 2026: первое сравнение — за январь 2027, в начале февраля'}</span></div>
      </div>
      <div className="card">
        <h2>Динамика: {G_LABEL[metric].toLowerCase()}{lastFc ? ` · прогноз на ${horizon} мес., по ${MON3[Number(lastFc.ym.slice(5, 7)) - 1]} ${lastFc.ym.slice(0, 4)}` : ''}</h2>
        <div className="fin-chart">
          <ResponsiveContainer width="100%" height={480}>
            <ComposedChart data={data} margin={{ top: 20, right: 20, bottom: 4, left: 8 }}>
              <defs><pattern id="finHatch" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="7" height="7" fill="#cfd6e0" /><line x1="0" y1="0" x2="0" y2="7" stroke="#64748b" strokeWidth="3" /></pattern></defs>
              <CartesianGrid stroke="#d5dbe4" vertical={false} />
              <XAxis dataKey="x" tick={tick} tickLine={false} axisLine={{ stroke: '#9aa5b1' }} interval="preserveStartEnd" minTickGap={8} />
              <YAxis tick={tick} width={72} tickLine={false} axisLine={false} tickFormatter={isPct ? (v: number) => `${Math.round(v * 100)} %` : axisMln} label={isPct ? undefined : { value: 'млн ₽', angle: -90, position: 'insideLeft', fontSize: 18, fill: '#374151' }} />
              <Tooltip {...tip} formatter={(v: any, n: string) => [Array.isArray(v) ? `${fmt(v[0])} – ${fmt(v[1])}` : fmt(v), names[n] ?? n]} />
              <ReferenceLine y={0} stroke="#c62828" strokeWidth={1.5} />
              {isAll ? ALL_SERIES.map(sr => (
                <Fragment key={sr.k}>
                  <Line dataKey={sr.k} stroke={sr.c} strokeWidth={4} dot={{ r: 5, fill: sr.c }} connectNulls />
                  <Line dataKey={`fc_${sr.k}`} stroke={sr.c} strokeWidth={3} strokeDasharray="8 6" dot={false} connectNulls />
                </Fragment>
              )) : <>
                <Area dataKey="band" stroke="none" fill={C.total} fillOpacity={0.12} isAnimationActive={false} />
                {!split && <Bar dataKey="fact" maxBarSize={52} radius={[5, 5, 0, 0]} fill={C.total}>
                  {data.map((d, i) => <Cell key={i} fill={d.partial ? 'url(#finHatch)' : (d.fact ?? 0) < 0 ? '#c62828' : C.total} />)}
                </Bar>}
                {split && <Line dataKey="wb" stroke={C.wb} strokeWidth={4} dot={{ r: 5 }} connectNulls />}
                {split && <Line dataKey="ozon" stroke={C.ozon} strokeWidth={4} dot={{ r: 5 }} connectNulls />}
                <Line dataKey="plan" stroke="#6b7280" strokeWidth={3} strokeDasharray="8 6" dot={false} connectNulls />
                <Line dataKey="fc" stroke={C.total} strokeWidth={3} strokeDasharray="8 6" dot={{ r: 4 }} connectNulls />
              </>}
            </ComposedChart>
          </ResponsiveContainer>
        </div>
        {isAll && <div className="fin-legend big">{ALL_SERIES.map(sr => <span key={sr.k}><i style={{ background: sr.c }} />{G_LABEL[sr.k].replace(', ₽', '')}</span>)}<span className="muted">сплошная — факт, пунктир — прогноз</span></div>}
        <div className="muted fin-note">{isAll
          ? 'Все показатели на одной шкале в млн ₽. Заказы — все оформленные заказы, выручка — после возвратов, маржа и прибыль — из отчёта финансиста, свои деньги — собственный капитал по балансу на начало следующего месяца. Текущий неполный месяц здесь не показан.'
          : `Столбцы — факт финансиста, штриховка — месяц ещё не закрыт. Серый пунктир — план, каким он был в начале месяца; чёрный пунктир с полосой — прогноз на ${horizon} мес. вперёд (модель считает до 18 месяцев). Прогноз сложен из прогнозов категорий — таблица ниже.`}</div>
      </div>
      <CatCard f={p.forecast} />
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
// ─── Прогноз по категориям (31.12.2026) ─────────────────────────────────────
const MON_SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const ymShort = (ym: string) => `${MON_SHORT[Number(ym.slice(5, 7)) - 1]} ${ym.slice(2, 4)}`;
const signedPct = (v: number | null, d = 0) => (v === null || !Number.isFinite(v) ? '—' : `${v >= 0 ? '+' : '−'}${Math.abs(v * 100).toLocaleString('ru-RU', { maximumFractionDigits: d, minimumFractionDigits: d })} %`);
const STATUS_CLS: Record<string, string> = { new: 'new', grow: 'good', flat: '', fall: 'bad', fade: 'bad' };

function CatCard({ f }: { f: PlanResp['forecast'] }) {
  const [all, setAll] = useState(false);
  if (!f) return <div className="card"><h2>Из чего прогноз</h2><div className="fin-alert">Прогноз по категориям не посчитался — в плане пока общий рост по истории. Причина — в журнале сайта.</div></div>;
  const year = f.months.find(m => m.ym.endsWith('-01'))?.ym.slice(0, 4) ?? '';
  const yr = f.months.filter(m => m.ym.startsWith(year));
  const tot = (k: 'orders' | 'rev', s: 'low' | 'base' | 'high') => yr.reduce((x, m) => x + m[k][s], 0);
  const capTot = yr.reduce((x, m) => x + m.capOrders, 0);
  const news = f.cats.filter(c => c.status === 'new' && c.share >= 0.01);
  const list = all ? f.cats : f.cats.filter(c => c.share >= 0.005).slice(0, 12);
  const hidden = f.cats.length - list.length;
  const wk = (c: typeof f.cats[number]) => (c.weeks && c.weeks.prev4 > 0 ? c.weeks.last4 / c.weeks.prev4 - 1 : null);
  return (
    <div className="card">
      <h2>Из чего прогноз: наши категории</h2>
      <div className="fin-kpis">
        <div className="fin-kpi"><span className="l">Заказы за {year} год</span><b>{mln(tot('orders', 'base'), 0)}</b><span className="n">коридор {mln(tot('orders', 'low'), 0)} – {mln(tot('orders', 'high'), 0)}</span></div>
        <div className="fin-kpi"><span className="l">Выручка за {year} год</span><b>{mln(tot('rev', 'base'), 0)}</b><span className="n">коридор {mln(tot('rev', 'low'), 0)} – {mln(tot('rev', 'high'), 0)}</span></div>
        <div className="fin-kpi"><span className="l">Из них от новых денег</span><b>{capTot > 0 ? mln(capTot, 0) : 'нет'}</b><span className="n">заказы на товар, купленный на займы и вклады</span></div>
      </div>
      {f.failed.length > 0 && <div className="fin-alert">Не всё прочитано, прогноз неполный: {f.failed.join('; ')}</div>}
      {news.length > 0 && (
        <div className="fin-fc-focus">
          <b>В фокусе — новые категории</b>
          {news.map(c => { const w = wk(c); return (
            <div key={c.cat}><span>{c.cat}</span><span className="muted">продаём {c.ageMonths} мес. · {mln(c.avg3)} в месяц · 4 недели к 4 прошлым <b className={w === null ? '' : w >= 0 ? 'good' : 'bad'}>{signedPct(w)}</b>{c.stock && c.stock.daysTotal !== null ? (c.stock.daysTotal > 0 ? ` · товара на ${c.stock.daysTotal} дн.` : ' · товар кончился') : ''}</span></div>
          ); })}
          <span className="muted">Рост запуска вперёд не тянем: берём нынешний темп последних 4 недель и половину недельной динамики. Прогноз меняется каждый день вместе с заказами.</span>
        </div>
      )}
      <div className="fin-scroll fin-white">
        <table className="fin-table fin-fc-table">
          <thead><tr>
            <th>Категория</th><th className="r">Доля заказов</th><th className="r">Заказы в месяц</th><th className="r" title="Заказы за последние 4 недели к 4 неделям до них">Темп 4 недель</th>
            <th className="r">Рост в месяц</th><th className="r">Товара хватит</th><th className="r">Прогноз 12 мес.</th><th className="r">Прошлые 12 мес.</th>
          </tr></thead>
          <tbody>{list.map(c => { const w = wk(c); return (
            <tr key={c.cat}>
              <td><div className="fin-fc-cat"><span>{c.cat}</span><i className={`fin-fc-st ${STATUS_CLS[c.status]}`}>{STATUS_LABEL[c.status]}</i></div>
                <span className="muted fin-fc-sub">{c.seasonBy === 'market' ? 'сезон — по спросу рынка' : 'сезон рынка неизвестен'}{c.cappedMonths.length ? ` · ${c.cappedMonths.map(ymShort).join(', ')}: не больше, чем есть на складах` : ''}</span></td>
              <td className="r">{pct(c.share)}</td>
              <td className="r">{mln(c.avg3)}</td>
              <td className={`r ${w === null ? '' : w >= 0 ? 'good' : 'bad'}`}>{signedPct(w)}</td>
              <td className={`r ${c.g > 0.005 ? 'good' : c.g < -0.005 ? 'bad' : ''}`}>{signedPct(c.g, 1)}</td>
              <td className="r">{c.stock && c.stock.daysTotal !== null ? `${c.stock.daysTotal} дн.` : '—'}{c.stock && c.stock.daysOnHand !== null && c.stock.daysTotal !== c.stock.daysOnHand ? <span className="muted fin-fc-sub">на складах {c.stock.daysOnHand}</span> : null}</td>
              <td className="r"><b>{mln(c.next12)}</b></td>
              <td className="r muted">{mln(c.past12)}</td>
            </tr>
          ); })}</tbody>
        </table>
      </div>
      {(hidden > 0 || all) && <button className="btn btn-sm" onClick={() => setAll(!all)}>{all ? 'Только крупные' : `Показать все категории (ещё ${hidden})`}</button>}
      {f.capital.length > 0 && (
        <div className="fin-fc-cap">
          <b>Новые деньги в прогнозе</b>
          {f.capital.map((c, i) => (
            <div key={i}><span>{ymShort(c.ym)} · {c.kind === 'credit' ? 'займ' : 'вклад'} {mln(c.amount, 2)}</span><span className="muted">{c.label}</span><span>в товар {mln(c.toStock)} → заказы +{mln(c.orders)} в {ymShort(c.fromYm)}{c.toYm !== c.fromYm ? ` – ${ymShort(c.toYm)}` : ''}</span></div>
          ))}
          <span className="muted">Деньги за последние {f.params.leadMonths + 1} мес. и будущие из «Календаря» и допущений: {Math.round(f.params.capitalUse * 100)} % идёт в товар, товар стоит {Math.round(f.params.costShare * 100)} % от цены заказа, продажи — через {f.params.leadMonths} мес. после денег, за {f.params.turnMonths} мес.</span>
        </div>
      )}
      <div className="muted fin-note">
        Каждая категория (WB и Ozon вместе) считается отдельно: уровень — по последним месяцам и 4 неделям заказов, рост — наклон за полгода
        (у новой категории — недельная динамика), сезон — по спросу рынка за два года, а не по нашему одному году роста. Рост затухает со временем,
        в ближайший месяц продаём не больше, чем лежит на складах и едет. Заказы в выручку — по доле выкупа категории на каждой площадке.
        Коридор: рост каждой категории ±1,5 п.п. в месяц.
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
  const peakRow = data.rows.base.find(r => r.credits + r.investors >= peakDebt);
  const evRows = data.rows.base.filter(r => r.events.length);

  return (
    <div className="fin-col">
      <SrcLine finAt={null} extra={`Баланс финансиста на ${ddmm(b.date)}.${b.date.slice(0, 4)} (лист «BS»). План пересчитывается по факту в начале каждого месяца.`} />
      <div className="card fin-bal-top">
        <div className="fin-donut">
          <ResponsiveContainer width="100%" height={420}>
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

      <div className="fin-kpis big">
        <div className="fin-kpi"><span className="l">Свои деньги через 12 мес.</span><b>{mln(in12?.equity)}</b><span className="n">{in12 ? `${in12.equity >= b.equity ? '+' : '−'}${Math.abs(Math.round((in12.equity / b.equity - 1) * 100))} % · ${ymLabel(in12.ym)}` : ''}</span></div>
        <div className="fin-kpi"><span className="l">Пик долга по плану</span><b>{mln(peakDebt)}</b><span className="n">кредиты + инвесторы{peakRow ? ` · ${ymLabel(peakRow.ym)}` : ' · сейчас'}</span></div>
        <div className={`fin-kpi ${data.need ? 'warnk' : ''}`}><span className="l">Нужно привлечь</span><b className={data.need ? 'bad' : 'good'}>{data.need ? mln(data.need.amount) : 'не нужно'}</b><span className="n">{data.need ? `с ${ymLabel(data.need.ym)} денег на счетах меньше ${mln(data.assumptions.minCash)}` : data.needLow ? `в осторожном варианте — ${mln(data.needLow.amount)} с ${ymLabel(data.needLow.ym)}` : 'деньги не падают ниже минимума'}</span></div>
      </div>

      <div className="card">
        <div className="fin-bar fin-bar-sp"><h2>Как растёт баланс</h2>
          <div className="fin-seg"><button className={view === 'pass' ? 'on' : ''} onClick={() => setView('pass')}>Чьи деньги</button><button className={view === 'act' ? 'on' : ''} onClick={() => setView('act')}>Где деньги</button></div>
        </div>
        <div className="fin-chart">
          <ResponsiveContainer width="100%" height={340}>
            <ComposedChart data={series} margin={{ top: 24, right: 16, bottom: 0, left: 0 }}>
              <CartesianGrid stroke="#d5dbe4" vertical={false} />
              <XAxis dataKey="x" tick={{ fontSize: 17 }} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={18} />
              <YAxis tick={{ fontSize: 17 }} width={60} tickLine={false} axisLine={false} tickFormatter={axisMln} label={{ value: 'млн ₽', angle: -90, position: 'insideLeft', fontSize: 15 }} />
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
  const fp = data.forecast?.params, fd = data.forecast?.defaults;
  const [f, setF] = useState(() => ({
    fcGAdj: String(+((fp?.gAdj ?? 0) * 100).toFixed(2)), fcSeason: String(Math.round((fp?.seasonStrength ?? 1) * 100)), fcCapitalUse: String(Math.round((fp?.capitalUse ?? 0.7) * 100)),
    fcLead: String(fp?.leadMonths ?? 2), fcTurn: String(fp?.turnMonths ?? 3), fcCost: String(Math.round((fp?.costShare ?? 0.5) * 100)),
    mpPct: String(+(a.mpPct * 100).toFixed(1)), opex: String(Math.round(a.opex)), divPct: String(Math.round(a.divPct * 100)),
    minCash: String(Math.round(a.minCash)), stockMonths: String(a.stockMonths),
  }));
  const [events, setEvents] = useState<FinEvent[]>(() => (data.inputs.events ?? []));
  const [msg, setMsg] = useState(''); const [busy, setBusy] = useState(false);
  const items: Array<[keyof typeof f, string, string]> = [
    ['fcGAdj', 'Поправка к росту категорий, п.п. в месяц', 'рост каждой категории считается по её данным; плюс — смелее, минус — осторожнее'],
    ['fcSeason', 'Учитывать сезон рынка, %', 'сезон — по спросу за два года (Вордстат и кабинеты)'],
    ['fcCapitalUse', 'Новые деньги в товар, %', 'какая часть займа или вклада идёт на закупку'],
    ['fcLead', 'Деньги → продажи, месяцев', `по трекеру закупок ${fd?.leadMonths ?? 2} мес.`],
    ['fcTurn', 'Партия распродаётся, месяцев', 'за сколько месяцев уходит товар, купленный на новые деньги'],
    ['fcCost', 'Товар в цене заказа, %', `по «Закупкам» ${Math.round((fd?.costShare ?? 0.5) * 100)} %`],
    ['mpPct', 'Маржа, % выручки', `за 6 месяцев ${(d.mpPct * 100).toFixed(1)} %`],
    ['opex', 'Постоянные расходы в месяц, ₽', `за 3 месяца ${rub(d.opex)}, растут на 2 % в месяц`],
    ['divPct', 'Дивиденды, % чистой прибыли', 'сейчас 40 % (по 20 % каждому)'],
    ['minCash', 'Минимум денег на счетах, ₽', 'ниже — «нужно привлечь»'],
    ['stockMonths', 'Запас товара, месяцев продаж', `сейчас ${d.stockMonths}`],
  ];
  const show = (k: keyof typeof f) => k === 'opex' || k === 'minCash' ? rub(Number(f[k])) : k === 'stockMonths' || k === 'fcLead' || k === 'fcTurn' ? f[k].replace('.', ',') : k === 'fcGAdj' ? `${Number(f[k]) > 0 ? '+' : ''}${f[k].replace('.', ',')} п.п.` : `${f[k].replace('.', ',')} %`;
  const save = async () => {
    setBusy(true); setMsg('');
    try {
      const inputs: PlanInputs = {
        mpPct: Number(f.mpPct) / 100, opex: Number(f.opex), divPct: Number(f.divPct) / 100, minCash: Number(f.minCash), stockMonths: Number(f.stockMonths),
        fcGAdj: Number(f.fcGAdj) / 100, fcSeason: Number(f.fcSeason) / 100, fcCapitalUse: Number(f.fcCapitalUse) / 100,
        fcLead: Number(f.fcLead), fcTurn: Number(f.fcTurn), fcCost: Number(f.fcCost) / 100, events,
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
/** Цвет ступени НДС на шкале: светлый — полоса, тёмный — подпись. null — за пределом УСН. */
const zoneColor = (vat: number | null) => vat === null ? { bg: '#fecaca', fg: '#b91c1c' } : vat <= 0 ? { bg: '#bbf7d0', fg: '#15803d' } : vat <= 5 ? { bg: '#fde68a', fg: '#a16207' } : vat <= 7 ? { bg: '#fdba74', fg: '#c2410c' } : { bg: '#fca5a5', fg: '#b91c1c' };
const TAX_OPEN_KEY = 'fin.tax.monthsOpen';

export function TaxTab() {
  const { data, err, reload } = useLoad<TaxResp>('/api/finance/tax');
  const [edit, setEdit] = useState(false);
  const [open, setOpen] = useState(() => { try { return localStorage.getItem(TAX_OPEN_KEY) !== '0'; } catch { return true; } });
  const toggle = () => {
    const v = !open; setOpen(v);
    try { localStorage.setItem(TAX_OPEN_KEY, v ? '1' : '0'); } catch (e) { console.warn('[Налоги] не запомнил, свёрнут ли список:', e); }
  };
  if (err) return <div className="fin-alert">Налоги не загрузились: {err}</div>;
  if (!data) return <div className="card muted">Считаю налоги…</div>;
  if (!data.ok) return <div className="fin-alert">Не посчитать: {data.error}</div>;
  const s = data.settings;
  const osno = s.regime === 'osno';
  const curM = Number(data.today.slice(5, 7));
  const doneNow = data.fact.reduce<number>((x, v) => x + (v ?? 0), 0);
  const scaleMax = (osno ? Math.max(data.totalBase, 1) : Math.max(data.totalBase, ...(s.vatSteps.map(x => x.from)), s.yearLimit ?? 0)) * 1.05 || 1;
  const pos = (v: number) => Math.max(0, Math.min(100, v / scaleMax * 100));
  // цветные полосы ступеней: где какой НДС и где кончается УСН
  const zones: Array<{ from: number; to: number; vat: number | null; label: string }> = (osno
    ? [{ from: 0, to: scaleMax, vat: s.vatStartPct as number | null, label: `ОСНО · НДС ${s.vatStartPct} %` }]
    : [
      ...s.vatSteps.map(st => { const vat = Math.max(st.pct, s.vatStartPct); return { from: st.from, to: Math.min(st.to ?? scaleMax, s.yearLimit ?? scaleMax), vat: vat as number | null, label: vat ? `НДС ${vat} %` : 'без НДС' }; }),
      ...(s.yearLimit ? [{ from: s.yearLimit, to: scaleMax, vat: null, label: 'конец УСН' }] : []),
    ]).filter(z => z.to > z.from)
    // соседние полосы с одной ставкой (0–20 млн при НДС 5 % с начала года) — одной полосой
    .reduce<Array<{ from: number; to: number; vat: number | null; label: string }>>((acc, z) => { const p = acc[acc.length - 1]; if (p && p.vat === z.vat) p.to = z.to; else acc.push({ ...z }); return acc; }, []);
  const ticks = osno ? [] : [
    ...s.vatSteps.filter(x => x.from > 0 && x.pct > s.vatStartPct).map(x => ({ v: x.from, l: `${mln(x.from, 1)} — НДС ${x.pct} %`, c: zoneColor(x.pct).fg })),
    ...(s.yearLimit ? [{ v: s.yearLimit, l: `${mln(s.yearLimit, 1)} — конец УСН`, c: zoneColor(null).fg }] : []),
  ];
  const next = data.crossings[0];
  const daysTo = next ? Math.round((Date.parse(next.date) - Date.parse(data.today)) / 86_400_000) : null;
  const curVat = data.months[curM - 1]?.vatPct ?? s.vatStartPct;
  const tot = data.months.reduce((x, m) => ({ usn: x.usn + m.usn, vat: x.vat + m.vat, pu: x.pu + (m.planUsn ?? 0), pv: x.pv + (m.planVat ?? 0) }), { usn: 0, vat: 0, pu: 0, pv: 0 });
  const split = (u: number, v: number) => (osno ? `НДС ${nf0.format(Math.round(v))}` : `УСН ${nf0.format(Math.round(u))} · НДС ${nf0.format(Math.round(v))}`);

  return (
    <div className="fin-col">
      <div className="fin-src">
        <span className={`fin-src-tag ${data.source[curM - 1] === 'api' ? 'api' : 'fin'}`}><i />{cap(MONTHS[curM - 1])}: {data.source[curM - 1] === 'api' ? 'из кабинетов WB и Ozon' : 'из отчёта финансиста (данные кабинетов ещё догружаются)'}{data.doneDay ? `, по ${data.doneDay}.${String(curM).padStart(2, '0')}` : ''}</span>
        <span>База налога — сколько заплатили покупатели (цена после СПП) за выкупленный товар минус возвраты; отмены не входят. Закрытые месяцы — из отчёта финансиста.</span>
      </div>
      {next && daysTo !== null && (
        <div className={daysTo <= s.warnDays || next.date.slice(0, 4) === data.today.slice(0, 4) ? 'fin-alert big' : 'fin-ok big'}>
          При таком темпе с учётом сезонности выручка перейдёт <b>{mln(next.amount, 1)}</b> примерно <b>{ddmm(next.date)}.{next.date.slice(0, 4)}</b> (через {daysTo} дн.) — {next.pct !== undefined ? `со следующего месяца НДС ${next.pct} %` : 'дальше УСН применять нельзя'}. Цены и договоры стоит пересчитать заранее.
        </div>
      )}

      <div className="card fin-rates">
        <div className="fin-bar fin-bar-sp"><h2>Наши налоги — ставки и пороги</h2><button className="btn btn-sm" onClick={() => setEdit(!edit)}>{edit ? 'Свернуть' : 'Изменить'}</button></div>
        {edit ? <TaxForm s={s} onSaved={() => { setEdit(false); void reload(); }} /> : (
          <div className="fin-tiles">
            <div><span>Система</span><b>{osno ? 'ОСНО' : 'УСН «доходы»'}</b></div>
            {!osno && <div><span>УСН</span><b>{s.usnPct} %</b></div>}
            <div style={{ borderTopColor: zoneColor(curVat).fg }}><span>{osno ? 'НДС' : 'НДС сейчас'}</span><b>{curVat} %</b></div>
            {!osno && s.vatSteps.map((st, i) => <div key={i} style={{ borderTopColor: zoneColor(st.pct).fg }}><span>{mln(st.from, 1)} – {st.to === null ? 'и выше' : mln(st.to, 1)}</span><b>НДС {st.pct} %</b></div>)}
            {!osno && <div style={{ borderTopColor: zoneColor(null).fg }}><span>Предел УСН за год</span><b>{s.yearLimit ? mln(s.yearLimit, 1) : 'не задан'}</b></div>}
            <div><span>Предупреждать за</span><b>{s.warnDays} дн.</b></div>
          </div>
        )}
        <div className="muted fin-note">{osno
          ? 'На ОСНО сайт считает только НДС с выручки после СПП. Налог на прибыль зависит от расходов — его ведёт финансист.'
          : 'По закону на 2026: до 20 млн — без НДС, 20–272,5 млн — 5 %, 272,5–490,5 млн — 7 % (со следующего месяца после порога), выше 490,5 млн — конец УСН. Поменяются ставки или система (выше УСН, переход на ОСНО) — нажмите «Изменить», впишите новые и сохраните: сайт пересчитает все налоги.'}</div>
      </div>

      <div className="card">
        <h2>Сколько набрали за {data.year} год</h2>
        <div className="fin-tax-meter">
          <div className="bar">
            {zones.map((z, i) => <div key={i} className={`zone ${i === zones.length - 1 ? 'last' : ''}`} style={{ left: `${pos(z.from)}%`, width: `${pos(z.to) - pos(z.from)}%`, background: zoneColor(z.vat).bg }} />)}
            <div className="fill" style={{ width: `${pos(doneNow)}%` }} />
            <div className="fc" style={{ left: `${pos(doneNow)}%`, width: `${Math.max(0, pos(data.totalBase) - pos(doneNow))}%` }} />
            {ticks.map(t => <span key={t.v} className="fin-tax-tick" style={{ left: `${pos(t.v)}%`, background: t.c }}><em style={{ color: t.c }}>{t.l}</em></span>)}
          </div>
          <div className="fin-tax-zl">{zones.map((z, i) => <span key={i}><i style={{ background: zoneColor(z.vat).bg, borderColor: zoneColor(z.vat).fg }} />{z.label}</span>)}<span><i className="done" />набрано</span><span><i className="fcst" />прогноз до конца года</span></div>
          <div className="fin-tax-sum">
            <div><span>Набрано{data.doneDay ? ` по ${data.doneDay}.${String(curM).padStart(2, '0')}` : ''}</span><b>{mln(doneNow, 1)}</b></div>
            <div><span>Прогноз на год</span><b>{mln(data.totalBase, 1)}</b></div>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="fin-bar fin-bar-sp"><h2>Налог по месяцам — план и факт</h2><button className="btn btn-sm" onClick={toggle} aria-expanded={open}>{open ? 'Скрыть' : 'Показать'}</button></div>
        {open ? <>
          <div className="fin-scroll fin-white">
            <table className="fin-table fin-tax-table">
              <thead><tr><th>Месяц</th><th className="c">База налога</th><th className="c">НДС</th><th className="c">Налог — план</th><th className="c">Налог — факт</th><th className="c">Разница</th></tr></thead>
              <tbody>{data.months.map(m => {
                const plan = m.planUsn !== null && m.planVat !== null ? m.planUsn + m.planVat : null;
                const fact = m.usn + m.vat;
                const isFc = m.kind === 'forecast' && m.m >= curM;
                const z = zoneColor(m.vatPct);
                return (
                  <tr key={m.m} className={isFc ? 'fc' : ''}>
                    <td><b>{cap(MONTHS[m.m - 1])}</b>{m.kind === 'partial' && <span className="fin-pill fc">неполный</span>}{isFc && <span className="fin-pill plan">прогноз</span>}<span className="fin-pct">{data.source[m.m - 1] === 'api' ? 'из кабинетов' : data.source[m.m - 1] === 'fin' ? 'финансист' : ''}</span></td>
                    <td className="c">{rub(m.base)}<span className="fin-pct">с начала года {mln(m.cum, 1)}</span></td>
                    <td className="c"><span className="fin-vat" style={{ background: z.bg, color: z.fg }}>{m.vatPct} %</span></td>
                    <td className="c muted">{plan === null ? '—' : rub(plan)}{plan !== null && <span className="fin-pct">{split(m.planUsn!, m.planVat!)}</span>}</td>
                    <td className="c">{isFc ? <span className="muted">{rub(fact)}</span> : <b>{rub(fact)}</b>}<span className="fin-pct">{split(m.usn, m.vat)}</span></td>
                    <td className={`c ${plan !== null && !isFc && fact > plan ? 'bad' : ''}`}>{plan === null || isFc ? '—' : `${fact >= plan ? '+' : '−'}${nf0.format(Math.abs(Math.round(fact - plan)))} ₽`}</td>
                  </tr>
                );
              })}
                <tr className="tot"><td><b>Итого за год</b></td><td className="c"><b>{rub(data.totalBase)}</b></td><td /><td className="c muted">{rub(tot.pu + tot.pv)}</td><td className="c"><b>{rub(tot.usn + tot.vat)}</b><span className="fin-pct">{split(tot.usn, tot.vat)}</span></td><td /></tr>
              </tbody>
            </table>
          </div>
          <div className="muted fin-note">НДС считается «внутри цены»: база × {curVat}/{100 + curVat}{osno ? '' : '; УСН — с базы без НДС (так считает финансист, ноябрь совпал до рубля)'}. План месяца запоминается в его начале; для месяцев до декабря 2026 плана нет. Будущие месяцы — прогноз по темпу и сезонности, в «Итого за год» входят.</div>
        </> : <div className="muted fin-note">Список скрыт. Налог за год с прогнозом — {rub(tot.usn + tot.vat)} ({split(tot.usn, tot.vat)}).</div>}
      </div>
    </div>
  );
}

function TaxForm({ s, onSaved }: { s: TaxSettings; onSaved: () => void }) {
  const [regime, setRegime] = useState<TaxRegime>(s.regime);
  const [usn, setUsn] = useState(String(s.usnPct)); const [vs, setVs] = useState(String(s.vatStartPct));
  const [steps, setSteps] = useState<Array<{ from: string; to: string; pct: string }>>(s.vatSteps.map(x => ({ from: String(x.from / 1e6), to: x.to === null ? '' : String(x.to / 1e6), pct: String(x.pct) })));
  const [lim, setLim] = useState(s.yearLimit ? String(s.yearLimit / 1e6) : ''); const [warn, setWarn] = useState(String(s.warnDays));
  const [msg, setMsg] = useState(''); const [busy, setBusy] = useState(false);
  const num = (v: string) => Number(v.replace(',', '.').replace(/\s/g, ''));
  const osno = regime === 'osno';
  const save = async () => {
    setBusy(true); setMsg('');
    try {
      const vatSteps: VatStep[] = steps.filter(x => x.from !== '').map(x => ({ from: Math.round(num(x.from) * 1e6), to: x.to === '' ? null : Math.round(num(x.to) * 1e6), pct: num(x.pct) }));
      await apiPost('/api/finance/tax/settings', { settings: { regime, usnPct: num(usn), vatStartPct: num(vs), vatSteps, yearLimit: lim === '' ? null : Math.round(num(lim) * 1e6), warnDays: num(warn) } });
      onSaved();
    } catch (e) { setMsg(errText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="fin-col">
      <div className="fin-seg wide fin-regime">
        <button className={!osno ? 'on' : ''} onClick={() => setRegime('usn')}>УСН «доходы» + НДС по ступеням</button>
        <button className={osno ? 'on' : ''} onClick={() => { setRegime('osno'); if (num(vs) < 20) setVs('22'); }}>ОСНО — общая система</button>
      </div>
      <div className="fin-assume edit">
        {!osno && <label><span>УСН, %</span><input className="input" inputMode="decimal" value={usn} onChange={e => setUsn(e.target.value)} /></label>}
        <label><span>{osno ? 'НДС, %' : 'НДС с 1 января, %'}</span><input className="input" inputMode="decimal" value={vs} onChange={e => setVs(e.target.value)} /><span className="fin-pct">{osno ? 'обычно 22 %' : 'по доходу прошлого года'}</span></label>
        {!osno && <label><span>Предел УСН за год, млн ₽</span><input className="input" inputMode="decimal" value={lim} onChange={e => setLim(e.target.value)} /></label>}
        <label><span>Предупреждать за, дней</span><input className="input" inputMode="numeric" value={warn} onChange={e => setWarn(e.target.value)} /></label>
      </div>
      {!osno && <div>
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
      </div>}
      <div className="fin-bar fin-center"><button className="btn btn-primary" disabled={busy} onClick={() => void save()}>{busy ? 'Сохраняю…' : 'Сохранить'}</button>{msg && <span className="bad">{msg}</span>}</div>
    </div>
  );
}
