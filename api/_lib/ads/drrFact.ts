/**
 * ДРР ТОВАРА ДЛЯ «ЦЕН» — ИЗ СВЕРЕННЫХ ДАННЫХ (21.12.2026).
 *
 * Что было не так (аудит 21.12 по окнам 14–20.12 и 21.11–20.12):
 *   • Ozon брался из асинхронного товарного отчёта Performance. Окно 30 дн было
 *     неполным (21 товар из ~32, 937 тыс. ₽ из 1,03 млн), но считалось «есть
 *     данные» — и товар, не попавший в отчёт, получал «рекламы не было», 0 %.
 *   • Окна включали сегодняшний незакрытый день, а знаменатель (аналитика за 7/30
 *     дн) мог прийти из соседнего окна — расход и заказы за разные даты.
 *   • Знаменатель Ozon запасным путём падал на выручку только с рекламы.
 *
 * Как теперь:
 *   • Расход по товару — товарная статистика «кампания × товар × день»
 *     (ad_stat_day, тот же источник, что у раздела «Реклама»): WB — по nmId,
 *     Ozon — по SKU площадки с проверенной привязкой к артикулу.
 *   • Ozon сверяется по каждой кампании и дню с официальными списаниями
 *     (ad_expense_day, statistics/expense/json). Что площадка списала, но по
 *     товарам не отдала (внешний трафик, «Оплата за заказ», недособранный день),
 *     показывается как НЕРАСПРЕДЕЛЁННОЕ с причиной, а не как ноль у товаров.
 *   • Заказы — все заказы товара из РНП за те же закрытые дни (rnpOrdersByKey).
 *   • Окно, не прошедшее сверку, ДРР не даёт. Тогда показывается последнее
 *     сверенное окно — с его датами; заказы берутся за те же его даты.
 */
import { mskDate } from '../mskDate';
import { normSku } from '../costs';
import { adsMetaGet, adsMetaSet, readExpenseDays, statByCampaignSku, type AdMp } from './store';

export type DrrKeyFact = { spend: number; amount: number; cnt: number };

export type UnallocatedPart = { reason: string; rub: number; campaigns: string[] };

export type DrrWindow = {
  mp: AdMp;
  from: string;
  to: string;
  days: number;
  /** Окно прошло сверку: только по такому ДРР считается фактом. */
  verified: boolean;
  /** Что помешало сверке — словами, для экрана. */
  problems: string[];
  /** Расход по данным площадки (Ozon — официальные списания; WB — сумма товарной статистики). */
  official: number;
  /** Разнесено по товарам (артикулам). */
  allocated: number;
  /** Не разнесено: официальный расход, которого нет в товарных строках, и несопоставленные SKU. */
  unallocated: number;
  unallocatedParts: UnallocatedPart[];
  /** SKU площадки с расходом, у которых нет проверенной привязки к артикулу. */
  unmapped: { sku: string; rub: number }[];
  /**
   * По товарам разнесено больше, чем списано: Ozon показывает расход сверх дневного
   * бюджета, но списывает ровно бюджет (аудит 21.12: 7 случаев за 30 дн, 7–74 ₽).
   * До 2 % по кампании за день это не дыра в данных — окно сверено, сумма видна здесь.
   */
  overAllocated: number;
  /** Все заказы площадки за окно, ₽ (знаменатель «ДРР магазина»). */
  ordersTotal: number;
  byKey: Record<string, DrrKeyFact>;
  /** Это не текущее окно, а последнее сверенное (текущее сверку не прошло). */
  stale?: boolean;
  builtAt: number;
};

const r2 = (v: number) => Math.round(v * 100) / 100;

/** Допуск сверки «статистика ↔ списания» по кампании за день: рубль или 0,5 %. */
export const tolerance = (official: number) => Math.max(1, Math.abs(official) * 0.005);
/** Статистика выше списаний (перерасход сверх бюджета Ozon не списывает): до 2 %. */
const overTolerance = (official: number) => Math.max(1, Math.abs(official) * 0.02);

/** Типы кампаний Ozon, у которых товарная статистика есть в statistics/products/sku. */
const OZ_PRODUCT_TYPES = new Set(['SKU']);

function reasonForType(t: string | null): string {
  const u = String(t ?? '').toUpperCase();
  if (u === 'SEARCH_PROMO' || u === 'ALL_SKU_PROMO') return '«Оплата за заказ»: Ozon не даёт её расход в товарной статистике кампаний';
  if (u === 'REF_VK' || u.startsWith('REF')) return 'Внешний трафик (VK): у кампании нет разбивки по товарам';
  if (u === 'BANNER' || u === 'VIDEO_BANNER') return 'Баннер: расход не привязан к товарам';
  return `кампания типа ${u || 'неизвестно'} без разбивки по товарам`;
}

export type AllocateInput = {
  mp: AdMp;
  from: string;
  to: string;
  /** Все даты окна по порядку. */
  dates: string[];
  stat: { date: string; campaign_id: string; sku: string; spend: number }[];
  /** null — официальных списаний по площадке нет (WB): сверка только по наличию статистики. */
  /** covered — даты, за которые списания собраны (день без списаний тоже «собран»). */
  official: { rows: { date: string; campaign_id: string; obj_type: string | null; spend: number }[]; covered: Set<string> | null } | null;
  /** SKU площадки → ключ товара; null — привязки нет или она не проверена. */
  keyOf: (sku: string) => string | null;
  orders: Map<string, { amount: number; cnt: number }>;
  ordersDays: number;
};

/**
 * Разнести расход по товарам и сверить с официальными списаниями. Чистая функция:
 * всё, что ей нужно, приходит аргументами — её проверяет scripts/check-drr-fact.ts.
 */
export function allocate(inp: AllocateInput): DrrWindow {
  const problems: string[] = [];
  // Одна строка «день × кампания × SKU» — одна сумма. Повторная загрузка той же
  // строки не задваивает расход: берётся последнее значение.
  const statMap = new Map<string, { date: string; campaign_id: string; sku: string; spend: number }>();
  for (const s of inp.stat) statMap.set(`${s.date}|${s.campaign_id}|${s.sku}`, s);
  const statByCampDay = new Map<string, number>();
  for (const s of statMap.values()) {
    if (!(s.spend > 0)) continue;
    const cd = `${s.date}|${s.campaign_id}`;
    statByCampDay.set(cd, (statByCampDay.get(cd) ?? 0) + s.spend);
  }

  const parts = new Map<string, UnallocatedPart>();
  const addPart = (reason: string, rub: number, campaign?: string) => {
    if (!(rub > 0)) return;
    const p = parts.get(reason) ?? { reason, rub: 0, campaigns: [] };
    p.rub += rub;
    if (campaign && !p.campaigns.includes(campaign)) p.campaigns.push(campaign);
    parts.set(reason, p);
  };

  let official = 0;
  let overAllocated = 0;
  // Множитель кампании за день: перерасход сверх бюджета Ozon показывает, но не списывает.
  // Снимаем его в той пропорции, в какой Ozon сам разложил расход кампании по товарам,
  // — так по товарам ложится ровно списанная сумма.
  const factor = new Map<string, number>();
  if (inp.official) {
    const cov = inp.official.covered;
    const notCovered = inp.dates.filter(d => !cov || !cov.has(d));
    if (notCovered.length) {
      problems.push(`официальные списания Ozon не собраны за ${notCovered.length > 3 ? `${notCovered.length} дн (${notCovered[0]}…${notCovered[notCovered.length - 1]})` : notCovered.join(', ')}`);
    }
    const offByCampDay = new Map<string, { spend: number; type: string | null }>();
    for (const o of inp.official.rows) {
      const cd = `${o.date}|${o.campaign_id}`;
      const cur = offByCampDay.get(cd) ?? { spend: 0, type: o.obj_type };
      cur.spend += o.spend;
      offByCampDay.set(cd, cur);
      official += o.spend;
    }
    const badDays = new Set<string>();
    for (const [cd, o] of offByCampDay) {
      if (!(o.spend > 0)) continue;
      const [date, cid] = cd.split('|');
      const s = statByCampDay.get(cd) ?? 0;
      const productType = o.type == null || OZ_PRODUCT_TYPES.has(String(o.type).toUpperCase());
      if (!productType) { addPart(reasonForType(o.type), o.spend, cid); continue; }
      if (s === 0) {
        // Кампания (в т.ч. на паузе или в архиве) списала деньги, а товарных строк нет —
        // день не собран. Это не ноль у товаров, а дыра в данных.
        addPart('товарная статистика за день не собрана', o.spend, cid);
        badDays.add(date);
      } else if (s > o.spend && s - o.spend <= overTolerance(o.spend)) {
        overAllocated += s - o.spend;
        factor.set(cd, o.spend / s);
      } else if (Math.abs(o.spend - s) > tolerance(o.spend)) {
        if (o.spend > s) addPart('товарная статистика меньше списаний', o.spend - s, cid);
        badDays.add(date);
      }
    }
    // Товарные строки без списаний: либо списания не собраны, либо статистика чужая.
    for (const [cd, s] of statByCampDay) {
      if (offByCampDay.has(cd) || !(s > tolerance(0))) continue;
      badDays.add(cd.split('|')[0]);
    }
    if (badDays.size) problems.push(`расход по товарам не сходится со списаниями Ozon за ${[...badDays].sort().join(', ')}`);
  }

  const byKey: Record<string, DrrKeyFact> = {};
  const unmappedRub = new Map<string, number>();
  let allocated = 0;
  for (const s of statMap.values()) {
    if (!(s.spend > 0)) continue;
    const spend = s.spend * (factor.get(`${s.date}|${s.campaign_id}`) ?? 1);
    const key = inp.keyOf(s.sku);
    if (!key) { unmappedRub.set(s.sku, (unmappedRub.get(s.sku) ?? 0) + spend); continue; }
    const x = byKey[key] ?? { spend: 0, amount: 0, cnt: 0 };
    // Один товар в нескольких кампаниях: расходы складываются.
    x.spend += spend;
    byKey[key] = x;
    allocated += spend;
  }

  if (!inp.official) {
    // WB: списания идут пачками (часть — на следующий день), по дням со статистикой
    // их не сверить. Проверяем, что статистика за каждый день окна вообще есть.
    official = allocated + [...unmappedRub.values()].reduce((a, b) => a + b, 0);
    const statDays = new Set([...statMap.values()].map(s => s.date));
    const missing = inp.dates.filter(d => !statDays.has(d));
    if (missing.length) problems.push(`нет рекламной статистики WB за ${missing.join(', ')}`);
  }

  const unmapped = [...unmappedRub].map(([sku, rub]) => ({ sku, rub: r2(rub) })).sort((a, b) => b.rub - a.rub);
  const unmappedSum = unmapped.reduce((a, b) => a + b.rub, 0);
  if (unmappedSum > 0) addPart('SKU площадки не сопоставлен с артикулом', unmappedSum);
  if (inp.ordersDays < inp.dates.length) problems.push(`заказы в РНП собраны за ${inp.ordersDays} из ${inp.dates.length} дн`);

  let ordersTotal = 0;
  for (const [key, o] of inp.orders) {
    ordersTotal += o.amount;
    const x = byKey[key] ?? { spend: 0, amount: 0, cnt: 0 };
    x.amount = o.amount; x.cnt = o.cnt;
    byKey[key] = x;
  }
  for (const k of Object.keys(byKey)) byKey[k] = { spend: r2(byKey[k].spend), amount: r2(byKey[k].amount), cnt: byKey[k].cnt };

  const unallocatedParts = [...parts.values()].map(p => ({ ...p, rub: r2(p.rub) })).sort((a, b) => b.rub - a.rub);
  return {
    mp: inp.mp, from: inp.from, to: inp.to, days: inp.dates.length,
    verified: problems.length === 0,
    problems,
    official: r2(official),
    allocated: r2(allocated),
    unallocated: r2(unallocatedParts.reduce((a, b) => a + b.rub, 0)),
    unallocatedParts,
    unmapped,
    overAllocated: r2(overAllocated),
    ordersTotal: r2(ordersTotal),
    byKey,
    builtAt: Date.now(),
  };
}

/**
 * РНП (21.12.2026): расход Ozon по артикулам за каждый ЗАКРЫТЫЙ день, прошедший сверку
 * со списаниями, и все SKU которого сопоставлены. День, не прошедший сверку, в ответ
 * не попадает — РНП оставляет по нему прежние цифры.
 */
export async function ozonVerifiedDays(dates: string[]): Promise<{ ok: Map<string, Map<string, number>>; skipped: { date: string; why: string }[] }> {
  const { rnpOzonSkuToOffer } = await import('../rnp');
  const { getSkuMap } = await import('../ozonShowcase');
  const keyOf = ozonKeyOf(await getSkuMap().catch(() => ({} as Record<string, string>)), rnpOzonSkuToOffer());
  const ok = new Map<string, Map<string, number>>();
  const skipped: { date: string; why: string }[] = [];
  if (!dates.length) return { ok, skipped };
  const sorted = [...dates].sort();
  const stat = statByCampaignSku('ozon', sorted[0], sorted[sorted.length - 1]);
  const off = readExpenseDays('ozon', sorted[0], sorted[sorted.length - 1]);
  for (const date of sorted) {
    const w = allocate({
      mp: 'ozon', from: date, to: date, dates: [date],
      stat: stat.filter(s => s.date === date),
      official: { rows: off.rows.filter(r => r.date === date), covered: off.covered },
      keyOf, orders: new Map(), ordersDays: 1,
    });
    if (!w.verified) { skipped.push({ date, why: w.problems.join('; ') }); continue; }
    if (w.unmapped.length) { skipped.push({ date, why: `SKU без артикула: ${w.unmapped.map(u => u.sku).join(', ')}` }); continue; }
    ok.set(date, new Map(Object.entries(w.byKey).filter(([, f]) => f.spend > 0).map(([k, f]) => [k, f.spend])));
  }
  return { ok, skipped };
}

/** Закрытые дни: вчера и days−1 дней до него (по Москве). */
export function closedWindow(days: number): { from: string; to: string; dates: string[] } {
  const dates: string[] = [];
  for (let b = days; b >= 1; b--) dates.push(mskDate(b));
  return { from: dates[0], to: dates[dates.length - 1], dates };
}

/** Привязка SKU Ozon → артикул: две карты должны согласоваться; спорная — не привязка. */
export function ozonKeyOf(skuMap: Record<string, string>, rnpMap: Map<string, string>): (sku: string) => string | null {
  return (sku: string) => {
    const a = skuMap[sku] ? normSku(skuMap[sku]) : null;
    const b = rnpMap.get(sku) ? normSku(rnpMap.get(sku)) : null;
    if (a && b && a !== b) return null;
    return a ?? b;
  };
}

const snapKey = (mp: AdMp, days: number) => `drr-fact:verified:${mp}:${days}`;

/**
 * Окно ДРР для «Цен». Текущее (закрытые дни) — если оно сверено; иначе последнее
 * сверенное с его датами и пометкой stale, а проблемы текущего — в problems.
 */
export async function getDrrWindow(mp: AdMp, days: number): Promise<{ current: DrrWindow; shown: DrrWindow | null }> {
  const { rnpOrdersByKey, rnpOzonSkuToOffer } = await import('../rnp');
  const w = closedWindow(days);
  const orders = rnpOrdersByKey(mp, w.from, w.to);
  let keyOf: (sku: string) => string | null;
  if (mp === 'ozon') {
    const { getSkuMap } = await import('../ozonShowcase');
    const skuMap = await getSkuMap().catch(() => ({} as Record<string, string>));
    keyOf = ozonKeyOf(skuMap, rnpOzonSkuToOffer());
  } else {
    keyOf = (sku: string) => (/^\d+$/.test(sku) ? sku : null);
  }
  const current = allocate({
    mp, from: w.from, to: w.to, dates: w.dates,
    stat: statByCampaignSku(mp, w.from, w.to),
    official: mp === 'ozon' ? readExpenseDays('ozon', w.from, w.to) : null,
    keyOf, orders: orders.byKey, ordersDays: orders.daysWithOrders,
  });
  if (current.verified) {
    adsMetaSet(snapKey(mp, days), JSON.stringify(current));
    return { current, shown: current };
  }
  // Сверенный снимок не заменяется несверенным: показываем его, честно с датами.
  let snap: DrrWindow | null = null;
  try { snap = JSON.parse(adsMetaGet(snapKey(mp, days)) ?? 'null'); } catch { snap = null; }
  return { current, shown: snap ? { ...snap, stale: true } : null };
}

/** «14.12–20.12» для подписей. */
export function fmtWindow(w: { from: string; to: string }): string {
  const f = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
  return `${f(w.from)}–${f(w.to)}`;
}
