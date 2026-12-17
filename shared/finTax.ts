/**
 * Налоги (17.12.2026) — вкладка «Налоги» раздела «Финансы».
 *
 * База налога = то, что заплатил покупатель (цена после СПП) за выкупленный товар минус возвраты;
 * отменённые заказы в базу не входят (решение владельца 17.12).
 * Ставки владелец задаёт сам: УСН %, ступени НДС (от — до млн ₽ накопленной базы с начала года → %),
 * ставка НДС с начала года (по итогам прошлого года) и годовой лимит.
 * Ступень меняется со следующего месяца после того, как накопленная база перешла порог.
 * Чистые функции — для сервера, экрана и scripts/check-fin-tax.ts.
 */

export type VatStep = { from: number; to: number | null; pct: number };
export type TaxRegime = 'usn' | 'osno';
export type TaxSettings = {
  /** система налогообложения (17.12, просьба владельца): УСН со ступенями НДС или ОСНО с одной ставкой НДС */
  regime: TaxRegime;
  usnPct: number;
  /** ставка НДС с 1 января (по доходу прошлого года) */
  vatStartPct: number;
  vatSteps: VatStep[];
  /** лимит дохода на год (например, предел УСН); null — не задан */
  yearLimit: number | null;
  /** за сколько дней до порога предупреждать */
  warnDays: number;
};

/**
 * По умолчанию — по закону на 2026 (ст. 145, 164 НК, 425-ФЗ; как в таблице финансиста «Порог 5 % / 7 %»):
 * до 20 млн без НДС, 20–272,5 млн — 5 %, 272,5–490,5 млн — 7 %, выше 490,5 млн — конец УСН.
 * Владелец 17.12 назвал порог 7 % «330 млн» — поле редактируемое, по умолчанию стоит закон.
 * НДС «внутри цены»: налог = база × ставка / (100 + ставка); УСН = (база − НДС) × ставка УСН —
 * так считает финансист (ноябрь: 39 396 205 × 5/105 = 1 876 010 ₽ — до рубля как у него).
 */
export const TAX_DEFAULTS: TaxSettings = {
  regime: 'usn',
  usnPct: 1,
  vatStartPct: 5,
  vatSteps: [
    { from: 0, to: 20_000_000, pct: 0 },
    { from: 20_000_000, to: 272_500_000, pct: 5 },
    { from: 272_500_000, to: 490_500_000, pct: 7 },
  ],
  yearLimit: 490_500_000,
  warnDays: 60,
};

export function cleanTaxSettings(x: Partial<TaxSettings> | null | undefined): TaxSettings {
  const n = (v: unknown, d: number) => { const k = Number(v); return Number.isFinite(k) ? k : d; };
  const steps = Array.isArray(x?.vatSteps) && x!.vatSteps.length
    ? x!.vatSteps.map(s => ({ from: Math.max(0, n(s.from, 0)), to: s.to === null || s.to === undefined || String(s.to) === '' ? null : Math.max(0, n(s.to, 0)), pct: Math.max(0, Math.min(30, n(s.pct, 0))) }))
      .sort((a, b) => a.from - b.from)
    : TAX_DEFAULTS.vatSteps;
  const lim = x?.yearLimit === null ? null : n(x?.yearLimit, TAX_DEFAULTS.yearLimit ?? 0) || null;
  return {
    regime: x?.regime === 'osno' ? 'osno' : 'usn',
    usnPct: Math.max(0, Math.min(30, n(x?.usnPct, TAX_DEFAULTS.usnPct))),
    vatStartPct: Math.max(0, Math.min(30, n(x?.vatStartPct, TAX_DEFAULTS.vatStartPct))),
    vatSteps: steps, yearLimit: lim, warnDays: Math.max(7, Math.min(365, n(x?.warnDays, TAX_DEFAULTS.warnDays))),
  };
}

/** Ставка ступени для накопленной базы. */
export function stepPct(cum: number, s: TaxSettings): number {
  let pct = 0;
  for (const st of s.vatSteps) if (cum >= st.from) pct = st.pct;
  return pct;
}
/** Ставка НДС в месяце: не ниже ставки с начала года; ступень — по базе, накопленной ДО месяца. */
export const vatPctFor = (cumBefore: number, s: TaxSettings) => s.regime === 'osno' ? s.vatStartPct : Math.max(s.vatStartPct, stepPct(cumBefore, s));
/** УСН — только на упрощёнке; на ОСНО налог на прибыль считается от прибыли, его ведёт финансист. */
const usnPctOf = (s: TaxSettings) => (s.regime === 'osno' ? 0 : s.usnPct);
/** НДС «внутри цены» и УСН с базы без НДС. */
export const vatOf = (base: number, pct: number) => base * pct / (100 + pct);
export const usnOf = (base: number, pct: number, usnPct: number) => (base - vatOf(base, pct)) * usnPct / 100;

export type TaxMonth = {
  m: number; base: number; kind: 'fact' | 'partial' | 'forecast';
  cum: number; vatPct: number; usn: number; vat: number;
  /** план из снимка начала месяца, если был */
  planBase: number | null; planUsn: number | null; planVat: number | null;
};
export type Crossing = { what: string; amount: number; date: string; pct?: number };

const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(Math.max(1, Math.min(d, daysIn(y, m)))).padStart(2, '0')}`;

/**
 * Год по месяцам. fact[m-1]: факт (или null); forecast[m-1]: прогноз базы полного месяца.
 * Текущий месяц: факт по день curDoneDay включительно + прогноз на оставшиеся дни.
 */
export function taxYear(year: number, fact: Array<number | null>, forecast: number[], s: TaxSettings,
  today: string, plans: Record<number, number> = {}, curDoneDay?: number): { months: TaxMonth[]; crossings: Crossing[]; totalBase: number } {
  const curY = Number(today.slice(0, 4)), curM = Number(today.slice(5, 7));
  const doneDay = curDoneDay ?? Number(today.slice(8, 10)) - 1;
  const months: TaxMonth[] = [];
  let cum = 0;
  const crossings: Crossing[] = [];
  const thresholds: Array<{ what: string; amount: number; pct?: number }> = s.regime === 'osno' ? [] : s.vatSteps.filter(st => st.from > 0 && st.pct > s.vatStartPct) /* ступень не выше ставки с начала года ничего не меняет */.map(st => ({ what: `НДС ${st.pct} %`, amount: st.from, pct: st.pct }));
  if (s.yearLimit && s.regime !== 'osno') thresholds.push({ what: 'Годовой лимит', amount: s.yearLimit });
  for (let m = 1; m <= 12; m++) {
    const past = year < curY || (year === curY && m < curM);
    const isCur = year === curY && m === curM;
    let base: number; let kind: TaxMonth['kind'];
    if (past) { base = fact[m - 1] ?? forecast[m - 1] ?? 0; kind = fact[m - 1] !== null && fact[m - 1] !== undefined ? 'fact' : 'forecast'; }
    else if (isCur) {
      const done = fact[m - 1] ?? 0, share = Math.max(0, Math.min(1, doneDay / daysIn(year, m)));
      base = done + (forecast[m - 1] ?? 0) * (1 - share); kind = 'partial';
    } else { base = forecast[m - 1] ?? 0; kind = 'forecast'; }
    const vatPct = vatPctFor(cum, s);
    const before = cum; cum += base;
    for (const t of thresholds) {
      if (before < t.amount && cum >= t.amount && base > 0) {
        const day = Math.max(1, Math.ceil(((t.amount - before) / base) * daysIn(year, m)));
        crossings.push({ what: t.what, amount: t.amount, date: iso(year, m, day), pct: t.pct });
      }
    }
    const planBase = plans[m] ?? null;
    months.push({
      m, base, kind, cum, vatPct, usn: usnOf(base, vatPct, usnPctOf(s)), vat: vatOf(base, vatPct),
      planBase, planUsn: planBase === null ? null : usnOf(planBase, vatPct, usnPctOf(s)),
      planVat: planBase === null ? null : vatOf(planBase, vatPct),
    });
  }
  return { months, crossings, totalBase: cum };
}
