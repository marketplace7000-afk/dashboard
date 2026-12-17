/**
 * Сценарий deal_watch — «Скидки» (17.12.2026). ФОНОВОЕ задание: сервер выдаёт его только в простой
 * хоста (api/_lib/agentIdle.ts), один кусок — не дольше params.maxMs, не больше params.budget запросов.
 *
 *   list   Ozon — кабинет «Товары на Ozon» (тот же запрос, что делает страница) по подкатегориям
 *               (type_id), продажи за 28 дней, только товары в рамках цены и с продажами.
 *          WB   — каталог витрины по разделам меню «Для ремонта» в порядке «по популярности»
 *               (WB продаж чужих товаров не показывает — сервер оценит их по убыванию остатка).
 *   prices Ozon — карточки витрины по одной (страничный JSON, как у покупателя).
 *          WB   — карточки витрины пачками (тот же запрос, что делает страница товара).
 *
 * Только чтение. Капча — стоп и общая пауза площадки (как у всех агентов). Отказ «слишком часто»
 * (429/403 без капчи) — кусок обрываем и сообщаем серверу: он ставит паузу только «Скидкам»
 * и замедляет их, другие агенты продолжают работать (диспетчер API 17.12).
 */
import type { Page } from 'playwright-core';
import { SCENARIO_STAGES, type AgentSettings, type AgentTask } from '../../../shared/agents';
import * as api from '../api';
import { newPage, sleep, randBetween, looksLikeChallenge } from '../chrome';

const STAGES = SCENARIO_STAGES.deal_watch;
const OZ_PAGE = 'https://seller.ozon.ru/app/analytics/what-to-sell/ozon-bestsellers';

type P = {
  marketplace: 'wb' | 'ozon'; mode: 'list' | 'prices'; tier?: 'hot' | 'warm'; skus?: string[];
  ozonTypes?: { group: string; typeId: string }[]; wbPaths?: { group: string; path: string[] }[]; doneKeys?: string[]; pagesPerLeaf?: number;
  company_id?: string; minPrice: number; maxPrice: number; minSoldWeek: number;
  /** Свои рамки категорий (18.12); группы нет — общие minPrice/maxPrice/minSoldWeek. */
  groupLimits?: Record<string, Lim>;
  /** WB: конкретные товары — открыть их карточки. */
  watchSkus?: string[];
  budget: number; maxMs: number; pauseMs: [number, number]; series?: number; seriesPauseMs?: number;
};

type Lim = { minPrice: number; maxPrice: number; minSoldWeek: number };
const limOf = (p: P, group: string): Lim => p.groupLimits?.[group] ?? p;

class Stop extends Error { constructor(public kind: 'captcha' | 'login' | 'limited' | 'cancelled', msg: string) { super(msg); } }

function stage(i: number, message: string, extra: Partial<{ items_done: number; items_total: number }> = {}) {
  return { stage: STAGES[i].stage, stage_index: i + 1, stages_total: STAGES.length, message, ...extra };
}

/** Счётчик запросов, бюджет, время куска и паузы (серия → длинная пауза). */
class Pacer {
  used = 0;
  /** Запросы, ещё не сообщённые серверу (он ведёт бюджет часа). */
  private pending = 0;
  private inSeries = 0;
  take(): number { const n = this.pending; this.pending = 0; return n; }
  constructor(private p: P, private t0 = Date.now()) {}
  get left() { return this.p.budget - this.used; }
  get timeUp() { return Date.now() - this.t0 > this.p.maxMs; }
  get canGo() { return this.left > 0 && !this.timeUp; }
  async next(): Promise<void> {
    this.used++;
    this.pending++;
    this.inSeries++;
    if (this.p.series && this.p.seriesPauseMs && this.inSeries >= this.p.series) {
      this.inSeries = 0;
      // Длинная пауза после серии — только если после неё ещё останется время на работу.
      if (Date.now() - this.t0 + this.p.seriesPauseMs < this.p.maxMs) await sleep(this.p.seriesPauseMs);
      else this.t0 = 0;   // времени нет — кусок заканчивается
      return;
    }
    await sleep(randBetween(this.p.pauseMs));
  }
}

async function bodyText(page: Page): Promise<string> {
  return await page.evaluate('document.body ? document.body.innerText.slice(0, 4000) : ""').catch(() => '') as string;
}

async function open(page: Page, url: string): Promise<void> {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await sleep(5000);
  if (looksLikeChallenge(page.url(), await bodyText(page))) throw new Stop('captcha', 'показал проверку «не робот»');
}

// ─── Ozon: список из кабинета ───────────────────────────────────────────────

// Код для page.evaluate — строкой: tsx оборачивает вложенные функции в __name(), которой нет в странице.
const OZ_PAGE_REQ = (cid: string, typeId: string, offset: number) => `(async () => {
  const r = await fetch('https://api.seller.ozon.ru/api/site/seller-analytics/what_to_sell/data/v3', { method: 'POST', credentials: 'include',
    headers: { 'Content-Type': 'application/json', 'x-o3-app-name': 'seller-ui', 'x-o3-company-id': ${JSON.stringify(cid)}, 'x-o3-language': 'ru' },
    body: JSON.stringify({ limit: '50', offset: ${JSON.stringify(String(offset))}, filter: { stock: 'any_stock', period: 'monthly', categories: [${JSON.stringify(typeId)}] }, sort: { key: 'sum_gmv_desc' } }) });
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, retryAfter: Number(r.headers.get('retry-after')) || 0, items: (j && j.items) || [] };
})()`;

async function ozonList(task: AgentTask, page: Page, p: P, pace: Pacer): Promise<string> {
  const cid = String(p.company_id || '');
  if (!cid) throw new Error('нет id компании Ozon');
  await open(page, OZ_PAGE);
  if (!page.url().startsWith('https://seller.ozon.ru/app/')) throw new Stop('login', 'нет входа в кабинет seller.ozon.ru в профиле агента');
  const types = p.ozonTypes ?? [];
  let doneTypes = 0, kept = 0;
  for (const t of types) {
    if (!pace.canGo) break;
    const items: any[] = [];
    const lim = limOf(p, t.group);
    let offset = 0, finished = false;
    while (pace.canGo) {
      const r = await page.evaluate(OZ_PAGE_REQ(cid, t.typeId, offset)) as { status: number; retryAfter: number; items: any[] };
      await pace.next();
      if (r.status === 429) {
        await api.dealsIngest({ marketplace: 'ozon', mode: 'list', items: [], doneKeys: [], requests: pace.take(), rateLimited: true });
        throw new Stop('limited', `кабинет Ozon: «слишком часто» (429${r.retryAfter ? `, ждать ${r.retryAfter} с` : ''})`);
      }
      if (r.status === 401 || r.status === 403) throw new Stop('login', `кабинет Ozon ответил ${r.status} — нужен вход`);
      if (r.status !== 200 && r.status !== 404) { await api.log(task.id, 'warn', `Ozon ${t.typeId}: ответ ${r.status}`); break; }
      const month = r.items;
      // За 28 дней: продажи от minSoldWeek × 4 и цена в рамках. Страница без таких товаров — дальше по выручке их не будет много.
      let good = 0;
      for (const x of month) {
        const sold = Number(x.soldCount) || 0, avg = Number(x.avgPrice) || 0;
        if (sold < lim.minSoldWeek * 4) continue;
        good++;
        if (avg < lim.minPrice * 0.7 || avg > lim.maxPrice) continue;   // 0,7: товар уже со скидкой тоже нужен
        items.push({ sku: String(x.sku), name: x.name || x.skuName, brand: x.brand, seller: x.sellerName, photo: x.photo,
          category: x.category3 ? `${t.group} · ${x.category3}` : t.group, soldWeek: Math.round(sold * 7 / 28), avgPrice: Math.round(avg) });
      }
      if (month.length < 50 || good === 0 || offset + 50 >= 1000) { finished = true; break; }
      offset += 50;
    }
    if (!finished && !items.length) break;   // кусок кончился посреди подкатегории — пройдём её заново в следующем куске
    const r = await api.dealsIngest({ marketplace: 'ozon', mode: 'list', items, doneKeys: finished ? [t.typeId] : [], requests: pace.take() });
    if (!r) throw new Error('дашборд не принял список Ozon');
    kept += items.length;
    if (finished) doneTypes++;
    const st = await api.progress(task.id, stage(1, `Ozon, кабинет: подкатегорий ${doneTypes} из ${types.length}, товаров ${kept}`, { items_done: doneTypes, items_total: types.length }));
    if (st === 'cancelled') throw new Stop('cancelled', 'отменено');
    if (!finished) break;
  }
  return `Ozon: список — подкатегорий ${doneTypes} из ${types.length} (осталось на эту ночь ${types.length - doneTypes}), товаров ${kept}`;
}

// ─── WB: список из каталога витрины ─────────────────────────────────────────

type Leaf = { key: string; group: string; name: string; url: string };

/** Листья меню витрины WB под выбранными путями («Для ремонта > Электрика» → все её подразделы). */
async function wbLeaves(page: Page, paths: { group: string; path: string[] }[]): Promise<{ leaves: Leaf[]; missing: string[] }> {
  const menu = await page.evaluate(`(async () => { const r = await fetch('https://static-basket-01.wbbasket.ru/vol0/data/main-menu-ru-ru-v3.json'); return r.ok ? r.json() : null; })()`) as any[] | null;
  if (!Array.isArray(menu)) throw new Error('меню WB не прочитано');
  const out: Leaf[] = [], missing: string[] = [];
  const seen = new Set<string>();
  const walk = (n: any, group: string) => {
    if (n?.childs?.length) n.childs.forEach((c: any) => walk(c, group));
    else if (n?.url && !seen.has(String(n.url))) { seen.add(String(n.url)); out.push({ key: String(n.url), group, name: String(n.name), url: String(n.url) }); }
  };
  for (const m of paths) {
    let level: any[] = menu, node: any = null;
    for (const name of m.path) { node = level.find((c: any) => c?.name === name); if (!node) break; level = node.childs ?? []; }
    if (node) walk(node, m.group); else missing.push(m.path.join(' > '));
  }
  return { leaves: out, missing };
}

/** Открыть раздел каталога и взять его запрос списка товаров (адрес и заголовки — только в памяти). */
type WbProd = { id: string; name?: string; brand?: string; supplier?: string; price: number | null; qty: number | null };

/**
 * Листать раздел каталога WB так, как это делает человек: открыть страницу (по популярности, с фильтром цены
 * в адресе), прокручивать вниз и читать ответы, которые получает САМА страница. Свои запросы к витрине WB
 * не шлём: с 17.12 она отвечает только на запросы страницы (подпись защиты), а подделывать её мы не будем.
 * Каждая страница ответа (до 100 товаров) — один запрос в бюджете. Возвращает, дошли ли до конца раздела.
 */
async function wbBrowse(page: Page, leafUrl: string, p: Lim, pace: Pacer, maxPages: number,
  onPage: (prods: WbProd[], n: number) => Promise<void>): Promise<{ pages: number; ended: boolean }> {
  const got: { status: number; prods: WbProd[] }[] = [];
  const on = (r: any) => {
    const u = r.url();
    if (!/__internal\/(u-search|catalog)\//.test(u) || !/resultset=catalog/.test(u)) return;
    void (async () => {
      let j: any = null;
      try { j = await r.json(); } catch (e) { j = null; /* пустое тело — отказ витрины, его видно по статусу */ }
      const ps: any[] = (j && (j.products || (j.data && j.data.products))) || [];
      got.push({ status: r.status(), prods: ps.map(x => {
        const sz = (x.sizes || []).find((z: any) => z.price) || {};
        return { id: String(x.id), name: x.name, brand: x.brand, supplier: x.supplier, price: sz.price ? Math.round(sz.price.product / 100) : null, qty: x.totalQuantity ?? null };
      }) });
    })();
  };
  page.on('response', on);
  let pages = 0, ended = false;
  try {
    const q = `sort=popular&priceU=${Math.round(p.minPrice * 0.7) * 100};${p.maxPrice * 100}`;
    await open(page, `https://www.wildberries.ru${leafUrl}${leafUrl.includes('?') ? '&' : '?'}${q}`);
    let seen = 0;
    while (pages < maxPages && pace.canGo) {
      // Ждём ответ страницы на текущую порцию; первую — до 10 с, следующие — плавно прокручивая вниз, как человек
      // (рывок сразу в конец страница не замечает): шаг 1200 px раз в 0,7 с, не дольше 25 с.
      if (seen === 0) { for (let i = 0; i < 20 && got.length <= seen; i++) await sleep(500); }
      else for (let i = 0; i < 36 && got.length <= seen; i++) { await page.evaluate('window.scrollBy(0, 1200)').catch(() => {}); await sleep(700); }
      if (got.length <= seen) {
        if (looksLikeChallenge(page.url(), await bodyText(page))) throw new Stop('captcha', 'показал проверку «не робот»');
        ended = pages > 0; break;   // страница больше не подгружает — раздел кончился (или пуст)
      }
      const r = got[seen++];
      await pace.next();
      if (r.status === 429 || r.status === 403) throw new Stop('limited', `витрина WB: «слишком часто» (${r.status})`);
      pages++;
      if (r.prods.length) await onPage(r.prods, pages);
      if (r.prods.length < 100) { ended = true; break; }
    }
  } finally { page.off('response', on); }
  return { pages, ended };
}

async function wbList(task: AgentTask, page: Page, p: P, pace: Pacer): Promise<string> {
  await open(page, 'https://www.wildberries.ru/');
  const { leaves, missing } = await wbLeaves(page, p.wbPaths ?? []);
  for (const x of missing) await api.log(task.id, 'warn', `в меню WB нет раздела «${x}» — выберите его заново в «Скидках»`);
  if (!leaves.length) throw new Error('в меню WB не найдены разделы выбранных категорий');
  const done = new Set(p.doneKeys ?? []);
  const left = leaves.filter(l => !done.has(l.key));
  let doneLeaves = leaves.length - left.length, kept = 0;
  for (const leaf of left) {
    if (!pace.canGo) break;
    const items: any[] = [];
    const lim = limOf(p, leaf.group);
    let res: { pages: number; ended: boolean };
    try {
      res = await wbBrowse(page, leaf.url, lim, pace, p.pagesPerLeaf ?? 20, async (prods, n) => {
        prods.forEach((x, i) => {
          if (!x.id || !x.price || x.price < lim.minPrice * 0.7 || x.price > lim.maxPrice) return;
          items.push({ sku: x.id, name: x.name, brand: x.brand, seller: x.supplier, category: `${leaf.group} · ${leaf.name}`, rank: (n - 1) * 100 + i + 1, qty: x.qty, price: x.price });
        });
      });
    } catch (e) {
      if (e instanceof Stop && e.kind === 'limited') await api.dealsIngest({ marketplace: 'wb', mode: 'list', items, doneKeys: [], requests: pace.take(), rateLimited: true });
      throw e;
    }
    if (!res.pages) await api.log(task.id, 'warn', `WB «${leaf.name}»: страница каталога не показала товаров — раздел пропущен`);
    // Раздел пройден, если страница кончилась или прошли все положенные страницы (дальше товары почти без продаж).
    const finished = res.ended || res.pages >= (p.pagesPerLeaf ?? 20) || !res.pages;
    const r = await api.dealsIngest({ marketplace: 'wb', mode: 'list', items, doneKeys: finished ? [leaf.key] : [], totalKeys: leaves.length, requests: pace.take() });
    if (!r) throw new Error('дашборд не принял список WB');
    kept += items.length;
    if (finished) doneLeaves++;
    const st = await api.progress(task.id, stage(1, `WB, каталог: разделов ${doneLeaves} из ${leaves.length}, товаров ${kept}`, { items_done: doneLeaves, items_total: leaves.length }));
    if (st === 'cancelled') throw new Stop('cancelled', 'отменено');
  }
  return `WB: список — разделов ${doneLeaves} из ${leaves.length}, товаров ${kept}`;
}

// ─── Цены: WB по страницам каталога, Ozon по одной ──────────────────────────

/** Цены WB: те же страницы каталога (первые pagesPerLeaf), разделы по кругу — сервер помнит, какие пройдены. */
/**
 * Конкретный товар WB: открыть его страницу и взять ответ карточки, который получает САМА страница
 * (свои запросы к витрине WB не шлём — см. wbBrowse). Ответа нет — цена с экрана.
 */
async function wbCard(page: Page, sku: string, pace: Pacer): Promise<{ sku: string; price: number | null; qty: number | null; inStock: boolean; name?: string; brand?: string; seller?: string } | null> {
  let card: any = null, status = 0;
  const on = (r: any) => {
    const u = r.url();
    if (!/card/.test(u) || !/detail/.test(u) || !u.includes(sku)) return;
    void (async () => {
      let j: any = null;
      try { j = await r.json(); } catch (e) { j = null; /* пустое тело — отказ витрины, его видно по статусу */ }
      const ps: any[] = (j && (j.products || (j.data && j.data.products))) || [];
      const x = ps.find(q => String(q.id) === sku);
      status = r.status();
      if (x) card = x;
    })();
  };
  page.on('response', on);
  try {
    await open(page, `https://www.wildberries.ru/catalog/${sku}/detail.aspx`);
    await pace.next();
    for (let i = 0; i < 20 && !card; i++) await sleep(500);
    if (status === 429 || status === 403) throw new Stop('limited', `витрина WB: «слишком часто» (${status})`);
    if (card) {
      const sz = (card.sizes || []).find((z: any) => z.price) || {};
      const price = sz.price ? Math.round(sz.price.product / 100) : null;
      const qty = card.totalQuantity ?? null;
      return { sku, price, qty, inStock: !!price && (qty ?? 1) > 0, name: card.name, brand: card.brand, seller: card.supplier };
    }
    // Запасной путь — цена на экране (как видит покупатель).
    const txt = await page.evaluate(`(() => { const e = document.querySelector('ins.price-block__final-price, .price-block__final-price, [class*="priceBlockFinalPrice"], [class*="final-price"]'); return e ? e.textContent : ''; })()`).catch(() => '') as string;
    const n = Number(String(txt).replace(/[^\d]/g, ''));
    if (n > 0) return { sku, price: n, qty: null, inStock: true };
    if (/нет в наличии|товар закончился|распродан/i.test(await bodyText(page))) return { sku, price: null, qty: 0, inStock: false };
    return null;
  } finally { page.off('response', on); }
}

async function wbPrices(task: AgentTask, page: Page, p: P, pace: Pacer): Promise<string> {
  await open(page, 'https://www.wildberries.ru/');
  // Сначала конкретные товары (их мало, по странице на товар).
  let watched = 0;
  const wp: any[] = [];
  try {
    for (const sku of p.watchSkus ?? []) {
      if (!pace.canGo) break;
      const r = await wbCard(page, sku, pace);
      if (r) { wp.push(r); watched++; } else await api.log(task.id, 'warn', `WB ${sku}: цена на странице товара не найдена`);
    }
  } catch (e) {
    if (e instanceof Stop && e.kind === 'limited') await api.dealsIngest({ marketplace: 'wb', mode: 'prices', prices: wp, requests: pace.take(), rateLimited: true });
    throw e;
  }
  let deals = 0;
  if (wp.length || (p.watchSkus ?? []).length) {
    const r = await api.dealsIngest({ marketplace: 'wb', mode: 'prices', prices: wp, requests: pace.take() });
    if (!r) throw new Error('дашборд не принял цены WB');
    deals += r.deals;
  }
  if (!(p.wbPaths ?? []).length) return `WB: конкретных товаров проверено ${watched}, скидок ${deals}`;
  if (wp.length) await open(page, 'https://www.wildberries.ru/');
  const { leaves } = await wbLeaves(page, p.wbPaths ?? []);
  if (!leaves.length) throw new Error('в меню WB не найдены разделы выбранных категорий');
  const done = new Set(p.doneKeys ?? []);
  const left = leaves.filter(l => !done.has(l.key));
  let checked = 0, passed = 0;
  for (const leaf of (left.length ? left : leaves)) {
    if (!pace.canGo) break;
    const prices: any[] = [];
    let res: { pages: number; ended: boolean };
    try {
      res = await wbBrowse(page, leaf.url, p, pace, p.pagesPerLeaf ?? 5, async (prods) => {
        for (const x of prods) prices.push({ sku: x.id, price: x.price, qty: x.qty, inStock: (x.qty ?? 1) > 0 && !!x.price, name: x.name, brand: x.brand, seller: x.supplier });
      });
    } catch (e) {
      if (e instanceof Stop && e.kind === 'limited') await api.dealsIngest({ marketplace: 'wb', mode: 'prices', prices, requests: pace.take(), rateLimited: true });
      throw e;
    }
    const finished = res.ended || res.pages >= (p.pagesPerLeaf ?? 5) || !res.pages;
    const r = await api.dealsIngest({ marketplace: 'wb', mode: 'prices', prices, doneKeys: finished ? [leaf.key] : [], totalKeys: leaves.length, requests: pace.take() });
    if (!r) throw new Error('дашборд не принял цены WB');
    checked += r.saved; deals += r.deals; if (finished) passed++;
    const st = await api.progress(task.id, stage(1, `WB: разделов ${passed}, цен товаров из списка ${checked}`, { items_done: passed, items_total: left.length || leaves.length }));
    if (st === 'cancelled') throw new Stop('cancelled', 'отменено');
  }
  return `WB: ${watched ? `конкретных товаров ${watched}, ` : ''}разделов ${passed}, проверено цен ${checked} (${p.tier === 'hot' ? 'горячий список' : 'остальные'}), скидок ${deals}`;
}

async function ozonPrices(task: AgentTask, page: Page, p: P, pace: Pacer): Promise<string> {
  const skus = p.skus ?? [];
  if (!skus.length) return 'Ozon: нечего проверять';
  await open(page, 'https://www.ozon.ru/');
  const rub = (s: unknown) => { const n = Number(String(s ?? '').replace(/[^\d,.]/g, '').replace(',', '.')); return Number.isFinite(n) && n > 0 ? Math.round(n) : null; };
  const pick = (ws: Record<string, string>, re: RegExp): any => { const k = Object.keys(ws).find(x => re.test(x)); if (!k) return null; try { return JSON.parse(ws[k]); } catch { return null; } };
  let checked = 0, deals = 0;
  let out: any[] = [];
  const flush = async () => {
    if (!out.length) return;
    const r = await api.dealsIngest({ marketplace: 'ozon', mode: 'prices', prices: out, requests: pace.take() }); out = [];
    if (!r) throw new Error('дашборд не принял цены Ozon');
    deals += r.deals;
  };
  for (const sku of skus) {
    if (!pace.canGo) break;
    const r = await page.context().request.get(`https://www.ozon.ru/api/entrypoint-api.bx/page/json/v2?url=${encodeURIComponent(`/product/${sku}/`)}`, { timeout: 30_000 }).catch(() => null);
    await pace.next();
    if (!r) continue;
    if (r.status() === 404) { out.push({ sku, price: null, inStock: false }); checked++; continue; }
    if (r.status() === 429 || r.status() === 403) {
      const t = await r.text().catch(() => '');
      await flush();
      if (looksLikeChallenge('', t)) throw new Stop('captcha', 'показал проверку «не робот»');
      await api.dealsIngest({ marketplace: 'ozon', mode: 'prices', prices: [], requests: 0, rateLimited: true });
      throw new Stop('limited', `витрина Ozon: «слишком часто» (${r.status()})`);
    }
    if (!r.ok()) continue;
    const j: any = await r.json().catch(() => null);
    const ws: Record<string, string> = j?.widgetStates ?? {};
    const price = pick(ws, /^webPrice-/), head = pick(ws, /^webProductHeading-/), sticky = pick(ws, /^webStickyProducts-/);
    if (!head && !price && !sticky) { out.push({ sku, price: null, inStock: false }); checked++; continue; }
    // Цена для покупателя — как на витрине (с Ozon Картой, если она показана); тип цены один и тот же во всей истории.
    const v = rub(price?.cardPrice) ?? rub(price?.price);
    out.push({ sku, price: v, inStock: price?.isAvailable !== false && !!v, name: head?.title ?? sticky?.name, seller: sticky?.seller?.name, photo: sticky?.coverImageUrl });
    checked++;
    if (out.length >= 50) await flush();
    const st = await api.progress(task.id, stage(1, `Ozon: цены ${checked} из ${skus.length}`, { items_done: checked, items_total: skus.length }));
    if (st === 'cancelled') throw new Stop('cancelled', 'отменено');
  }
  await flush();
  return `Ozon: проверено цен ${checked} из ${skus.length}, скидок ${deals}`;
}

// ─── Вход ───────────────────────────────────────────────────────────────────

export async function runDealWatch(task: AgentTask, _settings: AgentSettings): Promise<void> {
  const p = task.params as unknown as P;
  const mp = p.marketplace === 'ozon' ? 'ozon' : 'wb';
  const pace = new Pacer(p);
  const page = await newPage();
  try {
    await api.progress(task.id, stage(0, `${mp === 'wb' ? 'WB' : 'Ozon'}: ${p.mode === 'list' ? 'список товаров с продажами' : 'проверка цен'}`), true);
    const summary = p.mode === 'list'
      ? (mp === 'ozon' ? await ozonList(task, page, p, pace) : await wbList(task, page, p, pace))
      : (mp === 'ozon' ? await ozonPrices(task, page, p, pace) : await wbPrices(task, page, p, pace));
    await api.complete(task.id, summary);
  } catch (e) {
    if (e instanceof Stop) {
      if (e.kind === 'captcha') await api.fail(task.id, { error: `${mp === 'wb' ? 'WB' : 'Ozon'} ${e.message} — стоп`, retryable: false, pause: { marketplace: mp, reason: 'captcha' } });
      else if (e.kind === 'login') await api.fail(task.id, { error: `${e.message}. Войдите один раз в окне Chrome агента.`, retryable: false, pause: { marketplace: mp, reason: 'login_required' } });
      // «Слишком часто»: паузу «Скидкам» уже поставил сервер; задание завершаем без общей паузы площадки.
      else if (e.kind === 'limited') await api.complete(task.id, `${e.message} — «Скидки» на паузе, другие агенты работают`);
      else await api.complete(task.id, 'отменено');
      return;
    }
    // Фоновое задание не повторяем: сервер сам выдаст следующий кусок в простой.
    await api.fail(task.id, { error: String((e as Error)?.message ?? e).slice(0, 300), retryable: false });
  } finally {
    await page.close().catch(() => {});
  }
}
