/**
 * Отчёт финансиста (17.12.2026) — разбор листов «PNL_месяц» и «BS» таблицы финменеджера
 * для вкладок «Итоги», «Баланс», «Рост», «Налоги» раздела «Финансы».
 *
 * Главное правило (решение владельца 17.12): пункты ищем ПО НАЗВАНИЮ в столбце B,
 * а не по номеру строки — финансист добавляет строки, номера едут. Столбцы — по шапке:
 * строка «Показатели ↓» (площадка), над ней кабинет и номер месяца, под ней «руб.» / «%».
 * Если пункт не найден — он попадает в missing и на экране называется словами.
 */

export type RepMp = 'wb' | 'ozon' | 'ym' | 'total';
export const REP_METRICS = [
  'revenue', 'ordersRub', 'ordersCnt', 'margin', 'taxBase', 'marginAfterTax',
  'ebitda', 'netProfit', 'divD', 'divA', 'retained', 'vat', 'usn',
] as const;
export type RepMetric = typeof REP_METRICS[number];

/** Названия пунктов (как у финансиста) — что ищем и как показываем. */
export const REP_LABELS: Record<RepMetric, string> = {
  revenue: 'Выручка по продажам',
  ordersRub: 'Заказы, ₽',
  ordersCnt: 'Заказы, шт',
  margin: 'Маржинальная прибыль',
  taxBase: 'Выручка после СПП (с выкупами)',
  marginAfterTax: 'Маржа после налога',
  ebitda: 'Операционная прибыль (EBITDA)',
  netProfit: 'Чистая прибыль',
  divD: 'Дивиденды Дмитрий',
  divA: 'Дивиденды Александр',
  retained: 'Нераспределенная прибыль',
  vat: 'НДС',
  usn: 'УСН',
};

type Rule = { re: RegExp; unit?: RegExp; last?: boolean };
const norm = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').replace(/ё/g, 'е').trim();
const RULES: Record<RepMetric, Rule> = {
  revenue: { re: /^Выручка по продажам$/i },
  ordersRub: { re: /^Заказы$/i, unit: /^руб/i },
  ordersCnt: { re: /^Заказы$/i, unit: /^шт/i },
  margin: { re: /^Маржинальная прибыль$/i },
  // «Выручка после СПП (с выкупами)» встречается дважды — берём нижнюю (в блоке налогов)
  taxBase: { re: /^Выручка после СПП \(с выкупами\)$/i, last: true },
  marginAfterTax: { re: /^Маржа после налога$/i },
  ebitda: { re: /EBITDA/i },
  netProfit: { re: /^Чистая прибыль$/i },
  divD: { re: /^Дивиденды Дмитрий$/i },
  divA: { re: /^Дивиденды Александр$/i },
  retained: { re: /^Нераспределенная прибыль$/i },
  vat: { re: /^НДС/i, last: true },
  usn: { re: /^УСН/i, last: true },
};

/** Номер строки (с 1) каждого пункта: null — пункт не найден. */
export function findRows(rows: unknown[][]): Record<RepMetric, number | null> {
  const out = {} as Record<RepMetric, number | null>;
  for (const k of REP_METRICS) {
    const r = RULES[k]; let hit: number | null = null;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] ?? [];
      if (!r.re.test(norm(row[1]))) continue;
      if (r.unit && !r.unit.test(norm(row[2]))) continue;
      hit = i + 1;
      if (!r.last) break;
    }
    out[k] = hit;
  }
  return out;
}

export type MonthVals = Partial<Record<RepMp, Partial<Record<RepMetric, number>>>>;
export type PnlParsed = {
  /** 1..12 → площадка → пункт → ₽ */
  months: Record<number, MonthVals>;
  rows: Record<RepMetric, number | null>;
  missing: RepMetric[];
  /** Месяцы, где у финансиста есть выручка (заполнены). */
  filled: number[];
};

const toNum = (v: unknown): number => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const s = String(v ?? '').replace(/\s| /g, '').replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
};

/** Разбор «PNL_месяц». Ozon = все кабинеты Ozon (Avto Vibe + STILTON). */
export function parsePnl(rows: unknown[][]): PnlParsed {
  const rowsOf = findRows(rows);
  const missing = REP_METRICS.filter(k => rowsOf[k] === null);
  const months: Record<number, MonthVals> = {};
  const h = rows.findIndex(r => (r ?? []).some(c => /^Показатели/i.test(norm(c))));
  if (h < 2) return { months, rows: rowsOf, missing: [...REP_METRICS], filled: [] };
  const monthRow = rows[h - 2] ?? [], cabRow = rows[h - 1] ?? [], mpRow = rows[h] ?? [], unitRow = rows[h + 1] ?? [];
  const width = Math.max(monthRow.length, cabRow.length, unitRow.length);
  for (let c = 2; c < width; c++) {
    const m = toNum(monthRow[c]);
    // номер месяца 1..12; блок «выбранный месяц» с датой-числом (45992) пропускаем
    if (!Number.isInteger(m) || m < 1 || m > 12 || !norm(monthRow[c])) continue;
    if (!/^руб/i.test(norm(unitRow[c]))) continue;
    const cab = norm(cabRow[c]), mpName = norm(mpRow[c]);
    const mp: RepMp | null = /^Всего$/i.test(cab) ? 'total' : /^WB$/i.test(mpName) ? 'wb' : /^Ozon$/i.test(mpName) ? 'ozon' : /^YM$/i.test(mpName) ? 'ym' : null;
    if (!mp) continue;
    const mv = (months[m] ??= {});
    const dst = (mv[mp] ??= {});
    for (const k of REP_METRICS) {
      const r = rowsOf[k]; if (r === null) continue;
      dst[k] = (dst[k] ?? 0) + toNum(rows[r - 1]?.[c]);
    }
  }
  const filled = Object.keys(months).map(Number).filter(m => {
    const v = months[m]; return Math.abs(v.wb?.revenue ?? 0) + Math.abs(v.ozon?.revenue ?? 0) > 0;
  }).sort((a, b) => a - b);
  return { months, rows: rowsOf, missing, filled };
}

// ─── Баланс (лист «BS») ─────────────────────────────────────────────────────

export const BS_KEYS = ['assets', 'fixed', 'stock', 'cash', 'recvMp', 'recvOther', 'equity', 'retained', 'profitCur', 'divMonth', 'liab', 'credits', 'investors', 'suppliers', 'taxes'] as const;
export type BsKey = typeof BS_KEYS[number];
export const BS_LABELS: Record<BsKey, string> = {
  assets: 'Активы', fixed: 'Внеоборотные активы', stock: 'Запасы', cash: 'Деньги на счетах', recvMp: 'Ждём от маркетплейсов',
  recvOther: 'Прочая дебиторка', equity: 'Собственный капитал', retained: 'Нераспределённая прибыль', profitCur: 'Прибыль текущего периода',
  divMonth: 'Дивиденды за месяц', liab: 'Заёмные и долги', credits: 'Кредиты', investors: 'Займы инвесторов', suppliers: 'Долг поставщикам', taxes: 'Налоги к уплате',
};
const BS_RULES: Record<Exclude<BsKey, 'taxes'>, RegExp> = {
  assets: /^АКТИВЫ$/i, fixed: /Внеоборотные активы/i, stock: /^Запасы$/i, cash: /^Денежные средства$/i,
  recvMp: /^Дебиторская задолж.*МП/i, recvOther: /^Дебиторская задолженность$/i,
  equity: /Собственный капитал/i, retained: /^Нераспределенная прибыль$/i, profitCur: /^Прибыль текущего периода/i,
  divMonth: /^Дивиденды за месяц/i, liab: /Кредиторская задолженность/i, credits: /^Кредиты$/i,
  investors: /^Займы инвесторов/i, suppliers: /^Задолженность перед поставщик/i,
};
export type BsPoint = { date: string } & Record<BsKey, number> & { other: number };

/** Дата из шапки: «01.12.2025», «14.1.2026» или число дней Google (46359). */
export function sheetDate(v: unknown): string | null {
  if (typeof v === 'number' && v > 30000 && v < 80000) {
    return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
  }
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(norm(v));
  if (!m) return null;
  return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

export function parseBs(rows: unknown[][]): { points: BsPoint[]; missing: string[] } {
  const h = rows.findIndex(r => (r ?? []).some(c => /Управленческий баланс/i.test(norm(c))));
  if (h < 0) return { points: [], missing: ['шапка «Управленческий баланс»'] };
  const head = rows[h] ?? [];
  const label = (r: unknown[]) => norm(r?.[2]) || norm(r?.[1]);
  const rowOf: Partial<Record<BsKey, number>> = {};
  const taxRows: number[] = [];
  for (let i = h + 1; i < rows.length; i++) {
    const l = label(rows[i] ?? []);
    if (/^Налоги \d{4}$/i.test(l)) { taxRows.push(i); continue; }
    for (const k of Object.keys(BS_RULES) as Array<keyof typeof BS_RULES>) {
      if (rowOf[k] === undefined && BS_RULES[k].test(l)) rowOf[k] = i;
    }
  }
  const missing = (Object.keys(BS_RULES) as BsKey[]).filter(k => rowOf[k] === undefined).map(k => BS_LABELS[k]);
  const points: BsPoint[] = [];
  for (let c = 3; c < head.length; c++) {
    const date = sheetDate(head[c]);
    if (!date) continue;
    const p = { date } as BsPoint;
    for (const k of BS_KEYS) p[k] = k === 'taxes' ? 0 : (rowOf[k] !== undefined ? Math.round(toNum(rows[rowOf[k]!]?.[c])) : 0);
    p.taxes = Math.round(taxRows.reduce((s, i) => s + toNum(rows[i]?.[c]), 0));
    p.other = Math.max(0, p.liab - p.credits - p.investors - p.suppliers - p.taxes);
    if (p.assets > 0 && (p.equity !== 0 || p.liab !== 0)) points.push(p);
  }
  points.sort((a, b) => a.date.localeCompare(b.date));
  return { points, missing };
}

/** По какое число финансист внёс месяц: он вносит неделю по пн–вт — это последнее воскресенье до правки. */
export function finCoveredDay(changedAtIso: string | undefined, ym: string): number | null {
  if (!changedAtIso) return null;
  const d = new Date(Date.parse(changedAtIso) + 3 * 3_600_000);
  // правка уже в следующем месяце — финансист закрывал месяц: он внесён целиком
  if (d.toISOString().slice(0, 7) > ym) return new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
  d.setUTCDate(d.getUTCDate() - (d.getUTCDay() === 0 ? 7 : d.getUTCDay()));
  const iso = d.toISOString().slice(0, 10);
  if (iso.slice(0, 7) > ym) return new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
  return iso.slice(0, 7) === ym ? Number(iso.slice(8, 10)) : null;
}

