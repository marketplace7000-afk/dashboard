/**
 * Акции WB и Ozon для раздела «Цены» (15.12.2026).
 *
 * Сервер (api/_lib/promoCatalog.ts) раз в 3 часа собирает: какие акции идут, какой
 * в них бустинг и — по каждому товару — порог цены для входа. Экран по этим данным
 * отвечает на вопрос «если поставить цену X — в какие акции товар войдёт и
 * из каких выпадет». Расчёт «войдёт / не войдёт» — здесь, один на сервер и экран.
 *
 * Правила площадок (проверено на живых ответах API 15.12.2026 и по базе знаний WB):
 *  • Ozon: товар участвует в акции, если его цена ≤ «максимальной цене для акции»
 *    (max_action_price из v1/actions/candidates и v1/actions/products). Бустинг у
 *    обычных акций фиксированный (пишется в описании акции: «бустинг … — 65%»).
 *    В «Эластичном бустинге» бустинг растёт ПО ПРЯМОЙ от min_boost при цене
 *    price_min_elastic до max_boost при цене price_max_elastic и ниже (сверено:
 *    цена 22 000 между 22 750 и 20 312, шкала 15–55 → 27,3 %, ровно как отдал Ozon).
 *  • WB: товар попадает в акцию, если цена со скидкой продавца ≤ «цене для участия»
 *    (planPrice из calendar/promotions/nomenclatures). Бустинг зависит не от товара, а от
 *    доли участвующего ассортимента (ranging в details). По АВТОАКЦИЯМ WB список
 *    товаров и их пороги через API не отдаёт (ответ 422) — по ним known = false.
 */

export type PromoMp = 'ozon' | 'wb';

export type Promo = {
  id: string;
  mp: PromoMp;
  title: string;
  /** Ozon: ELASTIC_BOOSTING / STOCK_DISCOUNT / STOCK_SALE …; WB: auto / regular. */
  kind: string;
  start: string;   // ISO
  end: string;     // ISO
  /** Наибольший бустинг, который даёт акция, %. null — площадка не назвала. */
  boost: number | null;
  /** Шкала бустинга WB: при участии ≥ rate % ассортимента — boost %. */
  ranging?: { rate: number; boost: number }[];
  /** WB: сколько % рассчитанного ассортимента сейчас участвует. */
  participationPct?: number;
  /** Сколько наших товаров участвует / можно добавить. */
  participating?: number;
  potential?: number;
  /** false — площадка не отдаёт по этой акции список товаров (автоакции WB). */
  itemsKnown: boolean;
  elastic?: boolean;
};

export type PromoItem = {
  promoId: string;
  /** Участвует сейчас. */
  inAction: boolean;
  /** Порог входа: цена продавца должна быть не выше, ₽. null — неизвестен. */
  entryPrice: number | null;
  /** Текущая цена в акции (Ozon action_price), ₽. */
  actionPrice?: number;
  /** Бустинг товара сейчас (Ozon current_boost), %. */
  boostNow?: number;
  /** Эластичный бустинг: цена, с которой начинается min, и цена, с которой max. */
  elasticHigh?: number;
  elasticLow?: number;
  minBoost?: number;
  maxBoost?: number;
  /** WB: плановая скидка для входа, %. */
  planDiscount?: number;
};

export type PromoSide = {
  promos: Promo[];
  /** Ozon — по product_id, WB — по nmId. */
  items: Record<string, PromoItem[]>;
  fetchedAt: number | null;
  /** Что не удалось прочитать в последний проход (данные по ним — из прошлого прохода). */
  failed: string[];
};

export type PromoCatalog = { ozon: PromoSide; wb: PromoSide; fetchedAt: number | null; running?: boolean };

/** Бустинг товара в акции при цене price. null — при такой цене товар в акцию не входит. */
export function boostAt(promo: Promo, item: PromoItem, price: number): number | null {
  if (item.entryPrice == null || !(price > 0)) return null;
  if (price > item.entryPrice + 0.5) return null;
  if (promo.elastic && item.elasticHigh && item.elasticLow != null && item.minBoost != null && item.maxBoost != null) {
    const hi = item.elasticHigh, lo = item.elasticLow;
    if (price <= lo || hi <= lo) return item.maxBoost;
    const t = (hi - price) / (hi - lo);
    return Math.round((item.minBoost + t * (item.maxBoost - item.minBoost)) * 10) / 10;
  }
  return promo.boost;
}

export type PromoPlanRow = {
  promo: Promo;
  item: PromoItem | null;
  /** Участвует сейчас (по данным площадки). */
  inNow: boolean;
  /** Войдёт при плановой цене. null — порог неизвестен. */
  fits: boolean | null;
  /** Бустинг при плановой цене (если войдёт), %. */
  boostPlan: number | null;
  /** Наибольший бустинг, который товар может получить в этой акции, %. */
  boostMax: number | null;
  /** Насколько снизить цену, чтобы войти (> 0), или запас до порога (≤ 0), ₽. */
  gap: number | null;
};

/**
 * Акции товара при плановой цене — от самого большого бустинга к меньшему.
 * Акции, где товара нет и порог неизвестен (автоакции WB), идут в конце с fits = null.
 */
export function planPromos(promos: Promo[], items: PromoItem[] | undefined, price: number): PromoPlanRow[] {
  const byId = new Map((items ?? []).map(i => [i.promoId, i]));
  const rows: PromoPlanRow[] = [];
  for (const p of promos) {
    const it = byId.get(p.id) ?? null;
    if (!it) continue;
    const boostMax = p.elastic && it.maxBoost != null ? it.maxBoost : p.boost;
    const boostPlan = boostAt(p, it, price);
    rows.push({
      promo: p, item: it, inNow: it.inAction,
      fits: it.entryPrice == null ? null : boostPlan != null,
      boostPlan, boostMax,
      gap: it.entryPrice == null || !(price > 0) ? null : Math.round(price - it.entryPrice),
    });
  }
  rows.sort((a, b) => (b.boostMax ?? -1) - (a.boostMax ?? -1) || (a.item?.entryPrice ?? 0) - (b.item?.entryPrice ?? 0));
  return rows;
}

/** Бустинг из текста описания акции Ozon: «бустинг в поиске и категории — <b>65%</b>». */
export function boostFromText(html: string): number | null {
  const t = String(html ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
  const m = t.match(/бустинг[^%.;\n]{0,60}?[—–-]\s*(\d{1,3}(?:[.,]\d+)?)\s*%/i)
    ?? t.match(/бустинг[^%.;\n]{0,40}?(\d{1,3}(?:[.,]\d+)?)\s*%/i);
  if (!m) return null;
  const v = Number(m[1].replace(',', '.'));
  return v > 0 && v <= 100 ? v : null;
}

/** Активна ли акция на момент now (или стартует в ближайшие дни — тоже показываем). */
export function promoLive(p: Promo, now = Date.now()): 'now' | 'soon' | 'over' {
  const s = Date.parse(p.start), e = Date.parse(p.end);
  if (Number.isFinite(e) && e < now) return 'over';
  if (Number.isFinite(s) && s > now) return 'soon';
  return 'now';
}
