/**
 * ЭКОНОМИКА ТОВАРА — одна точка сборки входных данных для расчёта прибыли.
 *
 * Зачем этот модуль появился. Платформа выросла как надстройка над таблицей
 * клиента: список товаров собирался из листа `Ozon_wb`, экономика бралась
 * оттуда же. Потом таблицы цен переехали на живые API маркетплейсов, а
 * экономика осталась в таблице — и склейка держалась на том, что артикул
 * присутствует в обоих местах. Новый товар появляется в API сразу, а в листе
 * только когда его туда впишут руками. С этого момента строка на экране есть,
 * а себестоимости, комиссии и ДРР у неё нет.
 *
 * Отсюда выросли сразу несколько жалоб клиента 29.08: «для новых товаров не
 * подтягивается себестоимость», «ДРР у всех 7%», «нет расчёта для части
 * позиций». Это не разные баги, а один: не был определён источник истины.
 *
 * Здесь он определён. Экономика собирается ПО АРТИКУЛУ, независимо от того,
 * попал ли товар в чью-то таблицу, и каждое поле несёт признак происхождения.
 *
 * Два правила, ради которых всё это и делается:
 *
 *  1. НЕТ ДАННЫХ — ЭТО NULL, А НЕ ДЕФОЛТ. Раньше неизвестный ДРР превращался в
 *     7%, а неизвестная комиссия в 25%: цифра выглядела посчитанной, хотя была
 *     выдумана. По таким цифрам принимают решения о закупке.
 *
 *  2. «РЕКЛАМЫ НЕ БЫЛО» И «ДРР НЕИЗВЕСТЕН» — РАЗНЫЕ ВЕЩИ. Первое это честный
 *     ноль, второе это отсутствие данных. Смешивать их нельзя: в первом случае
 *     прибыль выше, во втором мы просто не знаем.
 */
import { getCosts, normSku, resolveCost } from './costs';
import { getWbCardEcon } from './wbCardEcon';
import { commissionFor, getWbCommissions, getWbCommissionHistory, recentChange, type WbSubjectRates } from './wbCommissions';
import { getWbBoxTariffs } from './wbBoxTariffs';
import { getDrrWindow, fmtWindow, type DrrWindow } from './ads/drrFact';
import { getLogisticsFactCached, type FactItem } from './logisticsFact';
import { updateOzonCommissionHistory } from './ozonCommissionHistory';
import { ozonCommissionFactBySku } from './ozonAccruals';
import { getSkuMap } from './ozonShowcase';
import { getSettings, type Fulfilment } from './settings';
import { cacheGet, makeUpstreamCacheKey } from './cache';
import { noteSwallowed } from './log';

/** Откуда взялось значение. Показывается в интерфейсе, чтобы цифру можно было оспорить. */
export type Origin =
  | 'reference'      // наш справочник себестоимости
  | 'marketplace'    // живой API площадки
  | 'tariffs'        // тарифы площадки (комиссия, логистика, хранение)
  | 'ads-report'     // отчёт по рекламе
  | 'fact-report'   // факт из финансовых отчётов площадки (логистика, выкуп)
  | 'store-avg'     // среднее по магазину — по товару данных мало
  | 'no-ads'         // реклама достоверно не велась → честный ноль
  | 'none';          // данных нет, значение null

export type Val = { value: number | null; origin: Origin; note?: string };

const none = (note: string): Val => ({ value: null, origin: 'none', note });
const val = (value: number, origin: Origin, note?: string): Val => ({ value, origin, note });

export type ProductEcon = {
  sku: string;
  nmId?: number;
  cost: Val;
  drr: Val;
  commissionPct: Val;
  /** Эквайринг, % от цены до СПП (07.11.2026: факт WB из финотчёта; у Ozon — null, экран берёт из цен API). */
  acquiringPct: Val;
  /** Площадка сменила ставку комиссии за последние 2 недели (WB — по истории ставок). */
  commissionChange?: { since: string; from: number; to: number };
  logisticRub: Val;
  storageRub: Val;
  /** ДРР за оба окна и что из них взято в расчёт (16.09.2026: база — 7 дн, при <5 заказах — 30 дн, иначе среднее по магазину). */
  drr7: number | null;
  drr30: number | null;
  orders7: number;
  drrPick: '7d' | '30d' | 'store' | 'none';
  /** Факт из финотчётов за 30 дн: прямая логистика ₽/доставка, обратная ₽/проданная шт, выкуп %. */
  logisticFact: Val;
  returnFact: Val;
  buyoutFact: Val;
};

export type EconReport = {
  fulfilment: { wb: Fulfilment; ozon: Fulfilment };
  wb: Record<string, ProductEcon>;    // ключ — vendorCode (UPPER)
  ozon: Record<string, ProductEcon>;  // ключ — offer_id (UPPER)
  /** Чего не хватило целиком — чтобы пустые колонки были объяснимы. */
  diagnostics: string[];
  generatedAt: number;
  /** Средний ДРР магазина (весь рекламный расход ÷ все заказы) за 7 и 30 закрытых дней, % — оценка для сводки «Цены». */
  storeDrr: { wb: { d7: number | null; d30: number | null }; ozon: { d7: number | null; d30: number | null } };
  /** Сверка рекламного расхода за окна ДРР (21.12.2026): даты, расход площадки, разнесено, не разнесено и почему. */
  adsFact: { wb: { d7: AdsFactInfo | null; d30: AdsFactInfo | null }; ozon: { d7: AdsFactInfo | null; d30: AdsFactInfo | null } };
};

export type AdsFactInfo = {
  from: string; to: string; verified: boolean; stale: boolean; problems: string[];
  official: number; allocated: number; unallocated: number;
  unallocatedParts: { reason: string; rub: number; campaigns: string[] }[];
  unmapped: { sku: string; rub: number }[]; overAllocated: number; ordersTotal: number;
};

// ─── Реклама ────────────────────────────────────────────────────────────────

/**
 * ДРР товара из сверенного окна (ads/drrFact.ts): расход по товарным строкам
 * площадки ÷ все заказы товара из РНП за те же закрытые дни.
 *
 * Правило 2 из шапки здесь строже прежнего: «рекламы не было» (0 %) ставится только
 * по окну, прошедшему сверку со списаниями площадки. Несверенное окно и расход без
 * заказов — это null с причиной, а не ноль.
 */
export function drrFor(shown: DrrWindow | null, current: DrrWindow, key: string): Val {
  if (!shown) {
    return none(`реклама за ${fmtWindow(current)} не сверена: ${current.problems.join('; ') || 'нет данных'} — ДРР неизвестен`);
  }
  const when = `${fmtWindow(shown)}${shown.stale ? ` (последнее сверенное окно; ${fmtWindow(current)} не сверено)` : ''}`;
  const f = shown.byKey[key];
  const spend = f?.spend ?? 0, amount = f?.amount ?? 0;
  if (spend > 0 && amount > 0) {
    return val(Math.round((spend / amount) * 1000) / 10, 'ads-report', `${when}: расход ${Math.round(spend)} ₽ ÷ заказы ${Math.round(amount)} ₽`);
  }
  if (spend > 0) return none(`${when}: расход ${Math.round(spend)} ₽, а заказов нет — ДРР не считается`);
  return val(0, 'no-ads', `рекламы за ${when} не было (сверено)`);
}

// Сколько заказов за 7 дней нужно, чтобы недельный ДРР был не шумом, а сигналом.
// Одна продажа с рекламы при 2 заказах даёт «ДРР 50%» — это не про рекламу, а про случайность.
const MIN_ORDERS_7D = 5;

export type DrrSet = { d7: { current: DrrWindow; shown: DrrWindow | null }; d30: { current: DrrWindow; shown: DrrWindow | null } };

/** Средний ДРР магазина за окно: ВЕСЬ расход площадки (с нераспределённым) ÷ все заказы. Это оценка, не факт по товару. */
const storeAvg = (w: DrrWindow | null): number | null =>
  w && w.ordersTotal > 0 ? Math.round((w.official / w.ordersTotal) * 1000) / 10 : null;

/**
 * Выбор окна ДРР (решение клиента 16.09.2026): база — 7 дней, чтобы цена следовала за
 * текущими кампаниями менеджера. Предохранитель: если за 7 дней меньше MIN_ORDERS_7D
 * заказов — берём 30 дней; если и за 30 дней рекламы по товару не было, а за 7 — была
 * (только что включили), берём средний ДРР магазина за 30 дней — и подписываем как оценку.
 */
export function pickDrr(set: DrrSet, key: string) {
  const v7 = drrFor(set.d7.shown, set.d7.current, key);
  const v30 = drrFor(set.d30.shown, set.d30.current, key);
  const orders7 = set.d7.shown?.byKey[key]?.cnt ?? 0;
  const spend7 = set.d7.shown?.byKey[key]?.spend ?? 0;
  const drr7 = v7.value, drr30 = v30.value;
  const avg30 = storeAvg(set.d30.shown);
  let drr: Val; let drrPick: '7d' | '30d' | 'store' | 'none';
  if (orders7 >= MIN_ORDERS_7D && v7.value != null) {
    drr = { ...v7, note: `окно 7 дн · заказов ${orders7} · ${v7.note}` }; drrPick = '7d';
  } else if (v30.value != null && (v30.origin === 'ads-report' || !(spend7 > 0))) {
    drr = { ...v30, note: `окно 30 дн — за 7 дн мало заказов (${orders7}) · ${v30.note}` }; drrPick = '30d';
  } else if (spend7 > 0 && avg30 != null) {
    drr = val(avg30, 'store-avg', `оценка: средний ДРР магазина за ${fmtWindow(set.d30.shown!)} — по товару реклама только началась (за 7 дн заказов ${orders7})`); drrPick = 'store';
  } else if (v7.value != null) { drr = v7; drrPick = '7d'; }
  else { drr = v7.note ? v7 : v30; drrPick = 'none'; }
  return { drr, drr7, drr30, orders7, drrPick };
}

const factInfo = (x: { current: DrrWindow; shown: DrrWindow | null }): AdsFactInfo | null => {
  const w = x.shown ?? x.current;
  return {
    from: w.from, to: w.to, verified: !!x.shown, stale: !!x.shown?.stale,
    problems: x.current.problems, official: w.official, allocated: w.allocated, unallocated: w.unallocated,
    unallocatedParts: w.unallocatedParts, unmapped: w.unmapped, overAllocated: w.overAllocated ?? 0, ordersTotal: w.ordersTotal,
  };
};

/** Факт логистики и выкупа за 30 дн — или честное «мало данных», тогда фронт берёт тариф. */
function factVals(f: FactItem | undefined) {
  const w = f?.d30;
  const tail = w ? `факт за 30 дн · продано ${w.units} шт` : '';
  // 07.11.2026: к доставке добавлены «перемещение и операционная обработка» и
  // «обработка товара» WB — раньше эти строки финотчёта в цену не попадали.
  const ops = w?.opsPerUnit ?? 0;
  return {
    logisticFact: w && w.fwdPerUnit != null && w.fwdCount >= 3
      ? val(w.fwdPerUnit + ops, 'fact-report', `${tail} · доставок ${w.fwdCount} на ${w.fwdRub} ₽` +
          (ops > 0 ? ` · + перемещение и обработка ${ops} ₽/шт` : ''))
      : none('мало доставок за 30 дн — берём тариф'),
    returnFact: w && w.returnPerSale != null && w.units >= 3
      ? val(w.returnPerSale, 'fact-report', `${tail} · отмен/невыкупов ${w.cancels}, возвратов ${w.retUnits} · обратная логистика ${w.retRub} ₽`)
      : none('мало продаж за 30 дн — считаем по тарифу и % выкупа'),
    buyoutFact: w && w.buyoutPct != null ? val(w.buyoutPct, 'fact-report', tail) : none('мало данных за 30 дн'),
  };
}

// ─── Wildberries ────────────────────────────────────────────────────────────

/** Цены WB из прогретого кэша: даёт связку артикул ↔ nmId. */
export async function wbSkuToNm(): Promise<Map<string, number>> {
  const key = makeUpstreamCacheKey('wb:discounts', 'GET', 'api/v2/list/goods/filter', '?limit=1000', undefined);
  const out = new Map<string, number>();
  const cached = await cacheGet<{ text: string }>(key);
  if (!cached?.data?.text) return out;
  try {
    for (const g of (JSON.parse(cached.data.text)?.data?.listGoods ?? [])) {
      const sku = normSku(g?.vendorCode);
      const nm = Number(g?.nmID ?? g?.nmId) || 0;
      if (sku && nm) out.set(sku, nm);
    }
  } catch (e) {
    noteSwallowed('product-econ', 'кэш цен WB не разобран', e);
  }
  return out;
}

// ─── Ozon ───────────────────────────────────────────────────────────────────

type OzonRates = { commissionPct: number | null; logisticRub: number | null };

/**
 * Комиссия и логистика Ozon по выбранной схеме.
 *
 * У Ozon в ответе лежат обе схемы рядом: `sales_percent_fbo` и
 * `sales_percent_fbs`, а логистика — парами `fbo_*` / `fbs_*`. Кабинет брал
 * только FBO, хотя клиент перешёл на FBS — отсюда завышенная прибыль по всему
 * каталогу. Теперь схема выбирается настройкой, а если нужных полей в ответе
 * нет, отдаём null: подставить ставку соседней схемы значит соврать.
 */
function ozonRatesFor(row: any, model: Fulfilment): OzonRates {
  const c = row?.commissions ?? {};
  const num = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const pct = num(model === 'fbs' ? c.sales_percent_fbs : c.sales_percent_fbo);

  // Логистика: доставка до покупателя + средняя магистраль по выбранной схеме.
  const deliv = num(model === 'fbs' ? c.fbs_deliv_to_customer_amount : c.fbo_deliv_to_customer_amount);
  const tMin = num(model === 'fbs' ? c.fbs_direct_flow_trans_min_amount : c.fbo_direct_flow_trans_min_amount);
  const tMax = num(model === 'fbs' ? c.fbs_direct_flow_trans_max_amount : c.fbo_direct_flow_trans_max_amount);
  const trans = tMin != null && tMax != null ? (tMin + tMax) / 2 : null;
  const logistic = deliv != null || trans != null ? (deliv ?? 0) + (trans ?? 0) : null;

  return { commissionPct: pct, logisticRub: logistic };
}

/**
 * Ставка Ozon: факт продаж с 01.12.2026, иначе тариф из ценового API.
 * Продажу, где сработал минимум (1% ставки), узнаём по тому, что «минимальная»
 * ставка совпала с тарифом, а расчётная по формуле вышла ниже — такие пропускаем.
 */
function ozFactPct(f: { rates: number[]; floorRates: number[] } | undefined, apiPct: number | null, model: string): Val {
  const usable: number[] = [];
  for (let i = 0; i < (f?.rates.length ?? 0); i++) {
    const r = f!.rates[i], fl = f!.floorRates[i];
    const floored = apiPct != null && Math.abs(fl - apiPct) <= 3 && r < fl - 0.5;
    if (!floored && r > 5 && r < 70) usable.push(r);
  }
  if (usable.length >= 2) {
    usable.sort((a, b) => a - b);
    const med = Math.round(usable[Math.floor(usable.length / 2)] * 10) / 10;
    return val(med, 'fact-report', `факт Ozon с 01.12 · продаж ${usable.length}` + (apiPct != null ? ` · тариф API ${apiPct}%` : ''));
  }
  return apiPct != null ? val(apiPct, 'tariffs', `схема ${model}`) : none(`Ozon не дал ставку комиссии для схемы ${model}`);
}

/** Цены и комиссии Ozon из прогретого кэша. */
export async function ozonPriceRows(): Promise<any[]> {
  const key = makeUpstreamCacheKey('ozon-seller', 'POST', 'v5/product/info/prices', '',
    JSON.stringify({ filter: { visibility: 'ALL' }, limit: 100 }));
  const cached = await cacheGet<{ text: string }>(key);
  if (!cached?.data?.text) return [];
  try { return JSON.parse(cached.data.text)?.items ?? []; }
  catch (e) { noteSwallowed('product-econ', 'кэш цен Ozon не разобран', e); return []; }
}

// ─── Сборка ─────────────────────────────────────────────────────────────────

/**
 * Собрать экономику по всем товарам обеих площадок.
 *
 * Ходит только в прогретые датасеты и наш справочник — в площадки отсюда не
 * стучимся, поэтому вызов дешёвый и его можно дёргать на каждый заход в раздел.
 */
export async function buildProductEcon(days = 7): Promise<EconReport> {
  const settings = getSettings();
  const diagnostics: string[] = [];

  const [costs, wbD7, wbD30, ozD7, ozD30, fact, skuNm, wbEcon, boxTariffs, ozRows] = await Promise.all([
    Promise.resolve(getCosts()),
    getDrrWindow('wb', days),
    getDrrWindow('wb', 30),
    getDrrWindow('ozon', days),
    getDrrWindow('ozon', 30),
    getLogisticsFactCached().catch(() => null),
    wbSkuToNm(),
    getWbCardEcon().catch(() => null),
    getWbBoxTariffs().catch(() => null),
    ozonPriceRows(),
  ]);

  const ads = { wb: { d7: wbD7, d30: wbD30 }, ozon: { d7: ozD7, d30: ozD30 } };
  for (const [mpName, set] of [['WB', ads.wb], ['Ozon', ads.ozon]] as const) {
    for (const x of [set.d7, set.d30]) {
      if (x.current.verified) continue;
      diagnostics.push(`${mpName}: реклама за ${fmtWindow(x.current)} не сверена — ${x.current.problems.join('; ')}` +
        (x.shown ? `; ДРР по последнему сверенному окну ${fmtWindow(x.shown)}` : '; ДРР неизвестен'));
    }
  }
  if (!wbEcon) diagnostics.push('WB: комиссии и габариты карточек недоступны');
  if (!boxTariffs) diagnostics.push('WB: тарифы логистики недоступны');
  if (!ozRows.length) diagnostics.push('Ozon: цены и комиссии не прогреты');
  if (!fact) diagnostics.push('Факт логистики ещё не собран — пока тарифы');
  for (const d of (fact?.diagnostics ?? [])) diagnostics.push('Факт логистики: ' + d);

  const costOf = (sku: string): Val => {
    // Не только точное совпадение: размеры, номер партии и FBS-дубли (см. resolveCost).
    const c = resolveCost(sku, costs);
    if (!c) return none('себестоимости нет в таблице «Склад» — проверьте артикул в листе');
    const from = c.entry.source === 'sheet' ? 'из таблицы «Склад»' : 'из справочника';
    return val(c.cost, 'reference', c.via === 'exact' ? from : `${from}, по артикулу ${c.key}`);
  };


  // ── WB ──
  // 07.11.2026 (решения владельца: «всё брать актуальное с WB» и «поменяли
  // комиссию — сразу видно в ценах»). Комиссия = ТЕКУЩИЙ тариф WB (обновляется
  // раз в час) + поправка: насколько реально удержанное за 30 дн отличалось от
  // тарифа, действовавшего в день продажи. Тариф сам по себе с фактом не совпадает
  // (07.11 при FBS WB брал на ~3,3 п. меньше ставки FBS), а чистый факт за 30 дн
  // отстаёт от смены ставок на недели. Нет продаж у товара — поправка магазина.
  const MIN_UNITS = 3;
  const wbModel = settings.wbFulfilment;
  const ratesNow = await getWbCommissions().catch(() => null);
  const hist = await getWbCommissionHistory().catch(() => ({} as Record<string, never>));
  const rateBySubject = new Map<string, WbSubjectRates>();
  for (const r of Object.values(ratesNow?.items ?? {})) if (r.subjectName) rateBySubject.set(r.subjectName, r);
  const st = fact?.wbStore;
  const deltaOf = (w: { deltaFbo: number | null; deltaFbs: number | null } | undefined): number | null =>
    w ? (wbModel === 'fbs' ? w.deltaFbs : w.deltaFbo) ?? null : null;
  const storeDelta = deltaOf(st);
  const fmtD = (d: number) => `${d >= 0 ? '+' : '−'} ${Math.abs(d)} п.`;
  const changed = new Set<string>();
  const storeAcqPct = st && st.rev > 0 ? Math.round((st.acqRub / st.rev) * 10000) / 100 : null;
  // Хранение WB приходит одной суммой на магазин — делим на проданные штуки.
  // Товар почти весь на FBS (своём складе), поэтому тариф склада WB × 30 дней,
  // как было раньше, завышал хранение в разы.
  const storagePerUnit = st && st.units > 0 ? Math.round((st.storageRub / st.units) * 10) / 10 : null;

  const wb: Record<string, ProductEcon> = {};
  for (const [sku, nmId] of skuNm) {
    const econ = wbEcon?.items?.[String(nmId)];
    const volL = econ?.volumeL ?? 0;
    const volExtra = Math.max(0, volL - 1);
    const w = fact?.wb?.[String(nmId)]?.d30;
    const enough = !!w && w.units >= MIN_UNITS && w.rev > 0;

    const subj = econ?.subject ?? '';
    const tariffNow = commissionFor(rateBySubject.get(subj) ?? econ?.rates, wbModel);
    const itemDelta = enough ? deltaOf(w) : null;
    const delta = itemDelta ?? storeDelta;
    let commissionPct: Val;
    if (tariffNow != null) {
      const est = Math.round((tariffNow + (delta ?? 0)) * 10) / 10;
      commissionPct = val(est, 'tariffs', `тариф WB сейчас ${tariffNow}% (${wbModel.toUpperCase()})` +
        (delta != null && delta !== 0
          ? ` ${fmtD(delta)} — ${itemDelta != null ? `по факту продаж товара за 30 дн (${w!.units} шт)` : 'поправка по факту магазина, у товара мало продаж'}`
          : ''));
    } else if (enough && w!.commissionPct != null) {
      commissionPct = val(w!.commissionPct, 'fact-report', `тарифа WB нет — факт за 30 дн · продано ${w!.units} шт`);
    } else {
      commissionPct = none(`WB не дал ставку комиссии для схемы ${wbModel.toUpperCase()}`);
    }
    // Смена ставки WB за 2 недели — показываем на экране, чтобы было видно, откуда сдвиг маржи.
    const ch = subj ? recentChange(hist, subj, wbModel) : null;
    const commissionChange = ch && ch.from != null && ch.to != null ? { since: ch.since, from: ch.from, to: ch.to } : undefined;
    if (commissionChange) changed.add(`${subj}: ${ch!.from} → ${ch!.to}% с ${ch!.since.slice(8, 10)}.${ch!.since.slice(5, 7)}`);

    const acquiringPct: Val = enough && w!.acquiringPct != null
      ? val(w!.acquiringPct, 'fact-report', `факт за 30 дн · ${w!.acqRub} ₽`)
      : storeAcqPct != null
        ? val(storeAcqPct, 'store-avg', 'средний эквайринг магазина за 30 дн — по товару мало продаж')
        : none('финотчёт WB ещё не собран');

    wb[sku] = {
      sku, nmId,
      cost: costOf(sku),
      ...pickDrr(ads.wb, String(nmId)),
      ...factVals(fact?.wb?.[String(nmId)]),
      commissionPct,
      ...(commissionChange ? { commissionChange } : {}),
      acquiringPct,
      // Логистика считается от объёма карточки. Без габаритов её
      // считать не от чего — это тоже «нет данных», а не ноль.
      logisticRub: boxTariffs && volL > 0
        ? val(Math.round(boxTariffs.deliveryBase + boxTariffs.deliveryLiter * volExtra), 'tariffs')
        : none(volL > 0 ? 'тарифы логистики недоступны' : 'в карточке не заполнены габариты'),
      storageRub: storagePerUnit != null
        ? val(storagePerUnit, 'fact-report', `факт за 30 дн: хранение WB ${st!.storageRub} ₽ на ${st!.units} проданных шт магазина`)
        : boxTariffs && volL > 0
          ? val(Math.round((boxTariffs.storageBase + boxTariffs.storageLiter * volExtra) * 30), 'tariffs')
          : none(volL > 0 ? 'тарифы хранения недоступны' : 'в карточке не заполнены габариты'),
    };
  }
  if (changed.size) diagnostics.push(`WB изменил комиссию: ${[...changed].join('; ')}`);

  // ── Ozon ──
  const ozon: Record<string, ProductEcon> = {};
  const ozHist = await updateOzonCommissionHistory(ozRows, normSku).catch(() => ({}));
  const ozChanged: string[] = [];
  // Фактическая ставка с 01.12.2026 (из кэша начислений) — SKU Ozon → артикул.
  const ozFactRates = new Map<string, { rates: number[]; floorRates: number[] }>();
  try {
    const [byOzSku, skuMap] = await Promise.all([ozonCommissionFactBySku(30), getSkuMap()]);
    for (const [ozSku, v] of byOzSku) {
      const offer = skuMap[ozSku] ? normSku(skuMap[ozSku]) : '';
      if (!offer) continue;
      const it = ozFactRates.get(offer) ?? { rates: [], floorRates: [] };
      it.rates.push(...v.rates); it.floorRates.push(...v.floorRates);
      ozFactRates.set(offer, it);
    }
  } catch (e) { noteSwallowed('product-econ', 'факт ставки Ozon не прочитан', e); }
  for (const row of ozRows) {
    const sku = normSku(row?.offer_id);
    if (!sku) continue;
    const rates = ozonRatesFor(row, settings.ozonFulfilment);
    const model = settings.ozonFulfilment.toUpperCase();
    const och = recentChange(ozHist, sku, settings.ozonFulfilment);
    const ozChange = och && och.from != null && och.to != null ? { since: och.since, from: och.from, to: och.to } : undefined;
    if (ozChange) ozChanged.push(`${sku}: ${ozChange.from} → ${ozChange.to}%`);
    ozon[sku] = {
      sku,
      cost: costOf(sku),
      ...pickDrr(ads.ozon, sku),
      ...factVals(fact?.ozon?.[sku]),
      commissionPct: ozFactPct(ozFactRates.get(sku), rates.commissionPct, model),
      ...(ozChange ? { commissionChange: ozChange } : {}),
      acquiringPct: none('у Ozon эквайринг берётся из цен API на экране'),
      logisticRub: rates.logisticRub != null
        ? val(Math.round(rates.logisticRub), 'tariffs', `схема ${model}`)
        : none(`Ozon не дал тарифы логистики для схемы ${model}`),
      // У Ozon хранение не приходит в этом ответе и зависит от склада — не выдумываем.
      storageRub: none('Ozon не отдаёт стоимость хранения по товару'),
    };
  }

  if (ozChanged.length) diagnostics.push(`Ozon изменил комиссию: ${ozChanged.slice(0, 10).join('; ')}${ozChanged.length > 10 ? ` и ещё ${ozChanged.length - 10}` : ''}`);

  // Товары, которые есть в справочнике себестоимости, но которых нет ни в одной
  // площадке, специально НЕ добавляем: экономика без цены бессмысленна, а
  // строка-призрак в таблице только путает.

  return {
    fulfilment: { wb: settings.wbFulfilment, ozon: settings.ozonFulfilment },
    wb, ozon, diagnostics, generatedAt: Date.now(),
    storeDrr: { wb: { d7: storeAvg(wbD7.shown), d30: storeAvg(wbD30.shown) }, ozon: { d7: storeAvg(ozD7.shown), d30: storeAvg(ozD30.shown) } },
    adsFact: { wb: { d7: factInfo(wbD7), d30: factInfo(wbD30) }, ozon: { d7: factInfo(ozD7), d30: factInfo(ozD30) } },
  };
}
