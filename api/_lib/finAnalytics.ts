/**
 * Вкладки «Итоги», «Рост», «Баланс», «Налоги» раздела «Финансы» (17.12.2026).
 *
 * Источники (решение владельца 17.12): заказы и выручка — из кабинетов через API (то, что сайт
 * уже собирает: заказы — РНП rnp.ts, выручка — финистория finHistory.ts); всё остальное
 * (маржа, EBITDA, прибыль, дивиденды, баланс) — из отчёта финансиста (finReport.ts).
 * Новых запросов к площадкам здесь нет. Расчёты — shared/finPlan.ts и shared/finTax.ts.
 */
import { finDb, allOps } from './finance';
import { finReport, type FinReport } from './finReport';
import { mskToday } from '../../shared/finance';
import { finCoveredDay, type MonthVals } from '../../shared/finReport';
import {
  buildPlan, defaults, health, needFunding, revForecast, scenario, ymAdd,
  type Assumptions, type BalStart, type FinEvent, type MonthPL, type PlanInputs, type PlanRow, type Scenario,
} from '../../shared/finPlan';
import { cleanTaxSettings, taxYear, type TaxSettings } from '../../shared/finTax';
import { forecast as catForecastCalc, DEFAULT_PARAMS, type Forecast, type ForecastParams } from '../../shared/finForecast';
import { capitalEvents, forecastInputs } from './finForecast';

type ApiMp = { ordersCnt: number | null; ordersRub: number | null; rev: number | null; revBuyer: number | null; ordersTo: string | null; revTo: string | null };
export type ApiMonth = { wb: ApiMp; ozon: ApiMp };

const pad = (n: number) => String(n).padStart(2, '0');
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const getJson = <T>(k: string, d: T): T => {
  const r = finDb().prepare('SELECT v FROM fin_setting WHERE k = ?').get(k) as { v: string } | undefined;
  if (!r) return d;
  try { return JSON.parse(r.v) as T; } catch (e) { console.warn('[finAnalytics] настройка не читается:', k, (e as Error).message); return d; }
};
const setJson = (k: string, v: unknown) => finDb().prepare('INSERT INTO fin_setting (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(v));

/** Заказы (РНП) и выручка (финистория) по месяцу; null — за месяц данных в кабинетах нет целиком. */
async function apiMonth(year: number, m: number, today: string): Promise<{ data: ApiMonth; failed: string[] }> {
  return apiRange(`${year}-${pad(m)}-01`, `${year}-${pad(m)}-${pad(lastDay(year, m))}`, today);
}

/** То же за любой период (выбор дат в «Итогах», 17.12): null — за период в кабинетах данных нет целиком. */
async function apiRange(from: string, end: string, today: string): Promise<{ data: ApiMonth; failed: string[] }> {
  const to = end < today ? end : today;
  const failed: string[] = [];
  const empty = (): ApiMp => ({ ordersCnt: null, ordersRub: null, rev: null, revBuyer: null, ordersTo: null, revTo: null });
  const data: ApiMonth = { wb: empty(), ozon: empty() };
  if (from > today) return { data, failed };
  try {
    const { getRnpSummary } = await import('./rnp');
    for (const mp of ['wb', 'ozon'] as const) {
      const s = getRnpSummary(mp, from, to);
      if (s.firstDate && s.firstDate <= from) {
        const sum = (a: Array<number | null>) => a.reduce<number>((x, v) => x + (v ?? 0), 0);
        data[mp].ordersCnt = Math.round(sum(s.cnt)); data[mp].ordersRub = Math.round(sum(s.amount)); data[mp].ordersTo = s.to;
      }
    }
  } catch (e) { failed.push('заказы из РНП: ' + (e as Error).message); }
  try {
    const { getFinRange } = await import('./finHistory');
    for (const mp of ['wb', 'ozon'] as const) {
      const r = getFinRange(mp, from, to);
      // месяц считаем покрытым, если история есть с его первого дня (догрузка идёт с 12.09.2026)
      if (r.days > 0 && from >= '2026-09-12') {
        data[mp].rev = Math.round(r.rev);
        // rev_buyer появилась 17.12 и догружается за прошлое — ноль значит «ещё нет», а не «продаж нет»
        data[mp].revBuyer = r.revBuyerAll !== 0 ? r.revBuyerAll : null;
        data[mp].revTo = r.coveredTo && r.coveredTo < to ? r.coveredTo : to;
      }
    }
  } catch (e) { failed.push('выручка из кабинетов: ' + (e as Error).message); }
  return { data, failed };
}

/** Месяцы финансиста → ряд для модели (всего по компании). Текущий и будущие месяцы — неполные. */
function histOf(rep: FinReport, today: string): MonthPL[] {
  const cur = today.slice(0, 7);
  return rep.pnl.filled.map(m => {
    const t = rep.pnl.months[m].total ?? {};
    const ym = `${rep.year}-${pad(m)}`;
    return {
      ym, rev: t.revenue ?? 0, mp: t.margin ?? 0, ebitda: t.ebitda ?? 0, np: t.netProfit ?? 0,
      div: (t.divD ?? 0) + (t.divA ?? 0), tax: (t.vat ?? 0) + (t.usn ?? 0), orders: t.ordersCnt ?? 0, partial: ym >= cur,
      coveredDays: ym >= cur ? finCoveredDay(rep.changedAt[m], ym) ?? undefined : undefined,
    };
  });
}

function startOf(rep: FinReport): BalStart | null {
  const p = rep.bs.at(-1);
  if (!p) return null;
  return {
    date: p.date, equity: p.equity, credits: p.credits, investors: p.investors,
    otherLiab: p.liab - p.credits - p.investors, stock: p.stock, recv: p.recvMp, cash: p.cash,
    otherAssets: Math.max(0, p.assets - p.stock - p.recvMp - p.cash),
  };
}

/** Будущие платежи по кредитам и возвраты вкладов из календаря + приходы займов/вкладов как события. */
function calendarFlows(fromDate: string): { flows: Map<string, { creditPay: number; investorPay: number }>; events: FinEvent[]; upcoming3: number } {
  const flows = new Map<string, { creditPay: number; investorPay: number }>();
  const events: FinEvent[] = [];
  const in90 = new Date(Date.parse(fromDate) + 90 * 86_400_000).toISOString().slice(0, 10);
  let upcoming3 = 0;
  for (const o of allOps()) {
    if (o.date < fromDate || ['Исполнено', 'Отменено', 'Перенесено'].includes(o.status)) continue;
    const ym = o.date.slice(0, 7), key = o.key ?? '';
    const f = flows.get(ym) ?? { creditPay: 0, investorPay: 0 };
    if (o.type === 'out') {
      if (o.date <= in90) upcoming3 += o.plan;
      if (/^K-/.test(key)) f.creditPay += o.plan;
      else if (/#body$/.test(key)) f.investorPay += o.plan;
      flows.set(ym, f);
    } else if (/кредит|займ/i.test(o.cat) && !/выплат|вывод/i.test(o.cat)) {
      events.push({ date: o.date, kind: 'credit', amount: o.plan, label: o.descr || o.cat, source: 'calendar' });
    } else if (/инвест|вклад/i.test(o.cat)) {
      events.push({ date: o.date, kind: 'investor', amount: o.plan, label: o.descr || o.cat, source: 'calendar' });
    }
  }
  return { flows, events, upcoming3 };
}

// ─── Итоги ──────────────────────────────────────────────────────────────────

export async function reportView(force: boolean) {
  const today = mskToday();
  const rep = await finReport(force);
  if ('error' in rep && !('pnl' in rep)) return { ok: false as const, error: rep.error, today };
  const r = rep as FinReport;
  const year = r.year;
  const curM = Number(today.slice(5, 7));
  const months = Array.from({ length: Number(today.slice(0, 4)) > year ? 12 : curM }, (_, i) => i + 1);
  const api: Record<number, ApiMonth> = {};
  const failed: string[] = [];
  for (const m of months) {
    const x = await apiMonth(year, m, today);
    api[m] = x.data; failed.push(...x.failed);
  }
  return {
    ok: true as const, today, year, readAt: r.readAt, changedAt: r.changedAt, error: r.error,
    rows: r.pnl.rows, missing: r.pnl.missing, filled: r.pnl.filled,
    months: r.pnl.months as Record<number, MonthVals>, api, failed: [...new Set(failed)],
    bs: r.bs.filter(p => p.date >= '2025-07-01'), bsMissing: r.bsMissing,
  };
}

// ─── План баланса и рост ────────────────────────────────────────────────────

export const planInputs = (): PlanInputs => getJson<PlanInputs>('plan_inputs', {});
/**
 * «Итоги» за выбранные даты: продажи — из кабинетов за точный период; прибыль финансист ведёт по месяцам,
 * поэтому для каждого задетого месяца — доля: дни периода внутри внесённых финансистом дней / внесённые дни.
 * Дни после внесённых финансистом в прибыль не входят (не выдумываем).
 */
export async function rangeView(fromIn: string, toIn: string) {
  const today = mskToday();
  const isDate = (x: string) => /^\d{4}-\d{2}-\d{2}$/.test(x);
  if (!isDate(fromIn) || !isDate(toIn)) return { ok: false as const, error: 'даты периода не распознаны', today };
  let [from, to] = fromIn <= toIn ? [fromIn, toIn] : [toIn, fromIn];
  if (to > today) to = today;
  if (from > to) return { ok: false as const, error: 'период ещё не начался', today };
  const rep = await finReport(false);
  if (!('pnl' in rep)) return { ok: false as const, error: rep.error, today };
  const year = rep.year;
  const share: Record<number, number> = {};
  const days = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000) + 1;
  for (let m = 1; m <= 12; m++) {
    const ms = `${year}-${pad(m)}-01`, me = `${year}-${pad(m)}-${pad(lastDay(year, m))}`;
    const a = from > ms ? from : ms, b = to < me ? to : me;
    if (a > b) continue;
    const ym = `${year}-${pad(m)}`;
    const covered = ym < today.slice(0, 7) ? lastDay(year, m) : (finCoveredDay(rep.changedAt[m], ym) ?? 0);
    if (!covered || !rep.pnl.filled.includes(m)) { share[m] = 0; continue; }
    const coveredEnd = `${ym}-${pad(covered)}`;
    const b2 = b < coveredEnd ? b : coveredEnd;
    share[m] = a > b2 ? 0 : Math.min(1, days(a, b2) / covered);
  }
  const x = await apiRange(from, to, today);
  return { ok: true as const, today, from, to, year, share, api: x.data, failed: x.failed };
}

export function savePlanInputs(b: PlanInputs, who: string): PlanInputs {
  const num = (v: unknown, lo: number, hi: number) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : undefined; };
  const clean: PlanInputs = {
    g: num(b.g, -0.2, 0.3), gLow: num(b.gLow, -0.2, 0.3), gHigh: num(b.gHigh, -0.2, 0.5), mpPct: num(b.mpPct, 0, 0.9),
    opex: num(b.opex, 0, 1e9), opexG: num(b.opexG, -0.2, 0.3), divPct: num(b.divPct, 0, 1), stockMonths: num(b.stockMonths, 0, 12),
    recvLag: num(b.recvLag, 0, 3), minCash: num(b.minCash, 0, 1e9), seasonStrength: num(b.seasonStrength, 0, 1),
    fcGAdj: num(b.fcGAdj, -0.1, 0.1), fcSeason: num(b.fcSeason, 0, 1), fcCapitalUse: num(b.fcCapitalUse, 0, 1), fcLead: num(b.fcLead, 0, 6), fcTurn: num(b.fcTurn, 1, 12), fcCost: num(b.fcCost, 0.1, 0.95),
    seasonOverride: Object.fromEntries(Object.entries(b.seasonOverride ?? {}).map(([k, v]) => [Number(k), num(v, 0.1, 5)] as const).filter(([k, v]) => k >= 1 && k <= 12 && v !== undefined)) as Record<number, number>,
    events: (Array.isArray(b.events) ? b.events : []).filter(e => /^\d{4}-\d{2}-\d{2}$/.test(String(e?.date)) && Number.isFinite(Number(e?.amount)) && (e.kind === 'credit' || e.kind === 'investor'))
      .slice(0, 100).map(e => ({ date: e.date, kind: e.kind, amount: Math.round(Number(e.amount)), label: String(e.label ?? '').slice(0, 120), source: 'manual' as const })),
  };
  for (const k of Object.keys(clean) as Array<keyof PlanInputs>) if (clean[k] === undefined) delete clean[k];
  setJson('plan_inputs', clean);
  finDb().prepare('INSERT INTO fin_log (ts, who, action, detail) VALUES (?, ?, ?, ?)').run(new Date().toISOString(), who, 'plan.inputs', JSON.stringify(clean));
  return clean;
}

// ─── Прогноз по категориям (31.12.2026) ──────────────────────────────────────

export type CatForecastView = Forecast & { failed: string[]; defaults: ForecastParams };
let fcCache: { key: string; at: number; data: CatForecastView } | null = null;

/** Прогноз заказов и выручки по категориям: один на «Рост», «Баланс» и «Налоги». Кэш 10 минут. */
async function categoryForecast(rep: FinReport, hist: MonthPL[], today: string, inp: PlanInputs, extra: FinEvent[]): Promise<CatForecastView | null> {
  const key = JSON.stringify([rep.readAt, today, inp, extra.map(e => [e.date, e.amount])]);
  if (fcCache && fcCache.key === key && Date.now() - fcCache.at < 10 * 60_000) return fcCache.data;
  try {
    const fi = await forecastInputs(today);
    const closed = hist.filter(h => !h.partial);
    const lastYm = closed.at(-1)?.ym;
    if (!lastYm || !fi.hist.length) return null;
    const cur = hist.find(h => h.partial);
    const days = cur ? lastDay(Number(cur.ym.slice(0, 4)), Number(cur.ym.slice(5, 7))) : 0;
    const partial = cur && cur.coveredDays && cur.coveredDays >= 10 ? { ym: cur.ym, factor: days / cur.coveredDays } : null;
    const leadDef = fi.leadDays ? Math.min(4, Math.max(1, Math.ceil(fi.leadDays / 30))) : DEFAULT_PARAMS.leadMonths;
    const defs: ForecastParams = { ...DEFAULT_PARAMS, leadMonths: leadDef, capMonths: fi.leadDays ? Math.max(1, Math.floor(fi.leadDays / 30)) : 1, costShare: fi.costShare ? Math.min(0.9, Math.max(0.2, fi.costShare)) : DEFAULT_PARAMS.costShare };
    const params: ForecastParams = {
      gAdj: inp.fcGAdj ?? defs.gAdj, seasonStrength: inp.fcSeason ?? defs.seasonStrength, capitalUse: inp.fcCapitalUse ?? defs.capitalUse,
      leadMonths: inp.fcLead ?? defs.leadMonths, turnMonths: inp.fcTurn ?? defs.turnMonths, costShare: inp.fcCost ?? defs.costShare, capMonths: defs.capMonths,
    };
    const cap = capitalEvents(today, params.leadMonths + 1, extra.filter(e => e.amount > 0));
    const back = (d: number) => new Date(Date.parse(today + 'T00:00:00Z') - d * 86_400_000).toISOString().slice(0, 7);
    const f = catForecastCalc({ hist: fi.hist.filter(h => h.ym <= (partial?.ym ?? lastYm)), cats: fi.cats, lastYm, partial, capital: cap.events, params, horizon: 20, weeksYm: { last: back(14), prev: back(42) } });
    const data: CatForecastView = { ...f, failed: [...fi.failed, ...cap.failed], defaults: defs };
    fcCache = { key, at: Date.now(), data };
    return data;
  } catch (e) {
    console.warn('[finAnalytics] прогноз по категориям не посчитан:', (e as Error).message);
    return null;
  }
}

type Snap = { at: string; rows: Array<Pick<PlanRow, 'ym' | 'rev' | 'mp' | 'ebitda' | 'np' | 'equity' | 'credits' | 'investors' | 'assets'>> };

export async function planView() {
  const today = mskToday();
  const rep = await finReport(false);
  if (!('pnl' in rep)) return { ok: false as const, error: rep.error, today };
  const hist = histOf(rep, today);
  const start = startOf(rep);
  if (!start) return { ok: false as const, error: 'в листе «BS» нет ни одной даты баланса', today };
  const inp = planInputs();
  const base0 = defaults(hist, start);
  const a: Assumptions = { ...base0, ...Object.fromEntries(Object.entries(inp).filter(([k, v]) => v !== undefined && !['events', 'gLow', 'gHigh'].includes(k))) } as Assumptions;
  const cal = calendarFlows(start.date);
  // платежи с даты баланса до конца его месяца относим к первому месяцу плана
  const first = ymAdd(start.date.slice(0, 7), 1);
  const flows = new Map(cal.flows);
  const startFl = flows.get(start.date.slice(0, 7));
  if (startFl) { const f = flows.get(first) ?? { creditPay: 0, investorPay: 0 }; flows.set(first, { creditPay: f.creditPay + startFl.creditPay, investorPay: f.investorPay + startFl.investorPay }); }
  const events = [...cal.events, ...(inp.events ?? [])].map(e => e.date.slice(0, 7) < first ? { ...e, date: `${first}-01` } : e);
  const fc = await categoryForecast(rep, hist, today, inp, events);
  const rows: Record<Scenario, PlanRow[]> = { low: [], base: [], high: [] };
  for (const s of ['low', 'base', 'high'] as const) {
    // выручка — из прогноза по категориям (если он посчитался); запас товара — от неё же без сезона
    const revOf = fc ? new Map(fc.months.map(m => [m.ym, { rev: m.rev[s], level: m.level * (m.rev.base > 0 ? m.rev[s] / m.rev.base : 1) }])) : undefined;
    rows[s] = buildPlan(start, hist, scenario(a, s, inp), events, flows, 18, revOf);
    if (fc) { const ord = new Map(fc.months.map(m => [m.ym, m.orders[s]])); rows[s] = rows[s].map(r => ({ ...r, orders: ord.get(r.ym) })); }
  }

  // снимок плана: один раз в месяц (первый просмотр месяца), старые не меняются
  const cur = today.slice(0, 7);
  const snaps = getJson<Record<string, Snap>>('plan_snaps', {});
  if (!snaps[cur]) {
    snaps[cur] = { at: new Date().toISOString(), rows: rows.base.map(r => ({ ym: r.ym, rev: Math.round(r.rev), mp: Math.round(r.mp), ebitda: Math.round(r.ebitda), np: Math.round(r.np), equity: Math.round(r.equity), credits: Math.round(r.credits), investors: Math.round(r.investors), assets: Math.round(r.assets) })) };
    setJson('plan_snaps', snaps);
  }
  // план месяца X — из последнего снимка, сделанного до начала X
  const planOf: Record<string, Snap['rows'][number] & { snapAt: string }> = {};
  for (const [sym, sn] of Object.entries(snaps).sort(([x], [y]) => x.localeCompare(y))) {
    for (const r of sn.rows) if (r.ym > sym) planOf[r.ym] = { ...r, snapAt: sn.at };
  }

  const last = hist.filter(m => !m.partial).at(-1);
  const lastVals = last ? rep.pnl.months[Number(last.ym.slice(5, 7))] : null;
  const wb = lastVals?.wb?.revenue ?? 0, oz = lastVals?.ozon?.revenue ?? 0;
  const shareTop = wb + oz > 0 ? (oz >= wb ? { name: 'Ozon', share: oz / (wb + oz) } : { name: 'WB', share: wb / (wb + oz) }) : null;
  const bsLast = rep.bs.at(-1)!;
  const signals = health(hist, { equity: bsLast.equity, credits: bsLast.credits, investors: bsLast.investors, stock: bsLast.stock, recv: bsLast.recvMp, cash: bsLast.cash }, shareTop, cal.upcoming3);

  return {
    ok: true as const, today, year: rep.year, readAt: rep.readAt, error: rep.error,
    hist, bs: rep.bs.filter(p => p.date >= '2025-07-01'), start, assumptions: a, defaults: base0, inputs: inp,
    rows, need: needFunding(rows.base), needLow: needFunding(rows.low), events, health: signals, planOf,
    forecast: fc,
  };
}

// ─── Налоги ─────────────────────────────────────────────────────────────────

export const taxSettings = (): TaxSettings => cleanTaxSettings(getJson<Partial<TaxSettings>>('tax_settings', {}));
export function saveTaxSettings(b: Partial<TaxSettings>, who: string): TaxSettings {
  const s = cleanTaxSettings(b);
  for (let i = 1; i < s.vatSteps.length; i++) if (s.vatSteps[i].from === s.vatSteps[i - 1].from) throw new Error('две ступени НДС начинаются с одной суммы');
  setJson('tax_settings', s);
  finDb().prepare('INSERT INTO fin_log (ts, who, action, detail) VALUES (?, ?, ?, ?)').run(new Date().toISOString(), who, 'tax.settings', JSON.stringify(s));
  return s;
}

export async function taxView() {
  const today = mskToday();
  const s = taxSettings();
  const rep = await finReport(false);
  if (!('pnl' in rep)) return { ok: false as const, error: rep.error, today, settings: s };
  const year = rep.year;
  const curY = Number(today.slice(0, 4)), curM = Number(today.slice(5, 7));
  const hist = histOf(rep, today);
  const fact: Array<number | null> = Array(12).fill(null);
  const source: Array<'fin' | 'api' | null> = Array(12).fill(null);
  const failed: string[] = [];
  let doneDay = 0;
  for (let m = 1; m <= 12; m++) {
    const past = year < curY || (year === curY && m < curM), isCur = year === curY && m === curM;
    if (!past && !isCur) break;
    const finBase = rep.pnl.months[m]?.total?.taxBase;
    if (past && rep.pnl.filled.includes(m) && finBase) { fact[m - 1] = finBase; source[m - 1] = 'fin'; continue; }
    const x = await apiMonth(year, m, today); failed.push(...x.failed);
    const w = x.data.wb.revBuyer, o = x.data.ozon.revBuyer;
    if (w !== null && o !== null) {
      fact[m - 1] = (w ?? 0) + (o ?? 0); source[m - 1] = 'api';
      if (isCur) {
        // по какой день есть данные обеих площадок (отчёт WB отстаёт на 1–2 дня)
        const to = [x.data.wb.revTo, x.data.ozon.revTo].filter(Boolean).sort()[0];
        doneDay = to ? Number(to.slice(8, 10)) : 0;
      }
    } else if (finBase) {
      fact[m - 1] = finBase; source[m - 1] = 'fin';
      if (isCur) doneDay = finCoveredDay(rep.changedAt[m], `${year}-${pad(m)}`) ?? 0;
    }
  }
  // прогноз базы: прогноз выручки (модель «Роста») × доля базы налога в выручке за 6 закрытых месяцев
  const full = hist.filter(h => !h.partial).slice(-6);
  const ratioNum = full.reduce((x, h) => x + (rep.pnl.months[Number(h.ym.slice(5, 7))]?.total?.taxBase ?? 0), 0);
  const ratioDen = full.reduce((x, h) => x + h.rev, 0);
  const ratio = ratioDen > 0 ? ratioNum / ratioDen : 0.6;
  const a = { ...defaults(hist, startOf(rep)), ...Object.fromEntries(Object.entries(planInputs()).filter(([k, v]) => v !== undefined && !['events', 'gLow', 'gHigh'].includes(k))) } as Assumptions;
  const lastFull = full.at(-1)?.ym ?? `${year}-01`;
  // тот же прогноз по категориям, что в «Росте»; нет его — старый общий тренд
  const start = startOf(rep);
  const fc = start ? await categoryForecast(rep, hist, today, planInputs(), [...calendarFlows(start.date).events, ...(planInputs().events ?? [])]) : null;
  const fcRev = new Map(fc?.months.map(m => [m.ym, m.rev.base]) ?? []);
  const forecast = Array.from({ length: 12 }, (_, i) => { const ym = `${year}-${pad(i + 1)}`; return Math.max(0, (fcRev.get(ym) ?? revForecast(hist, a, lastFull, ym)) * ratio); });

  // план налога месяца — прогноз базы, запомненный при первом просмотре месяца
  const plans = getJson<Record<string, number>>(`tax_plan_${year}`, {});
  let changed = false;
  for (let m = (year === curY ? curM : 13); m <= 12; m++) if (plans[m] === undefined && m === curM) { plans[m] = Math.round(forecast[m - 1]); changed = true; }
  if (changed) setJson(`tax_plan_${year}`, plans);
  const planNum: Record<number, number> = {};
  for (const [k, v] of Object.entries(plans)) planNum[Number(k)] = Number(v);
  // будущие месяцы: план = текущий прогноз
  for (let m = curM + 1; m <= 12 && year === curY; m++) planNum[m] = Math.round(forecast[m - 1]);

  const res = taxYear(year, fact, forecast, s, today, planNum, doneDay);
  return { ok: true as const, today, year, settings: s, ratio, source, fact, doneDay, failed: [...new Set(failed)], readAt: rep.readAt, ...res };
}
