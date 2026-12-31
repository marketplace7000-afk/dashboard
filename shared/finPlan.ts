/**
 * План баланса и роста компании (17.12.2026) — вкладки «Баланс» и «Рост» раздела «Финансы».
 * Модель предложил финансовый аналитик (разбор 17.12), упрощена до объяснимой владельцу:
 *
 *   Выручка_t = Тренд · (1+g)^t · Сезон[месяц]        Тренд — средняя «очищенная от сезона» выручка 6 закрытых мес.
 *   МП_t      = Выручка_t · маржа%                    EBITDA_t = МП_t − Расходы · (1+рост расходов)^t
 *   ЧП_t      = EBITDA_t · (ЧП/EBITDA за 6 мес)       — проценты по долгам и налоги «как сейчас»
 *   Дивиденды = доля · max(ЧП, 0)                    Капитал_{t+1} = Капитал_t + ЧП − Дивиденды
 *   Кредиты   = прошлое − платежи по кредитам из календаря + новые кредиты (события)
 *   Инвесторы = прошлое − возвраты вкладов из календаря + новые вклады (события)
 *   Запас     = месяцев запаса · Тренд;  Ждём от МП = задержка · Выручка прошлого месяца
 *   Деньги    = все источники − запас − ждём от МП − прочие активы  (по остатку)
 *   Деньги < минимального остатка → «нужно привлечь X к месяцу Y».
 *
 * Сезонность при одном годе истории берётся наполовину: S = 1 + сила·(выручка/среднее − 1), среднее S = 1.
 * Коридор — от осторожного до смелого сценария. Чистые функции: сервер, экран и scripts/check-fin-plan.ts.
 */

export type Ym = string; // '2027-03'
export const ymAdd = (ym: Ym, n: number): Ym => {
  const [y, m] = ym.split('-').map(Number); const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
};
const monthOf = (ym: Ym) => Number(ym.slice(5, 7));
const mean = (a: number[]) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
const sum = (a: number[]) => a.reduce((s, x) => s + x, 0);

/** coveredDays — у неполного месяца: по какое число финансист его внёс (для оценки сезона). */
export type MonthPL = { ym: Ym; rev: number; mp: number; ebitda: number; np: number; div: number; tax: number; orders: number; partial?: boolean; coveredDays?: number };
export type BalStart = { date: string; equity: number; credits: number; investors: number; otherLiab: number; stock: number; recv: number; cash: number; otherAssets: number };
export type FinEvent = { date: string; kind: 'credit' | 'investor'; amount: number; label: string; source: 'calendar' | 'manual' };

export type Assumptions = {
  /** рост тренда в месяц, 0.028 = 2,8 % */
  g: number; mpPct: number; opex: number; opexG: number; npRatio: number;
  divPct: number; stockMonths: number; recvLag: number; minCash: number;
  seasonStrength: number;
  /** сырой индекс выручки по месяцам 1..12 (выручка / среднее), 1 — нет данных */
  seasonRaw: number[];
  /** ручная поправка сезона: месяц → индекс */
  seasonOverride: Record<number, number>;
};
export type Scenario = 'low' | 'base' | 'high';
export const SCENARIO_LABEL: Record<Scenario, string> = { low: 'Осторожный', base: 'Базовый', high: 'Смелый' };

/** Что владелец может задать сам (остальное — из данных). */
export type PlanInputs = Partial<Pick<Assumptions, 'g' | 'mpPct' | 'opex' | 'opexG' | 'divPct' | 'stockMonths' | 'recvLag' | 'minCash' | 'seasonStrength' | 'seasonOverride'>> & {
  events?: FinEvent[];
  gLow?: number; gHigh?: number;
  /** Прогноз по категориям (31.12.2026, shared/finForecast.ts): поправка к росту категорий, сила сезона рынка,
   *  доля новых денег в товар, срок закупки и оборота партии (месяцев), себестоимость в заказах. */
  fcGAdj?: number; fcSeason?: number; fcCapitalUse?: number; fcLead?: number; fcTurn?: number; fcCost?: number;
};

export function seasonRaw(hist: MonthPL[]): number[] {
  const full = hist.filter(m => !m.partial && m.rev > 0).slice(-12);
  const avg = mean(full.map(m => m.rev));
  const s = Array(12).fill(1) as number[];
  if (avg > 0) for (const m of full) s[monthOf(m.ym) - 1] = m.rev / avg;
  // месяц, которого в истории ещё нет целиком (декабрь 2026): оценка по внесённым неделям
  const seen = new Set(full.map(m => monthOf(m.ym)));
  for (const m of hist) {
    if (!m.partial || !m.coveredDays || m.coveredDays < 7 || seen.has(monthOf(m.ym)) || avg <= 0) continue;
    const [y, mm] = m.ym.split('-').map(Number);
    const days = new Date(Date.UTC(y, mm, 0)).getUTCDate();
    s[mm - 1] = (m.rev * days / m.coveredDays) / avg;
  }
  return s;
}
export function seasonIndex(a: Pick<Assumptions, 'seasonRaw' | 'seasonStrength' | 'seasonOverride'>): number[] {
  const s = a.seasonRaw.map(x => 1 + a.seasonStrength * (x - 1));
  const n = mean(s) || 1;
  return s.map((x, i) => a.seasonOverride?.[i + 1] ?? x / n);
}

/** Допущения по умолчанию: окно 6 закрытых месяцев (расходы — 3). */
export function defaults(hist: MonthPL[], start: BalStart | null): Assumptions {
  const full = hist.filter(m => !m.partial && m.rev > 0);
  const w6 = full.slice(-6), w3 = full.slice(-3);
  const rev6 = sum(w6.map(m => m.rev));
  const ebitda6 = sum(w6.map(m => m.ebitda));
  const raw = seasonRaw(hist);
  const base: Assumptions = {
    g: 0.028, mpPct: rev6 > 0 ? sum(w6.map(m => m.mp)) / rev6 : 0.2,
    opex: w3.length ? mean(w3.map(m => m.mp - m.ebitda)) : 0, opexG: 0.02,
    npRatio: ebitda6 > 0 ? Math.min(1, Math.max(0, sum(w6.map(m => m.np)) / ebitda6)) : 0.7,
    divPct: 0.4, stockMonths: 1.2, recvLag: 0.5, minCash: 3_000_000, seasonStrength: 0.5,
    seasonRaw: raw, seasonOverride: {},
  };
  const S = seasonIndex(base);
  const trend = mean(w6.map(m => m.rev / (S[monthOf(m.ym) - 1] || 1)));
  if (start && trend > 0) base.stockMonths = Math.round((start.stock / trend) * 100) / 100;
  // задержка выплат: ждём от МП ÷ выручка последнего закрытого месяца
  const last = full.slice(-1)[0];
  if (start && last && last.rev > 0) base.recvLag = Math.min(1.5, Math.round((start.recv / last.rev) * 100) / 100);
  return base;
}

export const scenario = (a: Assumptions, s: Scenario, inp?: PlanInputs): Assumptions =>
  s === 'low' ? { ...a, g: inp?.gLow ?? Math.min(a.g, 0.012), mpPct: a.mpPct - 0.02, seasonStrength: Math.max(0, a.seasonStrength - 0.1) }
    : s === 'high' ? { ...a, g: inp?.gHigh ?? Math.max(a.g, 0.05), mpPct: a.mpPct + 0.01, seasonStrength: a.seasonStrength + 0.1 }
      : a;

export type PlanRow = {
  ym: Ym; rev: number; mp: number; ebitda: number; np: number; div: number;
  /** Заказы ₽ (прогноз по категориям); нет прогноза — нет и заказов. */
  orders?: number;
  equity: number; credits: number; investors: number; otherLiab: number;
  stock: number; recv: number; otherAssets: number; cash: number; assets: number;
  /** сколько не хватает до минимального остатка (0 — хватает) */
  gap: number;
  events: FinEvent[];
};

/** Прогноз выручки месяца ym по тренду 6 закрытых месяцев (fromYm — последний месяц факта, t = 0). */
export function revForecast(hist: MonthPL[], a: Assumptions, fromYm: Ym, ym: Ym): number {
  const S = seasonIndex(a);
  const full = hist.filter(m => !m.partial && m.rev > 0).slice(-6);
  const trend0 = mean(full.map(m => m.rev / (S[monthOf(m.ym) - 1] || 1)));
  const [fy, fm] = fromYm.split('-').map(Number), [y, m] = ym.split('-').map(Number);
  const t = (y * 12 + m) - (fy * 12 + fm);
  return trend0 * (1 + a.g) ** t * S[m - 1];
}

/**
 * План на months месяцев после месяца start.date.
 * flows: платежи по кредитам и возвраты вкладов из календаря по месяцам (положительные числа).
 */
export function buildPlan(start: BalStart, hist: MonthPL[], a: Assumptions, events: FinEvent[],
  flows: Map<Ym, { creditPay: number; investorPay: number }>, months = 18,
  /** Выручка по месяцам из прогноза по категориям (rev) и она же без сезона (level) — вместо общего тренда. */
  revOf?: Map<Ym, { rev: number; level: number }>): PlanRow[] {
  const S = seasonIndex(a);
  const full = hist.filter(m => !m.partial && m.rev > 0).slice(-6);
  const trend0 = mean(full.map(m => m.rev / (S[monthOf(m.ym) - 1] || 1)));
  const startYm = start.date.slice(0, 7);
  let prevRev = hist.filter(m => m.rev > 0).slice(-1)[0]?.rev ?? trend0;
  let equity = start.equity, credits = start.credits, investors = start.investors;
  const rows: PlanRow[] = [];
  for (let t = 1; t <= months; t++) {
    const ym = ymAdd(startYm, t);
    const fc = revOf?.get(ym);
    const trend = fc ? fc.level : trend0 * (1 + a.g) ** t;
    const rev = fc ? fc.rev : trend * S[monthOf(ym) - 1];
    const mp = rev * a.mpPct;
    const ebitda = mp - a.opex * (1 + a.opexG) ** t;
    const np = ebitda * a.npRatio;
    const div = a.divPct * Math.max(np, 0);
    const ev = events.filter(e => e.date.slice(0, 7) === ym);
    const fl = flows.get(ym) ?? { creditPay: 0, investorPay: 0 };
    equity += np - div;
    credits = Math.max(0, credits - fl.creditPay + sum(ev.filter(e => e.kind === 'credit').map(e => e.amount)));
    investors = Math.max(0, investors - fl.investorPay + sum(ev.filter(e => e.kind === 'investor').map(e => e.amount)));
    const stock = a.stockMonths * trend;
    const recv = a.recvLag * prevRev;
    const otherLiab = start.otherLiab;
    const cash = equity + credits + investors + otherLiab - stock - recv - start.otherAssets;
    rows.push({
      ym, rev, mp, ebitda, np, div, equity, credits, investors, otherLiab, stock, recv, otherAssets: start.otherAssets,
      cash, assets: cash + stock + recv + start.otherAssets, gap: Math.max(0, a.minCash - cash), events: ev,
    });
    prevRev = rev;
  }
  return rows;
}

/** «Нужно привлечь»: первый месяц, где денег меньше минимума, и сколько не хватает в худшей точке. */
export function needFunding(rows: PlanRow[]): { ym: Ym; amount: number } | null {
  const first = rows.find(r => r.gap > 0);
  if (!first) return null;
  return { ym: first.ym, amount: Math.max(...rows.map(r => r.gap)) };
}

// ─── Диагностика здорового роста ───────────────────────────────────────────

export type Level = 'g' | 'y' | 'r';
export type HealthSignal = { id: string; title: string; value: string; level: Level; text: string };
const lvl = (v: number, good: (v: number) => boolean, ok: (v: number) => boolean): Level => good(v) ? 'g' : ok(v) ? 'y' : 'r';
const pct = (v: number) => `${(v * 100).toFixed(1).replace('.', ',')} %`;

export type BalNow = { equity: number; credits: number; investors: number; stock: number; recv: number; cash: number };

/** Сигналы по закрытым месяцам: последние 3 против 3 до них. Мало данных — сигнал не ставим. */
export function health(hist: MonthPL[], bal: BalNow | null, shareTop: { name: string; share: number } | null, upcoming3: number | null): HealthSignal[] {
  const full = hist.filter(m => !m.partial && m.rev > 0);
  const out: HealthSignal[] = [];
  const last3 = full.slice(-3), prev3 = full.slice(-6, -3);
  const rev3 = sum(last3.map(m => m.rev)), mp3 = sum(last3.map(m => m.mp)), np3 = sum(last3.map(m => m.np));
  if (last3.length === 3 && prev3.length === 3) {
    const rPrev = sum(prev3.map(m => m.rev)), mPrev = sum(prev3.map(m => m.mp));
    const gRev = rPrev > 0 ? rev3 / rPrev - 1 : 0, gMp = mPrev > 0 ? mp3 / mPrev - 1 : 0;
    const d = (gMp - gRev) * 100;
    out.push({ id: 'quality', title: 'Растём прибылью, а не только оборотом', value: `продажи ${gRev >= 0 ? '+' : ''}${Math.round(gRev * 100)} % · маржа ${gMp >= 0 ? '+' : ''}${Math.round(gMp * 100)} %`,
      level: lvl(d, v => v >= 0, v => v >= -10),
      text: d >= 0 ? 'Маржинальная прибыль растёт не медленнее продаж.' : 'Прибыль растёт медленнее продаж: рост идёт за счёт скидок или площадки с меньшей маржой.' });
    const opexNow = sum(last3.map(m => m.mp - m.ebitda)), opexPrev = sum(prev3.map(m => m.mp - m.ebitda));
    if (opexPrev > 0 && mPrev > 0) {
      const dd = ((opexNow / opexPrev - 1) - gMp) * 100;
      out.push({ id: 'opex', title: 'Постоянные расходы', value: `${opexNow / opexPrev - 1 >= 0 ? '+' : ''}${Math.round((opexNow / opexPrev - 1) * 100)} % за 3 мес`,
        level: lvl(dd, v => v <= 0, v => v <= 10), text: dd <= 0 ? 'Расходы растут не быстрее прибыли.' : 'Расходы растут быстрее маржинальной прибыли.' });
    }
  }
  if (rev3 > 0) {
    const m = mp3 / rev3;
    out.push({ id: 'margin', title: 'Маржинальность', value: pct(m), level: lvl(m, v => v >= 0.22, v => v >= 0.18), text: `С каждых 100 ₽ продаж остаётся ${Math.round(m * 100)} ₽ маржи.` });
    const n = np3 / rev3;
    out.push({ id: 'net', title: 'Чистая рентабельность', value: pct(n), level: lvl(n, v => v >= 0.1, v => v >= 0.06), text: `Чистая прибыль — ${Math.round(n * 100)} ₽ со 100 ₽ продаж.` });
  }
  const ebitda12 = sum(full.slice(-12).map(m => m.ebitda));
  const avgRev = mean(full.slice(-3).map(m => m.rev));
  if (bal) {
    const debt = bal.credits + bal.investors;
    if (ebitda12 > 0) {
      const x = debt / ebitda12;
      out.push({ id: 'debt', title: 'Долговая нагрузка', value: `${x.toFixed(2).replace('.', ',')} × годовой EBITDA`, level: lvl(x, v => v < 1, v => v <= 2),
        text: `Долг гасится примерно за ${Math.max(1, Math.round(x * 12))} мес. операционной прибыли.` });
    }
    if (bal.equity > 0) {
      const x = debt / bal.equity;
      out.push({ id: 'lev', title: 'Долг к своим деньгам', value: x.toFixed(2).replace('.', ','), level: lvl(x, v => v < 0.5, v => v <= 1),
        text: x < 0.5 ? 'Чужих денег меньше половины своих.' : x <= 1 ? 'Чужих денег уже больше половины своих.' : 'Чужих денег больше, чем своих.' });
    }
    if (avgRev > 0) {
      const days = Math.round(bal.stock / avgRev * 30);
      out.push({ id: 'stock', title: 'Запас товара', value: `${days} дн.`, level: lvl(days, v => v < 45, v => v <= 75), text: `Товара на складах хватит примерно на ${days} дн. продаж.` });
    }
    if (upcoming3 !== null && upcoming3 > 0) {
      const x = (bal.cash + bal.recv) / upcoming3;
      out.push({ id: 'liq', title: 'Хватит ли денег на ближайшие платежи', value: x.toFixed(2).replace('.', ','), level: lvl(x, v => v > 1.2, v => v >= 0.8),
        text: 'Деньги на счетах и ожидаемые выплаты площадок против расходов календаря на 3 месяца вперёд.' });
    }
  }
  const np6 = sum(full.slice(-6).map(m => m.np)), div6 = sum(full.slice(-6).map(m => m.div));
  if (np6 > 0) {
    const x = div6 / np6;
    out.push({ id: 'div', title: 'Дивиденды против роста', value: pct(x) + ' прибыли', level: lvl(x, v => v <= 0.4, v => v <= 0.6),
      text: x <= 0.4 ? 'Большая часть прибыли остаётся в деле.' : 'Изъятие прибыли тормозит рост своих денег.' });
  }
  if (shareTop) {
    out.push({ id: 'conc', title: 'Зависимость от одной площадки', value: `${shareTop.name} ${Math.round(shareTop.share * 100)} %`, level: lvl(shareTop.share, v => v < 0.6, v => v <= 0.8),
      text: shareTop.share > 0.8 ? 'Почти всё на одной площадке — риск блокировок и смены комиссий.' : 'Продажи распределены между площадками.' });
  }
  const order: Record<Level, number> = { r: 0, y: 1, g: 2 };
  return out.sort((a, b) => order[a.level] - order[b.level]);
}
