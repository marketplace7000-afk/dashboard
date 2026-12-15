/**
 * Шлюз к API площадок (этап 0 «Рекламы 2.0», 13.10.2026).
 *
 * Зачем. Лимиты WB считаются на ВЕСЬ кабинет продавца, а не на ключ: второй ключ
 * квоту не прибавляет. До шлюза каждый модуль (прогрев cron, РНП, остатки,
 * отзывы, логистика) ходил в WB сам и выдерживал паузы только внутри себя —
 * два модуля легко били в один метод одновременно и получали общий штраф.
 *
 * Как работает. Каждый запрос через fetchWithRetry сначала проходит gate():
 *   • по хосту и пути выбирается «ведро» с минимальным интервалом между
 *     запросами (интервалы — из таблиц лимитов в официальных спецификациях);
 *   • ожидающие встают в очередь по приоритету: 0 — действие пользователя или
 *     автопилота, 1 — свежая статистика (по умолчанию), 2 — догрузка истории;
 *   • 429 от площадки ставит паузу на всё ведро — её видят все модули сразу.
 * Хосты без правила (Anthropic, Google, витрины) идут без задержки.
 *
 * Если ждать пришлось бы дольше maxWaitMs, gate() не держит вызывающего, а
 * бросает GatewayBusy: fetchWithRetry превращает это в обычный 429 с
 * X-Ratelimit-Retry, и вызывающий ставит свой cooldown, как и раньше.
 */

export type Priority = 0 | 1 | 2;

type Rule = { bucket: string; host: string; path?: RegExp; intervalMs: number };

// Порядок важен: первое совпадение по пути выигрывает, правило без path — запасное для хоста.
const RULES: Rule[] = [
  // ── WB Продвижение (advert-api) ── интервалы из 08-promotion.yaml, персональный ключ
  { bucket: 'wb-adv:fullstats',  host: 'advert-api.wildberries.ru', path: /^\/(adv\/v3|api\/advert\/v4)\/fullstats/, intervalMs: 20_000 }, // v3 и v4 — в одно ведро: лимит, скорее всего, общий
  { bucket: 'wb-adv:positions', host: 'advert-api.wildberries.ru', path: /^\/api\/advert\/v0\/positions/,         intervalMs: 6_000 },
  { bucket: 'wb-adv:daily-lim',  host: 'advert-api.wildberries.ru', path: /^\/api\/advert\/v0\/daily-limits/,       intervalMs: 12_000 },
  { bucket: 'wb-adv:bids-reco',  host: 'advert-api.wildberries.ru', path: /^\/api\/advert\/v0\/bids\/recommendations/, intervalMs: 12_000 },
  { bucket: 'wb-adv:bids-min',   host: 'advert-api.wildberries.ru', path: /^\/api\/advert\/v1\/bids\/min/,          intervalMs: 3_000 },
  { bucket: 'wb-adv:bids',       host: 'advert-api.wildberries.ru', path: /^\/api\/advert\/v1\/bids/,               intervalMs: 200 },
  { bucket: 'wb-adv:budget',     host: 'advert-api.wildberries.ru', path: /^\/api\/advert\/v2\/budget/,             intervalMs: 3_000 },
  { bucket: 'wb-adv:adverts',    host: 'advert-api.wildberries.ru', path: /^\/api\/advert\/v2\/adverts/,            intervalMs: 200 },
  { bucket: 'wb-adv:cluster-st', host: 'advert-api.wildberries.ru', path: /^\/adv\/v[01]\/normquery\/stats/,        intervalMs: 6_000 },
  { bucket: 'wb-adv:lifecycle',  host: 'advert-api.wildberries.ru', path: /^\/adv\/v0\/(start|pause|stop)/,         intervalMs: 200 },
  { bucket: 'wb-adv:other',      host: 'advert-api.wildberries.ru',                                                 intervalMs: 1_000 },
  // ── WB Аналитика ── 3 запроса в минуту, всплеск 1 → интервал 20 с
  { bucket: 'wb-an:funnel',      host: 'seller-analytics-api.wildberries.ru', path: /^\/api\/analytics\/v3\/sales-funnel/, intervalMs: 20_000 },
  { bucket: 'wb-an:search',      host: 'seller-analytics-api.wildberries.ru', path: /^\/api\/v2\/search-report/,     intervalMs: 20_000 },
  { bucket: 'wb-an:nm-report',   host: 'seller-analytics-api.wildberries.ru', path: /^\/api\/v2\/nm-report/,         intervalMs: 20_000 },
  { bucket: 'wb-an:other',       host: 'seller-analytics-api.wildberries.ru',                                       intervalMs: 1_000 },
  // ── WB Статистика ── supplier/* — 1 запрос в минуту на кабинет
  { bucket: 'wb-stat:supplier',  host: 'statistics-api.wildberries.ru', path: /^\/api\/v1\/supplier\//,             intervalMs: 60_000 },
  { bucket: 'wb-stat:other',     host: 'statistics-api.wildberries.ru',                                             intervalMs: 1_000 },
  // Остальные хосты WB: интервал маленький, но 429 всё равно ставит общую паузу.
  { bucket: 'wb-feedbacks',      host: 'feedbacks-api.wildberries.ru',   intervalMs: 350 },
  // 13.11.2026: 1 с вместо 0,6 с — в тот же метод карточек ходит Baloo (пауза 0,65 с); вдвоём не должны
  // выйти за лимит WB на content-api (100 запросов в минуту на кабинет).
  { bucket: 'wb-content',        host: 'content-api.wildberries.ru',     intervalMs: 1_000 },
  { bucket: 'wb-common',         host: 'common-api.wildberries.ru',      intervalMs: 1_000 },
  // 15.12.2026 (диспетчер API): календарь акций WB — 10 запросов за 6 с на кабинет; держим половину (1,2 с).
  // Ходят «Цены → акции» (promoCatalog.ts) и «РНП действия» (rnpActions.ts) — теперь в одну очередь.
  { bucket: 'wb-calendar',       host: 'dp-calendar-api.wildberries.ru', intervalMs: 1_200 },
  // 15.12.2026 (диспетчер API): 10 запросов за 6 с на ВСЕ методы «Цен и скидок» (чтение, загрузка цен, статус) — держим половину.
  { bucket: 'wb-prices',         host: 'discounts-prices-api.wildberries.ru', intervalMs: 1_200 },
  // 30.11.2026: список еженедельных отчётов (выплаты WB в платёжный календарь) — лимит 1 запрос в минуту, своё ведро,
  // чтобы не ждать за sales-reports/detailed (диспетчер API 30.11).
  { bucket: 'wb-finance:list',   host: 'finance-api.wildberries.ru',     path: /^\/api\/finance\/v1\/sales-reports\/list/, intervalMs: 60_000 },
  { bucket: 'wb-finance',        host: 'finance-api.wildberries.ru',     intervalMs: 60_000 },
  { bucket: 'wb-marketplace',    host: 'marketplace-api.wildberries.ru', intervalMs: 300 },
  { bucket: 'wb-supplies',       host: 'supplies-api.wildberries.ru',    intervalMs: 1_000 },
  // Чат с покупателями: отправка сообщения — 10 запросов за 10 с, интервал 1 с (документация WB, 20.11.2026).
  { bucket: 'wb-chat',           host: 'buyer-chat-api.wildberries.ru',  intervalMs: 1_000 },
  // ── Ozon Seller ── analytics/data — 1 запрос в минуту
  { bucket: 'oz:analytics',      host: 'api-seller.ozon.ru', path: /^\/v1\/analytics\/data/,                        intervalMs: 60_000 },
  // Начисления: прод 14.10 — серия 429 «rate limit per second» при запросах подряд
  // без паузы (факт логистики). Лимит в документации не назван — держим 2 с.
  { bucket: 'oz:accrual',        host: 'api-seller.ozon.ru', path: /^\/v1\/finance\/accrual\//,                     intervalMs: 2_000 },
  // Поисковые запросы карточки: и «Ведение карточек», и «Конкуренты Ozon» ходят в один метод друг за
  // другом — общий интервал ставит их в одну очередь (12.11.2026: второй модуль всегда получал 429).
  // Выплаты Ozon для «Финансов» (23.11.2026, диспетчер API): 3 раза в день, лимит метода не назван — не чаще раза в 5 с.
  { bucket: 'oz:cashflow',       host: 'api-seller.ozon.ru', path: /^\/v1\/finance\/cash-flow-statement\//,      intervalMs: 5_000 },
  { bucket: 'oz:queries',        host: 'api-seller.ozon.ru', path: /^\/v1\/analytics\/product-queries\//,       intervalMs: 30_000 },
  // «Распределение» (13.12.2026, диспетчер API): черновики и заявки поставок FBO — 2 запроса в минуту на метод.
  { bucket: 'oz:draft-create',   host: 'api-seller.ozon.ru', path: /^\/v1\/draft\/crossdock\/create/,             intervalMs: 31_000 },
  { bucket: 'oz:draft-info',     host: 'api-seller.ozon.ru', path: /^\/v2\/draft\/create\/info/,                  intervalMs: 31_000 },
  { bucket: 'oz:draft-slots',    host: 'api-seller.ozon.ru', path: /^\/v2\/draft\/timeslot\/info/,                intervalMs: 31_000 },
  { bucket: 'oz:supply-create',  host: 'api-seller.ozon.ru', path: /^\/v2\/draft\/supply\/create$/,               intervalMs: 31_000 },
  // Возвраты покупателей в пути для «Закупок» и «Распределения» (14.12.2026, диспетчер API): лимит не назван,
  // пробы — 429 «per second», когда кабинет выгружает кто-то ещё. Страницы — не чаще раза в 5 с.
  { bucket: 'oz:stocks',         host: 'api-seller.ozon.ru', path: /^\/v1\/analytics\/stocks/,                    intervalMs: 5_000 },
  // 15.12.2026 (диспетчер API): добавить/убрать товар из акции Ozon — по кнопке менеджера, не чаще раза в 2 с.
  { bucket: 'oz:actions-edit',   host: 'api-seller.ozon.ru', path: /^\/v1\/actions\/products\/(activate|deactivate)$/, intervalMs: 2_000 },
  // 15.12.2026 (диспетчер API): акции Ozon — список, кандидаты, участники. Лимит не назван — не чаще раза в секунду.
  // Заявки на скидку (v1/actions/discounts-task/*) сюда не попадают — у них свой опрос раз в 2 минуты.
  { bucket: 'oz:actions',        host: 'api-seller.ozon.ru', path: /^\/v1\/actions(\/(candidates|products))?$/, intervalMs: 1_000 },
  // 12.11.2026: у Ozon общий счётчик ~50 запросов в секунду на кабинет (заголовок ratelimit-remaining),
  // его делят сайт, Baloo и боты. Без интервала наши модули могли выстрелить пачкой — держим ≤ 10 в секунду.
  { bucket: 'oz:seller',         host: 'api-seller.ozon.ru',                                                        intervalMs: 100 },
  // ── Ozon Performance ── 100 000 в сутки; отчёты сериализует ozonSkuAds сам
  { bucket: 'oz-perf',           host: 'api-performance.ozon.ru',                                                   intervalMs: 0 },
];

/** Дольше этого вызывающего не держим — отдаём «занято», как отдала бы площадка. */
const DEFAULT_MAX_WAIT_MS = 210_000;

type Waiter = { prio: Priority; seq: number; resolve: () => void };
type Bucket = {
  id: string;
  intervalMs: number;
  lastAt: number;
  pausedUntil: number;
  queue: Waiter[];
  timer: ReturnType<typeof setTimeout> | null;
  // учёт для экрана настроек
  requests: number;
  throttled: number;
  waitedMs: number;
  lastStatus: number;
  last429At: number;
  hourStart: number;
  hourRequests: number;
};

// Вёдра — на process, как кэш в cache.ts: под tsx модуль грузится в двух копиях,
// и у каждой были свои вёдра — общий лимит кабинета не соблюдался, прилетали 429.
const G: { buckets: Map<string, Bucket>; seq: number } = ((process as any).__AV_GATEWAY__ ??= { buckets: new Map<string, Bucket>(), seq: 0 });
const buckets = G.buckets;

export class GatewayBusy extends Error {
  retryAfterSec: number;
  bucket: string;
  constructor(bucket: string, waitMs: number) {
    super(`gateway: ведро ${bucket} занято ещё ${Math.ceil(waitMs / 1000)} с`);
    this.name = 'GatewayBusy';
    this.bucket = bucket;
    this.retryAfterSec = Math.ceil(waitMs / 1000);
  }
}

export function ruleFor(url: string): Rule | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  for (const r of RULES) {
    if (r.host !== u.host) continue;
    if (r.path && !r.path.test(u.pathname)) continue;
    return r;
  }
  return null;
}

function bucketOf(rule: Rule): Bucket {
  let b = buckets.get(rule.bucket);
  if (!b) {
    b = {
      id: rule.bucket, intervalMs: rule.intervalMs, lastAt: 0, pausedUntil: 0, queue: [], timer: null,
      requests: 0, throttled: 0, waitedMs: 0, lastStatus: 0, last429At: 0, hourStart: Date.now(), hourRequests: 0,
    };
    buckets.set(rule.bucket, b);
  }
  return b;
}

function readyAt(b: Bucket): number {
  return Math.max(b.lastAt + b.intervalMs, b.pausedUntil);
}

function pump(b: Bucket): void {
  if (b.timer) return;
  if (!b.queue.length) return;
  const wait = readyAt(b) - Date.now();
  if (wait > 0) {
    b.timer = setTimeout(() => { b.timer = null; pump(b); }, wait);
    return;
  }
  b.queue.sort((x, y) => x.prio - y.prio || x.seq - y.seq);
  const w = b.queue.shift()!;
  b.lastAt = Date.now();
  w.resolve();
  if (b.queue.length) pump(b);
}

/**
 * Дождаться своей очереди к площадке. Для хостов без правила возвращается сразу.
 * Бросает GatewayBusy, если ждать дольше maxWaitMs.
 */
export async function gate(url: string, prio: Priority = 1, maxWaitMs = DEFAULT_MAX_WAIT_MS): Promise<string | null> {
  const rule = ruleFor(url);
  if (!rule) return null;
  const b = bucketOf(rule);
  // Оценка ожидания: пауза ведра + интервалы тех, кто стоит впереди нас.
  const ahead = b.queue.filter(w => w.prio <= prio).length;
  const estimate = Math.max(0, readyAt(b) - Date.now()) + ahead * b.intervalMs;
  if (estimate > maxWaitMs) throw new GatewayBusy(b.id, estimate);
  const t0 = Date.now();
  await new Promise<void>(resolve => { b.queue.push({ prio, seq: G.seq++, resolve }); pump(b); });
  b.waitedMs += Date.now() - t0;
  return b.id;
}

/** Отметить ответ площадки: считаем запросы, на 429 ставим паузу всему ведру. */
export function note(url: string, status: number, retryAfterSec?: number): void {
  const rule = ruleFor(url);
  if (!rule) return;
  const b = bucketOf(rule);
  const now = Date.now();
  if (now - b.hourStart > 3_600_000) { b.hourStart = now; b.hourRequests = 0; }
  b.requests++;
  b.hourRequests++;
  b.lastStatus = status;
  if (status === 429) {
    b.throttled++;
    b.last429At = now;
    const sec = Number.isFinite(retryAfterSec) && retryAfterSec! > 0 ? retryAfterSec! : 60;
    b.pausedUntil = Math.max(b.pausedUntil, now + sec * 1000 + 1_000);
  }
}

export type GatewayBucketStatus = {
  bucket: string; intervalMs: number; queued: number; pausedForSec: number;
  requests: number; requestsLastHour: number; throttled: number; avgWaitMs: number;
  lastStatus: number; last429At: number | null;
};

/** Состояние всех ведер — для экрана настроек и диагностики. */
export function gatewayStatus(): GatewayBucketStatus[] {
  const now = Date.now();
  return [...buckets.values()].map(b => ({
    bucket: b.id,
    intervalMs: b.intervalMs,
    queued: b.queue.length,
    pausedForSec: Math.max(0, Math.ceil((b.pausedUntil - now) / 1000)),
    requests: b.requests,
    requestsLastHour: now - b.hourStart > 3_600_000 ? 0 : b.hourRequests,
    throttled: b.throttled,
    avgWaitMs: b.requests ? Math.round(b.waitedMs / b.requests) : 0,
    lastStatus: b.lastStatus,
    last429At: b.last429At || null,
  })).sort((a, b) => a.bucket.localeCompare(b.bucket));
}

/** Только для проверочных скриптов: начать с чистого листа. */
export function _resetGatewayForTests(): void {
  for (const b of buckets.values()) if (b.timer) clearTimeout(b.timer);
  buckets.clear();
}
