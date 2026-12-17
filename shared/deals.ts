/**
 * «Скидки» (17.12.2026): агент следит за ценами товаров с продажами в выбранных категориях WB и Ozon
 * и присылает сильную скидку в Telegram-группу «Скидки» (бот @Naliway_bot).
 *
 * Здесь — только правила и настройки без ввода-вывода: их используют сервер (api/_lib/deals.ts),
 * агент на Mac (agent-host/src/scenarios/dealWatch.ts) и проверка scripts/check-deals.ts.
 *
 * Решения владельца 17.12: категории ремонта (как в меню WB «Для ремонта»), скидка от 30 %
 * к обычной цене, цена товара 2 500–200 000 ₽, продажи от 5 шт в неделю.
 * Заметка: «Агент скидок WB и Ozon — разбор и план 17.12.2026».
 */

export type DealMp = 'wb' | 'ozon';

/** Группа категорий: имя как в меню WB + ветки дерева категорий Ozon (раздел «Строительство и ремонт»). */
export type DealCategory = { name: string; wbMenu: string; ozonBranches: string[] };

/** Окно времени по Москве «ЧЧ:ММ-ЧЧ:ММ» (может переходить через полночь). */
export type TimeWindow = string;

export type DealsConfig = {
  enabled: boolean;
  categories: DealCategory[];
  /** Скидка к обычной цене, %. */
  minDiscountPct: number;
  minPrice: number;
  maxPrice: number;
  /** Продаж в неделю, шт. */
  minSoldWeek: number;
  /** Цена должна быть ниже минимума за 30 дней хотя бы на столько, % (скидка настоящая, а не возврат к обычной). */
  belowMin30Pct: number;
  /** Повторно о том же товаре — не раньше, чем через столько дней, если цена не упала ещё на reAlertExtraPct. */
  repeatDays: number;
  reAlertExtraPct: number;
  /** Горячий список: сколько товаров с наибольшими продажами и как часто проверять, мин. */
  hotSize: Record<DealMp, number>;
  hotEveryMin: Record<DealMp, number>;
  /** Остальные товары: сколько полных проходов в день (Ozon поштучно — 0: только горячий список, см. диспетчер API). */
  warmPerDay: Record<DealMp, number>;
  /** Дневные проходы по ценам. */
  dayWindow: TimeWindow;
  /** Ночной сбор списка «кто продаётся» (диспетчер API 17.12: 23:30–04:15, жёсткий конец до «Конкурентов» Ozon в 05:50). */
  listWindow: TimeWindow;
  /** Окна, когда работают другие агенты Mac, — «Скидки» не начинают кусок. */
  quietWindows: TimeWindow[];
  /** Каждый час с from до to (часы) — минуты [fromMin, toMin): отзывы Ozon в :20. */
  quietHourly: { fromMin: number; toMin: number; hours: [number, number] };
  /** Числа месяца и окно («Сезонность» 1-го и 16-го с 09:25). */
  quietMonthDays: { days: number[]; window: TimeWindow };
  /**
   * Запросов в час (своя доля из общего предела на домашний адрес Mac, см. «Диспетчер API»):
   * днём — витрины, ночью — кабинет Ozon / каталог WB.
   */
  budgetPerHour: Record<DealMp, number>;
  listBudgetPerHour: Record<DealMp, number>;
  /** Пауза между запросами ночью, мс (кабинет Ozon первую неделю 5–6 с). */
  listPauseMs: Record<DealMp, [number, number]>;
  /** Не начинать кусок, если до запуска задания другого агента меньше стольких минут. */
  yieldBeforeScheduleMin: number;
  /** Длина куска днём и ночью, мин (потом очередь снова свободна для других). */
  chunkMin: number;
  listChunkMin: number;
};

export const DEFAULT_DEALS_CONFIG: DealsConfig = {
  enabled: true,
  categories: [
    { name: 'Отделочные материалы', wbMenu: 'Отделочные материалы',
      ozonBranches: ['Плитка и керамогранит', 'Обои и покрытия', 'Стеновые панели', 'Напольные покрытия', 'Потолочные системы', 'Декор и лепнина'] },
    { name: 'Сантехника', wbMenu: 'Сантехника',
      ozonBranches: ['Сантехника', 'Арматура и аксессуары для сантехники', 'Смесители и душевые системы', 'Санфаянс и ванны',
        'Души и душевые кабины', 'Водоснабжение и инженерная сантехника', 'Водоотведение и канализация'] },
    { name: 'Строительные материалы', wbMenu: 'Стройматериалы',
      ozonBranches: ['Строительные смеси', 'Строительные блоки', 'Изоляционные материалы', 'Кровля', 'Гипсокартон и листовые материалы',
        'Древесно-плитные материалы', 'Пиломатериал', 'Металлопрокат и металлоконструкции', 'Труба, свая, профиль',
        'Поликарбонат и оргстекло', 'Строительная химия', 'Клей бытовой и строительный', 'Конструкционные материалы', 'Ленты монтажные и клейкие'] },
    { name: 'Электрика', wbMenu: 'Электрика', ozonBranches: ['Электрика', 'Электроустановочные изделия', 'Кабели и провод'] },
  ],
  minDiscountPct: 30,
  minPrice: 2500,
  maxPrice: 200_000,
  minSoldWeek: 5,
  belowMin30Pct: 3,
  repeatDays: 7,
  reAlertExtraPct: 10,
  hotSize: { wb: 2500, ozon: 300 },
  hotEveryMin: { wb: 10, ozon: 30 },
  warmPerDay: { wb: 3, ozon: 0 },
  dayWindow: '08:00-22:00',
  listWindow: '23:30-04:15',
  quietWindows: ['04:15-06:15', '11:10-11:37', '12:57-13:05', '14:40-15:05', '16:40-17:05', '19:57-20:05'],
  quietHourly: { fromMin: 18, toMin: 23, hours: [7, 23] },
  quietMonthDays: { days: [1, 16], window: '09:20-10:20' },
  budgetPerHour: { wb: 400, ozon: 600 },
  listBudgetPerHour: { wb: 600, ozon: 500 },
  listPauseMs: { wb: [1500, 2500], ozon: [5000, 6000] },
  yieldBeforeScheduleMin: 5,
  chunkMin: 4,
  listChunkMin: 25,
};

const isWindow = (v: unknown): v is TimeWindow => typeof v === 'string' && /^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(v);

/** Настройки из хранилища поверх умолчаний: неизвестные и битые поля игнорируются. */
export function mergeDealsConfig(saved: unknown): DealsConfig {
  const d = DEFAULT_DEALS_CONFIG;
  const s = (saved && typeof saved === 'object' ? saved : {}) as Partial<DealsConfig>;
  const num = (v: unknown, fb: number, min = 0, max = Infinity) => { const n = Number(v); return Number.isFinite(n) && n >= min && n <= max ? n : fb; };
  const pair = (v: any, fb: Record<DealMp, number>) => ({ wb: num(v?.wb, fb.wb, 0), ozon: num(v?.ozon, fb.ozon, 0) });
  const range = (v: any, fb: [number, number]): [number, number] => Array.isArray(v) && v.length === 2 ? [num(v[0], fb[0], 0), num(v[1], fb[1], 0)] : fb;
  return {
    enabled: typeof s.enabled === 'boolean' ? s.enabled : d.enabled,
    categories: Array.isArray(s.categories) && s.categories.length ? s.categories : d.categories,
    minDiscountPct: num(s.minDiscountPct, d.minDiscountPct, 5, 95),
    minPrice: num(s.minPrice, d.minPrice, 0),
    maxPrice: num(s.maxPrice, d.maxPrice, 1),
    minSoldWeek: num(s.minSoldWeek, d.minSoldWeek, 0),
    belowMin30Pct: num(s.belowMin30Pct, d.belowMin30Pct, 0, 90),
    repeatDays: num(s.repeatDays, d.repeatDays, 0),
    reAlertExtraPct: num(s.reAlertExtraPct, d.reAlertExtraPct, 0),
    hotSize: pair(s.hotSize, d.hotSize),
    hotEveryMin: pair(s.hotEveryMin, d.hotEveryMin),
    warmPerDay: pair(s.warmPerDay, d.warmPerDay),
    dayWindow: isWindow(s.dayWindow) ? s.dayWindow : d.dayWindow,
    listWindow: isWindow(s.listWindow) ? s.listWindow : d.listWindow,
    quietWindows: Array.isArray(s.quietWindows) && s.quietWindows.every(isWindow) ? s.quietWindows : d.quietWindows,
    quietHourly: s.quietHourly && typeof s.quietHourly === 'object' ? { ...d.quietHourly, ...s.quietHourly } : d.quietHourly,
    quietMonthDays: s.quietMonthDays && isWindow(s.quietMonthDays.window) && Array.isArray(s.quietMonthDays.days) ? s.quietMonthDays : d.quietMonthDays,
    budgetPerHour: pair(s.budgetPerHour, d.budgetPerHour),
    listBudgetPerHour: pair(s.listBudgetPerHour, d.listBudgetPerHour),
    listPauseMs: { wb: range(s.listPauseMs?.wb, d.listPauseMs.wb), ozon: range(s.listPauseMs?.ozon, d.listPauseMs.ozon) },
    yieldBeforeScheduleMin: num(s.yieldBeforeScheduleMin, d.yieldBeforeScheduleMin, 0, 60),
    chunkMin: num(s.chunkMin, d.chunkMin, 1, 15),
    listChunkMin: num(s.listChunkMin, d.listChunkMin, 1, 25),
  };
}

// ─── Время по Москве и окна ─────────────────────────────────────────────────

const MSK = 3 * 3_600_000;
/** Минута суток по Москве (0–1439). */
export const mskMinute = (now: number) => Math.floor(((now + MSK) % 86_400_000) / 60_000);
const toMin = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

/** Время попадает в окно «ЧЧ:ММ-ЧЧ:ММ» (конец не включается; окно может переходить через полночь). */
export function inWindow(win: TimeWindow, now: number): boolean {
  const [a, b] = win.split('-').map(toMin), m = mskMinute(now);
  return a <= b ? m >= a && m < b : m >= a || m < b;
}
/** Минут до конца окна (для ограничения длины куска). */
export function minutesLeftInWindow(win: TimeWindow, now: number): number {
  const b = toMin(win.split('-')[1]), m = mskMinute(now);
  return (b - m + 1440) % 1440;
}

/** Сейчас работают другие агенты Mac (окна из диспетчера API) — «Скидки» кусок не начинают. */
export function isQuietTime(cfg: DealsConfig, now: number): string | null {
  for (const w of cfg.quietWindows) if (inWindow(w, now)) return `окно других агентов ${w}`;
  const m = mskMinute(now), h = Math.floor(m / 60), mm = m % 60;
  const q = cfg.quietHourly;
  if (h >= q.hours[0] && h <= q.hours[1] && mm >= q.fromMin && mm < q.toMin) return `отзывы Ozon (:${q.fromMin}–:${q.toMin})`;
  const day = new Date(now + MSK).getUTCDate();
  if (cfg.quietMonthDays.days.includes(day) && inWindow(cfg.quietMonthDays.window, now)) return 'сезонность';
  return null;
}

// ─── Обычная цена и решение «сильная скидка» ────────────────────────────────

/** Цена по дням: day = 'YYYY-MM-DD' (Москва), price — самая низкая цена за день. */
export type DayPrice = { day: string; price: number };

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

const dayMinus = (day: string, n: number) => new Date(Date.parse(day + 'T00:00:00Z') - n * 86_400_000).toISOString().slice(0, 10);

/**
 * Обычная цена товара: медиана цен по дням за 28 дней ДО сегодняшнего дня.
 * Если своей истории меньше 3 дней — берём среднюю цену площадки за 28 дней (Ozon «Товары на Ozon»),
 * иначе обычной цены нет и скидку не объявляем.
 */
export function usualPrice(history: DayPrice[], today: string, fallbackAvg?: number | null): { usual: number | null; min30: number | null; days: number; source: 'history' | 'market' | 'none' } {
  const from28 = dayMinus(today, 28), from30 = dayMinus(today, 30);
  const past = history.filter(h => h.day < today && h.price > 0);
  const in28 = past.filter(h => h.day >= from28).map(h => h.price);
  const in30 = past.filter(h => h.day >= from30).map(h => h.price);
  const min30 = in30.length ? Math.min(...in30) : null;
  if (in28.length >= 3) return { usual: median(in28), min30, days: in28.length, source: 'history' };
  if (fallbackAvg && fallbackAvg > 0) return { usual: Math.round(fallbackAvg), min30, days: in28.length, source: 'market' };
  return { usual: null, min30, days: in28.length, source: 'none' };
}

export type DealVerdict = { deal: boolean; pct: number; usual: number | null; min30: number | null; why: string };

/** Сильная ли скидка у цены `price` (цена для покупателя на витрине) — правила владельца. */
export function judgeDeal(price: number, history: DayPrice[], today: string, cfg: DealsConfig, opts?: { fallbackAvg?: number | null; soldWeek?: number | null; inStock?: boolean }): DealVerdict {
  const u = usualPrice(history, today, opts?.fallbackAvg);
  const pct = u.usual ? Math.round((1 - price / u.usual) * 1000) / 10 : 0;
  const no = (why: string): DealVerdict => ({ deal: false, pct, usual: u.usual, min30: u.min30, why });
  if (!(price > 0)) return no('нет цены');
  if (opts?.inStock === false) return no('нет в наличии');
  if (!u.usual) return no('мало истории цены');
  if (u.usual < cfg.minPrice || u.usual > cfg.maxPrice) return no('обычная цена вне рамок');
  if (opts?.soldWeek != null && opts.soldWeek < cfg.minSoldWeek) return no('мало продаж');
  if (pct < cfg.minDiscountPct) return no(`скидка ${pct} % меньше ${cfg.minDiscountPct} %`);
  if (u.min30 && price > u.min30 * (1 - cfg.belowMin30Pct / 100)) return no('не ниже минимума за 30 дней');
  return { deal: true, pct, usual: u.usual, min30: u.min30, why: 'скидка' };
}

/** Можно ли снова написать о товаре: прошло repeatDays или цена упала ещё на reAlertExtraPct от прошлого сообщения. */
export function mayRealert(last: { at: number; price: number } | null, price: number, now: number, cfg: DealsConfig): boolean {
  if (!last) return true;
  if (now - last.at >= cfg.repeatDays * 86_400_000) return true;
  return price <= last.price * (1 - cfg.reAlertExtraPct / 100);
}

// ─── Горячий список ─────────────────────────────────────────────────────────

/** rank — место в выдаче «по популярности» (WB, пока продажи по остаткам не посчитаны). */
export type DealItemLite = { sku: string; soldWeek: number | null; usual: number | null; lastChecked: number | null; rank?: number | null };

/** Горячий список: товары в рамках цены с наибольшими продажами; без оценки продаж — по месту в выдаче, в конец. */
export function pickHot(items: DealItemLite[], size: number, cfg: DealsConfig): Set<string> {
  const ok = items.filter(i => (i.usual == null || (i.usual >= cfg.minPrice && i.usual <= cfg.maxPrice)) && (i.soldWeek == null || i.soldWeek >= cfg.minSoldWeek));
  ok.sort((a, b) => ((b.soldWeek ?? -1) - (a.soldWeek ?? -1)) || ((a.rank ?? 1e9) - (b.rank ?? 1e9)));
  return new Set(ok.slice(0, size).map(i => i.sku));
}

/** Кому из списка пора на проверку: сначала давно не проверенные. */
export function dueFirst<T extends { lastChecked: number | null }>(items: T[], limit: number): T[] {
  return [...items].sort((a, b) => (a.lastChecked ?? 0) - (b.lastChecked ?? 0)).slice(0, limit);
}

/**
 * Продажи WB за неделю по остаткам (WB продаж чужих товаров не показывает): сумма убыли остатка
 * между соседними замерами. Пополнение склада (рост остатка) пропускаем — это не продажи.
 * Дней наблюдения меньше 2 — оценки нет.
 */
export function wbSoldWeekFromStock(points: { day: string; qty: number }[]): number | null {
  const p = [...points].sort((a, b) => a.day.localeCompare(b.day)).slice(-8);
  if (p.length < 2) return null;
  let sold = 0;
  for (let i = 1; i < p.length; i++) if (p[i].qty < p[i - 1].qty) sold += p[i - 1].qty - p[i].qty;
  const span = Math.max(1, (Date.parse(p[p.length - 1].day) - Date.parse(p[0].day)) / 86_400_000);
  return Math.round(sold * 7 / span);
}

// ─── Сообщение в Telegram ───────────────────────────────────────────────────

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const rub = (n: number | null | undefined) => n == null ? '—' : `${Math.round(n).toLocaleString('ru-RU').replace(/ /g, ' ')} ₽`;

export type DealMessage = {
  mp: DealMp; name: string; brand?: string; seller?: string; url: string; category?: string;
  price: number; usual: number; min30: number | null; pct: number; soldWeek: number | null; usualSource: 'history' | 'market' | 'none';
  at: number;
};

/** Подпись к фото (HTML, ≤ 1024 знаков — предел Telegram для подписи). */
export function dealCaption(m: DealMessage): string {
  const when = new Date(m.at + 3 * 3_600_000).toISOString();
  const lines = [
    `🔥 <b>−${Math.round(m.pct)} %</b>  ${esc(m.name).slice(0, 180)}`,
    `${m.mp === 'wb' ? 'WB' : 'Ozon'}${m.brand ? ` · ${esc(m.brand)}` : ''}${m.seller ? ` · продавец «${esc(m.seller).slice(0, 60)}»` : ''}`,
    `Было: ${rub(m.usual)} (${m.usualSource === 'market' ? 'средняя цена за 28 дн.' : 'обычная цена за 4 недели'})`,
    `Сейчас: <b>${rub(m.price)}</b>`,
    m.min30 ? `Минимум за 30 дней был ${rub(m.min30)}` : '',
    m.soldWeek != null ? `Продажи: ~${m.soldWeek} шт/нед${m.mp === 'wb' ? ' (оценка)' : ''}` : '',
    m.category ? `Категория: ${esc(m.category)}` : '',
    `👉 <a href="${esc(m.url)}">открыть карточку</a>`,
    `снято ${when.slice(8, 10)}.${when.slice(5, 7)} ${when.slice(11, 16)} МСК`,
  ];
  return lines.filter(Boolean).join('\n').slice(0, 1024);
}

export const dealUrl = (mp: DealMp, sku: string) => mp === 'wb' ? `https://www.wildberries.ru/catalog/${sku}/detail.aspx` : `https://www.ozon.ru/product/${sku}/`;
