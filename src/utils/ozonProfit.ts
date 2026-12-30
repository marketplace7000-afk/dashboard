// Формула прибыли Ozon — как в калькуляторе клиента (calcul-ozon), но комиссия,
// логистика и эквайринг подставляются ЖИВЬЁМ из ценового API Ozon
// (v5/product/info/prices → commissions.sales_percent_fbo, fbo_deliv_to_customer_amount, acquiring).
// См. docs/КАЛЬКУЛЯТОРЫ_КЛИЕНТА_ЛОГИКА.md.

export type OzonCalcInput = {
  price: number;      // цена продавца (ЛК)
  cost: number;       // себестоимость, ₽
  commission: number; // комиссия Ozon, % (sales_percent_fbo)
  spp: number;        // скидка площадки, % (цена покупателя = price × (1 − spp/100))
  drr: number;        // реклама, %
  acquiring: number;  // эквайринг, ₽/шт (Ozon отдаёт абсолютом, не %)
  logistic: number;   // логистика Ozon, ₽/шт (доставка + магистраль)
  storage: number;    // хранение, ₽/шт
  returnBase: number; // стоимость обработки возврата, ₽ (fbo_return_flow_amount)
  returnRate: number;
  /** Факт: обратная логистика на 1 проданную шт (отмены+возвраты), ₽. Если задано — вместо returnBase×returnRate. */
  returnCostPerSale?: number; // % возвратов
  usn: number;        // УСН, %
  nds: number;        // НДС, %
};

export type OzonCalcResult = {
  profit: number;
  margin: number;   // %
  roi: number;      // %
  buyerPrice: number;
  breakdown: {
    cost: number; commission: number; acquiring: number; logistic: number;
    storage: number; returnCost: number; usn: number; nds: number; ads: number;
  };
};

export const OZON_DEFAULTS = {
  usn: 6, nds: 5, acquiring: 15, drr: 7, spp: 30, commission: 41, logistic: 156, storage: 5,
  returnBase: 85, returnRate: 5,
};

export function calcOzonProfit(i: OzonCalcInput): OzonCalcResult | null {
  if (!(i.price > 0)) return null;
  const buyerPrice = i.price * (1 - i.spp / 100);          // цена покупателя (база налога/показа)
  // 01.12.2026 Ozon отменил «баллы за скидки» и считает вознаграждение по формуле
  // (сверено до копейки на начислениях v1/finance/accrual/by-day за 01–05.12):
  //   комиссия = max(ПЦТ × ставка × 1%,  выручка − ПЦТ × (1 − ставка)),
  // где ПЦТ — цена продавца (marketing_seller_price), выручка — что заплатил
  // покупатель (+ соинвест Ozon ~1%, его не учитываем — так осторожнее).
  // Пока скидка Ozon меньше ставки, продавцу остаётся ровно ПЦТ × (1 − ставка) —
  // как и раньше считал калькулятор. Но при большой скидке Ozon (цена покупателя
  // ниже ПЦТ × (1 − ставка)) срабатывает минимум 1% от ставки: продавец получает
  // лишь цену покупателя минус этот минимум, и прежняя формула завышала прибыль.
  const pct = i.commission / 100;
  const commission = Math.max(i.price * pct * 0.01, buyerPrice - i.price * (1 - pct));
  const acquiring = i.acquiring;                            // эквайринг (₽ из API)
  // Налоги (30.12.2026: УСН 6 % + НДС 5 %, было 1 % + 5 %) — как в «Финансы → Налоги» и у финансиста:
  // НДС сидит внутри цены (база × ндс/(100+ндс)), УСН — с выручки без НДС.
  const nds = buyerPrice * (i.nds / (100 + i.nds));        // НДС изнутри цены покупателя
  const usn = (buyerPrice - nds) * (i.usn / 100);           // УСН с выручки без НДС
  const ads = i.price * (i.drr / 100);                      // реклама (ДРР)
  const returnCost = i.returnCostPerSale != null && Number.isFinite(i.returnCostPerSale) ? i.returnCostPerSale : i.returnBase * (i.returnRate / 100);   // обратная логистика (возвраты)
  const totalCosts = i.cost + commission + acquiring + i.logistic + i.storage + returnCost + usn + nds + ads;
  // Выручка продавца — цена покупателя (её Ozon и перечисляет за вычетом комиссии).
  // Без скидки Ozon (buyerPrice = price) всё сводится к прежнему price × (1 − ставка).
  const profit = buyerPrice - totalCosts;
  const margin = i.price > 0 ? profit / i.price * 100 : 0; // маржа — от цены продавца, как раньше
  const roi = i.cost > 0 ? profit / i.cost * 100 : 0;
  return { profit, margin, roi, buyerPrice, breakdown: { cost: i.cost, commission, acquiring, logistic: i.logistic, storage: i.storage, returnCost, usn, nds, ads } };
}
