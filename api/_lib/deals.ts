/**
 * «Скидки» (17.12.2026) — серверная часть: список товаров с продажами, история цен по дням,
 * решение «сильная скидка» и сообщения в Telegram-группу «Скидки».
 *
 * Работу делает агент на Mac (задание deal_watch, сценарий agent-host/src/scenarios/dealWatch.ts)
 * короткими кусками и только в простой хоста — кусок выдаёт planDealTask() через agentIdle.ts.
 * Правила и настройки — shared/deals.ts; проверка — scripts/check-deals.ts.
 *
 * Хранилище: .av-cache/deals.sqlite. Цена по дням (самая низкая за день) хранится 60 дней.
 */
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import {
  DEFAULT_DEALS_CONFIG, mergeDealsConfig, inWindow, minutesLeftInWindow, isQuietTime, judgeDeal, judgeWatch, mayRealert, pickHot, dueFirst, wbSoldWeekFromStock,
  dealCaption, dealUrl, limitsFor, looseLimits, WATCH_GROUP, type DealsConfig, type DealMp, type DayPrice, type DealLimits,
} from '../../shared/deals';
/** Дата по Москве для момента времени (mskDate из mskDate.ts считает «дней назад от сейчас» — здесь нужен любой момент). */
const mskDate = (ts: number) => new Date(ts + 3 * 3_600_000).toISOString().slice(0, 10);

let DatabaseSync: any = null;
try { DatabaseSync = require('node:sqlite').DatabaseSync; } catch { DatabaseSync = null; }

const DB_DIR = process.env.CACHE_DIR || join(process.cwd(), '.av-cache');
let db: any = null;
let initFailed = false;

function getDb(): any | null {
  if (db) return db;
  if (initFailed || !DatabaseSync) return null;
  try {
    mkdirSync(DB_DIR, { recursive: true });
    db = new DatabaseSync(join(DB_DIR, 'deals.sqlite'));
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS items (
        mp TEXT NOT NULL, sku TEXT NOT NULL,
        name TEXT, brand TEXT, seller TEXT, photo TEXT, category TEXT,
        sold_week INTEGER, avg_price INTEGER, rank INTEGER,
        list_at INTEGER, last_price INTEGER, last_qty INTEGER, in_stock INTEGER,
        checked_at INTEGER, hot INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (mp, sku)
      );
      CREATE INDEX IF NOT EXISTS items_check ON items(mp, hot, checked_at);
      CREATE TABLE IF NOT EXISTS prices (mp TEXT NOT NULL, sku TEXT NOT NULL, day TEXT NOT NULL, price INTEGER NOT NULL, PRIMARY KEY (mp, sku, day));
      CREATE TABLE IF NOT EXISTS stock  (mp TEXT NOT NULL, sku TEXT NOT NULL, day TEXT NOT NULL, qty INTEGER NOT NULL, PRIMARY KEY (mp, sku, day));
      CREATE TABLE IF NOT EXISTS alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, mp TEXT NOT NULL, sku TEXT NOT NULL, at INTEGER NOT NULL,
        price INTEGER NOT NULL, usual INTEGER, pct REAL, caption TEXT, photo TEXT,
        sent INTEGER NOT NULL DEFAULT 0, error TEXT
      );
      CREATE INDEX IF NOT EXISTS alerts_sku ON alerts(mp, sku, at);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
    `);
    // 18.12: «Конкретные товары» — отметка watch у товара (старые базы — дописать столбец).
    if (!db.prepare('PRAGMA table_info(items)').all().some((c: any) => c.name === 'watch')) db.exec('ALTER TABLE items ADD COLUMN watch INTEGER NOT NULL DEFAULT 0');
    return db;
  } catch (e) {
    initFailed = true;
    console.warn('[deals] хранилище не открылось:', (e as Error).message);
    return null;
  }
}

const J = (v: unknown) => JSON.stringify(v ?? null);
function kvGet<T>(key: string, fb: T): T {
  const r = getDb()?.prepare('SELECT value FROM kv WHERE key = ?').get(key);
  if (!r) return fb;
  try { return JSON.parse(String(r.value)) as T; } catch { return fb; }
}
function kvSet(key: string, v: unknown): void { getDb()?.prepare('INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, J(v)); }

export function getDealsConfig(): DealsConfig { return mergeDealsConfig(kvGet('config', null)); }
export function saveDealsConfig(patch: Partial<DealsConfig>, now = Date.now()): DealsConfig {
  const prev = getDealsConfig();
  const next = mergeDealsConfig({ ...prev, ...patch });
  kvSet('config', next);
  syncWatch(next, now);
  // Сменили категории (разделы или рамки шире прежних) или площадки — список «кто продаётся» собрать заново сразу
  // (не ждать ночи), товары убранных категорий — убрать из слежки. Рамки уже прежних — хватает пересчёта горячего списка.
  const shape = (c: DealsConfig) => J(c.categories.map(x => [x.name, x.wbPath, x.ozonBranches]));
  const wider = next.categories.some(n => { const o = prev.categories.find(x => x.name === n.name); return !!o && (n.minPrice < o.minPrice || n.maxPrice > o.maxPrice || n.minSoldWeek < o.minSoldWeek); });
  if (shape(prev) !== shape(next) || wider || J(prev.mpEnabled) !== J(next.mpEnabled)) {
    const names = new Set(next.categories.map(c => c.name));
    const d = getDb();
    for (const r of d?.prepare('SELECT DISTINCT category FROM items WHERE watch = 0').all() ?? []) {
      const group = String(r.category ?? '').split(' · ')[0];
      if (group && !names.has(group)) d.prepare('DELETE FROM items WHERE category = ? AND watch = 0').run(r.category);
    }
    for (const mp of ['wb', 'ozon'] as DealMp[]) {
      kvSet(`list:${mp}`, { night: nightOf(now), done: [], total: 0, finishedAt: null, blockedUntil: 0, limited: 0 });
      kvSet(`list_now:${mp}`, next.mpEnabled[mp]);
    }
    refreshHot(next, true);
  } else if (J(prev.categories) !== J(next.categories)) refreshHot(next, true);
  return next;
}

/** «Конкретные товары» из настроек → товары в слежке (всегда в горячем списке); убранные — из слежки. */
function syncWatch(cfg: DealsConfig, now: number): void {
  const d = getDb();
  if (!d) return;
  const keep = new Set(cfg.watch.map(w => `${w.mp}:${w.sku}`));
  d.exec('BEGIN');
  try {
    for (const w of cfg.watch) {
      d.prepare(`INSERT INTO items(mp, sku, name, category, list_at, hot, watch) VALUES (?, ?, ?, ?, ?, 1, 1)
        ON CONFLICT(mp, sku) DO UPDATE SET watch = 1, hot = 1, name = COALESCE(name, excluded.name)`).run(w.mp, w.sku, w.title || null, WATCH_GROUP, now);
    }
    for (const r of d.prepare('SELECT mp, sku, category FROM items WHERE watch = 1').all()) {
      if (keep.has(`${r.mp}:${r.sku}`)) continue;
      if (r.category === WATCH_GROUP) d.prepare('DELETE FROM items WHERE mp = ? AND sku = ?').run(r.mp, r.sku);
      else d.prepare('UPDATE items SET watch = 0 WHERE mp = ? AND sku = ?').run(r.mp, r.sku);
    }
    d.exec('COMMIT');
  } catch (e) { d.exec('ROLLBACK'); console.warn('[deals] конкретные товары не сохранены в слежку:', (e as Error).message); }
}

/** Состояние «Конкретных товаров» для раздела: последняя цена и когда проверяли. */
export function watchState(): { mp: DealMp; sku: string; name: string | null; photo: string | null; lastPrice: number | null; inStock: boolean | null; checkedAt: number | null; url: string }[] {
  const d = getDb();
  if (!d) return [];
  return getDealsConfig().watch.map(w => {
    const r = d.prepare('SELECT name, photo, last_price, in_stock, checked_at FROM items WHERE mp = ? AND sku = ?').get(w.mp, w.sku);
    return { mp: w.mp, sku: w.sku, name: r?.name ?? (w.title || null), photo: r?.photo ?? null, lastPrice: r?.last_price ?? null,
      inStock: r?.in_stock == null ? null : !!r.in_stock, checkedAt: r?.checked_at ?? null, url: dealUrl(w.mp, w.sku) };
  });
}

// ─── Бюджет запросов (общий с другими агентами, см. «Диспетчер API») ────────

type Kind = 'day' | 'list';
const hourKey = (mp: DealMp, kind: Kind, now: number) => `budget:${mp}:${kind}:${Math.floor(now / 3_600_000)}`;
const perHour = (mp: DealMp, kind: Kind, cfg: DealsConfig) => kind === 'list' ? cfg.listBudgetPerHour[mp] : cfg.budgetPerHour[mp];
export function budgetLeft(mp: DealMp, cfg: DealsConfig, now = Date.now(), kind: Kind = 'day'): number {
  return Math.max(0, perHour(mp, kind, cfg) - kvGet<number>(hourKey(mp, kind, now), 0));
}
function spend(mp: DealMp, kind: Kind, n: number, now = Date.now()): void {
  if (n > 0) kvSet(hourKey(mp, kind, now), kvGet<number>(hourKey(mp, kind, now), 0) + n);
}
/** Дневная «пауза себе» после отказа витрины (не общая пауза площадки — её ставит только капча). */
const selfPause = (mp: DealMp) => kvGet<{ until: number; day: string; slow: boolean }>(`selfpause:${mp}`, { until: 0, day: '', slow: false });

// ─── Подкатегории Ozon (type_id) из дерева категорий Seller API ─────────────

type OzTree = { at: number; groups: Record<string, string[]> };

/**
 * type_id по группам владельца. Дерево — из общего кэша РНП (ozonCategoryTree, 7 дней):
 * второго запроса к Ozon не заводим (диспетчер API 17.12).
 */
export async function ozonTypeIds(cfg: DealsConfig): Promise<Record<string, string[]>> {
  const { ozonCategoryTree } = await import('./rnp');
  const tree = await ozonCategoryTree();
  const types = (n: any, acc: Set<string>) => { if (n?.type_id) acc.add(String(n.type_id)); for (const c of n?.children ?? []) types(c, acc); return acc; };
  const branches = new Map<string, any>();
  for (const top of tree) for (const c of top?.children ?? []) branches.set(`${top.category_name} > ${c.category_name}`, c);
  const groups: Record<string, string[]> = {};
  for (const c of cfg.categories) {
    const acc = new Set<string>();
    for (const br of c.ozonBranches) { const n = branches.get(br); if (n) types(n, acc); else if (tree.length) console.warn(`[deals] в дереве Ozon нет ветки «${br}»`); }
    groups[c.name] = [...acc];
  }
  return groups;
}

// ─── Сбор списка «кто продаётся» ────────────────────────────────────────────

/** Состояние ночного сбора списка по площадке: какие куски (type_id Ozon / разделы меню WB) уже пройдены сегодня. */
/** night — дата начала ночи (окно 23:30–04:15 относится к ночи, начавшейся вечером); limited — отказов «слишком часто» за ночь. */
type ListState = { night: string; done: string[]; total: number; finishedAt: number | null; blockedUntil: number; limited: number };
const listState = (mp: DealMp): ListState => ({ night: '', done: [], total: 0, finishedAt: null, blockedUntil: 0, limited: 0, ...kvGet<any>(`list:${mp}`, {}) });
/** «Ночь» = дата по Москве на 12 часов раньше: 23:30 17.12 и 03:00 18.12 — одна ночь «17.12». */
const nightOf = (now: number) => mskDate(now - 12 * 3_600_000);

/** Нужен ли сейчас сбор списка: ночью в окне — раз за ночь; если списка ещё нет совсем — и днём (первый запуск). */
function listDue(mp: DealMp, cfg: DealsConfig, now: number): boolean {
  const st = listState(mp);
  if (st.blockedUntil > now) return false;
  const night = nightOf(now);
  if (st.night === night && (st.finishedAt || st.limited >= 3)) return false;
  if (inWindow(cfg.listWindow, now)) return true;
  if (kvGet<boolean>(`list_now:${mp}`, false)) return true;   // категории только что сменили — собрать сразу
  return !getDb()?.prepare('SELECT 1 FROM items WHERE mp = ? AND watch = 0 LIMIT 1').get(mp);
}

// ─── Планировщик: какой кусок работы выдать агенту ─────────────────────────

export type DealTaskParams = {
  marketplace: DealMp;
  mode: 'list' | 'prices';
  tier?: 'hot' | 'warm';
  skus?: string[];
  /** list Ozon: подкатегории (type_id) по группам, ещё не пройденные этой ночью. */
  ozonTypes?: { group: string; typeId: string }[];
  /** WB: сколько страниц каталога листать в разделе. */
  pagesPerLeaf?: number;
  /** list WB: пути в меню витрины (категории владельца) и уже пройденные листья. */
  wbPaths?: { group: string; path: string[] }[];
  doneKeys?: string[];
  company_id?: string;
  minPrice: number; maxPrice: number; minSoldWeek: number;
  /** Свои рамки категорий (18.12): агент фильтрует список по рамкам группы; без них — общие minPrice/maxPrice/minSoldWeek. */
  groupLimits?: Record<string, Pick<DealLimits, 'minPrice' | 'maxPrice' | 'minSoldWeek'>>;
  /** WB: конкретные товары — открыть их карточки (по одной странице на товар) до листания разделов. */
  watchSkus?: string[];
  /** Сколько запросов можно потратить в этом куске, сколько минут он может длиться, пауза между запросами. */
  budget: number; maxMs: number; pauseMs: [number, number];
  /** Кабинет Ozon: серия запросов и пауза после неё (диспетчер API: 60 запросов → 3 мин). */
  series?: number; seriesPauseMs?: number;
};

/** WB отдаёт до 100 карточек за запрос (агент сам перейдёт на 40, если 100 не примет); Ozon — по одной. */
export const ITEMS_PER_REQUEST: Record<DealMp, number> = { wb: 100, ozon: 1 };

/** Следующий кусок работы или null (нечего делать, бюджет исчерпан, не время). Причину «почему нет» — в lastIdleWhy. */
export let lastIdleWhy = '';
export function setIdleWhy(why: string): void { lastIdleWhy = why; }
/** Страниц каталога WB на раздел: при сборе списка и при проверке цен (по 100 товаров, по популярности). */
const WB_LIST_PAGES = 20, WB_PRICE_PAGES = 5;
const wbPathsOf = (cfg: DealsConfig) => cfg.categories.filter(c => c.wbPath.length).map(c => ({ group: c.name, path: c.wbPath }));

export async function planDealTask(now = Date.now(), opts: { untilNextScheduleMs?: number | null } = {}): Promise<DealTaskParams | null> {
  const d = getDb();
  if (!d) { lastIdleWhy = 'хранилище не открылось'; return null; }
  const cfg = getDealsConfig();
  if (!cfg.enabled) { lastIdleWhy = 'выключено'; return null; }
  const quiet = isQuietTime(cfg, now);
  if (quiet) { lastIdleWhy = quiet; return null; }
  const loose = looseLimits(cfg);
  const groupLimits = Object.fromEntries(cfg.categories.map(c => [c.name, { minPrice: c.minPrice, maxPrice: c.maxPrice, minSoldWeek: c.minSoldWeek }]));
  const base = { minPrice: loose.minPrice, maxPrice: loose.maxPrice, minSoldWeek: loose.minSoldWeek, groupLimits };
  // До ближайшего задания другого агента по расписанию: кусок должен закончиться за минуту до него.
  const capMin = opts.untilNextScheduleMs == null ? Infinity : Math.floor(opts.untilNextScheduleMs / 60_000) - 1;
  if (capMin < 2) { lastIdleWhy = 'скоро задание другого агента'; return null; }
  const hasCats = (mp: DealMp) => cfg.categories.some(c => mp === 'wb' ? c.wbPath.length > 0 : c.ozonBranches.length > 0);
  const mps = (['ozon', 'wb'] as DealMp[]).filter(mp => cfg.mpEnabled[mp] && (hasCats(mp) || cfg.watch.some(w => w.mp === mp)));
  if (!mps.length) { lastIdleWhy = 'не выбраны категории, товары или площадки'; return null; }

  // 1. Список «кто продаётся» (ночью; кусок до listChunkMin и не дальше конца окна).
  for (const mp of mps) {
    if (!hasCats(mp) || !listDue(mp, cfg, now)) continue;
    const inWin = inWindow(cfg.listWindow, now);
    const mins = Math.min(capMin, inWin ? Math.min(cfg.listChunkMin, minutesLeftInWindow(cfg.listWindow, now) - 1) : cfg.chunkMin);
    const budget = Math.min(budgetLeft(mp, cfg, now, 'list'), Math.ceil(cfg.listBudgetPerHour[mp] * mins / 60));
    if (mins < 2 || budget < 5) continue;
    const st = listState(mp);
    const night = nightOf(now);
    const fresh = st.night === night ? st : { night, done: [], total: 0, finishedAt: null, blockedUntil: 0, limited: 0 };
    const slow = fresh.limited > 0;
    const pause = cfg.listPauseMs[mp].map(x => slow ? x * 2 : x) as [number, number];
    const common = { ...base, marketplace: mp, mode: 'list' as const, budget, maxMs: mins * 60_000, pauseMs: pause };
    if (mp === 'ozon') {
      const groups = await ozonTypeIds(cfg);
      const all = Object.entries(groups).flatMap(([group, ids]) => ids.map(typeId => ({ group, typeId })));
      if (!all.length) { lastIdleWhy = 'нет дерева категорий Ozon'; continue; }
      const left = all.filter(t => !fresh.done.includes(t.typeId));
      if (!left.length) { kvSet(`list:${mp}`, { ...fresh, total: all.length, finishedAt: now }); kvSet(`list_now:${mp}`, false); continue; }
      kvSet(`list:${mp}`, { ...fresh, total: all.length });
      return { ...common, ozonTypes: left, company_id: String(process.env.OZON_CLIENT_ID || '').trim(), series: 60, seriesPauseMs: 180_000 };
    }
    kvSet(`list:${mp}`, fresh);
    return { ...common, wbPaths: wbPathsOf(cfg), doneKeys: fresh.done, pagesPerLeaf: WB_LIST_PAGES, series: 100, seriesPauseMs: 60_000 };
  }

  // 2. Цены — днём.
  if (!inWindow(cfg.dayWindow, now)) { lastIdleWhy = 'ночь: цены не проверяем'; return null; }
  refreshHot(cfg);
  const plan: { mp: DealMp; tier: 'hot' | 'warm'; overdue: number }[] = [];
  const today = mskDate(now);
  for (const mp of mps) {
    const sp = selfPause(mp);
    if (sp.until > now) continue;
    if (budgetLeft(mp, cfg, now) < 3) continue;
    const slowK = sp.day === today && sp.slow ? 2 : 1;
    if (mp === 'wb') {
      // WB идёт по разделам по кругу (см. ниже): следующий кусок — через 2 мин после прошлого, срочность растёт за hotEveryMin.
      const last = kvGet<number>('wb_last_at', 0);
      if (now - last >= 2 * 60_000 * slowK) plan.push({ mp, tier: 'hot', overdue: (now - last) / (cfg.hotEveryMin.wb * 60_000 * slowK) });
      continue;
    }
    const hotOld = d.prepare('SELECT MIN(COALESCE(checked_at, 0)) t FROM items WHERE mp = ? AND hot = 1').get(mp)?.t;
    const hotEvery = cfg.hotEveryMin[mp] * 60_000 * slowK;
    if (hotOld != null && now - Number(hotOld) >= hotEvery) plan.push({ mp, tier: 'hot', overdue: (now - Number(hotOld)) / hotEvery });
    if (cfg.warmPerDay[mp] > 0) {
      const [a, b] = cfg.dayWindow.split('-').map(x => { const [h, m] = x.split(':').map(Number); return h * 60 + m; });
      const warmEvery = (((b - a + 1440) % 1440) || 1440) * 60_000 / cfg.warmPerDay[mp];
      const warmOld = d.prepare('SELECT MIN(COALESCE(checked_at, 0)) t FROM items WHERE mp = ? AND hot = 0').get(mp)?.t;
      if (warmOld != null && now - Number(warmOld) >= warmEvery) plan.push({ mp, tier: 'warm', overdue: 0.5 * (now - Number(warmOld)) / warmEvery });
    }
  }
  plan.sort((x, y) => y.overdue - x.overdue);
  if (!plan.length) { lastIdleWhy = 'всё проверено вовремя или бюджет часа исчерпан'; return null; }
  // 17.12: площадка без товаров (список WB собрался пустым) не перекрывает другую — берём первую
  // по срочности, у которой есть что проверять. Раньше пустой WB всегда побеждал и Ozon стоял.
  const chunk = Math.min(cfg.chunkMin, capMin);
  let pick: (typeof plan)[number] | null = null, budget = 0, skus: string[] = [];
  const empty = new Set<string>();
  for (const c of plan) {
    const b = Math.min(budgetLeft(c.mp, cfg, now), Math.ceil(cfg.budgetPerHour[c.mp] * chunk / 60));
    const limit = b * ITEMS_PER_REQUEST[c.mp];
    const rows = d.prepare('SELECT sku, checked_at FROM items WHERE mp = ? AND hot = ? ORDER BY COALESCE(checked_at, 0) LIMIT ?')
      .all(c.mp, c.tier === 'hot' ? 1 : 0, limit);
    const due: { sku: string; lastChecked: number | null }[] = rows.map((r: any) => ({ sku: String(r.sku), lastChecked: r.checked_at ?? null }));
    const s = dueFirst(due, limit).map(r => r.sku);
    if (s.length) { pick = c; budget = b; skus = s; break; }
    empty.add(c.mp === 'wb' ? 'WB' : 'Ozon');
  }
  if (!pick) { lastIdleWhy = `нет товаров для проверки (список пуст: ${[...empty].join(', ')})`; return null; }
  const pause: [number, number] = pick.mp === 'wb' ? [1500, 2500] : [1500, 3500];
  if (pick.mp === 'wb') {
    // 17.12: витрина WB отвечает только на запросы самой страницы — агент листает страницы каталога
    // (по популярности, с фильтром цены) и читает их ответы. Разделы идут по кругу; на каждом — первые страницы,
    // где и стоят товары с продажами. Цены приходят сразу по 100 товаров со страницы.
    const round = kvGet<{ done: string[]; total: number }>('wbround', { done: [], total: 0 });
    if (round.total > 0 && round.done.length >= round.total) { round.done = []; kvSet('wbround', round); }
    // Конкретные товары WB — их карточки (не чаще раза в hotEveryMin.wb × 3, до 10 за кусок).
    const watchSkus = cfg.watch.length ? d.prepare('SELECT sku FROM items WHERE mp = ? AND watch = 1 AND COALESCE(checked_at, 0) < ? ORDER BY COALESCE(checked_at, 0) LIMIT 10')
      .all('wb', now - cfg.hotEveryMin.wb * 3 * 60_000).map((r: any) => String(r.sku)) : [];
    return { ...base, marketplace: 'wb', mode: 'prices', tier: pick.tier, wbPaths: wbPathsOf(cfg), doneKeys: round.done, pagesPerLeaf: WB_PRICE_PAGES,
      watchSkus, budget, maxMs: chunk * 60_000, pauseMs: pause };
  }
  return { ...base, marketplace: pick.mp, mode: 'prices', tier: pick.tier, skus, budget, maxMs: chunk * 60_000, pauseMs: pause, series: pick.mp === 'ozon' ? 120 : undefined, seriesPauseMs: pick.mp === 'ozon' ? 180_000 : undefined };
}

/** Пересчитать горячий список (не чаще раза в 30 минут). */
function refreshHot(cfg: DealsConfig, force = false): void {
  const d = getDb();
  if (!d) return;
  const last = kvGet<number>('hot_at', 0);
  if (!force && Date.now() - last < 30 * 60_000) return;
  for (const mp of ['wb', 'ozon'] as DealMp[]) {
    const all = d.prepare('SELECT sku, sold_week, avg_price, rank, checked_at, category FROM items WHERE mp = ? AND watch = 0').all(mp)
      .map((r: any) => ({ sku: String(r.sku), soldWeek: r.sold_week ?? null, usual: r.avg_price ?? null, lastChecked: r.checked_at ?? null, rank: r.rank ?? null, category: r.category ?? null }));
    const hot = pickHot(all, cfg.hotSize[mp], cfg);
    d.exec('BEGIN');
    try {
      d.prepare('UPDATE items SET hot = 0 WHERE mp = ?').run(mp);
      const up = d.prepare('UPDATE items SET hot = 1 WHERE mp = ? AND sku = ?');
      for (const s of hot) up.run(mp, s);
      d.prepare('UPDATE items SET hot = 1 WHERE mp = ? AND watch = 1').run(mp);   // конкретные товары — всегда
      d.exec('COMMIT');
    } catch (e) { d.exec('ROLLBACK'); console.warn('[deals] горячий список не обновлён:', (e as Error).message); }
  }
  kvSet('hot_at', Date.now());
}

// ─── Приём данных от агента ─────────────────────────────────────────────────

export type ListItemIn = { sku: string; name?: string; brand?: string; seller?: string; photo?: string; category?: string; soldWeek?: number | null; avgPrice?: number | null; rank?: number | null; price?: number | null; qty?: number | null };
export type PriceIn = { sku: string; price: number | null; qty?: number | null; inStock?: boolean; name?: string; photo?: string; seller?: string; brand?: string };

export type DealsIngest = {
  marketplace: DealMp; mode: 'list' | 'prices';
  items?: ListItemIn[]; prices?: PriceIn[];
  doneKeys?: string[]; totalKeys?: number;
  requests?: number;
  /** Кабинет/витрина ответили «слишком часто» — отложить этот вид работы. */
  rateLimited?: boolean;
};

export async function ingestDeals(b: DealsIngest, now = Date.now()): Promise<{ saved: number; deals: number; sent: number }> {
  const d = getDb();
  if (!d) return { saved: 0, deals: 0, sent: 0 };
  const mp: DealMp = b.marketplace === 'ozon' ? 'ozon' : 'wb';
  const cfg = getDealsConfig();
  const today = mskDate(now);
  spend(mp, b.mode === 'list' ? 'list' : 'day', Math.max(0, Number(b.requests) || 0), now);
  let saved = 0, deals = 0;

  if (b.mode === 'list') {
    const up = d.prepare(`INSERT INTO items(mp, sku, name, brand, seller, photo, category, sold_week, avg_price, rank, list_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(mp, sku) DO UPDATE SET name = COALESCE(excluded.name, name), brand = COALESCE(excluded.brand, brand),
        seller = COALESCE(excluded.seller, seller), photo = COALESCE(excluded.photo, photo), category = COALESCE(excluded.category, category),
        sold_week = COALESCE(excluded.sold_week, sold_week), avg_price = COALESCE(excluded.avg_price, avg_price),
        rank = COALESCE(excluded.rank, rank), list_at = excluded.list_at`);
    d.exec('BEGIN');
    try {
      for (const it of b.items ?? []) {
        const sku = String(it.sku ?? '').trim();
        if (!sku) continue;
        up.run(mp, sku, it.name ?? null, it.brand ?? null, it.seller ?? null, it.photo ?? null, it.category ?? null,
          it.soldWeek ?? null, it.avgPrice ? Math.round(it.avgPrice) : null, it.rank ?? null, now);
        if (mp === 'wb' && it.qty != null) d.prepare('INSERT INTO stock(mp, sku, day, qty) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET qty = excluded.qty').run(mp, sku, today, it.qty);
        saved++;
      }
      d.exec('COMMIT');
    } catch (e) { d.exec('ROLLBACK'); throw e; }
    const st = listState(mp);
    const night = nightOf(now);
    const cur = st.night === night ? st : { night, done: [], total: 0, finishedAt: null, blockedUntil: 0, limited: 0 };
    const done = [...new Set([...cur.done, ...(b.doneKeys ?? []).map(String)])];
    const total = b.totalKeys ?? cur.total;
    const limited = cur.limited + (b.rateLimited ? 1 : 0);
    // Отказ «слишком часто» (диспетчер API): 1-й — пауза 10 мин и дальше вдвое медленнее, 2-й — 30 мин, 3-й — ночь закончена.
    const blockedUntil = !b.rateLimited ? 0 : limited === 1 ? now + 10 * 60_000 : limited === 2 ? now + 30 * 60_000 : now + 12 * 3_600_000;
    const finishedAt = total > 0 && done.length >= total ? now : cur.finishedAt;
    kvSet(`list:${mp}`, { night, done, total, limited, blockedUntil, finishedAt });
    if (finishedAt) kvSet(`list_now:${mp}`, false);
    if (b.rateLimited) console.warn(`[deals] ${mp}: отказ «слишком часто» при сборе списка (${limited}-й за ночь)${limited >= 3 ? ' — сбор до следующей ночи остановлен' : ''}`);
    refreshHot(cfg, true);
    return { saved, deals: 0, sent: 0 };
  }

  // Цены.
  const hist = d.prepare('SELECT day, price FROM prices WHERE mp = ? AND sku = ? AND day >= ? ORDER BY day');
  const from = new Date(now - 31 * 86_400_000).toISOString().slice(0, 10);
  const lastAlert = d.prepare('SELECT at, price FROM alerts WHERE mp = ? AND sku = ? ORDER BY at DESC LIMIT 1');
  for (const p of b.prices ?? []) {
    const sku = String(p.sku ?? '').trim();
    if (!sku) continue;
    const item = d.prepare('SELECT * FROM items WHERE mp = ? AND sku = ?').get(mp, sku);
    if (!item) continue;
    const price = p.price && p.price > 0 ? Math.round(p.price) : null;
    d.prepare(`UPDATE items SET checked_at = ?, last_price = COALESCE(?, last_price), last_qty = COALESCE(?, last_qty), in_stock = ?,
      name = COALESCE(name, ?), photo = COALESCE(photo, ?), seller = COALESCE(seller, ?), brand = COALESCE(brand, ?) WHERE mp = ? AND sku = ?`)
      .run(now, price, p.qty ?? null, p.inStock === false ? 0 : 1, p.name ?? null, p.photo ?? null, p.seller ?? null, p.brand ?? null, mp, sku);
    saved++;
    if (mp === 'wb' && p.qty != null) {
      d.prepare('INSERT INTO stock(mp, sku, day, qty) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET qty = excluded.qty').run(mp, sku, today, p.qty);
      const pts = d.prepare('SELECT day, qty FROM stock WHERE mp = ? AND sku = ? ORDER BY day DESC LIMIT 8').all(mp, sku).map((r: any) => ({ day: r.day, qty: Number(r.qty) }));
      const est = wbSoldWeekFromStock(pts);
      if (est != null) d.prepare('UPDATE items SET sold_week = ? WHERE mp = ? AND sku = ?').run(est, mp, sku);
    }
    if (!price) continue;
    const history: DayPrice[] = hist.all(mp, sku, from).map((r: any) => ({ day: r.day, price: Number(r.price) }));
    // Конкретный товар — свои условия (цель по цене или %); товар из категории — условия его категории.
    const w = item.watch ? cfg.watch.find(x => x.mp === mp && x.sku === sku) : undefined;
    const vw = w ? judgeWatch(price, history, today, w, { fallbackAvg: mp === 'ozon' ? item.avg_price : null, inStock: p.inStock }) : null;
    const v = vw?.deal ? vw : item.category === WATCH_GROUP ? (vw ?? judgeWatch(price, history, today, { minDiscountPct: null, targetPrice: null })) : judgeDeal(price, history, today, { ...cfg, ...limitsFor(cfg, item.category) }, {
      fallbackAvg: mp === 'ozon' ? item.avg_price : null,
      soldWeek: item.sold_week ?? null,
      inStock: p.inStock,
    });
    // Цена дня — самая низкая за день; пишем после решения, чтобы сегодняшняя скидка не вошла в «обычную цену».
    d.prepare('INSERT INTO prices(mp, sku, day, price) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET price = MIN(price, excluded.price)').run(mp, sku, today, price);
    if (!v.deal || (!v.usual && !vw?.deal)) continue;
    const la = lastAlert.get(mp, sku);
    if (!mayRealert(la ? { at: Number(la.at), price: Number(la.price) } : null, price, now, cfg)) continue;
    const caption = dealCaption({
      mp, name: item.name || p.name || sku, brand: item.brand || p.brand, seller: item.seller || p.seller, url: dealUrl(mp, sku), category: item.category,
      price, usual: v.usual, min30: v.min30, pct: v.pct, soldWeek: item.sold_week ?? null,
      usualSource: history.filter(h => h.day < today).length >= 3 ? 'history' : 'market', at: now,
      watch: vw?.deal ? vw.why : undefined,
    });
    let photo = item.photo || p.photo || '';
    if (!photo && mp === 'wb') { try { const { wbImageUrl } = await import('./wbBasket'); photo = wbImageUrl(Number(sku)); } catch (e) { console.warn('[deals] фото WB:', (e as Error).message); } }
    d.prepare('INSERT INTO alerts(mp, sku, at, price, usual, pct, caption, photo) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(mp, sku, now, price, v.usual, v.pct, caption, photo);
    deals++;
  }
  if (mp === 'wb') kvSet('wb_last_at', now);
  if (mp === 'wb' && b.doneKeys?.length) {
    const round = kvGet<{ done: string[]; total: number }>('wbround', { done: [], total: 0 });
    kvSet('wbround', { done: [...new Set([...round.done, ...b.doneKeys.map(String)])], total: b.totalKeys ?? round.total });
  }
  if (b.rateLimited) {
    // Отказ витрины (429/403 без капчи): пауза себе 30 мин и до конца дня вдвое реже (диспетчер API). Других агентов не трогаем.
    kvSet(`selfpause:${mp}`, { until: now + 30 * 60_000, day: today, slow: true });
    console.warn(`[deals] ${mp}: витрина ответила «слишком часто» — «Скидки» на паузе 30 мин, до конца дня вдвое реже`);
  }
  const sent = await sendPendingAlerts();
  pruneOld(now);
  return { saved, deals, sent };
}

function pruneOld(now: number): void {
  if (now - kvGet<number>('pruned_at', 0) < 86_400_000) return;
  const d = getDb();
  const before = new Date(now - 60 * 86_400_000).toISOString().slice(0, 10);
  d?.prepare('DELETE FROM prices WHERE day < ?').run(before);
  d?.prepare('DELETE FROM stock WHERE day < ?').run(before);
  // Товары, которых нет в списке 14 дней (перестали продаваться), — убрать.
  d?.prepare('DELETE FROM items WHERE list_at < ? AND watch = 0').run(now - 14 * 86_400_000);
  kvSet('pruned_at', now);
}

// ─── Telegram: группа «Скидки», бот @Naliway_bot ───────────────────────────

/** Номер группы — не секрет; токен бота — DEALS_BOT_TOKEN в .env (тот же бот, что у доктора). */
export const DEALS_CHAT_ID = Number(process.env.DEALS_CHAT_ID) || -5058922656;
let sending = false;

async function tg(method: string, body: Record<string, unknown>): Promise<void> {
  const token = String(process.env.DEALS_BOT_TOKEN || '').trim();
  if (!token) throw new Error('нет DEALS_BOT_TOKEN');
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
  });
  const j: any = await r.json().catch(() => null);
  if (!j?.ok) {
    const wait = Number(j?.parameters?.retry_after);
    throw Object.assign(new Error(`Telegram ${method}: ${j?.description ?? r.status}`), { retryAfter: Number.isFinite(wait) ? wait : 0 });
  }
}

/** Отправить накопленные сообщения: не больше 20 за раз, с паузой (лимит Telegram на группу — ~20 в минуту). */
export async function sendPendingAlerts(): Promise<number> {
  const d = getDb();
  if (!d || sending) return 0;
  sending = true;
  let n = 0;
  try {
    const rows = d.prepare("SELECT * FROM alerts WHERE sent = 0 AND (error IS NULL OR error NOT LIKE 'стоп:%') ORDER BY id LIMIT 20").all();
    for (const a of rows) {
      try {
        if (a.photo) {
          try { await tg('sendPhoto', { chat_id: DEALS_CHAT_ID, photo: a.photo, caption: a.caption, parse_mode: 'HTML' }); }
          catch (e: any) { if (e.retryAfter) throw e; await tg('sendMessage', { chat_id: DEALS_CHAT_ID, text: a.caption, parse_mode: 'HTML' }); }
        } else {
          await tg('sendMessage', { chat_id: DEALS_CHAT_ID, text: a.caption, parse_mode: 'HTML' });
        }
        d.prepare('UPDATE alerts SET sent = 1, error = NULL WHERE id = ?').run(a.id);
        n++;
      } catch (e: any) {
        d.prepare('UPDATE alerts SET error = ? WHERE id = ?').run(String(e.message).slice(0, 300), a.id);
        console.warn('[deals] сообщение в «Скидки» не отправлено:', e.message);
        break;   // следующая попытка — со следующим приёмом данных
      }
      await new Promise(r => setTimeout(r, 3100));
    }
  } finally { sending = false; }
  return n;
}

// ─── Сводка для панели и доктора ────────────────────────────────────────────

export function dealsStatus(now = Date.now()) {
  const d = getDb();
  if (!d) return { ok: false, error: 'хранилище не открылось' };
  const cfg = getDealsConfig();
  const per = (mp: DealMp) => {
    const r = d.prepare('SELECT COUNT(*) n, SUM(hot) hot, MAX(checked_at) last, MIN(CASE WHEN hot = 1 THEN COALESCE(checked_at, 0) END) hotOld FROM items WHERE mp = ?').get(mp);
    const st = listState(mp);
    return {
      items: Number(r?.n) || 0, hot: Number(r?.hot) || 0, lastCheckedAt: r?.last ?? null, hotOldestAt: r?.hotOld ?? null,
      list: { night: st.night, done: st.done.length, total: st.total, finishedAt: st.finishedAt, blockedUntil: st.blockedUntil || null, limited: st.limited },
      budgetLeftThisHour: budgetLeft(mp, cfg, now), selfPauseUntil: selfPause(mp).until || null,
    };
  };
  const dayStart = Date.parse(mskDate(now) + 'T00:00:00+03:00');
  const a = d.prepare('SELECT COUNT(*) n, SUM(sent) sent FROM alerts WHERE at >= ?').get(dayStart);
  const unsent = d.prepare('SELECT COUNT(*) n FROM alerts WHERE sent = 0').get();
  return { ok: true, idleWhy: lastIdleWhy, enabled: cfg.enabled, wb: per('wb'), ozon: per('ozon'), alertsToday: Number(a?.n) || 0, sentToday: Number(a?.sent) || 0, unsent: Number(unsent?.n) || 0, tokenSet: !!String(process.env.DEALS_BOT_TOKEN || '').trim() };
}

// ─── Раздел «Скидки» на сайте ───────────────────────────────────────────────

/** Пути для выбора категорий: меню витрины WB (до 3 уровней) и ветки дерева Ozon («Раздел > Подраздел»). Меню WB — раз в сутки. */
export async function dealCategoryOptions(): Promise<{ wb: string[]; ozon: string[]; errors: string[] }> {
  const errors: string[] = [];
  let wb = kvGet<{ at: number; paths: string[] } | null>('wb_menu', null);
  if (!wb || Date.now() - wb.at > 86_400_000) {
    try {
      const { fetchWithRetry } = await import('./fetchRetry');
      const r = await fetchWithRetry('https://static-basket-01.wbbasket.ru/vol0/data/main-menu-ru-ru-v3.json', {}, { priority: 2, maxRetries: 1, timeoutMs: 30_000 });
      if (!r.ok) throw new Error(`меню WB → ${r.status}`);
      const menu: any[] = await r.json();
      const paths: string[] = [];
      const walk = (n: any, path: string[]) => {
        const p = [...path, String(n?.name ?? '').trim()];
        if (p.length >= 2) paths.push(p.join(' > '));
        if (p.length < 3) for (const c of n?.childs ?? []) walk(c, p);
      };
      for (const top of menu) walk(top, []);
      wb = { at: Date.now(), paths };
      kvSet('wb_menu', wb);
    } catch (e) { errors.push(`меню WB не прочитано: ${(e as Error).message}`); }
  }
  let ozon: string[] = [];
  try {
    const { ozonCategoryTree } = await import('./rnp');
    for (const top of await ozonCategoryTree()) for (const c of top?.children ?? []) ozon.push(`${top.category_name} > ${c.category_name}`);
  } catch (e) { errors.push(`дерево Ozon не прочитано: ${(e as Error).message}`); }
  if (!ozon.length) errors.push('дерево категорий Ozon пока пустое');
  return { wb: wb?.paths ?? [], ozon, errors };
}

/** Последние находки — для ленты в разделе. */
export function recentAlerts(limit = 30) {
  return (getDb()?.prepare('SELECT a.*, i.name, i.category FROM alerts a LEFT JOIN items i ON i.mp = a.mp AND i.sku = a.sku ORDER BY a.id DESC LIMIT ?').all(limit) ?? [])
    .map((r: any) => ({ id: r.id, mp: r.mp, sku: r.sku, at: r.at, price: r.price, usual: r.usual, pct: r.pct, name: r.name, category: r.category, url: dealUrl(r.mp, String(r.sku)), sent: !!r.sent, error: r.error ?? null }));
}

/**
 * Площадка на общей паузе из-за проверки «я не робот» — один раз сказать в группе «Скидки», что нужен человек.
 * Проходить проверку за человека агент не будет (правило: защиту площадок не обходим).
 */
export async function noticePause(mp: DealMp, reason: string): Promise<void> {
  const key = `notice:${mp}:${reason}`;
  if (Date.now() - kvGet<number>(key, 0) < 6 * 3_600_000) return;
  kvSet(key, Date.now());
  const what = reason === 'captcha' ? 'показала проверку «я не робот»' : reason === 'login_required' ? 'просит войти в кабинет' : 'ограничила запросы';
  try {
    await tg('sendMessage', { chat_id: DEALS_CHAT_ID, parse_mode: 'HTML',
      text: `⏸ <b>${mp === 'wb' ? 'WB' : 'Ozon'} ${what}</b> — агент «Скидки» и другие агенты по этой площадке стоят.\nНужен человек: открыть окно Chrome агента на Mac и пройти проверку. Пауза снимется сама через несколько часов или кнопкой в «Сборщиках».` });
  } catch (e) { console.warn('[deals] сообщение о паузе не отправлено:', (e as Error).message); }
}

export { DEFAULT_DEALS_CONFIG };
