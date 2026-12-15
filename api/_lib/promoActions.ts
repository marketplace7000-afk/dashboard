/**
 * ДЕЙСТВИЯ С АКЦИЯМИ ИЗ «ЦЕН» (15.12.2026, просьба владельца).
 *
 * Менеджер в раскрытой строке товара выбирает акцию и цену → «ОК» → экран переспрашивает
 * «Точно?» → только тогда сюда. Один товар за нажатие, без автоповторов: это изменения в
 * кабинете, повторять их молча нельзя (правило проекта: gate() + note() вокруг fetch).
 *
 * Что умеем:
 *   Ozon  add / price — v1/actions/products/activate {action_id, products:[{product_id, action_price}]}
 *                       (тот же метод и добавляет, и меняет цену товара в акции);
 *         remove      — v1/actions/products/deactivate {action_id, product_ids}.
 *   WB    add         — calendar/promotions/upload: товар встаёт в обычную акцию по плановой цене WB
 *                       (свою цену WB тут не принимает; убрать из акции через API нельзя);
 *         price       — discounts-prices-api v2/upload/task: новая цена со скидкой при той же базовой
 *                       цене (скидка — целые проценты, округляем ВВЕРХ, чтобы не выйти выше нужной цены).
 *                       WB проверяет цену не сразу — через 5 с читаем статус задачи один раз.
 *
 * Защита от опечаток: Ozon — цена не выше порога акции и не ниже 40 % текущей; WB — новая цена
 * не ниже 40 % текущей и не выше базовой. Каждое действие пишется в журнал (кто, что, итог).
 */
import { gate, note } from './gateway';
import { cacheGet, cacheSet } from './cache';
import { wbUpstream } from '../_proxy';
import type { PromoCatalog } from '../../shared/promos';

export type PromoAct = {
  mp: 'ozon' | 'wb';
  action: 'add' | 'price' | 'remove';
  /** Ozon — product_id, WB — nmId. */
  id: string;
  /** Пусто для WB-цены (это не действие с акцией, а смена цены товара). */
  promoId?: string;
  price?: number;
};
export type PromoActResult = { ok: boolean; text: string };
export type PromoActLog = PromoAct & { at: number; who: string; ok: boolean; text: string; article?: string; oldPrice?: number };

/** Одно действие за раз и не чаще раза в 5 с на кабинет (диспетчер API 15.12); на process — общий для копий модуля. */
const L: { busy: boolean; lastAt: number } = ((process as any).__AV_PROMO_ACT__ ??= { busy: false, lastAt: 0 });
let oldPrice: number | undefined;

const CATALOG_KEY = 'promo-catalog:v1';
const LOG_KEY = 'promo-actions:v1';
const LOG_KEEP = 300;
const MIN_SHARE = 0.4;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const rub = (v: number) => `${Math.round(v).toLocaleString('ru-RU')} ₽`;

/** Площадка просит подождать — показываем человеку, сами не повторяем (диспетчер API 15.12). */
class Busy extends Error { constructor(public sec: number) { super(`кабинет занят, повторите через ${sec} с`); } }
/** Ответа не дождались — действие могло пройти. Повторять вслепую нельзя. */
class Unknown extends Error { constructor() { super('площадка не ответила за 30 с — результат неизвестен; проверьте в кабинете или нажмите «Обновить акции» через пару минут'); } }

async function send(url: string, init: RequestInit): Promise<{ status: number; json: any; text: string }> {
  await gate(url, 0, 60_000);
  let r: Response;
  try {
    r = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    if (init.method === 'POST') throw new Unknown();
    throw e;
  }
  const retry = Number(r.headers.get('retry-after') ?? r.headers.get('x-ratelimit-retry')) || undefined;
  note(url, r.status, retry);
  if (r.status === 429) throw new Busy(Math.max(5, retry ?? 10));
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, json, text };
}

const ozHeaders = () => ({ 'Client-Id': process.env.OZON_CLIENT_ID ?? '', 'Api-Key': process.env.OZON_API_KEY ?? '', 'Content-Type': 'application/json' });
const wbHeaders = () => ({ ...wbUpstream('discounts').headers, 'Content-Type': 'application/json' });

/** Отметить итог в кэше акций, чтобы экран сразу показал новое состояние (до следующего сбора). */
async function patchCatalog(a: PromoAct, inAction: boolean, actionPrice?: number): Promise<void> {
  const c = await cacheGet<PromoCatalog>(CATALOG_KEY);
  if (!c?.data || !a.promoId) return;
  const it = c.data[a.mp].items[a.id]?.find(x => x.promoId === a.promoId);
  if (!it) return;
  it.inAction = inAction;
  if (actionPrice) it.actionPrice = actionPrice;
  await cacheSet(CATALOG_KEY, c.data, c.ttlMs - (Date.now() - c.fetchedAt));
}

async function ozonAct(a: PromoAct): Promise<PromoActResult> {
  const c = (await cacheGet<PromoCatalog>(CATALOG_KEY))?.data;
  const promo = c?.ozon.promos.find(p => p.id === a.promoId);
  const item = c?.ozon.items[a.id]?.find(x => x.promoId === a.promoId);
  if (!promo || !item) return { ok: false, text: 'Ozon не предлагает этот товар в эту акцию (по последнему сбору). Нажмите «Обновить акции».' };

  if (a.action === 'remove') {
    const r = await send('https://api-seller.ozon.ru/v1/actions/products/deactivate', {
      method: 'POST', headers: ozHeaders(), body: JSON.stringify({ action_id: Number(a.promoId), product_ids: [Number(a.id)] }),
    });
    if (r.status !== 200) return { ok: false, text: `Ozon ответил ${r.status}: ${r.text.slice(0, 200)}` };
    const rej = r.json?.result?.rejected?.[0];
    if (rej) return { ok: false, text: `Ozon не убрал товар: ${rej.reason ?? 'причина не названа'}` };
    await patchCatalog(a, false);
    return { ok: true, text: `Товар убран из акции «${promo.title}»` };
  }

  const price = Math.round(Number(a.price));
  if (!(price > 0)) return { ok: false, text: 'Не указана цена' };
  if (item.entryPrice != null && price > item.entryPrice) return { ok: false, text: `Цена ${rub(price)} выше порога акции ${rub(item.entryPrice)} — Ozon её не примет` };
  const cur = item.actionPrice ?? item.entryPrice ?? 0;
  oldPrice = item.actionPrice;
  if (cur > 0 && price < cur * MIN_SHARE) return { ok: false, text: `Цена ${rub(price)} меньше 40 % от ${rub(cur)} — похоже на опечатку, не отправляю` };

  const r = await send('https://api-seller.ozon.ru/v1/actions/products/activate', {
    method: 'POST', headers: ozHeaders(), body: JSON.stringify({ action_id: Number(a.promoId), products: [{ product_id: Number(a.id), action_price: price }] }),
  });
  if (r.status !== 200) return { ok: false, text: `Ozon ответил ${r.status}: ${r.text.slice(0, 200)}` };
  const rej = r.json?.result?.rejected?.[0];
  if (rej) return { ok: false, text: `Ozon не принял: ${rej.reason ?? 'причина не названа'}` };
  await patchCatalog(a, true, price);
  return { ok: true, text: a.action === 'add' ? `Товар добавлен в «${promo.title}» по цене ${rub(price)}` : `Цена в «${promo.title}» изменена на ${rub(price)}` };
}

/** Текущая базовая цена и скидка товара WB — живьём, не из кэша: по ним считаем новую скидку. */
async function wbGood(nm: string): Promise<{ base: number; discount: number; editableSizePrice: boolean } | null> {
  const r = await send(`https://discounts-prices-api.wildberries.ru/api/v2/list/goods/filter?limit=1&filterNmID=${encodeURIComponent(nm)}`, { headers: wbHeaders() });
  if (r.status !== 200) throw new Error(`WB цены ${r.status}`);
  const g = r.json?.data?.listGoods?.[0];
  if (!g) return null;
  return { base: Number(g.sizes?.[0]?.price) || 0, discount: Number(g.discount) || 0, editableSizePrice: !!g.editableSizePrice };
}

/** Скидка WB для нужной цены: целые проценты, вверх — чтобы цена вышла не выше нужной. */
export function wbDiscountFor(base: number, target: number): { discount: number; result: number } | null {
  if (!(base > 0) || !(target > 0) || target > base) return null;
  const discount = Math.ceil((1 - target / base) * 100 - 1e-9);
  if (discount < 0 || discount > 99) return null;
  return { discount, result: Math.round(base * (1 - discount / 100) * 100) / 100 };
}

async function wbAct(a: PromoAct): Promise<PromoActResult> {
  if (a.action === 'remove') return { ok: false, text: 'WB не даёт убрать товар из акции через API — только поднять цену выше порога' };

  if (a.action === 'add') {
    const c = (await cacheGet<PromoCatalog>(CATALOG_KEY))?.data;
    const promo = c?.wb.promos.find(p => p.id === a.promoId);
    const item = c?.wb.items[a.id]?.find(x => x.promoId === a.promoId);
    if (!promo || !item) return { ok: false, text: 'WB не предлагает этот товар в эту акцию (по последнему сбору). Нажмите «Обновить акции».' };
    const r = await send('https://dp-calendar-api.wildberries.ru/api/v1/calendar/promotions/upload', {
      method: 'POST', headers: wbHeaders(), body: JSON.stringify({ data: { promotionID: Number(a.promoId), uploadNow: true, nomenclatures: [Number(a.id)] } }),
    });
    if (r.status !== 200 && r.status !== 208) return { ok: false, text: `WB ответил ${r.status}: ${String(r.json?.errorText ?? r.text).slice(0, 200)}` };
    await patchCatalog(a, true);
    return { ok: true, text: r.json?.data?.alreadyExists ? `Товар уже был в «${promo.title}»` : `Товар добавлен в «${promo.title}»${item.entryPrice ? ` — WB поставит цену ${rub(item.entryPrice)}` : ''}` };
  }

  // price — новая цена со скидкой продавца.
  const target = Math.round(Number(a.price));
  const g = await wbGood(a.id);
  if (!g) return { ok: false, text: 'WB не нашёл товар в ценах' };
  if (g.editableSizePrice) return { ok: false, text: 'У товара разные цены по размерам — меняйте в кабинете WB' };
  const cur = g.base * (1 - g.discount / 100);
  oldPrice = Math.round(cur);
  if (target < cur * MIN_SHARE) return { ok: false, text: `Цена ${rub(target)} меньше 40 % от текущей ${rub(cur)} — похоже на опечатку, не отправляю` };
  const d = wbDiscountFor(g.base, target);
  if (!d) return { ok: false, text: `Цена ${rub(target)} выше базовой ${rub(g.base)} — поднимите базовую цену в кабинете WB` };
  const r = await send('https://discounts-prices-api.wildberries.ru/api/v2/upload/task', {
    method: 'POST', headers: wbHeaders(), body: JSON.stringify({ data: [{ nmID: Number(a.id), price: Math.round(g.base), discount: d.discount }] }),
  });
  if (r.status === 208) return { ok: true, text: `Такая цена уже загружена: ${rub(d.result)}` };
  if (r.status !== 200 || r.json?.error) return { ok: false, text: `WB ответил ${r.status}: ${String(r.json?.errorText ?? r.text).slice(0, 200)}` };
  const uploadId = r.json?.data?.id;
  // WB проверяет загрузку не сразу: один раз смотрим итог.
  let tail = ' WB принял задачу; итог появится в кабинете через минуту.';
  if (uploadId) {
    await sleep(5_000);
    try {
      // Один раз: история, при пустом — очередь. Статус 3 — применено, 1 — при старте акции, 5/6 — ошибка.
      let h = await send(`https://discounts-prices-api.wildberries.ru/api/v2/history/tasks?uploadID=${uploadId}`, { headers: wbHeaders() });
      let st = h.json?.data;
      if (!st?.status) { h = await send(`https://discounts-prices-api.wildberries.ru/api/v2/buffer/tasks?uploadID=${uploadId}`, { headers: wbHeaders() }); st = h.json?.data; }
      const status = Number(st?.status);
      if (status === 5 || status === 6) return { ok: false, text: `WB отклонил цену${st?.errorText ? `: ${st.errorText}` : ' — подробности в кабинете («Цены и скидки» → история загрузок)'}` };
      if (status === 3) tail = ' WB применил.';
      else if (status === 1) tail = ' WB применит при старте акции.';
    } catch (e) {
      console.warn('[promo-act] статус загрузки WB не прочитан:', (e as Error).message);
    }
  }
  return { ok: true, text: `Цена WB: ${rub(g.base)} − ${d.discount} % = ${rub(d.result)}.${tail}` };
}

export async function promoAct(a: PromoAct, who: string, article?: string): Promise<PromoActResult> {
  if (L.busy) return { ok: false, text: 'Уже отправляется другое действие — дождитесь ответа' };
  const wait = L.lastAt + 5_000 - Date.now();
  if (wait > 0) return { ok: false, text: `Не чаще раза в 5 секунд — повторите через ${Math.ceil(wait / 1000)} с` };
  L.busy = true;
  oldPrice = undefined;
  let res: PromoActResult;
  try {
    if (a.mp === 'ozon' && (!process.env.OZON_CLIENT_ID || !process.env.OZON_API_KEY)) res = { ok: false, text: 'нет ключа Ozon' };
    else res = a.mp === 'ozon' ? await ozonAct(a) : await wbAct(a);
  } catch (e) {
    res = { ok: false, text: e instanceof Busy || e instanceof Unknown ? (e as Error).message : `Не отправлено: ${(e as Error).message.slice(0, 200)}` };
  } finally {
    L.busy = false;
    L.lastAt = Date.now();
  }
  const log = (await cacheGet<PromoActLog[]>(LOG_KEY))?.data ?? [];
  log.unshift({ ...a, at: Date.now(), who, ok: res.ok, text: res.text, article, oldPrice });
  await cacheSet(LOG_KEY, log.slice(0, LOG_KEEP), 365 * 86_400_000);
  console.warn(`[promo-act] ${who}: ${a.mp} ${a.action} ${article ?? a.id}${a.promoId ? ` акция ${a.promoId}` : ''}${oldPrice ? ` было ${oldPrice}` : ''}${a.price ? ` цена ${a.price}` : ''} → ${res.ok ? 'ок' : 'отказ'}: ${res.text}`);
  return res;
}

export async function promoActLog(limit = 50): Promise<PromoActLog[]> {
  return ((await cacheGet<PromoActLog[]>(LOG_KEY))?.data ?? []).slice(0, limit);
}
