/**
 * «Рука на пульсе» (РНП) — справочник метрик, общий для сервера и экрана.
 *
 * Сервер хранит только БАЗОВЫЕ метрики (kind 'sum' и 'last') по дням и товарам
 * (api/_lib/rnp.ts). Производные (средний чек, ДРР, CTR, конверсии) считаются из
 * них на лету — так они верны при любой свёртке: по неделям, по категориям, итого.
 * Складывать проценты нельзя, а делить суммы можно.
 */

export type RnpMp = 'wb' | 'ozon';

export type RnpMetricKind =
  | 'sum'    // складывается по дням и товарам (заказы, рубли, расход)
  | 'last'   // снимок на дату: при свёртке периода берём последнее значение, по товарам — сумму (остатки)
  | 'ratio'; // num / den × scale, считается из базовых

export type RnpUnit = 'pcs' | 'rub' | 'pct' | 'num' | 'days';

export type RnpMetric = {
  key: string;
  label: string;
  short?: string;            // короткая подпись для узкой колонки
  group: 'Продажи' | 'План' | 'Воронка' | 'Реклама' | 'Карточка' | 'Остатки';
  unit: RnpUnit;
  kind: RnpMetricKind;
  num?: string; den?: string; scale?: number;   // для ratio
  /** Что считать хорошим ростом: 'up' — больше лучше, 'down' — меньше лучше. Для тепловой карты. */
  better?: 'up' | 'down';
  /** Для kind 'last': как сворачивать по товарам — сумма (остатки) или среднее (цены). По умолчанию сумма. */
  rollup?: 'sum' | 'avg';
  /** Служебная: нужна для расчётов, в выборе метрик, сортировке и подсветке не показывается. */
  hidden?: boolean;
  mps: RnpMp[];
  hint?: string;
};

const BOTH: RnpMp[] = ['wb', 'ozon'];

export const RNP_METRICS: RnpMetric[] = [
  // ── Продажи ──
  { key: 'ordered_cnt', label: 'Заказано, шт', group: 'Продажи', unit: 'pcs', kind: 'sum', better: 'up', mps: BOTH,
    hint: 'WB — «Заказали, шт» из воронки, как в аналитике кабинета и в 10X; Ozon — «Заказано товаров» из аналитики' },
  { key: 'ordered_amount', label: 'Заказано, ₽', group: 'Продажи', unit: 'rub', kind: 'sum', better: 'up', mps: BOTH,
    hint: 'По цене продавца, до СПП. WB — «Заказали на сумму» из воронки, как в кабинете и в 10X; Ozon — «Заказано на сумму» из аналитики' },
  { key: 'avg_bill', label: 'Средний чек, ₽', group: 'Продажи', unit: 'rub', kind: 'ratio', num: 'ordered_amount', den: 'ordered_cnt', mps: BOTH },
  { key: 'ma7_ordered', label: 'Заказы в день, ср. 7 дн', short: 'Ср. 7 дн', group: 'Продажи', unit: 'num', kind: 'last', better: 'up', mps: BOTH,
    hint: 'Среднее число заказов в день за 7 дней, заканчивающихся этой датой' },
  { key: 'cancel_cnt', label: 'Отмены, шт', group: 'Продажи', unit: 'pcs', kind: 'sum', better: 'down', mps: BOTH },
  { key: 'bought_cnt', label: 'Выкуплено, шт', group: 'Продажи', unit: 'pcs', kind: 'sum', better: 'up', mps: ['wb'],
    hint: 'По финотчёту WB на дату операции, за вычетом возвратов (как в 10X). Последние 1–2 дня пусты, пока WB не выпустит отчёт' },
  { key: 'bought_amount', label: 'Выкуплено, ₽', group: 'Продажи', unit: 'rub', kind: 'sum', better: 'up', mps: ['wb'],
    hint: 'По финотчёту WB: цена продавца до СПП, за вычетом возвратов (как в 10X). Последние 1–2 дня пусты, пока WB не выпустит отчёт' },
  { key: 'delivered_cnt', label: 'Доставлено, шт', group: 'Продажи', unit: 'pcs', kind: 'sum', better: 'up', mps: ['ozon'] },
  { key: 'return_cnt', label: 'Возвраты, шт', group: 'Продажи', unit: 'pcs', kind: 'sum', better: 'down', mps: BOTH },
  { key: 'spp_pct', label: 'СПП / соинвест, %', short: 'СПП', group: 'Продажи', unit: 'pct', kind: 'ratio', num: 'spp_disc', den: 'spp_base', scale: 100, better: 'up', mps: BOTH,
    hint: 'Скидка за счёт площадки по заказам, % от цены продавца. WB — СПП из заказов; Ozon — соинвест: цена продавца против цены, которую заплатил покупатель. За несколько дней и по группе товаров среднее взвешено по сумме заказов' },
  // Цены по дням (этап Б советника, 15.10.2026): снимок раз в проход, на дату — последний за день.
  { key: 'price_seller', label: 'Цена ЛК, ₽', short: 'Цена ЛК', group: 'Продажи', unit: 'rub', kind: 'last', rollup: 'avg', mps: BOTH,
    hint: 'Цена в кабинете со скидкой продавца, до СПП / соинвеста. По группе товаров — среднее. История с 16.10.2026' },
  { key: 'price_buyer', label: 'Цена покупателя, ₽', short: 'Цена пок.', group: 'Продажи', unit: 'rub', kind: 'last', rollup: 'avg', mps: BOTH,
    hint: 'WB — цена последней продажи с СПП; Ozon — средняя цена покупателя по отправлениям (с соинвестом). По группе товаров — среднее' },
  // Служебные слагаемые СПП: не показываются, нужны для свёртки.
  { key: 'spp_disc', label: 'СПП, ₽', group: 'Продажи', unit: 'rub', kind: 'sum', mps: [] },
  { key: 'spp_base', label: 'Цена продавца по заказам, ₽', group: 'Продажи', unit: 'rub', kind: 'sum', mps: [] },

  // ── План (02.11.2026): из раздела «План», только текущий месяц. Значения подставляет экран РНП, сервер их не хранит.
  // Скрытые — служебные: план и общий процент показаны слева у товара, в выборе метрик их нет ──
  { key: 'plan_need', label: 'Нужно в день, шт', short: 'Нужно', group: 'План', unit: 'num', kind: 'last', mps: BOTH,
    hint: 'Минимум на этот день: (план − заказы по предыдущий день) ÷ дней до конца месяца, включая этот день, с округлением вверх до целой штуки. Зелёный — заказов в этот день не меньше минимума, красный — меньше. Сегодняшний день не краснеет, пока он не закончился. При свёртке по неделям и месяцам цвета нет' },
  { key: 'plan_pct', label: 'Выполнение плана, %', short: 'Выполнение', group: 'План', unit: 'pct', kind: 'ratio', num: 'plan_fact', den: 'plan_qty', scale: 100, mps: BOTH,
    hint: 'Заказано с начала месяца ÷ план на месяц, нарастающим итогом по дням' },
  { key: 'plan_qty', label: 'План на месяц, шт', group: 'План', unit: 'pcs', kind: 'last', hidden: true, mps: BOTH },
  { key: 'plan_fact', label: 'Заказано с начала месяца, шт', group: 'План', unit: 'pcs', kind: 'last', hidden: true, mps: BOTH },
  { key: 'plan_ordered', label: 'Заказано товаров с планом, шт', group: 'План', unit: 'pcs', kind: 'sum', hidden: true, mps: BOTH },

  // ── Воронка (Ozon — v1/analytics/data; WB с 14.10.2026 — sales-funnel/products/history: переходы и корзины, история с этой даты) ──
  { key: 'hits_view', label: 'Показы', group: 'Воронка', unit: 'num', kind: 'sum', better: 'up', mps: BOTH,
    hint: 'Сколько раз карточку показали покупателям (поиск, каталог, рекомендации). Ozon — аналитика API; WB — «Воронка продаж» кабинета, снимает Агент 3 ночью и днём в 11:20, 14:50, 16:50 МСК (за сегодня — на момент прохода), история за 30 дней догружается за несколько ночей с 27.10.2026' },
  // Служебное слагаемое CTR: переходы в карточку из того же источника, что и показы (WB — кабинет, Ozon — посетители карточки).
  { key: 'ctr_open', label: 'Переходы в карточку (для CTR)', group: 'Воронка', unit: 'num', kind: 'sum', mps: [] },
  // 26.10.2026: CTR карточки — не рекламный, а общий: сколько из увидевших карточку в неё зашли.
  { key: 'card_ctr', label: 'CTR карточки, %', short: 'CTR', group: 'Воронка', unit: 'pct', kind: 'ratio', num: 'ctr_open', den: 'hits_view', scale: 100, better: 'up', mps: BOTH,
    hint: 'Переходы в карточку ÷ показы, %. Не рекламный CTR: все показы и все переходы. WB — обе цифры из «Воронки продаж» кабинета (совпадает там с «Конверсией в переход»), снимает Агент 3 ночью и днём в 11:20, 14:50, 16:50 МСК. Ozon — посетители карточки ÷ показы из аналитики, каждые 2 часа. Ozon в «Товарах на Ozon» делит все просмотры карточки (не уникальные) — там CTR в 1,4–1,8 раза выше' },
  { key: 'hits_view_search', label: 'Показы в поиске и каталоге', short: 'Показы в поиске', group: 'Воронка', unit: 'num', kind: 'sum', better: 'up', mps: ['ozon'] },
  { key: 'session_view', label: 'Посетители', group: 'Воронка', unit: 'num', kind: 'sum', better: 'up', mps: ['ozon'] },
  { key: 'session_view_pdp', label: 'Посетители карточки', group: 'Воронка', unit: 'num', kind: 'sum', better: 'up', mps: BOTH },
  { key: 'hits_tocart', label: 'Корзина', group: 'Воронка', unit: 'num', kind: 'sum', better: 'up', mps: BOTH },
  { key: 'pct_pdp_to_cart', label: '% в корзину', group: 'Воронка', unit: 'pct', kind: 'ratio', num: 'hits_tocart', den: 'session_view_pdp', scale: 100, better: 'up', mps: BOTH,
    hint: 'Корзины ÷ посетители карточки' },
  { key: 'pct_cart_to_order', label: '% заказов из корзины', group: 'Воронка', unit: 'pct', kind: 'ratio', num: 'ordered_cnt', den: 'hits_tocart', scale: 100, better: 'up', mps: BOTH },
  { key: 'pct_session_to_order', label: 'CR в заказ, %', group: 'Воронка', unit: 'pct', kind: 'ratio', num: 'ordered_cnt', den: 'session_view', scale: 100, better: 'up', mps: ['ozon'],
    hint: 'Заказы ÷ посетители' },
  { key: 'avg_position', label: 'Средняя позиция в поиске', short: 'Позиция', group: 'Воронка', unit: 'num', kind: 'ratio', num: 'pos_wsum', den: 'pos_weight', better: 'down', mps: BOTH,
    hint: 'Чем меньше, тем выше товар. Ozon — «Позиция в поиске и каталоге», за несколько дней и по группе товаров среднее взвешено по показам в поиске. WB — «Средняя позиция» из «Поисковые запросы: ваши товары» (подписка «Джем»), взвешено по переходам из поиска' },
  // Служебные слагаемые средней позиции: не показываются (mps пустой), нужны только для свёртки.
  { key: 'pos_wsum', label: 'Позиция × показы', group: 'Воронка', unit: 'num', kind: 'sum', mps: [] },
  { key: 'pos_weight', label: 'Показы с позицией', group: 'Воронка', unit: 'num', kind: 'sum', mps: [] },

  // ── Реклама ──
  { key: 'adv_expenses', label: 'Реклама, расход ₽', short: 'Расход ₽', group: 'Реклама', unit: 'rub', kind: 'sum', better: 'down', mps: BOTH },
  { key: 'percent_drr', label: 'ДРР, %', group: 'Реклама', unit: 'pct', kind: 'ratio', num: 'adv_expenses', den: 'ordered_amount', scale: 100, better: 'down', mps: BOTH,
    hint: 'Расход на рекламу ÷ все заказы товара в рублях' },
  { key: 'adv_views', label: 'Реклама, показы', group: 'Реклама', unit: 'num', kind: 'sum', better: 'up', mps: BOTH },
  { key: 'adv_clicks', label: 'Реклама, клики', group: 'Реклама', unit: 'num', kind: 'sum', better: 'up', mps: BOTH },
  { key: 'adv_ctr', label: 'Реклама, CTR %', group: 'Реклама', unit: 'pct', kind: 'ratio', num: 'adv_clicks', den: 'adv_views', scale: 100, better: 'up', mps: BOTH },
  { key: 'adv_cpc', label: 'CPC, ₽', group: 'Реклама', unit: 'rub', kind: 'ratio', num: 'adv_expenses', den: 'adv_clicks', better: 'down', mps: BOTH },
  { key: 'adv_cpm', label: 'CPM, ₽', group: 'Реклама', unit: 'rub', kind: 'ratio', num: 'adv_expenses', den: 'adv_views', scale: 1000, better: 'down', mps: BOTH },
  { key: 'adv_orders', label: 'Реклама, заказы', group: 'Реклама', unit: 'pcs', kind: 'sum', better: 'up', mps: BOTH },
  { key: 'adv_revenue', label: 'Реклама, заказано ₽', group: 'Реклама', unit: 'rub', kind: 'sum', better: 'up', mps: BOTH },
  { key: 'adv_cpo', label: 'CPO, ₽', group: 'Реклама', unit: 'rub', kind: 'ratio', num: 'adv_expenses', den: 'adv_orders', better: 'down', mps: BOTH,
    hint: 'Расход ÷ заказы из рекламы' },
  { key: 'percent_adv_drr', label: 'ДРР от рекламы, %', group: 'Реклама', unit: 'pct', kind: 'ratio', num: 'adv_expenses', den: 'adv_revenue', scale: 100, better: 'down', mps: BOTH },
  { key: 'adv_share', label: 'Доля заказов из рекламы, %', short: 'Доля рекламы', group: 'Реклама', unit: 'pct', kind: 'ratio', num: 'adv_orders', den: 'ordered_cnt', scale: 100, mps: BOTH },

  // ── Карточка (18.10.2026): рейтинг и отзывы с витрины — замеры Агента 3, на дату — последний за день ──
  { key: 'rating', label: 'Рейтинг', group: 'Карточка', unit: 'num', kind: 'last', rollup: 'avg', better: 'up', mps: BOTH,
    hint: 'Рейтинг товара, который видит покупатель на витрине (снимает Агент 3 несколько раз в день). На Ozon у вариантов одной карточки рейтинг общий. По группе товаров — среднее. История с 15.10.2026' },
  { key: 'feedbacks', label: 'Отзывы, шт', short: 'Отзывы', group: 'Карточка', unit: 'pcs', kind: 'last', better: 'up', mps: BOTH,
    hint: 'Сколько отзывов показывает витрина. По группе товаров — сумма' },

  // ── Остатки (снимок раз в 2 часа, на дату — последний за день) ──
  { key: 'stocks', label: 'Остатки, шт', group: 'Остатки', unit: 'pcs', kind: 'last', better: 'up', mps: BOTH },
  { key: 'stocks_fbo', label: 'Остатки FBO, шт', group: 'Остатки', unit: 'pcs', kind: 'last', mps: BOTH },
  { key: 'stocks_fbs', label: 'Остатки FBS, шт', group: 'Остатки', unit: 'pcs', kind: 'last', mps: BOTH },
  { key: 'days_of_stock', label: 'Запас, дней', group: 'Остатки', unit: 'days', kind: 'ratio', num: 'stocks', den: 'ma7_ordered', better: 'up', mps: BOTH,
    hint: 'Остаток ÷ средние заказы в день за 7 дней' },
];

export const RNP_METRIC: Record<string, RnpMetric> = Object.fromEntries(RNP_METRICS.map(m => [m.key, m]));

/** Базовые метрики, которые хранит сервер (всё, что не ratio). */
export const RNP_BASE_KEYS = RNP_METRICS.filter(m => m.kind !== 'ratio' && m.group !== 'План').map(m => m.key);

export type RnpItem = {
  sku: string;          // ключ: WB — nmId, Ozon — артикул продавца (offer_id)
  article: string;      // артикул продавца
  name: string;
  category: string;
  brand: string;
  photo: string;
  extId?: string;       // Ozon — числовой SKU
};

export type RnpResponse = {
  ok: true;
  mp: RnpMp;
  from: string;
  to: string;
  dates: string[];                                   // YYYY-MM-DD по возрастанию
  items: RnpItem[];
  /** sku → метрика → значения по dates (null — нет данных за день). */
  facts: Record<string, Record<string, Array<number | null>>>;
  /** Метрики, по которым за период есть хоть одно значение. */
  present: string[];
  collectedAt: Record<string, number>;               // источник → когда собирали
  notes: string[];
  /** Текущая цена и маржа с листа «Цены»: артикул (UPPER) → значения. */
  prices?: Record<string, RnpPriceView>;
  pricesAt?: number | null;                          // когда лист «Цены» последний раз прислал снимок
  /** Цена в кабинете продавца (со скидкой продавца, до СПП): артикул (UPPER) → ₽. Из ценовых API площадки. */
  sellerPrices?: Record<string, number>;
};

/** Товар в выжимке для главной: заказы за период против прошлого такого же. */
export type RnpSummaryProduct = {
  sku: string; article: string; name: string; photo: string;
  cur: number; prev: number; curRub: number;
};

/** Товар с заказами за весь период (вместе с сегодняшним днём) — для «Товары по выручке» на главной. */
export type RnpSoldProduct = {
  sku: string; article: string; name: string; photo: string;
  /** Карточка на площадке; null — у товара Ozon нет SKU площадки (ext_id), ссылку не построить. */
  link: string | null;
  cnt: number;
  /** Сумма заказов по цене продавца, до СПП, ₽ с копейками. */
  rub: number;
};

/** Выжимка РНП для главной: GET /api/rnp/summary?mp=wb|ozon&from=YYYY-MM-DD&to=YYYY-MM-DD. */
export type RnpSummary = {
  ok: true; mp: RnpMp; from: string; to: string;
  dates: string[];
  /** Заказы, ₽ по цене продавца — до СПП (Ozon — до соинвеста). */
  amount: Array<number | null>;
  /** Заказы, ₽ после СПП / соинвеста — сколько заплатил покупатель. */
  after: Array<number | null>;
  cnt: Array<number | null>; ads: Array<number | null>;
  /** Такое же окно перед периодом, выровнено по индексу с dates. */
  prevAmount: Array<number | null>; prevAfter: Array<number | null>; prevCnt: Array<number | null>;
  /** Рост и падение заказов по закрытым дням: [from, to] против такого же окна до него. */
  movers: { from: string; to: string; up: RnpSummaryProduct[]; down: RnpSummaryProduct[] };
  /** Все товары с заказами за [from, to] вместе с сегодняшним днём, по убыванию суммы. */
  sold: RnpSoldProduct[];
  /** С какой даты в базе есть заказы — раньше выбирать в календаре нечего. */
  firstDate: string | null;
  collectedAt: number | null;
  /** Не учтены: артикулы без себестоимости в «Складе» (товары для выкупов) и их заказы за период, ₽. */
  excluded: { skus: string[]; amount: number };
};

/** То, что стоит в строке листа «Цены»: цена покупателя, маржа, ROI. */
export type RnpPriceView = {
  price: number | null;
  marginPct: number | null;
  marginRub: number | null;
  roi: number | null;
  roiStatus: 'ok' | 'warn' | 'danger' | 'stop' | 'none' | null;
  /** 22.10.2026: реклама в расчёте маржи (₽ на шт), цена-база маржи и выкуп, % — для экономики рекламы. */
  adsRub?: number | null; base?: number | null; buyout?: number | null;
};
