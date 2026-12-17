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
  ozonTypes?: { group: string; typeId: string }[]; wbPaths?: { group: string; path: string[] }[]; doneKeys?: string[];
  company_id?: string; minPrice: number; maxPrice: number; minSoldWeek: number;
  budget: number; maxMs: number; pauseMs: [number, number]; series?: number; seriesPauseMs?: number;
};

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
        if (sold < p.minSoldWeek * 4) continue;
        good++;
        if (avg < p.minPrice * 0.7 || avg > p.maxPrice) continue;   // 0,7: товар уже со скидкой тоже нужен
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
async function captureCatalogReq(page: Page, url: string): Promise<{ url: string; headers: Record<string, string> } | null> {
  let req: { url: string; headers: Record<string, string> } | null = null;
  const on = (rq: any) => {
    const u = rq.url();
    if (req || !/__internal\/(u-search|catalog)\//.test(u) || !/resultset=catalog|\/catalog\?/.test(u) || /filters/.test(u)) return;
    void rq.allHeaders().then((h: Record<string, string>) => {
      if (req) return;
      const keep: Record<string, string> = {};
      for (const [k, v] of Object.entries(h)) if (!/^(:|host|cookie|content-length|accept-encoding|connection|sec-|user-agent|referer)/i.test(k)) keep[k] = v;
      req = { url: u, headers: keep };
    }).catch(() => {});
  };
  page.on('request', on);
  try {
    await open(page, `https://www.wildberries.ru${url}`);
    for (let i = 0; i < 12 && !req; i++) await sleep(1000);
  } finally { page.off('request', on); }
  return req;
}

const WB_CATALOG_PAGE = (url: string, headers: Record<string, string>) => `(async () => {
  const r = await fetch(${JSON.stringify(url)}, { credentials: 'include', headers: ${JSON.stringify(headers)} });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {}
  const ps = (j && (j.products || (j.data && j.data.products))) || [];
  return { status: r.status, items: ps.map(p => { const sz = (p.sizes || []).find(s => s.price) || {}; return { id: p.id, name: p.name, brand: p.brand, supplier: p.supplier,
    price: sz.price ? Math.round(sz.price.product / 100) : null, qty: p.totalQuantity, feedbacks: p.feedbacks }; }) };
})()`;

const withParam = (url: string, k: string, v: string) => { const u = new URL(url); u.searchParams.set(k, v); return u.toString(); };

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
    const cap = await captureCatalogReq(page, leaf.url);
    await pace.next();
    if (!cap) { await api.log(task.id, 'warn', `WB «${leaf.name}»: страница не сделала запрос списка — раздел пропущен`); continue; }
    const items: any[] = [];
    let finished = false;
    for (let n = 1; n <= 60 && pace.canGo; n++) {
      // Сортировка «по популярности» и фильтр цены в копейках (как в адресе страницы при выборе цены).
      let u = withParam(withParam(cap.url, 'page', String(n)), 'sort', 'popular');
      u = withParam(u, 'priceU', `${Math.round(p.minPrice * 0.7) * 100};${p.maxPrice * 100}`);
      const r = await page.evaluate(WB_CATALOG_PAGE(u, cap.headers)) as { status: number; items: any[] };
      await pace.next();
      if (r.status === 429 || r.status === 403) {
        await api.dealsIngest({ marketplace: 'wb', mode: 'list', items, doneKeys: [], requests: pace.take(), rateLimited: true });
        throw new Stop('limited', `витрина WB: «слишком часто» (${r.status})`);
      }
      if (!r.items.length) { finished = true; break; }
      r.items.forEach((x, i) => {
        if (!x.id || !x.price || x.price < p.minPrice * 0.7 || x.price > p.maxPrice) return;
        items.push({ sku: String(x.id), name: x.name, brand: x.brand, seller: x.supplier, category: `${leaf.group} · ${leaf.name}`,
          rank: (n - 1) * 100 + i + 1, qty: x.qty ?? null, price: x.price });
      });
    }
    if (pace.canGo) finished = true;   // дошли до 60 страниц — дальше товары почти без продаж
    const r = await api.dealsIngest({ marketplace: 'wb', mode: 'list', items, doneKeys: finished ? [leaf.key] : [], totalKeys: leaves.length, requests: pace.take() });
    if (!r) throw new Error('дашборд не принял список WB');
    kept += items.length;
    if (finished) doneLeaves++;
    const st = await api.progress(task.id, stage(1, `WB, каталог: разделов ${doneLeaves} из ${leaves.length}, товаров ${kept}`, { items_done: doneLeaves, items_total: leaves.length }));
    if (st === 'cancelled') throw new Stop('cancelled', 'отменено');
  }
  return `WB: список — разделов ${doneLeaves} из ${leaves.length}, товаров ${kept}`;
}

// ─── Цены: WB пачками, Ozon по одной ────────────────────────────────────────

const WB_CARDS_REQ = (url: string, headers: Record<string, string>, ids: string[]) => `(async () => {
  const u = ${JSON.stringify(url)}.replace(/([?&])nm=[^&]*/, '$1nm=' + ${JSON.stringify(ids.join(';'))});
  const r = await fetch(u, { credentials: 'include', headers: ${JSON.stringify(headers)} });
  let j = null; try { j = await r.json(); } catch (e) {}
  const ps = (j && (j.products || (j.data && j.data.products))) || [];
  return { status: r.status, cards: ps.map(p => { const sz = (p.sizes || []).find(s => s.price) || {}; return { id: String(p.id), name: p.name, brand: p.brand, supplier: p.supplier,
    price: sz.price ? Math.round(sz.price.product / 100) : null, qty: p.totalQuantity }; }) };
})()`;

async function wbPrices(task: AgentTask, page: Page, p: P, pace: Pacer): Promise<string> {
  const skus = p.skus ?? [];
  if (!skus.length) return 'WB: нечего проверять';
  // Адрес и заголовки запроса карточек — из собственного запроса страницы товара.
  let req: { url: string; headers: Record<string, string> } | null = null;
  const on = (rq: any) => {
    if (req || !/__internal\/card\/cards\/v4\/detail/.test(rq.url())) return;
    void rq.allHeaders().then((h: Record<string, string>) => {
      if (req) return;
      const keep: Record<string, string> = {};
      for (const [k, v] of Object.entries(h)) if (!/^(:|host|cookie|content-length|accept-encoding|connection|sec-|user-agent|referer)/i.test(k)) keep[k] = v;
      req = { url: rq.url(), headers: keep };
    }).catch(() => {});
  };
  page.on('request', on);
  try { await open(page, `https://www.wildberries.ru/catalog/${skus[0]}/detail.aspx`); for (let i = 0; i < 15 && !req; i++) await sleep(1000); }
  finally { page.off('request', on); }
  await pace.next();
  if (!req) throw new Error('витрина WB не сделала запрос карточки');
  const r0 = req as { url: string; headers: Record<string, string> };
  let batch = 100, i = 0, checked = 0, deals = 0;
  let out: any[] = [];
  const flush = async () => {
    if (!out.length) return;
    const r = await api.dealsIngest({ marketplace: 'wb', mode: 'prices', prices: out, requests: pace.take() }); out = [];
    if (!r) throw new Error('дашборд не принял цены WB');
    deals += r.deals;
  };
  while (i < skus.length && pace.canGo) {
    const ids = skus.slice(i, i + batch);
    const r = await page.evaluate(WB_CARDS_REQ(r0.url, r0.headers, ids)) as { status: number; cards: any[] };
    await pace.next();
    if (r.status === 429 || r.status === 403) { await flush(); await api.dealsIngest({ marketplace: 'wb', mode: 'prices', prices: [], requests: 0, rateLimited: true }); throw new Stop('limited', `витрина WB: «слишком часто» (${r.status})`); }
    // Пачку в 100 витрина не приняла — дальше по 40 (как у агента «Конкуренты»).
    if (r.status !== 200 || (!r.cards.length && batch > 40)) { if (batch > 40) { batch = 40; continue; } i += ids.length; continue; }
    const got = new Map(r.cards.map(c => [c.id, c]));
    for (const id of ids) {
      const c = got.get(id);
      // Номер не вернулся — товар скрыт или кончился: это «нет в наличии», цену не трогаем.
      out.push(c ? { sku: id, price: c.price, qty: c.qty ?? null, inStock: (c.qty ?? 1) > 0 && !!c.price, name: c.name, brand: c.brand, seller: c.supplier } : { sku: id, price: null, inStock: false });
    }
    i += ids.length; checked += ids.length;
    if (out.length >= 300) await flush();
    const st = await api.progress(task.id, stage(1, `WB: цены ${checked} из ${skus.length}`, { items_done: checked, items_total: skus.length }));
    if (st === 'cancelled') throw new Stop('cancelled', 'отменено');
  }
  await flush();
  return `WB: проверено цен ${checked} из ${skus.length} (${p.tier === 'hot' ? 'горячий список' : 'остальные'}), скидок ${deals}`;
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
