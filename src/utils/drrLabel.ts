/**
 * Подпись строки «Реклама» в калькуляторе маржи (21.12.2026).
 *
 * ДРР приходит из сверенного окна рекламы (api/_lib/ads/drrFact.ts) вместе с
 * объяснением: даты, расход и заказы. Если ДРР неизвестен (окно не сверено, расход
 * без заказов), его больше НЕ подменяют молча ДРР из старого API, колонкой таблицы
 * или 7 % по умолчанию: реклама в марже не учитывается, и это написано прямо.
 */
type DrrVal = { value: number | null; origin: string; note?: string };
type EconDrr = { drr: DrrVal; drr7?: number | null; drr30?: number | null; drrPick?: string } | undefined;

/** ДРР для расчёта: ручное значение → факт → 0 (и тогда unknown = true). */
export function drrForCalc(manual: number | undefined, e: EconDrr): { drr: number; unknown: boolean } {
  if (manual != null) return { drr: manual, unknown: false };
  if (e?.drr.value != null) return { drr: e.drr.value, unknown: false };
  return { drr: 0, unknown: true };
}

export function drrLabel(drr: number, manual: boolean, unknown: boolean, e: EconDrr): string {
  if (manual) return `Реклама ДРР (${drr}%) · вручную`;
  if (unknown) return `Реклама: ДРР неизвестен${e?.drr.note ? ` — ${e.drr.note}` : ''}. В марже не учтена`;
  const est = e?.drr.origin === 'store-avg' ? ' · оценка' : '';
  const both = e && (e.drr7 != null || e.drr30 != null) ? ` · 7д ${e.drr7 ?? '—'}% / 30д ${e.drr30 ?? '—'}%` : '';
  return `Реклама ДРР (${drr}%)${est}${e?.drr.note ? ` · ${e.drr.note}` : ''}${both}`;
}
