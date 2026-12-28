/**
 * «Товары по выручке» на главной: сколько артикулов попало в каждую ступень суммы
 * заказов за период. Чистый расчёт — без базы и экрана; проверка — scripts/check-revenue-tiers.ts.
 * Ступени не пересекаются: нижняя граница входит, верхняя — нет.
 */
export type SoldItem = { cnt: number; rub: number };

export type TierKey = 't3m' | 't1m' | 't500' | 't300' | 't100' | 't0';
export type RevenueTier = { key: TierKey; label: string; from: number };

/** От большей к меньшей; верхняя граница ступени — нижняя граница предыдущей. */
export const REVENUE_TIERS: readonly RevenueTier[] = [
  { key: 't3m', label: '3 млн ₽ и больше', from: 3_000_000 },
  { key: 't1m', label: 'От 1 до 3 млн ₽', from: 1_000_000 },
  { key: 't500', label: 'От 500 тыс. до 1 млн ₽', from: 500_000 },
  { key: 't300', label: 'От 300 до 500 тыс. ₽', from: 300_000 },
  { key: 't100', label: 'От 100 до 300 тыс. ₽', from: 100_000 },
  { key: 't0', label: 'Меньше 100 тыс. ₽', from: -Infinity },
];
/** С этой суммы товар входит в «Доля товаров от 300 тыс. ₽». */
export const STRONG_FROM = 300_000;

export type RevenueTiersResult<T> = {
  tiers: Record<TierKey, T[]>;
  /** Все артикулы с заказами. */
  all: T[];
  /** Артикулы с суммой от STRONG_FROM. */
  strong: T[];
  rub: number; cnt: number;
  /** Сумма заказов ÷ штуки; null — заказов нет, делить не на что. */
  avgCheck: number | null;
  /** strong ÷ all × 100; null — заказов нет. */
  strongPct: number | null;
};

export const tierOf = (rub: number): TierKey => (REVENUE_TIERS.find(t => rub >= t.from) ?? REVENUE_TIERS[REVENUE_TIERS.length - 1]).key;

/** Раскладывает товары по ступеням; внутри каждой — от большей суммы к меньшей. */
export function revenueTiers<T extends SoldItem>(items: readonly T[]): RevenueTiersResult<T> {
  const all = items.filter(p => p.cnt > 0 || p.rub > 0).sort((a, b) => b.rub - a.rub);
  const tiers: Record<TierKey, T[]> = { t3m: [], t1m: [], t500: [], t300: [], t100: [], t0: [] };
  for (const p of all) tiers[tierOf(p.rub)].push(p);
  const strong = all.filter(p => p.rub >= STRONG_FROM);
  const rub = all.reduce((s, p) => s + p.rub, 0);
  const cnt = all.reduce((s, p) => s + p.cnt, 0);
  return {
    tiers, all, strong, rub, cnt,
    avgCheck: cnt > 0 ? rub / cnt : null,
    strongPct: all.length ? strong.length / all.length * 100 : null,
  };
}
