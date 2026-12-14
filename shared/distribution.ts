/**
 * «Распределение» (13.12.2026) — что, куда и откуда отправить: поставки на склады Ozon и WB (FBO)
 * и перемещения между своими складами (FBS). Заменяет «Логиста» из таблицы «Склад» (удалён 13.12).
 *
 * Чистые функции без сети и базы: данные собирает api/_lib/distribution.ts, проверяет
 * scripts/check-distribution.ts. ИИ здесь не участвует — он только проверяет и объясняет готовый расчёт.
 *
 * Правила владельца (13.12.2026):
 *  • свои склады в работе: «Склад Уфа» — только Ozon; «ФФ Уфа» — только WB; «ФФ СПБ» и «ФФ Подольск» — обе
 *    площадки; все грузы из Китая приходят в Подольск. ФФ Краснодар в работе нет;
 *  • дорогие и тяжёлые товары (портативные станции) на FBO не отправляем — не угадали со складом, и вся
 *    логистика испорчена; они остаются на FBS. Порог веса и себестоимости — в настройках, плюс ручная
 *    отметка товара «только FBS» / «можно FBO».
 *
 * Как считаем (на каждый товар):
 *  1. Спрос в день по площадке = ½·(заказы 7 дн ÷ 7) + ½·(заказы 30 дн ÷ 30) — свежая неделя весит
 *     столько же, сколько месяц. Заказы берём все (FBO и FBS): это спрос покупателей региона.
 *  2. Регион покупателя → зона: центр (Москва, Юг, Кавказ, Беларусь), северо-запад, восток (Поволжье,
 *     Урал, Сибирь, Дальний Восток, Казахстан). Зону и площадку обслуживает свой склад (SERVE).
 *  3. Товар можно на FBO → цель FBO = спрос × «дней запаса»; кластер Ozon берём, только если в нём
 *     заказывают (не меньше minOrders30 за 30 дней). Свой склад держит небольшой запас (fbsBufferDays).
 *     Товар только FBS → свой склад держит спрос своей зоны × «дней запаса».
 *  4. Нехватка = цель − (лежит + уже едет). Излишек склада = лежит − его собственная цель.
 *  4а. Товары с Честным знаком (список в настройках) по FBS не продаём: КИЗы при FBS двигаем сами, при FBO —
 *      площадка. Такой товар всегда идёт на FBO целиком (свой склад не держит запас), весь остаток
 *      собираем там, откуда уходят поставки: Ozon — Подольск и «Склад Уфа», WB — Подольск (владелец 13–14.12.2026).
 *      Список совпадает с ZERO_FBS_STOCK_ARTICLES скрипта Baloo (FBS.gs) — там такие товары и так шлются по FBS нулём.
 *  4б. Товара нет в «Ценах» площадки (нет в каталоге или убран там в архив) — на этой площадке его не
 *      продаём: карточка ложная или для выкупов. Нет ни на одной — товар в расчёт не входит.
 *  5. Нехватки закрываем по срочности (меньше дней до нуля — раньше) из излишков складов в порядке
 *     SOURCES; что закрыть нечем — в «не хватает товара» (повод смотреть «Закупки»).
 */

export type Mp = 'ozon' | 'wb';
export type WhName = 'ФФ Подольск' | 'ФФ СПБ' | 'ФФ Уфа' | 'Склад Уфа';
export type Zone = 'center' | 'nw' | 'east';

export const WAREHOUSES: { name: WhName; mps: Mp[]; note: string }[] = [
  { name: 'ФФ Подольск', mps: ['ozon', 'wb'], note: 'Ozon и WB; сюда приходят грузы из Китая' },
  { name: 'ФФ СПБ', mps: ['ozon', 'wb'], note: 'Ozon и WB' },
  { name: 'ФФ Уфа', mps: ['wb'], note: 'только WB' },
  { name: 'Склад Уфа', mps: ['ozon'], note: 'только Ozon' },
];
export const WH_NAMES = WAREHOUSES.map(w => w.name);

export const ZONE_LABEL: Record<Zone, string> = { center: 'Центр и Юг', nw: 'Северо-Запад', east: 'Поволжье, Урал и Сибирь' };

/** Какой свой склад отгружает заказы площадки в зону. */
export const SERVE: Record<Mp, Record<Zone, WhName>> = {
  ozon: { center: 'ФФ Подольск', nw: 'ФФ СПБ', east: 'Склад Уфа' },
  wb: { center: 'ФФ Подольск', nw: 'ФФ СПБ', east: 'ФФ Уфа' },
};

/** Откуда везём, по порядку предпочтения (ближе и дешевле — раньше). */
export const SOURCES: Record<string, WhName[]> = {
  // Поставки Ozon уходят с двух складов, у каждого своя точка отгрузки (OZ_DROPOFF_DEFAULT): восточные кластеры —
  // сначала «Склад Уфа», остальные — сначала Подольск (владелец 14.12.2026). Порядок по кластеру — ozonFboSources().
  'ozon-fbo': ['ФФ Подольск', 'Склад Уфа'],
  'wb-fbo': ['ФФ Подольск'],                // слоты WB ловим на СЦ Подольск / Чехов / Домодедово
  // Перемещения — только из «Склад Уфа» и «ФФ Подольск»: в таблице «Склад» только у этих листов есть столбцы
  // отгрузки на другие склады (у «ФФ Уфа» и «ФФ СПБ» остаток считает лишь WB / Ozon / прочее — проверено 13.12).
  'ФФ СПБ': ['ФФ Подольск', 'Склад Уфа'],
  'ФФ Уфа': ['Склад Уфа', 'ФФ Подольск'],
  'Склад Уфа': ['ФФ Подольск'],
  'ФФ Подольск': ['Склад Уфа'],
};

/** Откуда везти поставку Ozon в кластер: ближний склад первым. */
export function ozonFboSources(cluster: string): WhName[] {
  return zoneOfOzonCluster(cluster) === 'east' ? ['Склад Уфа', 'ФФ Подольск'] : ['ФФ Подольск', 'Склад Уфа'];
}

export type Dropoff = { id: number; type: string; name: string };
/**
 * Точки отгрузки Ozon (кросс-докинг) по своему складу — по истории заявок Ozon (v3/supply-order, 14.12.2026):
 * Подольск возит в Щербинку (с 08.10), «Склад Уфа» — в Уфу/Благовещенск (468 заявок с 09.2025).
 * Можно поменять в «Настройках» вкладки.
 */
export const OZ_DROPOFF_DEFAULT: Partial<Record<WhName, Dropoff>> = {
  'ФФ Подольск': { id: 22190776129000, type: 'SORTING_CENTER', name: 'МО_ЩЕРБИНКА_ХАБ' },
  'Склад Уфа': { id: 1020001836368000, type: 'SORTING_CENTER', name: 'УФА_РФЦ_КРОССДОКИНГ' },
};

// ─── Перевозка между складами: Magic Trans ──────────────────────────────────
// Калькулятор magic-trans.ru/calculator 13.12.2026, терминал → терминал, без упаковки:
//   Москва → СПб: 15 кг/0,072 м³ и 30 кг/0,144 м³ — 900 ₽ (минимум), 60 кг/0,3 м³ — 1 328 ₽, 100 кг/0,5 м³ — 2 214 ₽;
//   Москва → Уфа: 15 кг — 750 ₽, 30 кг — 921 ₽, 60 кг — 1 920 ₽, 100 кг — 3 200 ₽;
//   Уфа → СПб:   15 и 30 кг — 900 ₽, 60 кг — 1 418 ₽, 100 кг — 2 363 ₽.
// Плюс забор от адреса 550 ₽, доставка до адреса 600 ₽, страховка ~40 ₽. Срок: МСК–СПб от 1 сут, МСК–Уфа от 4, Уфа–СПб от 3.
// Вывод: меньше ~2 коробов 40×30×30 (≈15 кг) возить — платить минимум за воздух.
type City = 'msk' | 'spb' | 'ufa';
const CITY: Record<WhName, City> = { 'ФФ Подольск': 'msk', 'ФФ СПБ': 'spb', 'ФФ Уфа': 'ufa', 'Склад Уфа': 'ufa' };
const MT: Record<string, { min: number; perKg: number; days: number }> = {
  'msk-spb': { min: 900, perKg: 22.1, days: 1 },
  'msk-ufa': { min: 750, perKg: 32, days: 4 },
  'spb-ufa': { min: 900, perKg: 23.6, days: 3 },
};
/** Примерная цена перевозки Magic Trans «от двери до двери», ₽; null — внутри одного города (своя машина). */
export function moveCost(from: WhName, to: WhName, kg: number): { rub: number; days: number } | null {
  const a = CITY[from], b = CITY[to];
  if (!a || !b || a === b) return null;
  const t = MT[[a, b].sort().join('-')];
  return { rub: Math.round(Math.max(t.min, t.perKg * Math.max(kg, 0)) + 550 + 600 + 40), days: t.days };
}

/** Кластер Ozon → зона. Незнакомое имя — центр (туда же Беларусь). */
export function zoneOfOzonCluster(name: string): Zone {
  if (/санкт|сзо|калининград|петербург/i.test(name)) return 'nw';
  if (/казань|уфа|самара|саратов|пермь|оренбург|екатеринбург|тюмень|новосибирск|омск|красноярск|дальний восток|алматы|астана|казахстан|челябинск/i.test(name)) return 'east';
  return 'center';
}
/** Округ WB (короткое имя со страницы «Остатков» или полное из API) → зона. */
export function zoneOfWbRegion(name: string): Zone {
  if (/северо-запад/i.test(name)) return 'nw';
  if (/поволж|приволж|урал|сибир|дальн|казахстан|кыргыз|киргиз/i.test(name)) return 'east';
  return 'center';
}

export type DistSettings = {
  /** На сколько дней продаж держать товар на FBO (и на своём складе, если товар только FBS). */
  coverDays: number;
  /** Запас своего склада, если товар продаётся и с FBO, дней. */
  fbsBufferDays: number;
  /** Порог FBO: тяжелее — только FBS, кг. */
  fboMaxWeightKg: number;
  /** Порог FBO: дороже по себестоимости — только FBS, ₽. */
  fboMaxCostRub: number;
  /** Кластер Ozon получает поставку, если там за 30 дней не меньше стольких заказов. */
  minOrders30: number;
  /** Строку меньше стольких штук не предлагаем. */
  minLineQty: number;
  /** Поставка на FBO меньше стольких штук — «мелкое, копим» (возить невыгодно). */
  minFboSupply: number;
  /** Перемещение между своими складами меньше стольких штук — «мелкое, копим». */
  minMoveQty: number;
  /** Перемещение в другой город легче стольких кг — «мелкое, копим» (меньше ~2 коробов 40×30×30). */
  minMoveKg: number;
};
export const DEFAULT_DIST_SETTINGS: DistSettings = {
  coverDays: 21, fbsBufferDays: 7, fboMaxWeightKg: 10, fboMaxCostRub: 15_000, minOrders30: 3, minLineQty: 2, minFboSupply: 20, minMoveQty: 5, minMoveKg: 15,
};
export const DIST_SETTING_LIMITS: Record<keyof DistSettings, [number, number]> = {
  coverDays: [7, 60], fbsBufferDays: [0, 30], fboMaxWeightKg: [0.5, 100], fboMaxCostRub: [500, 500_000], minOrders30: [1, 50], minLineQty: [1, 50], minFboSupply: [1, 1000], minMoveQty: [1, 500], minMoveKg: [1, 500],
};

/** Ручная отметка товара: только FBS / можно FBO / как решит порог. */
export type ItemMode = 'fbs' | 'fbo' | 'auto';

/** Заказы: o30 — за 30 дней, o7 — за 7 (обе цифры — все каналы, FBO + FBS). */
export type Demand = { o30: number; o7: number };

export type ArticleInput = {
  art: string;
  name: string;
  /** Вес одной штуки, кг (null — не знаем). */
  weightKg: number | null;
  /** Себестоимость штуки, ₽ (null — не знаем). */
  cost: number | null;
  /** Баркод WB (нужен агенту для черновика). */
  barcode: string;
  ozon: {
    /** По кластерам Ozon: заказы покупателей кластера, лежит на FBO кластера, едет в поставках. */
    /** ret — возвраты покупателей, которые едут обратно на склад кластера (за вычетом брака). */
    clusters: Record<string, Demand & { fbo: number; going: number; macro: number | null; ret?: number }>;
  };
  wb: {
    /** По регионам покупателя. */
    regions: Record<string, Demand>;
    /** Лежит на FBO WB (все живые склады) и едет в поставках. */
    fbo: number; going: number;
    /** Возвраты покупателей, которые едут на склады WB (за вычетом брака). */
    ret?: number;
  };
  /** Возвраты, которые едут к нам (Ozon «возврат продавцу»), за вычетом брака: на какой из наших складов — неизвестно. */
  retToUs?: number;
  /** Свои склады: лежит и едет на склад. */
  fbs: Record<WhName, { stock: number; way: number }>;
  /** Есть в «Ценах» площадки (в каталоге и не в архиве «Цен»). Нет — на этой площадке не продаём. */
  active?: { ozon: boolean; wb: boolean };
  /** Товар с Честным знаком — только FBO. */
  chz?: boolean;
};

export type DistLine = {
  art: string; name: string; qty: number;
  /** Сколько нужно было (до того, как упёрлись в излишек источника). */
  need: number;
  /** Сейчас хватит на, дней (лежит + едет ÷ спрос). */
  daysLeft: number;
  /** Спрос в день, шт. */
  rate: number;
  weightKg: number | null;
  barcode: string;
};

export type ProposalKind = 'ozon-fbo' | 'wb-fbo' | 'move';
export type Proposal = {
  key: string;
  kind: ProposalKind;
  mp: Mp | null;
  from: WhName;
  /** Куда: кластер Ozon, «WB» или свой склад. */
  to: string;
  /** Кластер Ozon (macrolocal_cluster_id) — для создания поставки. */
  macro: number | null;
  lines: DistLine[];
  qty: number;
  weightKg: number;
  /** Самый срочный товар поставки: дней до нуля. */
  minDays: number;
  /** Меньше порога minFboSupply / minMoveQty / minMoveKg — показываем отдельно («копим»). */
  small: boolean;
  /** Перемещение в другой город: примерная цена Magic Trans и срок, дней. */
  cost: { rub: number; days: number } | null;
};

export type Shortage = { art: string; name: string; where: string; missing: number; daysLeft: number };

export type ItemView = {
  art: string; name: string; fbo: boolean;
  /** Почему FBO нельзя (или почему можно вручную). */
  why: string;
  mode: ItemMode;
  rate: { ozon: number; wb: number };
  chz: boolean;
  /** На каких площадках товар есть в «Ценах». */
  active: { ozon: boolean; wb: boolean };
};

export type DistResult = {
  at: string;
  settings: DistSettings;
  proposals: Proposal[];
  shortages: Shortage[];
  items: ItemView[];
  warnings: string[];
};

export const rateOf = (d: Demand | undefined) => d ? 0.5 * (d.o7 / 7) + 0.5 * (d.o30 / 30) : 0;
const r1 = (n: number) => Math.round(n * 10) / 10;
const days = (have: number, rate: number) => rate > 0 ? Math.floor(have / rate) : 999;

/** Можно ли товар на FBO: ручная отметка главнее порога. */
export function fboAllowed(a: Pick<ArticleInput, 'weightKg' | 'cost' | 'chz'>, s: DistSettings, mode: ItemMode): { ok: boolean; why: string } {
  if (a.chz) return { ok: true, why: 'Честный знак — по FBS не продаём, только FBO' };
  if (mode === 'fbs') return { ok: false, why: 'отмечен «только FBS»' };
  if (mode === 'fbo') return { ok: true, why: 'отмечен «можно FBO»' };
  if (a.weightKg === null) return { ok: false, why: 'вес не указан в таблице «Склад» — пока только FBS' };
  if (a.weightKg > s.fboMaxWeightKg) return { ok: false, why: `тяжёлый: ${r1(a.weightKg)} кг > ${s.fboMaxWeightKg} кг` };
  if (a.cost !== null && a.cost > s.fboMaxCostRub) return { ok: false, why: `дорогой: себестоимость ${Math.round(a.cost).toLocaleString('ru-RU')} ₽ > ${s.fboMaxCostRub.toLocaleString('ru-RU')} ₽` };
  return { ok: true, why: a.cost === null ? 'по весу проходит (себестоимость не известна)' : 'проходит по весу и себестоимости' };
}

/** Спрос в день по своему складу: все зоны и площадки, которые он отгружает. */
export function whRate(a: ArticleInput, wh: WhName): number {
  let r = 0;
  for (const mp of ['ozon', 'wb'] as Mp[]) {
    if (!WAREHOUSES.find(w => w.name === wh)!.mps.includes(mp)) continue;
    if (a.active && !a.active[mp]) continue;
    const zoneRate: Record<Zone, number> = { center: 0, nw: 0, east: 0 };
    if (mp === 'ozon') for (const [c, d] of Object.entries(a.ozon.clusters)) zoneRate[zoneOfOzonCluster(c)] += rateOf(d);
    else for (const [g, d] of Object.entries(a.wb.regions)) zoneRate[zoneOfWbRegion(g)] += rateOf(d);
    for (const z of Object.keys(zoneRate) as Zone[]) if (SERVE[mp][z] === wh) r += zoneRate[z];
  }
  return r;
}

type Need = { kind: ProposalKind; mp: Mp | null; to: string; macro: number | null; art: string; need: number; daysLeft: number; rate: number; sources: WhName[]; late?: boolean };

export function distribute(input: ArticleInput[], s: DistSettings, modes: Record<string, ItemMode>, at = new Date().toISOString()): DistResult {
  const needs: Need[] = [];
  const surplus = new Map<string, number>();          // `${wh}|${art}` → излишек
  const byArt = new Map(input.map(a => [a.art, a]));
  const items: ItemView[] = [];
  const warnings: string[] = [];
  let noWeight = 0, inactive = 0;
  const chzOnFbs = new Map<WhName, number>();

  for (const a of input) {
    const act = a.active ?? { ozon: true, wb: true };
    if (!act.ozon && !act.wb) { inactive++; continue; }
    const mode = modes[a.art] ?? 'auto';
    const allow = fboAllowed(a, s, mode);
    if (a.weightKg === null && mode === 'auto' && !a.chz) noWeight++;
    const ozRate = act.ozon ? Object.values(a.ozon.clusters).reduce((x, d) => x + rateOf(d), 0) : 0;
    const wbRate = act.wb ? Object.values(a.wb.regions).reduce((x, d) => x + rateOf(d), 0) : 0;
    items.push({ art: a.art, name: a.name, fbo: allow.ok, why: allow.why, mode, rate: { ozon: r1(ozRate), wb: r1(wbRate) }, chz: !!a.chz, active: act });
    let ozNeed = 0, wbNeed = 0;

    if (allow.ok) {
      if (act.ozon) for (const [cluster, d] of Object.entries(a.ozon.clusters)) {
        if (d.o30 < s.minOrders30 || d.macro === null) continue;
        const rate = rateOf(d);
        const have = d.fbo + d.going + (d.ret ?? 0);   // возвраты покупателей вернутся в этот кластер (14.12.2026)
        const need = Math.ceil(rate * s.coverDays - have);
        if (need >= s.minLineQty) { ozNeed += need; needs.push({ kind: 'ozon-fbo', mp: 'ozon', to: cluster, macro: d.macro, art: a.art, need, daysLeft: days(have, rate), rate, sources: ozonFboSources(cluster) }); }
      }
      if (wbRate > 0) {
        const have = a.wb.fbo + a.wb.going + (a.wb.ret ?? 0);
        const need = Math.ceil(wbRate * s.coverDays - have);
        if (need >= s.minLineQty) { wbNeed += need; needs.push({ kind: 'wb-fbo', mp: 'wb', to: 'WB', macro: null, art: a.art, need, daysLeft: days(have, wbRate), rate: wbRate, sources: SOURCES['wb-fbo'] }); }
      }
    }
    // Честный знак: свой склад запаса не держит. Поставки Ozon уходят из Подольска и «Склада Уфа», WB — из Подольска;
    // чего Подольску не хватит (WB плюс то, что не закроет Уфа по Ozon), везём из Уфы — после всех поставок (late).
    if (a.chz) {
      const ufa = Math.max(0, a.fbs['Склад Уфа']?.stock ?? 0);
      for (const wh of WH_NAMES) {
        const { stock, way } = a.fbs[wh] ?? { stock: 0, way: 0 };
        surplus.set(`${wh}|${a.art}`, Math.max(0, stock));
        if (wh === 'ФФ Подольск') {
          const need = wbNeed + Math.max(0, ozNeed - ufa) - stock - way;
          const rate = ozRate + wbRate;
          if (need >= s.minLineQty) needs.push({ kind: 'move', mp: null, to: wh, macro: null, art: a.art, need, daysLeft: days(stock + way, rate), rate, sources: SOURCES[wh], late: true });
        } else if (wh !== 'Склад Уфа' && stock > 0) chzOnFbs.set(wh, (chzOnFbs.get(wh) ?? 0) + stock);
      }
      continue;
    }
    // Свои склады: цель — запас на fbsBufferDays (товар на FBO) или на coverDays (только FBS).
    const fbsDays = allow.ok ? s.fbsBufferDays : s.coverDays;
    for (const wh of WH_NAMES) {
      const rate = whRate(a, wh);
      const target = Math.ceil(rate * fbsDays);
      const { stock, way } = a.fbs[wh] ?? { stock: 0, way: 0 };
      surplus.set(`${wh}|${a.art}`, Math.max(0, stock - target));
      const need = target - stock - way;
      if (rate > 0 && need >= s.minLineQty) needs.push({ kind: 'move', mp: null, to: wh, macro: null, art: a.art, need, daysLeft: days(stock + way, rate), rate, sources: SOURCES[wh] });
    }
  }

  // Срочные — первыми; при равенстве — где спрос больше.
  needs.sort((x, y) => Number(!!x.late) - Number(!!y.late) || x.daysLeft - y.daysLeft || y.rate - x.rate);
  const props = new Map<string, Proposal>();
  const shortages: Shortage[] = [];
  for (const n of needs) {
    const a = byArt.get(n.art)!;
    let left = n.need;
    for (const src of n.sources) {
      if (left <= 0) break;
      if (src === n.to) continue;
      const k = `${src}|${n.art}`;
      const can = surplus.get(k) ?? 0;
      const q = Math.min(left, can);
      if (q < s.minLineQty && q < left) continue;   // мелочь с этого склада не возим — пробуем следующий
      if (q <= 0) continue;
      surplus.set(k, can - q);
      left -= q;
      const key = n.kind === 'move' ? `move|${src}|${n.to}` : n.kind === 'wb-fbo' ? `wb|${src}` : `ozon|${n.to}|${src}`;
      const p = props.get(key) ?? { key, kind: n.kind, mp: n.mp, from: src, to: n.to, macro: n.macro, lines: [], qty: 0, weightKg: 0, minDays: 999, small: false, cost: null };
      p.lines.push({ art: n.art, name: a.name, qty: q, need: n.need, daysLeft: n.daysLeft, rate: r1(n.rate), weightKg: a.weightKg, barcode: a.barcode });
      p.qty += q;
      p.weightKg += (a.weightKg ?? 0) * q;
      p.minDays = Math.min(p.minDays, n.daysLeft);
      props.set(key, p);
    }
    if (left > 0) {
      const where = n.kind === 'move' ? n.to : n.kind === 'wb-fbo' ? 'WB FBO' : `Ozon FBO · ${n.to}`;
      shortages.push({ art: n.art, name: a.name, where, missing: left, daysLeft: n.daysLeft });
    }
  }
  const proposals = [...props.values()]
    .map(p => {
      const cost = p.kind === 'move' ? moveCost(p.from, p.to as WhName, p.weightKg) : null;
      // Межгород легче minMoveKg — платим минимум Magic Trans за полупустую машину (вес не известен ни у одной строки — судим по штукам).
      const light = cost !== null && p.weightKg > 0 && p.weightKg < s.minMoveKg;
      const small = p.qty < (p.kind === 'move' ? s.minMoveQty : s.minFboSupply) || light;
      return { ...p, small, cost, weightKg: r1(p.weightKg), lines: p.lines.sort((x, y) => x.daysLeft - y.daysLeft || y.qty - x.qty) };
    })
    .sort((x, y) => Number(x.small) - Number(y.small) || x.minDays - y.minDays || y.qty - x.qty);

  if (inactive) warnings.push(`${inactive} товаров нет в «Ценах» ни на одной площадке (архив, выкупы, ложные карточки) — в расчёт не входят.`);
  for (const [wh, q] of chzOnFbs) warnings.push(`Честный знак: на «${wh}» лежит ${q} шт. — по FBS такие товары не продаём, а поставки отсюда не уходят; перевезите в Подольск и отправьте на FBO.`);
  if (noWeight) warnings.push(`У ${noWeight} товаров в таблице «Склад» не указан вес — на FBO их не предлагаю, пока вес не появится (или отметьте «можно FBO»).`);
  return { at, settings: s, proposals, shortages: shortages.sort((x, y) => x.daysLeft - y.daysLeft), items, warnings };
}

/** Короткое имя направления для экрана. */
export function proposalTitle(p: Pick<Proposal, 'kind' | 'from' | 'to'>): string {
  if (p.kind === 'ozon-fbo') return `${p.from} → Ozon FBO · ${p.to}`;
  if (p.kind === 'wb-fbo') return `${p.from} → WB FBO`;
  return `${p.from} → ${p.to}`;
}

// ─── Заявки (поставки, созданные из предложений) ────────────────────────────

/**
 * Статусы заявки:
 *  queued     — ждёт исполнителя (Ozon — сервер, WB — агент на Mac);
 *  creating   — создаётся (черновик, склад, поставка);
 *  hunting    — поставка/черновик есть, ищем слот;
 *  created    — создана без слота (слот — отдельно, во вкладке «Поставки и таймслоты»);
 *  done       — создана со слотом;
 *  sent       — перемещение: строки записаны в «Отгрузку» таблицы «Склад», склад собирает (ждём отгрузку);
 *  shipped    — перемещение: склад отгрузил, товар едет; ждём приёмку получателя в «Приемке» таблицы;
 *  received   — перемещение: получатель пересчитал и принял (строки «Поставка» в «Приемке») или менеджер закрыл;
 *  need_human — нужен человек (вход в кабинет, ошибка площадки);
 *  failed     — не получилось; cancelled — отменена.
 */
export type ReqStatus = 'queued' | 'creating' | 'hunting' | 'created' | 'done' | 'sent' | 'shipped' | 'received' | 'need_human' | 'failed' | 'cancelled';
export const REQ_OPEN: ReqStatus[] = ['queued', 'creating', 'hunting', 'need_human', 'sent', 'shipped'];
export const REQ_STATUS_LABEL: Record<ReqStatus, string> = {
  queued: 'Ждёт исполнителя', creating: 'Создаётся', hunting: 'Ищет слот', created: 'Создана без слота', done: 'Создана со слотом',
  sent: 'Склад собирает', shipped: 'Едет', received: 'Принято', need_human: 'Нужен человек', failed: 'Не получилось', cancelled: 'Отменена',
};

/** Товары с Честным знаком по умолчанию (владелец 13.12.2026): детские световые доски и светильник «Соты». Список правится в настройках. */
/** = ZERO_FBS_STOCK_ARTICLES в FBS.gs Baloo (BOARD-30*40-JS-03 владелец вернул на FBS 18.11.2026). */
export const DEFAULT_CHZ = ['BOARD-JSK-X04', 'BOARD-JSK-X08', 'LIGHTS-HONEY-HZ006-12'];

/**
 * Приёмка перемещений по «Приемке» таблицы «Склад»: строки «Поставка» без цены на складе-получателе,
 * не раньше даты заявки, раздаются заявкам по старшинству (одна строка не засчитывается дважды).
 * Возвращает по заявке: артикул → принято штук.
 */
export function allocateReceipts(
  reqs: { id: number; to: string; day: string; lines: { art: string; qty: number }[] }[],
  receipts: { day: string; art: string; qty: number; wh: string }[],
): Map<number, Record<string, number>> {
  const pool = receipts.map(r => ({ ...r, art: r.art.trim().toUpperCase(), left: r.qty }));
  const out = new Map<number, Record<string, number>>();
  for (const q of [...reqs].sort((a, b) => a.day.localeCompare(b.day) || a.id - b.id)) {
    const got: Record<string, number> = {};
    for (const l of q.lines) {
      let need = l.qty;
      const k = l.art.trim().toUpperCase();
      for (const r of pool) {
        if (need <= 0) break;
        if (r.left <= 0 || r.wh !== q.to || r.art !== k || r.day < q.day) continue;
        const take = Math.min(need, r.left);
        r.left -= take; need -= take;
        got[l.art] = (got[l.art] ?? 0) + take;
      }
    }
    out.set(q.id, got);
  }
  return out;
}
/** slot — сразу искать слот; noslot — создать без слота, слот настроить отдельно. */
export type ReqMode = 'slot' | 'noslot';

export type ReqParams = {
  /** Окно дат отгрузки, YYYY-MM-DD. */
  dateFrom: string | null;
  dateTo: string | null;
  /** WB: пункты отгрузки и типы поставки (как в «Таймслотах»), доплата за приёмку в п.п. маржи. */
  points?: string[];
  types?: string[];
  marginPp?: number;
};

/** Проверка строк заявки, присланных со страницы (менеджер мог поправить количество). */
export function cleanLines(lines: unknown): { art: string; qty: number; barcode: string; name: string }[] | string {
  if (!Array.isArray(lines) || !lines.length) return 'в заявке нет товаров';
  const out: { art: string; qty: number; barcode: string; name: string }[] = [];
  for (const l of lines as any[]) {
    const art = String(l?.art ?? '').trim();
    const qty = Math.floor(Number(l?.qty));
    if (!art) return 'у строки нет артикула';
    if (!Number.isFinite(qty) || qty < 0 || qty > 100_000) return `неверное количество у ${art}`;
    if (qty === 0) continue;
    out.push({ art, qty, barcode: String(l?.barcode ?? '').trim(), name: String(l?.name ?? '').slice(0, 200) });
  }
  return out.length ? out : 'все количества нулевые';
}
