/**
 * АКЦИИ WB И OZON ДЛЯ РАЗДЕЛА «ЦЕНЫ» (15.12.2026).
 *
 * Что собираем (только чтение, раз в 3 часа по слоту SLOTS.promos + кнопка на экране
 * не чаще раза в 10 минут; согласовано с диспетчером API 15.12):
 *   Ozon — v1/actions (акции), v1/actions/products (наши участники) и
 *          v1/actions/candidates (что можно добавить) с порогом max_action_price,
 *          текущим бустингом и шкалой «Эластичного бустинга».
 *   WB   — calendar/promotions (акции на ±30 дней), …/details (шкала бустинга),
 *          …/nomenclatures?inAction=true|false по ОБЫЧНЫМ акциям — порог planPrice.
 *          По автоакциям WB список товаров не отдаёт (422), их показываем без товаров.
 *
 * Правила диспетчера: WB, потом Ozon, строго по очереди; запросы — через fetchWithRetry
 * (вёдра wb-calendar 1,2 с и oz:actions 1 с); мимо минут Baloo, Мэй и заявок на скидку;
 * 422 не повторяем; неполный проход не затирает прошлые данные; один сбор за раз.
 * Правила площадок и расчёт «войдёт ли при цене X» — в shared/promos.ts.
 */
import { fetchWithRetry } from './fetchRetry';
import { cacheGet, cacheSet } from './cache';
import { noteSwallowed } from './log';
import { wbUpstream } from '../_proxy';
import { boostFromText, type Promo, type PromoCatalog, type PromoItem, type PromoSide } from '../../shared/promos';

const KEY = 'promo-catalog:v1';
/** Храним долго: при сбое площадки экран показывает прошлый проход с датой. */
const KEEP_MS = 7 * 86_400_000;
const MANUAL_MIN_GAP_MS = 10 * 60_000;
const DAY = 86_400_000;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/** Замок и отметка ручного запуска — на process: под tsx модуль грузится в двух копиях. */
const S: { running: Promise<void> | null; manualAt: number } = ((process as any).__AV_PROMOS__ ??= { running: null, manualAt: 0 });

/**
 * Минуты, когда в те же кабинеты ходят другие (диспетчер API 15.12):
 * Baloo — :x3:04–:x4:04 и :x8:04–:x9:04; его сверка — :16–:18 чётного часа МСК;
 * заказы по заявкам на скидку — :x0:40–:x1:40; Мэй — :26–:27 и :56–:57.
 */
export function busyWindow(now = Date.now()): boolean {
  const d = new Date(now + 3 * 3_600_000);
  const h = d.getUTCHours(), m = d.getUTCMinutes(), s = d.getUTCSeconds();
  const sec = (m % 10) * 60 + s;
  if ((sec >= 3 * 60 + 4 && sec < 4 * 60 + 4) || (sec >= 8 * 60 + 4 && sec < 9 * 60 + 4)) return true;
  if (sec >= 40 && sec < 100) return true;
  if (h % 2 === 0 && m >= 16 && m < 18) return true;
  if (m === 26 || m === 56) return true;
  return false;
}

async function quiet(): Promise<void> {
  for (let i = 0; i < 200 && busyWindow(); i++) await sleep(5_000);
}

// ─── WB ─────────────────────────────────────────────────────────────────────

const WB_BASE = 'https://dp-calendar-api.wildberries.ru/api/v1/calendar/promotions';

async function wbGet(url: string): Promise<any | null> {
  await quiet();
  const r = await fetchWithRetry(url, { headers: wbUpstream('discounts').headers }, { maxRetries: 3, priority: 1, timeoutMs: 40_000 });
  if (r.status === 422) return null; // для автоакций список не предусмотрен — не повторяем
  if (!r.ok) throw new Error(`WB ${new URL(url).pathname.split('/').pop()} → ${r.status}`);
  return r.json();
}

async function collectWb(prev: PromoSide | undefined): Promise<PromoSide> {
  const iso = (t: number) => new Date(t).toISOString().slice(0, 19) + 'Z';
  const now = Date.now();
  const list = await wbGet(`${WB_BASE}?startDateTime=${iso(now - 60 * DAY)}&endDateTime=${iso(now + 30 * DAY)}&allPromo=false&limit=1000`);
  const raw: any[] = (list?.data?.promotions ?? []).filter((p: any) => Date.parse(p.endDateTime) >= now);
  const failed: string[] = [];

  // Детали (шкала бустинга, доля участия) — пачками по 10.
  const det = new Map<string, any>();
  for (let i = 0; i < raw.length; i += 10) {
    const ids = raw.slice(i, i + 10).map(p => `promotionIDs=${p.id}`).join('&');
    try {
      const j = await wbGet(`${WB_BASE}/details?${ids}`);
      for (const d of (j?.data?.promotions ?? [])) det.set(String(d.id), d);
    } catch (e) {
      failed.push('WB: условия акций');
      noteSwallowed('promos', 'WB details не прочитаны', e);
    }
  }

  const promos: Promo[] = raw.map(p => {
    const d = det.get(String(p.id));
    const ranging = ((d?.ranging ?? []) as any[]).map(x => ({ rate: num(x.participationRate), boost: num(x.boost) })).filter(x => x.boost > 0);
    const auto = p.type === 'auto';
    return {
      id: String(p.id), mp: 'wb', title: String(p.name ?? p.id).replace(/\s*\((автоматические скидки|автоакция)\)\s*$/i, '').trim(),
      kind: auto ? 'auto' : 'regular', start: p.startDateTime, end: p.endDateTime,
      boost: ranging.length ? Math.max(...ranging.map(x => x.boost)) : null,
      ranging, participationPct: d ? num(d.participationPercentage) : undefined,
      participating: d ? num(d.inPromoActionTotal) : undefined,
      potential: d ? num(d.notInPromoActionTotal) : undefined,
      itemsKnown: !auto,
    } as Promo;
  });

  const items: Record<string, PromoItem[]> = {};
  const prevItems = prev?.items ?? {};
  for (const p of promos) {
    if (!p.itemsKnown) continue;
    try {
      for (const inAction of [true, false]) {
        for (let offset = 0; offset < 10_000; offset += 1000) {
          const j = await wbGet(`${WB_BASE}/nomenclatures?promotionID=${p.id}&inAction=${inAction}&limit=1000&offset=${offset}`);
          if (j == null) { p.itemsKnown = false; break; }
          const arr: any[] = j?.data?.nomenclatures ?? [];
          for (const n of arr) {
            const nm = String(n?.id ?? n?.nmID ?? '');
            if (!nm) continue;
            (items[nm] ??= []).push({
              promoId: p.id, inAction: n.inAction ?? inAction,
              entryPrice: num(n.planPrice) > 0 ? num(n.planPrice) : null,
              planDiscount: num(n.planDiscount) || undefined,
            });
          }
          if (arr.length < 1000) break;
        }
        if (!p.itemsKnown) break;
      }
    } catch (e) {
      failed.push(`WB: товары акции «${p.title}»`);
      noteSwallowed('promos', `WB nomenclatures ${p.id} не прочитаны`, e);
      // Прошлые данные по этой акции оставляем.
      for (const [nm, arr] of Object.entries(prevItems)) for (const it of arr) if (it.promoId === p.id) (items[nm] ??= []).push(it);
    }
  }
  return { promos, items, fetchedAt: Date.now(), failed };
}

// ─── Ozon ───────────────────────────────────────────────────────────────────

const OZ = 'https://api-seller.ozon.ru';
const ozHeaders = () => ({ 'Client-Id': process.env.OZON_CLIENT_ID ?? '', 'Api-Key': process.env.OZON_API_KEY ?? '', 'Content-Type': 'application/json' });

async function ozCall(path: string, body?: unknown): Promise<any> {
  await quiet();
  const r = await fetchWithRetry(`${OZ}${path}`, body === undefined
    ? { headers: ozHeaders() }
    : { method: 'POST', headers: ozHeaders(), body: JSON.stringify(body) }, { maxRetries: 3, priority: 1, timeoutMs: 40_000 });
  if (!r.ok) throw new Error(`Ozon ${path} → ${r.status}`);
  return r.json();
}

function ozItem(actionId: string, p: any, inAction: boolean, elastic: boolean): PromoItem {
  const it: PromoItem = {
    promoId: actionId, inAction,
    entryPrice: num(p.max_action_price) > 0 ? num(p.max_action_price) : null,
  };
  if (num(p.action_price) > 0) it.actionPrice = num(p.action_price);
  // У обычных акций Ozon присылает «шкалу» с нулями (min_boost = max_boost = 0) — это не данные.
  if (num(p.current_boost) > 0) it.boostNow = num(p.current_boost);
  if (elastic && num(p.price_min_elastic) > 0 && num(p.max_boost) > 0) {
    it.elasticHigh = num(p.price_min_elastic);
    it.elasticLow = num(p.price_max_elastic);
    it.minBoost = num(p.min_boost);
    it.maxBoost = num(p.max_boost);
  }
  return it;
}

async function collectOzon(prev: PromoSide | undefined): Promise<PromoSide> {
  const j = await ozCall('/v1/actions');
  const actions: any[] = j?.result ?? [];
  const failed: string[] = [];
  const promos: Promo[] = [];
  const items: Record<string, PromoItem[]> = {};
  const prevItems = prev?.items ?? {};

  for (const a of actions) {
    const id = String(a.id);
    const elastic = a.action_type === 'ELASTIC_BOOSTING';
    const promo: Promo = {
      id, mp: 'ozon', title: String(a.title ?? id).trim(), kind: String(a.action_type ?? ''),
      start: a.date_start, end: a.date_end, boost: elastic ? null : boostFromText(a.description),
      participating: num(a.participating_products_count), potential: num(a.potential_products_count),
      itemsKnown: true, elastic,
    };
    let maxElastic = 0;
    try {
      for (const [path, inAction, count] of [['/v1/actions/products', true, promo.participating], ['/v1/actions/candidates', false, promo.potential]] as const) {
        if (!count) continue;
        let lastId = '';
        for (let page = 0; page < 30; page++) {
          const r = await ozCall(path, { action_id: a.id, limit: 100, last_id: lastId });
          const list: any[] = r?.result?.products ?? [];
          for (const p of list) {
            const it = ozItem(id, p, inAction, elastic);
            if (it.maxBoost && it.maxBoost > maxElastic) maxElastic = it.maxBoost;
            const arr = (items[String(p.id)] ??= []);
            // Товар не может быть сразу и в участниках, и в кандидатах — участник важнее.
            if (!arr.some(x => x.promoId === id)) arr.push(it);
          }
          lastId = String(r?.result?.last_id ?? '');
          if (list.length < 100 || !lastId) break;
        }
      }
    } catch (e) {
      failed.push(`Ozon: товары акции «${promo.title}»`);
      noteSwallowed('promos', `Ozon actions ${id} не прочитаны`, e);
      for (const [pid, arr] of Object.entries(prevItems)) for (const it of arr) if (it.promoId === id) (items[pid] ??= []).push(it);
    }
    if (elastic && maxElastic > 0) promo.boost = maxElastic;
    promos.push(promo);
  }
  return { promos, items, fetchedAt: Date.now(), failed };
}

// ─── Сбор и выдача ──────────────────────────────────────────────────────────

const EMPTY: PromoSide = { promos: [], items: {}, fetchedAt: null, failed: [] };

export async function getPromoCatalog(): Promise<PromoCatalog> {
  const c = await cacheGet<PromoCatalog>(KEY);
  const d = c?.data;
  return {
    ozon: d?.ozon ?? EMPTY, wb: d?.wb ?? EMPTY,
    fetchedAt: d?.fetchedAt ?? null, running: !!S.running,
  };
}

async function runOnce(): Promise<void> {
  const prev = (await cacheGet<PromoCatalog>(KEY))?.data;
  let wb = prev?.wb ?? EMPTY, ozon = prev?.ozon ?? EMPTY;
  // Площадку, которую прочитать не удалось целиком, не трогаем: остаётся прошлый проход.
  try {
    wb = await collectWb(prev?.wb);
  } catch (e) {
    console.warn('[promos] акции WB не прочитаны:', (e as Error).message);
    wb = { ...wb, failed: ['WB: список акций'] };
  }
  if (process.env.OZON_CLIENT_ID && process.env.OZON_API_KEY) {
    try {
      ozon = await collectOzon(prev?.ozon);
    } catch (e) {
      console.warn('[promos] акции Ozon не прочитаны:', (e as Error).message);
      ozon = { ...ozon, failed: ['Ozon: список акций'] };
    }
  }
  if (!wb.promos.length && !ozon.promos.length) return; // пустое не кэшируем
  await cacheSet<PromoCatalog>(KEY, { wb, ozon, fetchedAt: Date.now() }, KEEP_MS);
  const n = (s: PromoSide) => Object.keys(s.items).length;
  console.warn(`[promos] собраны акции: WB ${wb.promos.length} (товаров ${n(wb)}), Ozon ${ozon.promos.length} (товаров ${n(ozon)})${[...wb.failed, ...ozon.failed].length ? ' · не прочитано: ' + [...wb.failed, ...ozon.failed].join('; ') : ''}`);
}

/** Один сбор за раз: если уже идёт — ждём его, а не запускаем второй. */
export function collectPromos(): Promise<void> {
  if (!S.running) {
    S.running = runOnce()
      .catch(e => console.warn('[promos] сбор упал:', (e as Error).message))
      .finally(() => { S.running = null; });
  }
  return S.running;
}

/** Кнопка на экране: не чаще раза в 10 минут. Возвращает, запущен ли сбор. */
export function requestPromosRefresh(): { started: boolean; waitSec?: number } {
  if (S.running) return { started: true };
  const left = S.manualAt + MANUAL_MIN_GAP_MS - Date.now();
  if (left > 0) return { started: false, waitSec: Math.ceil(left / 1000) };
  S.manualAt = Date.now();
  void collectPromos();
  return { started: true };
}
