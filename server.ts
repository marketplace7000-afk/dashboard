/**
 * Production-сервер для self-hosted деплоя (Timeweb / любой Linux VM).
 *
 * Зачем: на Vercel WB seller-analytics-api / statistics-api банили наши запросы,
 * потому что Vercel Functions ходят с зарубежных IP. На российском сервере
 * (Москва) WB видит RU-origin и перестаёт банить.
 *
 * Что делает: оборачивает ТОТ ЖЕ catch-all обработчик api/route.ts (который
 * работал на Vercel) в долгоживущий Node-процесс. Поведение идентично Vercel —
 * мы лишь переносим точку выхода в РФ.
 *
 *   - Раздаёт собранный фронт из dist/ (SPA-fallback на index.html)
 *   - Проксирует /api/*, /wb/*, /ozon/*, /ozon-perf/* в api/route.ts,
 *     повторяя rewrites из vercel.json (p=<path>)
 *   - In-memory кэш живёт в пределах процесса (на Vercel умирал между вызовами —
 *     тут переживает, греется кроном)
 *   - Внутренний планировщик греет кэш WB/Ozon один раз в сутки
 */
import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import * as routeModule from './api/route';
import { SLOTS, everyAligned, mskHour } from './api/_lib/cronSchedule';

// api/ — CommonJS (см. api/package.json), а server.ts — ESM. Интероп tsx
// заворачивает default-экспорт в несколько слоёв ({ default: { default: fn } }).
// Разворачиваем до функции.
function unwrapHandler(mod: unknown): (req: any, res: any) => unknown {
  let cur: any = mod;
  for (let i = 0; i < 5 && cur && typeof cur !== 'function'; i++) cur = cur.default;
  if (typeof cur !== 'function') throw new Error('api/route default export is not a function');
  return cur;
}
const handler = unwrapHandler(routeModule);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8080);
const DIST = path.join(__dirname, 'dist');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true); // за nginx — корректный req.ip / X-Forwarded-*

// Тело запроса:
//  - /api/* (auth, ai, meta) → нужен объект → express.json()
//  - /wb,/ozon,/ozon-perf → чистый passthrough: фронт шлёт JSON-строку БЕЗ
//    заголовка Content-Type (в dev его дописывал vite-proxy). Поэтому ловим
//    тело как сырой текст при ЛЮБОМ content-type и пробрасываем как есть.
const jsonBody = express.json({ limit: '5mb' });
const rawBody = express.text({ type: () => true, limit: '10mb' });

// ─── Прокси-префиксы → единый catch-all api/route.ts ──────────────────────
// Повторяем vercel.json rewrites: путь превращается в ?p=<path>, оригинальный
// query-string дописывается следом (как делает Vercel).
function callHandler(prefix: string | null) {
  return (req: express.Request, res: express.Response) => {
    // req.url здесь — это путь ПОСЛЕ mount-точки (например '/common/api/v1/...')
    const qIdx = req.url.indexOf('?');
    const subPath = (qIdx >= 0 ? req.url.slice(0, qIdx) : req.url).replace(/^\//, '');
    const origQs = qIdx >= 0 ? req.url.slice(qIdx + 1) : '';
    const p = prefix ? `${prefix}/${subPath}` : subPath;

    // Воссоздаём req.url ровно как Vercel: /api/route?p=<path>&<orig-query>
    req.url = `/api/route?p=${p}${origQs ? '&' + origQs : ''}`;
    (req as any).query = { ...(req.query as any), p };

    // Прокси-маршруты: тело — сырая строка (express.text). Форсируем
    // Content-Type=application/json для апстрима (фронт его не шлёт).
    if (prefix && req.method !== 'GET' && typeof req.body === 'string' && req.body.length) {
      req.headers['content-type'] = 'application/json';
    }

    return handler(req as any, res as any);
  };
}

// Файл к чату покупателя (инструкция, техпаспорт) — тело как есть (nginx режет на 10 МБ); json-парсер дальше его пропустит.
app.use('/api/reviews/chats/docs/upload', express.raw({ type: () => true, limit: '11mb' }));
app.use('/api', jsonBody, callHandler(null));
app.use('/wb', rawBody, callHandler('wb'));
app.use('/ozon-perf', rawBody, callHandler('ozon-perf'));
app.use('/ozon', rawBody, callHandler('ozon'));

// ─── Статика фронта + SPA-fallback ────────────────────────────────────────
app.use(express.static(DIST, { index: false, maxAge: '1h' }));
app.get('*', (_req, res) => {
  res.sendFile(path.join(DIST, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[autovibe] listening on :${PORT}  (dist: ${DIST})`);
  watchEventLoopLag();
  scheduleCacheWarm();
  // Себестоимость из таблицы «Склад» — своим таймером раз в 5 мин (01.10.2026):
  // в общей цепочке прогрева она не обновлялась с 25.09.
  import('./api/_lib/costs')
    .then(m => m.scheduleCostsSync())
    .catch(e => console.warn('[costs] таймер сверки не запущен:', (e as Error).message));
  // Раздел «Склад»: заказы FBS WB/Ozon каждые 5 мин, полный проход раз в час (только чтение API).
  // Раздел «Склад» в архиве (api/_lib/sklad/archive.ts) — опрос не запускаем.
  import('./api/_lib/sklad/archive')
    .then(a => a.SKLAD_ARCHIVED ? console.warn('[sklad-orders] раздел «Склад» в архиве — опрос заказов выключен') : import('./api/_lib/sklad/ordersPoller').then(m => m.scheduleOrdersPoller()))
    .catch(e => console.warn('[sklad-orders] опрос не запущен:', (e as Error).message));
  // Агент 2 «Отзывы и вопросы»: сбор каждые 30 мин + черновики + чаты, карточки, Яндекс.Диск каждые 6 ч.
  import('./api/_lib/reviews')
    .then(m => m.scheduleReviews())
    .catch(e => console.warn('[reviews] таймер не запущен:', (e as Error).message));
  // Агент 3: недельные сравнения WB — напоминания в Telegram по четвергам и итоги запусков.
  import('./api/_lib/ads/wbCompare')
    .then(m => m.scheduleWbCompare())
    .catch(e => console.warn('[wb-compare] таймер не запущен:', (e as Error).message));
  // «Конкуренты»: товары в продаже без конкурентов — новинки сразу, сводка по понедельникам (07.11.2026).
  import('./api/_lib/ads/bareNotify')
    .then(m => m.scheduleBareNotify())
    .catch(e => console.warn('[bare-notify] таймер не запущен:', (e as Error).message));
  // «Цены» → «Заявки на скидку»: опрос заявок Ozon раз в 2 мин; отвечает сам, только если владелец включил автоответ.
  import('./api/_lib/discounts')
    .then(m => m.scheduleDiscounts())
    .catch(e => console.warn('[discounts] таймер не запущен:', (e as Error).message));
  // «Закупки» → «Сезонность» (21.11.2026): частота главных запросов WB (00:40) и Ozon (00:51 МСК), 1-го и 16-го числа.
  // Свой таймер, а не warm-extras: сбор раз в 2 недели в ночную ячейку диспетчера API, мимо больших проходов.
  import('./api/_lib/season')
    .then(m => m.scheduleSeason())
    .catch(e => console.warn('[season] таймер не запущен:', (e as Error).message));
});

// ─── Прогрев кэша (замена vercel.json crons) ──────────────────────────────
// Идемпотентные проходы КАЖДЫЕ 2 ЧАСА (раньше — раз в сутки). Проход дешёвый:
// свежие ключи пропускаются (skipped: fresh), упавшие в cooldown — тоже, поэтому
// реальные запросы к WB идут строго по TTL (12–24ч для тяжёлых, 3–6ч для лёгких).
// Зачем часто: если ночной проход словил 429 (cooldown 1–6ч), добор происходит
// через 2–6 часов, а НЕ через сутки — дыра «WB не отдался, ждём завтра» исчезает.
// Лимиты WB (07.2026, персональный токен): statistics 1/мин на метод,
// analytics 3/мин, финансы 1/мин — паузу 65с внутри хоста держит сам обработчик,
// а idempotent-проход не жжёт квоту на свежих данных.
/**
 * Детектор залипания цикла событий.
 *
 * Симптом, за которым гонялись 10.08: браузер получает «network connection was
 * lost» сразу по нескольким запросам, а сервер при этом «живой». Так выглядит
 * не сетевая авария, а блокировка event loop: пока один разбор гигантского JSON
 * (финотчёт WB приходит на 100 000 строк) держит поток, остальные соединения
 * висят и рвутся по таймауту.
 *
 * Гадать об этом больше не будем — пишем в журнал факт с длительностью.
 * Смотреть: journalctl -u autovibe | grep event-loop
 */
function watchEventLoopLag() {
  const STEP = 500;
  const THRESHOLD = 1000;      // задержка сверх шага, при которой это уже проблема
  let last = Date.now();
  setInterval(() => {
    const now = Date.now();
    const lag = now - last - STEP;
    last = now;
    if (lag > THRESHOLD) {
      console.warn(`[event-loop] залип на ${(lag / 1000).toFixed(1)}с — в это время запросы к серверу висят`);
    }
  }, STEP).unref();
}

function scheduleCacheWarm() {
  const secret = process.env.CRON_SECRET;
  // Секрет — в заголовке authorization (ниже), не в адресе.
  const url = `http://127.0.0.1:${PORT}/api/cron/refresh`;

  const run = async () => {
    try {
      // Длинный таймаут: прогрев кабинета WB держит паузы 65с между хостами,
      // полный проход может занять пару минут. Без таймаута undici падает на ~5 мин.
      // 12.11.2026: через node:http, а не fetch. У встроенного fetch свой предел ожидания заголовков
      // (5 мин), и AbortSignal его не продлевает: при долгом проходе в журнал каждые 2 часа падало
      // «cache warm failed: fetch failed», хотя прогрев шёл и завершался. Ждём до 20 минут.
      const status = await new Promise<number>((resolve, reject) => {
        const rq = http.get(url, { headers: secret ? { authorization: `Bearer ${secret}` } : {}, timeout: 20 * 60_000 }, rs => {
          rs.resume();
          rs.on('end', () => resolve(rs.statusCode ?? 0));
          rs.on('error', reject);
        });
        rq.on('timeout', () => rq.destroy(new Error('прогрев не ответил за 20 минут')));
        rq.on('error', reject);
      });
      console.log(`[autovibe] cache warm: ${status}`);
    } catch (e) {
      console.warn('[autovibe] cache warm failed:', (e as Error).message);
    }
  };

  setTimeout(run, 15_000);                    // первый прогрев вскоре после старта
  // Интервал — из api/_lib/cronSchedule (одно место истины). Раньше число жило
  // здесь, а /api/meta/status независимо рапортовал «раз в сутки».
  // 13.11.2026: по сетке часов (нечётный час МСК, :10:30), а не от запуска службы — см. cronSchedule.
  everyAligned(SLOTS.warm, () => { void run(); });   // идемпотентно: свежее не перезапрашивает

  // «Финансы» (21.11.2026): остаток на счетах из финучёта раз в час (:25:20), чтобы владелец видел свежий баланс.
  // Только чтение Google-таблицы; кнопка «Обновить» на экране делает то же самое сразу.
  everyAligned(SLOTS.finBalance, () => {
    import('./api/_lib/finance')
      .then(m => m.refreshBalance('Обновление раз в час'))
      .catch(e => console.warn('[finance] остаток из финучёта не обновился:', (e as Error).message));
  });

  // «Финансы» ← выплаты Ozon (23.11.2026, согласовано с диспетчером API): 08:06, 12:06, 18:06 МСК; 08:36 — повтор, если утро не прошло.
  everyAligned(SLOTS.finOzon, () => {
    if (![8, 12, 18].includes(mskHour())) return;
    // 30.11: сначала вернуть удалённые и поставить недостающие будущие строки (Альт1, Ко-Фи, новые кредиты, прогноз выплат до конца
    // следующего года — решение владельца «чтобы после удаления всё подтягивалось само»), потом сверить выплаты Ozon
    import('./api/_lib/finance')
      .then(f => { try { f.restoreGuarded(); f.ensureSchedules('Сверка графиков'); } catch (e) { console.warn('[finance] возврат строк по графику не прошёл:', (e as Error).message); } })
      .then(() => import('./api/_lib/financeOzon'))
      .then(m => m.syncOzonPayouts())
      .catch(e => console.warn('[finance-ozon] проход не запущен:', (e as Error).message));
  });
  everyAligned(SLOTS.finOzonRetry, () => {
    if (mskHour() !== 8) return;
    import('./api/_lib/financeOzon')
      .then(m => { const s = m.ozState(); if (s && !s.ok) return m.syncOzonPayouts('повтор после неудачного утра'); })
      .catch(e => console.warn('[finance-ozon] повтор не запущен:', (e as Error).message));
  });

  // Выплаты WB → платёжный календарь (30.11.2026): суммы заявок из еженедельных отчётов WB, как у Ozon — 3 раза в день.
  everyAligned(SLOTS.finWb, () => {
    if (![8, 12, 18].includes(mskHour())) return;
    import('./api/_lib/financeWb')
      .then(m => m.syncWbPayouts())
      .catch(e => console.warn('[finance-wb] проход не запущен:', (e as Error).message));
  });
  everyAligned(SLOTS.finWbRetry, () => {
    if (mskHour() !== 8) return;
    import('./api/_lib/financeWb')
      .then(m => { const s = m.wbState(); if (s && !s.ok) return m.syncWbPayouts('повтор после неудачного утра'); })
      .catch(e => console.warn('[finance-wb] повтор не запущен:', (e as Error).message));
  });

  // «Финансы» → YouGile (21.11.2026): расходы календаря за 3 дня до даты — задачи партнёру на доске «К работе»,
  // напоминания за 3, 2 и 1 день, пока строка не «Исполнено». Без ключа YOUGILE_KEY ничего не делает.
  everyAligned(SLOTS.finYougile, () => {
    import('./api/_lib/financeYougile')
      .then(m => m.syncYougile())
      .catch(e => console.warn('[yougile] проход не запущен:', (e as Error).message));
  });

  // «Распределение и поставки» (13.12.2026): каждые 5 минут — шаг по открытым заявкам Ozon (создание поставки и
  // поиск слота по API) и сверка заявок WB с заданиями «Таймслотов», сторож остановившихся заявок (сообщение в рабочий чат). Заявок нет — запросов к площадке нет.
  everyAligned(SLOTS.distOzon, () => {
    import('./api/_lib/distribution')
      .then(async m => { await m.ozonTick(); await m.linkHunts(); await m.watchRequests(); })
      .catch(e => console.warn('[dist] проход не запущен:', (e as Error).message));
  });

  // «Цены» → акции WB и Ozon (15.12.2026, диспетчер API): раз в 3 часа в :44:10 МСК — какие акции идут,
  // кто из товаров в них и порог цены для входа. Отдельно от большого прохода: свой слот согласован,
  // чтобы календарь WB и акции Ozon не шли вместе с остальными сборами. После выкладки, если данных
  // нет или им больше 3 ч, — один сбор через 2 минуты (сам обходит минуты Baloo и Мэй).
  everyAligned(SLOTS.promos, () => {
    import('./api/_lib/promoCatalog')
      .then(m => m.collectPromos())
      .catch(e => console.warn('[promos] проход не запущен:', (e as Error).message));
  });
  setTimeout(() => {
    import('./api/_lib/promoCatalog')
      .then(async m => { const c = await m.getPromoCatalog(); if (!c.fetchedAt || Date.now() - c.fetchedAt > SLOTS.promos.periodMs) await m.collectPromos(); })
      .catch(e => console.warn('[promos] первый сбор не запущен:', (e as Error).message));
  }, 120_000).unref?.();

  // Выпуски советника по МСК (15.10.2026): за 25–40 минут до выпуска — тот же прогрев,
  // в момент выпуска — сборка сигналов по обеим площадкам (api/_lib/ads/signals.ts).
  import('./api/_lib/ads/signals')
    .then(m => m.startIssueScheduler(() => { void run(); }))
    .catch(e => console.warn('[autovibe] планировщик советника не запущен:', (e as Error).message));
}
