/**
 * Прогноз заказов и выручки по категориям (31.12.2026, просьба владельца: прогноз «Финансов» — от наших
 * категорий, их динамики, новых категорий, остатков, оборачиваемости и привлечённых денег, а не от общего роста).
 *
 * Как считаем каждую категорию (заказы в рублях, WB и Ozon вместе):
 *   1. Сезон — из спроса на рынке за два года (Вордстат + кабинеты, «Закупки → Сезонность»). Своей истории
 *      всего год, и в ней рост смешан с сезоном, поэтому её сезонностью не считаем. Нет данных рынка — без сезона.
 *   2. Уровень и рост — по последним закрытым месяцам без сезона: наклон за 6 месяцев (у новой категории — за 3).
 *      Рост ограничен и со временем затухает (×0,9 в месяц): высокий темп годами не держится.
 *   3. Статус: новая (продаётся меньше 6 месяцев), растёт, стоит, падает, угасает (втрое ниже своего пика).
 *   4. Остатки: пока новая партия не может приехать (срок закупки), продать больше, чем лежит на складах
 *      и едет, нельзя — прогноз этих месяцев режется по товару.
 *   5. Заказы → выручка: доля выручки в заказах категории на каждой площадке за 3 месяца (выкуп, скидки).
 * Сверху — привлечённые деньги (займы, вклады): часть уходит в товар и даёт заказы через срок закупки,
 * за несколько месяцев оборота.
 * Коридор: тот же сезон, рост категории ±1,5 п.п. в месяц — осторожный всегда ниже смелого.
 */
export type Mp = 'wb' | 'ozon';
export type Ym = string;
export const SCEN = ['low', 'base', 'high'] as const;
export type Scen = typeof SCEN[number];
type Tri = Record<Scen, number>;

export type CatMonth = { cat: string; mp: Mp; ym: Ym; rub: number; rev: number };
export type CatStock = {
  /** Остаток на складах и в пути по цене продажи, ₽ (то, что можно продать до новой партии). */
  retailRub: number;
  /** Только то, что уже на складах, ₽ по цене продажи. */
  onHandRub: number;
  /** То же по себестоимости, ₽. */
  costRub: number;
  /** На сколько дней хватит при нынешних продажах: на складах / вместе с тем, что едет. */
  daysOnHand: number | null; daysTotal: number | null;
};
export type CapitalEvent = { ym: Ym; amount: number; label: string; kind: 'credit' | 'investor'; past: boolean };
export type ForecastParams = {
  /** Поправка владельца к росту всех категорий, доля в месяц (0,01 = +1 п.п.). */
  gAdj: number;
  /** Насколько учитывать сезон рынка, 0..1. */
  seasonStrength: number;
  /** Какая доля привлечённых денег идёт в товар. */
  capitalUse: number;
  /** Срок «оплатили партию → начали продавать», месяцев. */
  leadMonths: number;
  /** За сколько месяцев распродаётся партия. */
  turnMonths: number;
  /** Себестоимость в заказах, доля (товар за 1 ₽ заказов). */
  costShare: number;
  /** Сколько полных месяцев вперёд новая партия точно не успеет: в них продаём только то, что есть и едет. */
  capMonths: number;
};
export const DEFAULT_PARAMS: ForecastParams = { gAdj: 0, seasonStrength: 1, capitalUse: 0.7, leadMonths: 2, turnMonths: 3, costShare: 0.5, capMonths: 1 };

export type CatStatus = 'new' | 'grow' | 'flat' | 'fall' | 'fade';
export const STATUS_LABEL: Record<CatStatus, string> = { new: 'новая', grow: 'растёт', flat: 'стоит', fall: 'падает', fade: 'угасает' };

export type CatInput = {
  cat: string;
  /** Сезон рынка по месяцам янв..дек для WB и Ozon; null — данных рынка нет. */
  season: { wb: number[]; ozon: number[] } | null;
  stock: CatStock | null;
  /** Динамика последних недель (заказы ₽): 4 недели против 4 предыдущих — для новых категорий. */
  weeks?: { last4: number; prev4: number } | null;
};

export type CatForecast = {
  cat: string; status: CatStatus; firstYm: Ym; ageMonths: number;
  /** Доля категории в заказах за 3 последних месяца. */
  share: number;
  /** Заказы в месяц, ₽: в среднем за 3 последних месяца и уровень без сезона на конец истории. */
  avg3: number; level: number;
  /** Рост в месяц без сезона (до затухания), доля. */
  g: number;
  seasonBy: 'market' | 'none';
  /** Сезон рынка по месяцам (среднее = 1), для показа. */
  season: number[];
  wbShare: number;
  ratio: Record<Mp, number>;
  stock: CatStock | null;
  weeks: { last4: number; prev4: number } | null;
  /** Заказы ₽ за 12 месяцев прогноза (базовый) и за 12 прошлых месяцев. */
  next12: number; past12: number;
  /** Месяцы, где прогноз срезан остатком (до прихода новой партии). */
  cappedMonths: Ym[];
  months: Array<{ ym: Ym; orders: Tri; rev: Tri }>;
};

export type ForecastMonth = {
  ym: Ym;
  orders: Tri; rev: Tri;
  /** Выручка по площадкам (базовый). */
  revMp: Record<Mp, number>;
  /** Из них — за счёт привлечённых денег (базовый). */
  capOrders: number; capRev: number;
  /** Выручка без сезона (базовый) — для запаса товара в плане. */
  level: number;
};
export type Forecast = {
  cats: CatForecast[];
  months: ForecastMonth[];
  capital: Array<CapitalEvent & { toStock: number; orders: number; fromYm: Ym; toYm: Ym }>;
  params: ForecastParams;
  /** Последний месяц истории, от которого считаем (t = 0), и был ли он неполным. */
  lastYm: Ym; partialYm: Ym | null;
};

// ─── помощники ──────────────────────────────────────────────────────────────

export const ymAdd = (ym: Ym, n: number): Ym => {
  const [y, m] = ym.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
};
const monthIdx = (ym: Ym) => Number(ym.slice(5, 7)) - 1;
const ymDiff = (a: Ym, b: Ym) => { const [ya, ma] = a.split('-').map(Number), [yb, mb] = b.split('-').map(Number); return (yb * 12 + mb) - (ya * 12 + ma); };
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const sum = (a: number[]) => a.reduce((s, x) => s + x, 0);

/** Сезон к среднему 1, ослабленный на strength (0 — без сезона). */
export function normSeason(k: number[] | null | undefined, strength: number): number[] {
  if (!k || k.length !== 12 || k.some(x => !Number.isFinite(x) || x <= 0)) return Array(12).fill(1);
  const m = mean(k);
  const s = k.map(x => 1 + strength * (x / m - 1));
  const n = mean(s);
  return s.map(x => x / n);
}

/** Наклон ln(y) по месяцам (МНК). Нужны хотя бы 2 точки > 0. */
export function logSlope(ys: number[]): { b: number; last: number } | null {
  const pts = ys.map((y, i) => [i, y] as const).filter(([, y]) => y > 0);
  if (pts.length < 2) return null;
  const xs = pts.map(p => p[0]), ls = pts.map(p => Math.log(p[1]));
  const mx = mean(xs), ml = mean(ls);
  const sxx = sum(xs.map(x => (x - mx) ** 2));
  const b = sxx > 0 ? sum(xs.map((x, i) => (x - mx) * (ls[i] - ml))) / sxx : 0;
  return { b, last: Math.exp(ml + b * (ys.length - 1 - mx)) };
}

/** Рост «новой» и «старой» категории: пределы в месяц (до затухания). */
const G_LIM = { new: [-0.05, 0.08], old: [-0.04, 0.05] } as const;
const DAMP = 0.9;
const BAND = 0.015;
/** С какой суммы в месяц категория считается начавшей продаваться, ₽. */
const START_RUB = 300_000;

// ─── расчёт ─────────────────────────────────────────────────────────────────

/**
 * hist — заказы и выручка категорий по месяцам. Месяцы до lastYm включительно — закрытые; partial — текущий
 * неполный месяц с множителем до полного (дни месяца ÷ внесённые дни), берётся только как ещё одна точка уровня.
 */
export function forecast(args: {
  hist: CatMonth[]; cats: CatInput[]; lastYm: Ym; partial?: { ym: Ym; factor: number } | null;
  capital: CapitalEvent[]; params?: Partial<ForecastParams>; horizon?: number;
  /** Месяцы середины окон «4 недели» и «4 недели до них» — для сезона недельной динамики. */
  weeksYm?: { last: Ym; prev: Ym };
}): Forecast {
  const P: ForecastParams = { ...DEFAULT_PARAMS, ...(args.params ?? {}) };
  const H = args.horizon ?? 18;
  const lastYm = args.lastYm;
  const partial = args.partial && args.partial.factor >= 1 && args.partial.factor <= 2.5 ? args.partial : null;
  const info = new Map(args.cats.map(c => [c.cat, c]));
  const names = [...new Set(args.hist.map(h => h.cat))];

  // общие доли выручки в заказах по площадкам — запасной вариант для категорий без выкупов
  const last3 = [0, 1, 2].map(i => ymAdd(lastYm, -i));
  const mpRatio: Record<Mp, number> = { wb: 0.85, ozon: 0.7 };
  for (const mp of ['wb', 'ozon'] as const) {
    const r = args.hist.filter(h => h.mp === mp && last3.includes(h.ym));
    const rub = sum(r.map(h => h.rub)), rev = sum(r.map(h => h.rev));
    if (rub > 0 && rev > 0) mpRatio[mp] = clamp(rev / rub, 0.3, 1.2);
  }
  const total3 = sum(args.hist.filter(h => last3.includes(h.ym)).map(h => h.rub));

  const cats: CatForecast[] = [];
  for (const cat of names) {
    const rows = args.hist.filter(h => h.cat === cat);
    const inf = info.get(cat);
    const byYm = (ym: Ym, mp?: Mp) => sum(rows.filter(h => h.ym === ym && (!mp || h.mp === mp)).map(h => h.rub));
    const firstYm = [...new Set(rows.filter(h => h.rub > 0).map(h => h.ym))].sort().find(ym => byYm(ym) >= START_RUB) ?? lastYm;
    const ageMonths = Math.max(0, ymDiff(firstYm, lastYm) + 1);
    const wb3 = sum(last3.map(ym => byYm(ym, 'wb'))), oz3 = sum(last3.map(ym => byYm(ym, 'ozon')));
    const wbShare = wb3 + oz3 > 0 ? wb3 / (wb3 + oz3) : rows.some(h => h.mp === 'wb') ? 1 : 0;
    const S = inf?.season ? normSeason(inf.season.wb.map((w, i) => wbShare * w + (1 - wbShare) * (inf.season!.ozon[i] ?? w)), P.seasonStrength) : Array(12).fill(1);
    const seasonBy = inf?.season ? 'market' as const : 'none' as const;
    const isNew = ageMonths < 6;
    const avg3 = mean(last3.map(ym => byYm(ym)));
    // ряд без сезона: закрытые месяцы (у новой — с запуска, не больше 3), неполный текущий — ещё одной точкой
    const n = Math.min(isNew ? 3 : 6, Math.max(1, ageMonths));
    const yms = Array.from({ length: n }, (_, i) => ymAdd(lastYm, -(n - 1 - i)));
    const ys = yms.map(ym => byYm(ym) / S[monthIdx(ym)]);
    if (partial) ys.push(byYm(partial.ym) * partial.factor / S[monthIdx(partial.ym)]);
    const m3 = mean(ys.slice(-3).filter(y => y > 0));
    // темп последних 4 недель без сезона (заказы по дням из API) — свежее месячного отчёта
    const w = inf?.weeks && args.weeksYm ? inf.weeks : null;
    const wNow = w && w.last4 > 0 ? (w.last4 * 30.4 / 28) / S[monthIdx(args.weeksYm!.last)] : null;
    const wPrev = w && w.prev4 > 0 ? (w.prev4 * 30.4 / 28) / S[monthIdx(args.weeksYm!.prev)] : null;
    const wG = wNow !== null && wPrev !== null ? wNow / wPrev - 1 : null;
    let g: number, level: number;
    if (isNew) {
      // Новая категория: скачок запуска вперёд не тянем. Уровень — нынешний темп (4 недели), рост — половина
      // недельной динамики: категория «в фокусе», прогноз сам поправится через неделю-две.
      level = wNow ?? (ys.filter(y => y > 0).slice(-1)[0] ?? 0);
      g = wG !== null ? wG * 0.5 : 0;
    } else {
      // Давняя: уровень — 3 месяца пополам с 4 неделями, рост — наклон за полгода.
      level = wNow !== null && m3 > 0 ? (m3 + wNow) / 2 : m3;
      g = logSlope(ys)?.b ?? 0;
    }
    const lim = isNew ? G_LIM.new : G_LIM.old;
    g = clamp(g + P.gAdj, lim[0], lim[1]);
    const peak12 = Math.max(0, ...Array.from({ length: 12 }, (_, i) => ymAdd(lastYm, -i)).map(ym => byYm(ym) / S[monthIdx(ym)]));
    let status: CatStatus = isNew ? 'new' : g > 0.02 ? 'grow' : g < -0.02 ? 'fall' : 'flat';
    if (!isNew && peak12 > 0 && Math.max(m3, level) < peak12 / 3 && g <= 0.005) status = 'fade';
    if (!Number.isFinite(level) || level < 0) level = 0;

    const ratio: Record<Mp, number> = { wb: mpRatio.wb, ozon: mpRatio.ozon };
    for (const mp of ['wb', 'ozon'] as const) {
      const r = rows.filter(h => h.mp === mp && last3.includes(h.ym));
      const rub = sum(r.map(h => h.rub)), rev = sum(r.map(h => h.rev));
      if (rub >= 200_000 && rev > 0) ratio[mp] = clamp(rev / rub, 0.3, 1.2);
    }

    // по месяцам: уровень × рост с затуханием × сезон; коридор — рост ±BAND
    const months: CatForecast['months'] = [];
    const lvl: Tri = { low: level, base: level, high: level };
    const gs: Tri = { low: g - BAND, base: g, high: g + BAND };
    const start = partial ? partial.ym : ymAdd(lastYm, 1);
    // неполный текущий месяц — тоже прогноз (полный месяц), дальше — следующие
    for (let t = 1, ym = start; t <= H; t++, ym = ymAdd(ym, 1)) {
      const o = {} as Tri, rv = {} as Tri;
      for (const s of SCEN) {
        lvl[s] *= 1 + gs[s] * DAMP ** (t - 1);
        o[s] = Math.max(0, lvl[s] * S[monthIdx(ym)]);
      }
      for (const s of SCEN) rv[s] = o[s] * (wbShare * ratio.wb + (1 - wbShare) * ratio.ozon);
      months.push({ ym, orders: o, rev: rv });
    }
    // остаток: до прихода новой партии нельзя продать больше, чем есть на складах и в пути
    const cappedMonths: Ym[] = [];
    // остаток — на сегодня, поэтому текущий неполный месяц (его продажи уже прошли) не режем
    if (inf?.stock && inf.stock.retailRub > 0) {
      const from = partial ? 1 : 0;
      for (const s of SCEN) {
        let left = inf.stock.retailRub;
        for (let i = from; i < Math.min(from + P.capMonths, months.length); i++) {
          const m = months[i];
          if (m.orders[s] > left) {
            const k = m.orders[s] > 0 ? left / m.orders[s] : 0;
            m.orders[s] = left; m.rev[s] *= k;
            if (s === 'base' && !cappedMonths.includes(m.ym)) cappedMonths.push(m.ym);
          }
          left = Math.max(0, left - m.orders[s]);
        }
      }
    }
    // после среза остатком коридор не должен перевернуться: осторожный ≤ базовый ≤ смелый
    for (const m of months) for (const k of ['orders', 'rev'] as const) {
      const v = [m[k].low, m[k].base, m[k].high].sort((x, y) => x - y);
      m[k] = { low: v[0], base: v[1], high: v[2] };
    }
    const past12 = sum(Array.from({ length: 12 }, (_, i) => byYm(ymAdd(lastYm, -i))));
    cats.push({
      cat, status, firstYm, ageMonths, share: total3 > 0 ? sum(last3.map(ym => byYm(ym))) / total3 : 0, avg3, level, g, seasonBy, season: S,
      wbShare, ratio, stock: inf?.stock ?? null, weeks: inf?.weeks ?? null,
      next12: sum(months.slice(0, 12).map(m => m.orders.base)), past12, cappedMonths, months,
    });
  }
  cats.sort((a, b) => b.share - a.share || b.next12 - a.next12);

  const firstFc = cats[0]?.months[0]?.ym ?? ymAdd(lastYm, 1);
  // привлечённые деньги → товар → заказы через срок закупки, ровно за turnMonths месяцев
  const avgRatio = (() => {
    const o = sum(cats.map(c => c.months[0]?.orders.base ?? 0)), r = sum(cats.map(c => c.months[0]?.rev.base ?? 0));
    return o > 0 ? r / o : 0.75;
  })();
  const capital = args.capital.filter(e => e.amount > 0).map(e => {
    const toStock = e.amount * P.capitalUse;
    const orders = P.costShare > 0 ? toStock / P.costShare : 0;
    // деньги, взятые раньше, дают продажи не раньше первого месяца прогноза
    const fromYm = [ymAdd(e.ym, Math.max(1, Math.round(P.leadMonths))), firstFc].sort().slice(-1)[0];
    return { ...e, toStock, orders, fromYm, toYm: ymAdd(fromYm, Math.max(1, Math.round(P.turnMonths)) - 1) };
  });
  const capK: Tri = { low: 0.5, base: 1, high: 1 };

  const first = firstFc;
  const months: ForecastMonth[] = [];
  for (let i = 0; i < H; i++) {
    const ym = ymAdd(first, i);
    const orders = {} as Tri, rev = {} as Tri;
    const capOrders = sum(capital.filter(c => ym >= c.fromYm && ym <= c.toYm).map(c => c.orders / Math.max(1, Math.round(P.turnMonths))));
    for (const s of SCEN) {
      orders[s] = sum(cats.map(c => c.months[i]?.orders[s] ?? 0)) + capOrders * capK[s];
      rev[s] = sum(cats.map(c => c.months[i]?.rev[s] ?? 0)) + capOrders * capK[s] * avgRatio;
    }
    const revMp: Record<Mp, number> = { wb: 0, ozon: 0 };
    for (const c of cats) {
      const m = c.months[i]; if (!m) continue;
      const wbPart = m.orders.base * c.wbShare * c.ratio.wb;
      revMp.wb += wbPart; revMp.ozon += m.rev.base - wbPart;
    }
    revMp.ozon += capOrders * avgRatio;   // новые деньги — на основную площадку
    const level = sum(cats.map(c => { const m = c.months[i]; return m ? m.rev.base / (c.season[monthIdx(ym)] || 1) : 0; })) + capOrders * avgRatio;
    months.push({ ym, orders, rev, revMp, capOrders, capRev: capOrders * avgRatio, level });
  }
  return { cats, months, capital, params: P, lastYm, partialYm: partial?.ym ?? null };
}
