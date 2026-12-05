// ФАКТИЧЕСКАЯ логистика по артикулам — прямая и обратная — из финансовых
// отчётов площадок, а не из тарифов. Добавлено 16.09.2026 по просьбе клиента:
// «логистику прямую, возвратную и ДРР тянуть из API напрямую и обновлять
// регулярно».
//
// WB: finance-api /api/finance/v1/sales-reports/detailed (period=daily за 30 дн).
//   Строки «Доставка» с bonusTypeName «К клиенту при продаже» — прямая
//   логистика; все остальные строки «Доставка» (при отмене к клиенту и от
//   клиента, при возврате, возврат брака, возврат продавцу) — обратная.
//   Проверено на живом отчёте 16.09.2026: по FBS-товарам число «К клиенту при
//   продаже» совпадает с числом строк «Продажа» один в один.
// Ozon: v3/finance/transaction/list ОТКЛЮЧЁН (400 «obsolete method cannot be
//   used», проверено 16.09.2026). Замена — v1/finance/accrual/postings: по
//   номерам отправлений (до 200 за запрос) отдаёт начисления с type_id;
//   справочник типов — v1/finance/accrual/types. Отправления берём из
//   v4/posting/fbs/list + v3/posting/fbo/list за 30 дней.
//
// Считаем на единицу: прямая — ₽ за одну доставку; обратная — ₽ на одну
// ПРОДАННУЮ штуку (все затраты на отмены/невыкупы/возвраты, размазанные по
// продажам) — именно так её и надо закладывать в цену. Плюс факт выкупа.

import { fetchWithRetry } from './fetchRetry';
import { mskDate } from './mskDate';
import { listOzonFbsPostings } from './ozonFbsList';
import { getWbCommissionHistory, getWbCommissions, tariffAt } from './wbCommissions';
import { cacheGet, cacheSet, isFresh } from './cache';

// v2 (07.11.2026): + факт комиссии, эквайринга, операционных расходов и хранения WB.
// v4: + поправка к тарифу по истории ставок; исправлен эквайринг (был в 100 раз меньше).
const CACHE_KEY = 'logistics-fact:v4';
const TTL_MS = 12 * 60 * 60_000; // отчёты обновляются раз в сутки

export type FactWin = {
  units: number;        // продано, шт
  fwdCount: number;     // доставок покупателю (прямых)
  fwdRub: number;       // прямая логистика всего, ₽
  retRub: number;       // обратная логистика всего (отмены+невыкупы+возвраты), ₽
  retUnits: number;     // возвратов после выкупа, шт
  cancels: number;      // отмен/невыкупов, шт
  fwdPerUnit: number | null;    // ₽ за одну доставку
  returnPerSale: number | null; // ₽ обратной логистики на 1 проданную шт
  buyoutPct: number | null;     // факт выкупа, %
  // ── Деньги продаж (07.11.2026, только WB; у Ozon нули/null) ──
  /** Выручка по цене продавца до СПП (retailPriceWithDisc × шт), продажи минус возвраты, ₽. */
  rev: number;
  /** Сколько WB реально удержал комиссией: выручка − «к перечислению» − эквайринг, ₽. */
  commRub: number;
  /** Эквайринг (acquiringFee), ₽. */
  acqRub: number;
  /** Перемещение и операционная обработка (rebillLogisticCost) + обработка товара (paidAcceptance), ₽. */
  opsRub: number;
  commissionPct: number | null; // факт комиссии, % от цены до СПП
  acquiringPct: number | null;  // факт эквайринга, % от цены до СПП
  opsPerUnit: number | null;    // операционные расходы на 1 проданную шт, ₽
  /**
   * Поправка к тарифу: насколько реально удержанная комиссия отличалась от
   * тарифа WB, действовавшего в день продажи, п. (взвешено по выручке).
   * Отдельно к ставке FBO и к ставке FBS — какую брать, решает настройка схемы.
   * Цена считается как «тариф СЕЙЧАС + поправка», поэтому смена тарифа видна сразу.
   */
  deltaFbo: number | null;
  deltaFbs: number | null;
  dFboRub: number; dFboRev: number; dFbsRub: number; dFbsRev: number;
};
export type FactItem = { d7: FactWin; d30: FactWin };
/** Итоги WB по магазину за 30 дн — для статей без артикула (хранение) и средних. */
export type WbStoreFact = { storageRub: number; units: number; rev: number; commRub: number; acqRub: number;
  deltaFbo: number | null; deltaFbs: number | null; dFboRub: number; dFboRev: number; dFbsRub: number; dFbsRev: number };
export type LogisticsFact = {
  wb: Record<string, FactItem>;   // nmId → факт
  ozon: Record<string, FactItem>; // offer_id (UPPER) → факт
  wbStore?: WbStoreFact;
  diagnostics: string[];
  fetchedAt: number;
};

function emptyWin(): FactWin {
  return { units: 0, fwdCount: 0, fwdRub: 0, retRub: 0, retUnits: 0, cancels: 0, fwdPerUnit: null, returnPerSale: null, buyoutPct: null,
    rev: 0, commRub: 0, acqRub: 0, opsRub: 0, commissionPct: null, acquiringPct: null, opsPerUnit: null,
    deltaFbo: null, deltaFbs: null, dFboRub: 0, dFboRev: 0, dFbsRub: 0, dFbsRev: 0 };
}
const pp = (rub: number, rev: number): number | null => rev > 0 ? Math.round((rub / rev) * 1000) / 10 : null;
function finish(w: FactWin, mode: 'wb' | 'ozon' = 'wb'): FactWin {
  w.fwdRub = Math.round(w.fwdRub); w.retRub = Math.round(w.retRub);
  w.fwdPerUnit = w.fwdCount > 0 ? Math.round(w.fwdRub / w.fwdCount) : null;
  w.returnPerSale = w.units > 0 ? Math.round(w.retRub / w.units) : null;
  w.rev = Math.round(w.rev); w.commRub = Math.round(w.commRub); w.acqRub = Math.round(w.acqRub); w.opsRub = Math.round(w.opsRub);
  w.commissionPct = w.rev > 0 ? Math.round((w.commRub / w.rev) * 1000) / 10 : null;
  w.acquiringPct = w.rev > 0 ? Math.round((w.acqRub / w.rev) * 10000) / 100 : null; // %, два знака
  w.opsPerUnit = w.units > 0 && w.opsRub > 0 ? Math.round(w.opsRub / w.units) : null;
  w.deltaFbo = pp(w.dFboRub, w.dFboRev); w.deltaFbs = pp(w.dFbsRub, w.dFbsRev);
  // WB: доставка при отмене — отдельная строка, попытки = доставки + отмены.
  // Ozon: «Logistic» начисляется и на невыкуп, поэтому попытки = продано + возвраты.
  const attempts = mode === 'wb' ? w.fwdCount + w.cancels : w.units + w.cancels;
  const ok = mode === 'wb' ? w.fwdCount : w.units;
  w.buyoutPct = attempts >= 3 ? Math.round((ok / attempts) * 1000) / 10 : null;
  return w;
}
const dayMs = 86_400_000;
function isoDay(back: number): string { return mskDate(back); }   // сутки по Москве, как у площадок

// ─── WB ─────────────────────────────────────────────────────────────────────
// Комиссия и эквайринг (проверено на живом отчёте 07.11.2026): в строке «Продажа»
// retailPriceWithDisc − forPay − acquiringFee = ровно commissionPercent × цену.
// Например, 3300 − 2002,2 − 76,8 = 1221 = 37 % от 3300. Тариф tariffs/commission
// с этим не совпадает: при FBS WB брал примерно «ставку FBO + 1,2 п.», а не ставку
// FBS (там на 3,3 п. выше). Поэтому в цену закладываем факт, а не тариф.
async function computeWb(diag: string[]): Promise<{ items: Record<string, FactItem>; store: WbStoreFact }> {
  const out: Record<string, FactItem> = {};
  const store: WbStoreFact = { storageRub: 0, units: 0, rev: 0, commRub: 0, acqRub: 0,
    deltaFbo: null, deltaFbs: null, dFboRub: 0, dFboRev: 0, dFbsRub: 0, dFbsRev: 0 };
  await getWbCommissions().catch(() => null); // заодно пишет историю ставок, если её ещё нет
  const hist = await getWbCommissionHistory().catch(() => ({}));
  const token = process.env.WB_TOKEN ?? '';
  if (token === '') { diag.push('WB: нет WB_TOKEN'); return { items: out, store }; }
  const res = await fetchWithRetry('https://finance-api.wildberries.ru/api/finance/v1/sales-reports/detailed', {
    method: 'POST', headers: { Authorization: token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dateFrom: isoDay(30), dateTo: isoDay(0), limit: 100000, rrdId: 0, period: 'daily' }),
  }, { maxRetries: 2, timeoutMs: 60_000 });
  if (!res.ok) { diag.push(`WB: финотчёт → ${res.status}`); return { items: out, store }; }
  const rows: any[] = await res.json().catch(() => []);
  if (!Array.isArray(rows) || rows.length === 0) { diag.push('WB: финотчёт пуст'); return { items: out, store }; }
  const since7 = Date.now() - 7 * dayMs;
  const num = (v: unknown): number => { const n = Number(String(v ?? 0).replace(',', '.')); return Number.isFinite(n) ? n : 0; };
  for (const x of rows) {
    // Хранение WB приходит одной строкой на магазин, без артикула.
    store.storageRub += num(x?.paidStorage);
    const nm = String(x?.nmId ?? '');
    if (nm === '' || nm === '0') continue;
    const it = out[nm] ?? (out[nm] = { d7: emptyWin(), d30: emptyWin() });
    const dt = Date.parse(x?.rrDt ?? x?.saleDt ?? '') || 0;
    const wins = dt >= since7 ? [it.d7, it.d30] : [it.d30];
    const op = String(x?.sellerOperName ?? '');
    const bonus = String(x?.bonusTypeName ?? '');
    const qty = Number(x?.quantity) || 0;
    const ds = Number(x?.deliveryService) || 0;
    // Деньги продажи: возврат — с обратным знаком.
    const sign = op === 'Продажа' ? 1 : op === 'Возврат' ? -1 : 0;
    const rowRev = sign * num(x?.retailPriceWithDisc) * qty;
    const rowAcq = sign !== 0 ? sign * num(x?.acquiringFee) : (op === 'Корректировка эквайринга' ? num(x?.acquiringFee) : 0);
    const rowComm = sign !== 0 ? rowRev - sign * num(x?.forPay) - rowAcq : 0;
    const rowOps = num(x?.rebillLogisticCost) + num(x?.paidAcceptance);
    // Разница с тарифом, который действовал в день продажи (история ставок).
    const day = String(x?.rrDate ?? x?.rrDt ?? x?.saleDt ?? '').slice(0, 10);
    const subj = String(x?.subjectName ?? '');
    const tFbo = sign !== 0 && subj ? tariffAt(hist, subj, day, 'fbo') : null;
    const tFbs = sign !== 0 && subj ? tariffAt(hist, subj, day, 'fbs') : null;
    const dFbo = tFbo != null ? rowComm - (tFbo / 100) * rowRev : 0, dFboRev = tFbo != null ? rowRev : 0;
    const dFbs = tFbs != null ? rowComm - (tFbs / 100) * rowRev : 0, dFbsRev = tFbs != null ? rowRev : 0;
    if (sign !== 0 || rowAcq !== 0) {
      store.rev += rowRev; store.commRub += rowComm; store.acqRub += rowAcq;
      store.dFboRub += dFbo; store.dFboRev += dFboRev; store.dFbsRub += dFbs; store.dFbsRev += dFbsRev;
      if (op === 'Продажа') store.units += qty;
    }
    for (const w of wins) {
      w.rev += rowRev; w.commRub += rowComm; w.acqRub += rowAcq; w.opsRub += rowOps;
      w.dFboRub += dFbo; w.dFboRev += dFboRev; w.dFbsRub += dFbs; w.dFbsRev += dFbsRev;
      if (op === 'Продажа') w.units += qty;
      else if (op === 'Возврат') w.retUnits += qty;
      else if (op === 'Доставка') {
        if (bonus.startsWith('К клиенту при продаже')) { w.fwdCount += 1; w.fwdRub += ds; }
        else {
          w.retRub += ds;
          if (bonus.startsWith('К клиенту при отмене')) w.cancels += 1;
        }
      }
    }
  }
  for (const it of Object.values(out)) { finish(it.d7); finish(it.d30); }
  store.deltaFbo = pp(store.dFboRub, store.dFboRev); store.deltaFbs = pp(store.dFbsRub, store.dFbsRev);
  for (const k of ['storageRub', 'rev', 'commRub', 'acqRub'] as const) store[k] = Math.round(store[k]);
  return { items: out, store };
}

// ─── Ozon ───────────────────────────────────────────────────────────────────
function ozHeaders(): Record<string, string> {
  return { 'Client-Id': process.env.OZON_CLIENT_ID ?? '', 'Api-Key': process.env.OZON_API_KEY ?? '', 'Content-Type': 'application/json' };
}
async function ozPost(path: string, body: unknown): Promise<any> {
  const res = await fetchWithRetry(`https://api-seller.ozon.ru/${path}`, {
    method: 'POST', headers: ozHeaders(), body: JSON.stringify(body),
  }, { maxRetries: 2, timeoutMs: 40_000 });
  if (!res.ok) throw new Error(`ozon ${path} → ${res.status} ${(await res.text().catch(() => '')).slice(0, 160)}`);
  return res.json();
}

// Типы начислений по имени из справочника. Список снят с живого
// v1/finance/accrual/types 16.09.2026 (124 типа).
const OZ_FWD = new Set(['Logistic', 'LastMile', 'LastMileCourier', 'LastMilePickUpPoint', 'Shipment', 'Drop-Off', 'Drop-Off Agent',
  'DeliveryToHandoverPlaceByOzon', 'CourierPickUpByOzon', 'Pick-Up', 'PickUpCourierDelivery', 'PickUpCourierArrangement',
  'CrossDock', 'CrossDockPickUpCourierDelivery', 'B2CLogistics', 'B2CDeliveryToHandoverPlaceByOzon', 'OzonGlobalLogisticsDelivery',
  'InternationalLogisticDelta', 'RfbsDomesticDelivery',
  // 05.12.2026: встречаются в начислениях декабря — доплата за крупногабарит (280 ₽/шт у станций), упаковка FBS.
  'OversizedExtraHandling', 'PackingFee', 'PackageCost']);
const OZ_RET = new Set(['BackwardShipment', 'ReturnFlowLogistic', 'Cancellation', 'ClientReturn', 'PartialReturn', 'PreparingToReturn',
  'B2CBackwardLogistics', 'B2CPickUpPointReturnAcceptance', 'ReturnsStorageInTheWarehouse', 'RfbsEasyReturn', 'SellerReturns', 'PickUpPointReturnAcceptance']);

type Posting = { number: string; skuToOffer: Record<string, string> };

// FBS — v4, FBO — v3 с курсором: v3 FBS и v2 FBO Ozon отключил (19.10.2026).
async function listPostings(kind: 'fbs' | 'fbo', since: string, to: string): Promise<Posting[]> {
  let raw: any[] = [];
  if (kind === 'fbs') raw = await listOzonFbsPostings(ozPost, { filter: { since, to }, with: {} });
  else {
    let cursor: string | undefined;
    for (let page = 0; page < 200; page++) {
      const j = await ozPost('v3/posting/fbo/list', { dir: 'ASC', filter: { since, to }, limit: 100, with: {}, ...(cursor ? { cursor } : { offset: 0 }) });
      const arr: any[] = j?.postings ?? j?.result?.postings ?? [];
      raw.push(...arr);
      cursor = j?.cursor;
      if (!j?.has_next || !cursor || arr.length === 0) break;
    }
  }
  const out: Posting[] = [];
  for (const p of raw) {
    const num = String(p?.posting_number ?? '');
    if (num === '') continue;
    const m: Record<string, string> = {};
    for (const pr of (p?.products ?? [])) { const sku = String(pr?.sku ?? ''); const off = String(pr?.offer_id ?? '').trim().toUpperCase(); if (sku !== '' && off !== '') m[sku] = off; }
    out.push({ number: num, skuToOffer: m });
  }
  return out;
}

async function computeOzon(diag: string[]): Promise<Record<string, FactItem>> {
  const out: Record<string, FactItem> = {};
  const types = await ozPost('v1/finance/accrual/types', {}).catch(() => null);
  const typeName = new Map<number, string>();
  for (const t of (types?.accrual_types ?? [])) typeName.set(Number(t?.id), String(t?.name ?? ''));
  if (typeName.size === 0) { diag.push('Ozon: справочник типов начислений недоступен'); return out; }

  const since = new Date(Date.now() - 30 * dayMs).toISOString();
  const to = new Date().toISOString();
  const postings: Posting[] = [];
  for (const path of ['fbs', 'fbo'] as const) {
    try { postings.push(...await listPostings(path, since, to)); }
    catch (e) { diag.push(`Ozon: ${path} — ${String((e as Error)?.message ?? e).slice(0, 120)}`); }
  }
  if (postings.length === 0) { diag.push('Ozon: отправлений за 30 дней не найдено'); return out; }

  const since7 = Date.now() - 7 * dayMs;
  const byNum = new Map(postings.map(p => [p.number, p] as const));
  let unknownTypes = new Map<string, number>();
  // 14.10.2026: по 200 отправлений Ozon отвечал 429 «rate limit per second» даже при
  // запросах раз в 2 с (шлюз, ведро oz:accrual) — похоже, лимит считает отправления.
  // Берём по 50; если 429 останутся — смотреть журнал «факт логистики».
  // 12.11.2026 (опыт на живом кабинете): сразу после выгрузки списка отправлений посекундный бюджет
  // Ozon пуст — первые порции начислений получали 429 при любом темпе. Даём бюджету восстановиться,
  // а порции с отказом повторяем вторым заходом: раньше они молча выпадали из факта логистики.
  await new Promise(r => setTimeout(r, 30_000)); // 13.11: после списка бюджет пуст до ~25 с (замер)
  const chunks: string[][] = [];
  for (let i = 0; i < postings.length; i += 50) chunks.push(postings.slice(i, i + 50).map(p => p.number));
  const retry: string[][] = [];
  for (let ci = 0; ci < chunks.length || retry.length; ci++) {
    let chunk: string[]; let second = false;
    if (ci < chunks.length) chunk = chunks[ci];
    else { if (ci === chunks.length) await new Promise(r => setTimeout(r, 30_000)); chunk = retry.shift()!; second = true; }
    let j: any;
    try { j = await ozPost('v1/finance/accrual/postings', { posting_numbers: chunk }); }
    catch (e) {
      if (!second && /→ 429/.test(String((e as Error)?.message))) { retry.push(chunk); continue; }
      diag.push(`Ozon: accrual/postings — ${String((e as Error)?.message ?? e).slice(0, 120)}`); continue;
    }
    for (const pa of (j?.posting_accruals ?? [])) {
      const p = byNum.get(String(pa?.posting_number ?? ''));
      if (!p) continue;
      for (const a of (pa?.accruals ?? [])) {
        const sku = String(a?.sku ?? '');
        // У начисления без sku (редко) — относим к первому товару отправления.
        const offer = p.skuToOffer[sku] ?? Object.values(p.skuToOffer)[0];
        if (!offer) continue;
        const it = out[offer] ?? (out[offer] = { d7: emptyWin(), d30: emptyWin() });
        const dt = Date.parse(a?.accrual_date ?? '') || 0;
        const wins = dt >= since7 ? [it.d7, it.d30] : [it.d30];
        const amt = Math.abs(Number(a?.accrued?.amount) || 0);
        const qty = Number(a?.quantity) || 1;
        const name = typeName.get(Number(a?.type_id)) ?? '';
        const sold = name === 'SaleCommission' || (a?.seller_price != null && Number(a?.seller_price?.amount) > 0);
        for (const w of wins) {
          if (sold) w.units += qty;
          if (OZ_FWD.has(name)) { w.fwdRub += amt; if (name === 'Logistic') w.fwdCount += qty; }
          else if (OZ_RET.has(name)) { w.retRub += amt; if (name === 'Cancellation' || name === 'ReturnFlowLogistic') w.cancels += qty; if (name === 'ClientReturn') w.retUnits += qty; }
          else if (!sold && amt > 0) unknownTypes.set(name, (unknownTypes.get(name) ?? 0) + 1);
        }
      }
    }
  }
  for (const it of Object.values(out)) {
    // Если Ozon не выделил «Logistic» отдельной строкой, считаем доставки по продажам.
    for (const w of [it.d7, it.d30]) { if (w.fwdCount === 0 && w.fwdRub > 0) w.fwdCount = w.units; finish(w, 'ozon'); }
  }
  if (unknownTypes.size > 0) diag.push('Ozon: типы вне классификации: ' + [...unknownTypes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k}×${v}`).join(', '));
  return out;
}

// ─── Сборка ─────────────────────────────────────────────────────────────────
async function compute(): Promise<LogisticsFact> {
  const diagnostics: string[] = [];
  const [wbRes, ozon] = await Promise.all([
    computeWb(diagnostics).catch(e => { diagnostics.push(`WB: ${String((e as Error)?.message ?? e).slice(0, 120)}`); return null; }),
    computeOzon(diagnostics).catch(e => { diagnostics.push(`Ozon: ${String((e as Error)?.message ?? e).slice(0, 120)}`); return {}; }),
  ]);
  const wb = wbRes?.items ?? {};
  const wbStore = wbRes && wbRes.store.units > 0 ? wbRes.store : undefined;
  return { wb, ozon, wbStore, diagnostics, fetchedAt: Date.now() };
}

export async function getLogisticsFact(noCache = false): Promise<LogisticsFact> {
  const cached = await cacheGet<LogisticsFact>(CACHE_KEY);
  if (!noCache && isFresh(cached)) return cached.data;
  try {
    const fresh = await compute();
    // Пустой результат по обеим площадкам не кэшируем надолго — пусть попробует ещё раз.
    const empty = Object.keys(fresh.wb).length === 0 && Object.keys(fresh.ozon).length === 0;
    // 13.11.2026: неполный расчёт (часть порций начислений Ozon получила отказ) держим 2 часа, а не 12:
    // раньше он жил полсуток, и журнал каждый проход повторял старые отказы как новые.
    const partial = fresh.diagnostics.some(d => d.includes('accrual/postings'));
    await cacheSet(CACHE_KEY, fresh, empty ? 10 * 60_000 : partial ? 2 * 60 * 60_000 : TTL_MS);
    return fresh;
  } catch (e) {
    if (cached?.data) return cached.data;
    throw e;
  }
}

/** Из кэша, без похода в площадки (для сборки экономики по артикулу). */
export async function getLogisticsFactCached(): Promise<LogisticsFact | null> {
  const cached = await cacheGet<LogisticsFact>(CACHE_KEY);
  if (!cached?.data) { void getLogisticsFact().catch(() => null); return null; }
  return cached.data;
}
