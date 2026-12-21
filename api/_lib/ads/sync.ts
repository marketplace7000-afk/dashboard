/**
 * Сборщик «Рекламы 2.0» (этап 0, 13.10.2026): кампании, ставки, лимиты и
 * статистика по кампаниям → ads.sqlite (см. store.ts).
 *
 * Бережём лимиты площадок:
 *   WB   кампании и ставки — GET /api/advert/v2/adverts (5/с, один-два запроса);
 *        дневные лимиты CPC — GET /api/advert/v0/daily-limits (5/мин, ≤100 id);
 *        статистика — НЕ запрашиваем: берём уже прогретый cron-ом /api/advert/v4/fullstats
 *        (с 19.11.2026, до того adv/v3/fullstats; окна 7 и 30 дней) из кэша. Тот же ответ читают «Реклама» и РНП.
 *   Ozon список кампаний — GET /api/client/campaign; товары и ставки —
 *        GET /api/client/campaign/{id}/v2/products по активным кампаниям «Оплата за клик».
 *        Лимит Performance API — 100 000 запросов в сутки, это капля.
 * Все запросы идут через общий шлюз (fetchWithRetry → gateway).
 */
import { fetchWithRetry } from '../fetchRetry';
import { cacheEntriesByPrefix, makeUpstreamCachePrefix } from '../cache';
import { wbUpstream } from '../../_proxy';
import { getOzonPerfToken, PERF_HOST } from '../ozonPerfAuth';
import {
  saveCampaigns, upsertDailyLimits, saveStatDays, adsMetaSet, adsMetaGet,
  listCampaigns, campaignStats, savePosDays, posHasDay, type PosDayRow,
  type CampaignRow, type CampaignItemRow, type StatDayRow,
  saveExpenseDays, readExpenseDays, type ExpenseDayRow,
} from './store';

const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const numOrNull = (v: unknown) => { if (v == null || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };

// ─── WB ──────────────────────────────────────────────────────────────────────

export const WB_STATUS: Record<number, string> = { [-1]: 'deleted', 4: 'ready', 7: 'finished', 8: 'cancelled', 9: 'active', 11: 'paused' };

type WbAdvert = {
  id?: number; bid_type?: string; status?: number;
  settings?: { name?: string; payment_type?: string; placements?: { search?: boolean; recommendations?: boolean } };
  nm_settings?: { nm_id?: number; bids_kopecks?: { search?: number; recommendations?: number }; subject?: { name?: string } }[];
  timestamps?: { created?: string; started?: string | null };
};

/** Разбор ответа /api/advert/v2/adverts в строки хранилища. */
export function parseWbAdverts(json: unknown): { campaigns: CampaignRow[]; items: CampaignItemRow[] } {
  const adverts: WbAdvert[] = Array.isArray((json as any)?.adverts) ? (json as any).adverts : [];
  const campaigns: CampaignRow[] = [];
  const items: CampaignItemRow[] = [];
  for (const a of adverts) {
    if (typeof a?.id !== 'number') continue;
    const id = String(a.id);
    campaigns.push({
      mp: 'wb', id,
      name: a.settings?.name?.trim() || null,
      status: WB_STATUS[a.status ?? -99] ?? String(a.status ?? ''),
      status_code: a.status ?? null,
      payment: a.settings?.payment_type ?? null,
      bid_type: a.bid_type ?? null,
      placements: a.settings?.placements ?? null,
      daily_limit: null, daily_limit_on: null, spent_today: null, weekly_budget: null,
      created_at: a.timestamps?.created ?? null,
      started_at: a.timestamps?.started ?? null,
      raw: { bid_type: a.bid_type, settings: a.settings },
    });
    for (const n of a.nm_settings ?? []) {
      if (typeof n?.nm_id !== 'number') continue;
      items.push({
        campaign_id: id, sku: String(n.nm_id), subject: n.subject?.name ?? null,
        bid_search_kop: numOrNull(n.bids_kopecks?.search), bid_reco_kop: numOrNull(n.bids_kopecks?.recommendations),
      });
    }
  }
  return { campaigns, items };
}

type NmRow = { nmId?: number; views?: number; clicks?: number; sum?: number; orders?: number; sum_price?: number; atbs?: number; shks?: number; canceled?: number };
type FsDay = { date?: string; atbs?: number; nm?: NmRow[]; nms?: NmRow[]; apps?: { atbs?: number; nm?: NmRow[]; nms?: NmRow[] }[] };
type FsCampaign = { advertId?: number; days?: FsDay[]; boosterStats?: { date?: string; nm?: number; avg_position?: number }[] };

/**
 * Разбор adv/v3/fullstats в строки «кампания × товар × день».
 * WB раскладывает день по площадкам показа (apps: сайт, Android, iOS) — товар
 * встречается в каждой, поэтому складываем. Корзины WB у части кампаний отдаёт
 * только на уровне дня/площадки — тогда раскладываем пропорционально кликам
 * (так же считает «Реклама» сейчас, см. wbSource.ts).
 */
export function parseWbFullstats(json: unknown): StatDayRow[] {
  const arr: FsCampaign[] = Array.isArray(json) ? json : [];
  const acc = new Map<string, StatDayRow>();
  for (const c of arr) {
    if (typeof c?.advertId !== 'number') continue;
    const cid = String(c.advertId);
    const pos = new Map<string, number>();
    for (const b of c.boosterStats ?? []) {
      if (b?.date && b?.nm) pos.set(`${String(b.date).slice(0, 10)}|${b.nm}`, num(b.avg_position));
    }
    for (const d of c.days ?? []) {
      const date = String(d?.date ?? '').slice(0, 10);
      if (!date) continue;
      // Срез «площадка → товары»; если apps нет — товары лежат прямо в дне.
      const slices: { atbs: number; nms: NmRow[] }[] = (d.apps?.length)
        ? d.apps.map(a => ({ atbs: num(a?.atbs), nms: a?.nms ?? a?.nm ?? [] }))
        : [{ atbs: num(d.atbs), nms: d.nms ?? d.nm ?? [] }];
      for (const s of slices) {
        const hasOwnAtbs = s.nms.some(r => r?.atbs != null);
        const clicks = s.nms.reduce((t, r) => t + num(r?.clicks), 0);
        for (const r of s.nms) {
          if (!r?.nmId) continue;
          const key = `${cid}|${date}|${r.nmId}`;
          const row = acc.get(key) ?? {
            date, campaign_id: cid, sku: String(r.nmId),
            views: 0, clicks: 0, spend: 0, carts: 0, orders: 0, revenue: 0,
            avg_pos: pos.get(`${date}|${r.nmId}`) ?? null, shks: 0, canceled: 0,
          };
          row.views += num(r.views);
          row.clicks += num(r.clicks);
          row.spend += num(r.sum);
          row.orders += num(r.orders);
          row.revenue += num(r.sum_price);
          row.shks = (row.shks ?? 0) + num(r.shks);
          row.canceled = (row.canceled ?? 0) + num(r.canceled);
          row.carts += hasOwnAtbs ? num(r.atbs) : (clicks > 0 ? s.atbs * num(r.clicks) / clicks : 0);
          acc.set(key, row);
        }
      }
    }
  }
  return [...acc.values()];
}

/**
 * Разбор /api/advert/v0/daily-limits. Принимаем и корневой массив, и обёртки
 * (adverts / limits / data), id — advertId | advert_id | id, суммы — в копейках.
 */
export function parseWbDailyLimits(json: unknown): { id: string; enabled: boolean; limitRub: number | null; spentTodayRub: number | null }[] {
  const j: any = json;
  const list: any[] = Array.isArray(j) ? j : (j?.adverts ?? j?.limits ?? j?.data?.adverts ?? j?.data ?? []);
  if (!Array.isArray(list)) return [];
  const kop = (v: unknown) => (v == null ? null : num(v) / 100);
  return list
    .map(a => ({ a, id: a?.advertId ?? a?.advert_id ?? a?.id }))
    .filter(x => x.id != null)
    .map(({ a, id }) => ({
      id: String(id),
      enabled: !!(a.enabled ?? a.is_enabled ?? a.isEnabled ?? (a.dailyLimit ?? a.daily_limit ?? a.limit) != null),
      limitRub: kop(a.dailyLimit ?? a.daily_limit ?? a.limit),
      spentTodayRub: kop(a.spentToday ?? a.spent_today ?? a.spent),
    }));
}

async function syncWbCampaigns(): Promise<string> {
  const up = wbUpstream('promotion');
  if (!up.headers.Authorization) return 'WB: нет ключа Продвижения';
  const r = await fetchWithRetry(`${up.base}/api/advert/v2/adverts?statuses=4,9,11`, { method: 'GET', headers: up.headers }, { maxRetries: 1 });
  if (!r.ok) return `WB кампании: ответ ${r.status} ${(await r.text().catch(() => '')).slice(0, 120)}`;
  const { campaigns, items } = parseWbAdverts(await r.json());
  saveCampaigns('wb', campaigns, items);

  // Дневные лимиты есть только у кампаний с оплатой за клик (и только по
  // персональному или сервисному ключу — иначе 401/403, это не ошибка сбора).
  const cpc = campaigns.filter(c => c.payment === 'cpc').map(c => c.id);
  let limits = 0;
  let limitsNote = '';
  for (let i = 0; i < cpc.length; i += 100) {
    const ids = cpc.slice(i, i + 100).join(',');
    const lr = await fetchWithRetry(`${up.base}/api/advert/v0/daily-limits?advertIds=${ids}`, { method: 'GET', headers: up.headers }, { maxRetries: 1 });
    if (!lr.ok) { limitsNote = ` (лимиты: ответ ${lr.status}${lr.status === 401 || lr.status === 403 ? ' — нужен персональный ключ' : ''})`; break; }
    const text = await lr.text().catch(() => '');
    let lj: any = null;
    try { lj = JSON.parse(text); } catch { /* разбор ниже вернёт пусто */ }
    const rows = parseWbDailyLimits(lj);
    // Прод 14.10: {"adverts":[]} — ключ подходит, но лимиты в кабинете не заданы.
    // Незнакомую форму ответа печатаем в итог сбора (он идёт в журнал).
    if (!rows.length && !limitsNote) {
      limitsNote = Array.isArray(lj?.adverts) ? ' (лимиты в кабинете не заданы)' : ` (лимиты: 200, но не разобраны: ${text.slice(0, 300)})`;
    }
    upsertDailyLimits('wb', rows);
    limits += rows.length;
  }
  return `WB: кампаний ${campaigns.length}, товаров ${items.length}, лимитов ${limits}${limitsNote}`;
}

type V4Row = {
  advertId?: number; nmId?: number; date?: string; placement?: string; conversionType?: string;
  views?: number; clicks?: number; sum?: number; atbs?: number; orders?: number; shks?: number; sumPrice?: number; canceled?: number; avgPos?: number;
};

/**
 * Разбор /api/advert/v4/fullstats (19.11.2026) в те же строки «кампания × товар × день».
 * WB дробит строку по зоне показа (поиск/рекомендации) и типу конверсии (прямой
 * заказ / другой вариант карточки / другой товар) — складываем всё, как было в v3:
 * сверка 19.11 дала те же расход, клики, корзины, заказы и сумму заказов.
 * Средняя позиция — только у «поиск + прямой»; 0 считаем «нет данных».
 * `views3` — показы из v3 по ключу «кампания|день|товар»: v4 у кампаний «за клик»
 * отдаёт показы 0, и пока v3 жив, подставляем их оттуда.
 */
export function parseWbFullstatsV4(json: unknown, views3?: Map<string, number>): StatDayRow[] {
  const j: any = json;
  const arr: V4Row[] = Array.isArray(j?.rows) ? j.rows : Array.isArray(j) ? j : [];
  const acc = new Map<string, StatDayRow>();
  for (const r of arr) {
    if (typeof r?.advertId !== 'number' || !r.nmId) continue;
    const date = String(r.date ?? '').slice(0, 10);
    if (!date) continue;
    const cid = String(r.advertId);
    const key = `${cid}|${date}|${r.nmId}`;
    const row = acc.get(key) ?? {
      date, campaign_id: cid, sku: String(r.nmId),
      views: 0, clicks: 0, spend: 0, carts: 0, orders: 0, revenue: 0, avg_pos: null, shks: 0, canceled: 0,
    };
    row.views += num(r.views);
    row.clicks += num(r.clicks);
    row.spend += num(r.sum);
    row.carts += num(r.atbs);
    row.orders += num(r.orders);
    row.revenue += num(r.sumPrice);
    row.shks = (row.shks ?? 0) + num(r.shks);
    row.canceled = (row.canceled ?? 0) + num(r.canceled);
    if (r.placement === 'search' && r.conversionType === 'direct' && num(r.avgPos) > 0) row.avg_pos = num(r.avgPos);
    acc.set(key, row);
  }
  const out = [...acc.values()];
  if (views3?.size) {
    for (const row of out) {
      if (row.views > 0) continue;
      const v = views3.get(`${row.campaign_id}|${row.date}|${row.sku}`);
      if (v) row.views = v;
    }
  }
  return out;
}

function ingestWbFullstats(): string {
  // Все прогретые окна (7 и 30 дней), от старых к свежим: свежие перезапишут дни.
  const v3 = cacheEntriesByPrefix<{ status: number; text: string }>(
    makeUpstreamCachePrefix('wb:promotion', 'GET', 'adv/v3/fullstats', '', undefined),
  );
  const v4 = cacheEntriesByPrefix<{ status: number; text: string }>(
    makeUpstreamCachePrefix('wb:promotion', 'GET', 'api/advert/v4/fullstats', '', undefined),
  );
  const ok = (e: { data?: { status: number; text: string } }) => !!e?.data?.text && e.data.status < 400;
  let rows = 0;
  if (!v4.length) {
    // Переходный случай: v4 ещё не прогрет (первый проход после выкладки).
    for (const e of v3) {
      if (!ok(e)) continue;
      try { rows += saveStatDays('wb', parseWbFullstats(JSON.parse(e.data.text))); } catch (err) {
        console.warn('[ads-sync] fullstats v3 не разобран:', (err as Error).message);
      }
    }
    return v3.length ? `WB статистика (v3): окон ${v3.length}, строк ${rows}` : 'WB статистика: fullstats ещё не прогрет';
  }
  // Основной путь — v4. Из v3 (сейчас там только кампании «за клик») берём лишь
  // показы; строки v3 не пишем, чтобы старое окно не перетёрло свежие дни v4.
  const views3 = new Map<string, number>();
  for (const e of v3) {
    if (!ok(e)) continue;
    try {
      for (const r of parseWbFullstats(JSON.parse(e.data.text))) {
        if (r.views > 0) views3.set(`${r.campaign_id}|${r.date}|${r.sku}`, r.views);
      }
    } catch (err) { console.warn('[ads-sync] показы из fullstats v3 не разобраны:', (err as Error).message); }
  }
  for (const e of v4) {
    if (!ok(e)) continue;
    try { rows += saveStatDays('wb', parseWbFullstatsV4(JSON.parse(e.data.text), views3)); } catch (err) {
      console.warn('[ads-sync] fullstats v4 не разобран:', (err as Error).message);
    }
  }
  return `WB статистика (v4): окон ${v4.length}, строк ${rows}${views3.size ? `, показы cpc из v3: ${views3.size}` : ''}`;
}

/**
 * Разбор /api/advert/v0/positions (19.11.2026): медиана места карточки в поиске
 * за день с бустом рекламы (posMedian) и без него (posNoboostMedian).
 */
export function parseWbPositions(json: unknown): PosDayRow[] {
  const j: any = json;
  const arr: any[] = Array.isArray(j?.rows) ? j.rows : [];
  const out: PosDayRow[] = [];
  for (const r of arr) {
    const date = String(r?.date ?? '').slice(0, 10);
    if (typeof r?.advertId !== 'number' || !r?.nmId || !date) continue;
    out.push({ date, campaign_id: String(r.advertId), sku: String(r.nmId), pos: num(r.posMedian), pos_noboost: num(r.posNoboostMedian), ranges: Array.isArray(r.ranges) ? r.ranges : null });
  }
  return out;
}

/** Не чаще раза в ~2 часа: позиции считаются по дням, чаще смысла нет. */
const WB_POS_EVERY_MS = 110 * 60_000;

/**
 * Позиции в поиске WB по рекламным кампаниям → ad_pos_day. Лимит метода —
 * 10 запросов в минуту, до 50 кампаний за запрос; у нас 1–2 запроса за проход.
 * Окно — 7 дней; если позиций за прошлый месяц ещё нет — 31 день (первый сбор).
 */
async function syncWbPositions(): Promise<string> {
  const last = Number(adsMetaGet('wb_pos_at') ?? 0);
  if (Date.now() - last < WB_POS_EVERY_MS) return 'WB позиции: свежие';
  const up = wbUpstream('promotion');
  if (!up.headers.Authorization) return 'WB позиции: нет ключа Продвижения';
  const MSK = 3 * 3_600_000;
  const day = (back: number) => new Date(Date.now() + MSK - back * 86_400_000).toISOString().slice(0, 10);
  // Кампании: идущие и на паузе + все, у кого была статистика за 31 день.
  const ids = new Set<string>(listCampaigns('wb').filter(c => c.status_code === 9 || c.status_code === 11).map(c => c.id));
  for (const s of campaignStats('wb', day(30), day(0))) if (s.views > 0 || s.clicks > 0) ids.add(s.campaign_id);
  const list = [...ids].filter(id => /^\d+$/.test(id)).sort();
  if (!list.length) return 'WB позиции: кампаний нет';
  const back = posHasDay('wb', day(25)) ? 7 : 30;
  let rows = 0, fails = 0;
  for (let i = 0; i < list.length; i += 50) {
    const q = `?advertIds=${list.slice(i, i + 50).join(',')}&beginDate=${day(back)}&endDate=${day(0)}`;
    const r = await fetchWithRetry(`${up.base}/api/advert/v0/positions${q}`, { method: 'GET', headers: up.headers }, { maxRetries: 1 });
    if (!r.ok) { fails++; console.warn(`[ads-sync] позиции WB → ${r.status}`); continue; }
    if (r.status === 204) continue;
    try { rows += savePosDays('wb', parseWbPositions(JSON.parse(await r.text()))); } catch (e) {
      fails++; console.warn('[ads-sync] позиции WB не разобраны:', (e as Error).message);
    }
  }
  // Отметку свежести ставим только без сбоев — иначе следующий проход повторит.
  if (!fails) adsMetaSet('wb_pos_at', String(Date.now()));
  return `WB позиции: кампаний ${list.length}, окно ${back + 1} дн, строк ${rows}${fails ? `, сбоев ${fails}` : ''}`;
}

// ─── Ozon ────────────────────────────────────────────────────────────────────

const OZ_LIVE = new Set(['CAMPAIGN_STATE_RUNNING', 'CAMPAIGN_STATE_STOPPED', 'CAMPAIGN_STATE_INACTIVE', 'CAMPAIGN_STATE_PLANNED']);
const OZ_STATUS: Record<string, string> = {
  CAMPAIGN_STATE_RUNNING: 'active', CAMPAIGN_STATE_STOPPED: 'out_of_budget', CAMPAIGN_STATE_INACTIVE: 'paused',
  CAMPAIGN_STATE_PLANNED: 'planned', CAMPAIGN_STATE_ARCHIVED: 'archived', CAMPAIGN_STATE_FINISHED: 'finished',
};
/**
 * Деньги Performance API — в миллионных долях рубля (1 000 000 = 1 ₽).
 * Ставки товаров тоже: на проде 14.10 bid "8000000" = 8 ₽. Ставка 0 —
 * у кампаний с автостратегией (MAX_CLICKS, TOP_MAX_CLICKS): её ведёт Ozon.
 */
export const micro = (v: unknown) => { const n = numOrNull(v); return n == null ? null : Math.round(n / 10_000) / 100; };

/** Тип оплаты: поле paymentType Ozon в списке не отдаёт — выводим из объекта рекламы. */
function ozPayment(c: any): string | null {
  if (c?.paymentType) return String(c.paymentType).toLowerCase();
  if (c?.advObjectType === 'SKU') return 'cpc';
  if (c?.advObjectType === 'SEARCH_PROMO' || c?.advObjectType === 'ALL_SKU_PROMO') return 'cpo';
  return null;
}

export function parseOzonCampaigns(json: unknown): CampaignRow[] {
  const list: any[] = Array.isArray((json as any)?.list) ? (json as any).list : [];
  return list.filter(c => c?.id != null).map(c => ({
    mp: 'ozon' as const, id: String(c.id),
    name: c.title ?? null,
    status: OZ_STATUS[c.state] ?? c.state ?? null,
    status_code: null,
    payment: ozPayment(c),
    bid_type: c.productAutopilotStrategy ?? null,
    placements: c.placement ?? null,
    daily_limit: micro(c.dailyBudget), daily_limit_on: null, spent_today: null,
    weekly_budget: micro(c.weeklyBudget),
    created_at: c.createdAt ?? null, started_at: c.fromDate ?? null,
    raw: { advObjectType: c.advObjectType, state: c.state, budget: c.budget, productCampaignMode: c.productCampaignMode },
  }));
}

async function ozPerf(path: string, token: string): Promise<Response> {
  return fetchWithRetry(`${PERF_HOST}/${path}`, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }, { maxRetries: 1 });
}

async function syncOzonCampaigns(): Promise<string> {
  if (!process.env.OZON_PERF_CLIENT_ID || !process.env.OZON_PERF_CLIENT_SECRET) return 'Ozon: нет ключей Performance';
  const token = await getOzonPerfToken();
  const r = await ozPerf('api/client/campaign', token);
  if (!r.ok) return `Ozon кампании: ответ ${r.status}`;
  const all = parseOzonCampaigns(await r.json());
  const live = all.filter(c => OZ_LIVE.has((c.raw as any)?.state));
  const items: CampaignItemRow[] = [];
  let fetched = 0, failed = 0;
  // Товары и ставки — только у товарных кампаний «Оплата за клик». У «Оплаты за
  // заказ» товары живут в отдельном методе (search_promo), их добавим на этапе 1.
  // 14.10: было не больше 40 кампаний за проход — при 44 товарных часть терялась.
  // Лимит Performance — 100 000 запросов в сутки, полсотни запросов не в счёт.
  for (const c of live.filter(x => (x.raw as any)?.advObjectType === 'SKU')) {
    const products = await readOzonCampaignProducts(c.id, p => ozPerf(p, token));
    if (!products) { failed++; continue; }
    for (const p of products) {
      if (p?.sku == null) continue;
      items.push({
        campaign_id: c.id, sku: String(p.sku), title: p.title ?? null,
        bid_raw: p.bid == null ? null : String(p.bid),
        target_cir: numOrNull(p.targetCir), top_position: p.topPosition ?? null,
      });
    }
    fetched++;
  }
  saveCampaigns('ozon', live, items);
  const stats = await syncOzonStats(token, live.filter(x => (x.raw as any)?.advObjectType === 'SKU' && x.status !== 'planned').map(x => x.id))
    .catch(e => `статистика: сбой ${(e as Error).message.slice(0, 120)}`);
  const typeOf = new Map(all.map(c => [c.id, String((c.raw as any)?.advObjectType ?? '') || null]));
  const exp = await syncOzonExpense(token, typeOf).catch(e => `списания: сбой ${(e as Error).message.slice(0, 120)}`);
  return `Ozon: кампаний ${live.length} (всего ${all.length}), со ставками ${fetched}${failed ? `, не ответили ${failed}` : ''}, товаров ${items.length} · ${stats} · ${exp}`;
}

/** Сколько закрытых дней назад перечитываем списания: хватает на окно 30 дн «Цен» с запасом. */
const OZ_EXPENSE_DAYS = 35;

/**
 * Официальные списания Ozon по кампаниям и дням (statistics/expense/json, 21.12.2026).
 * Это сумма, которую Ozon сам считает расходом: деньги + бонусы + предоплата, по ВСЕМ
 * кампаниям, включая остановленные, архивные, «Оплату за заказ» и внешний трафик.
 * Метод синхронный, слот отчётов не занимает; один запрос на 35 дней.
 */
export function parseOzonExpense(json: unknown, typeOf: Map<string, string | null>): ExpenseDayRow[] {
  const rows: any[] = Array.isArray((json as any)?.rows) ? (json as any).rows : [];
  const n = (v: unknown) => num(typeof v === 'string' ? v.replace(/\s/g, '').replace(',', '.') : v);
  const acc = new Map<string, ExpenseDayRow>();
  for (const r of rows) {
    const id = r?.id != null ? String(r.id) : '';
    const date = String(r?.date ?? '').slice(0, 10);
    if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const spend = n(r.moneySpent) + n(r.bonusSpent) + n(r.prepaymentSpent);
    const key = `${id}|${date}`;
    const cur = acc.get(key) ?? { date, campaign_id: id, obj_type: typeOf.get(id) ?? null, title: r.title ?? null, spend: 0 };
    cur.spend += spend;
    acc.set(key, cur);
  }
  return [...acc.values()];
}

async function syncOzonExpense(token: string, typeOf: Map<string, string | null>): Promise<string> {
  const MSK = 3 * 3_600_000;
  const day = (back: number) => new Date(Date.now() + MSK - back * 86_400_000).toISOString().slice(0, 10);
  const from = day(OZ_EXPENSE_DAYS), to = day(1);
  const r = await ozPerf(`api/client/statistics/expense/json?dateFrom=${from}&dateTo=${to}`, token);
  if (!r.ok) return `списания: ответ ${r.status}`;
  const rows = parseOzonExpense(await r.json(), typeOf);
  // Пустой «успешный» ответ при прошлых списаниях за эти дни — сбой, а не правда:
  // не стираем 35 дней данных (замечание диспетчера API 21.12).
  if (!rows.length && readExpenseDays('ozon', from, to).rows.length) return 'списания: Ozon вернул пустой ответ — прошлые оставлены';
  saveExpenseDays('ozon', from, to, rows);
  return `списания ${from}…${to}: строк ${rows.length}`;
}

const OZ_PRODUCTS_PAGE = 100;

/**
 * Все товары кампании Ozon, постранично. Раньше читали только первую страницу
 * (100 товаров), а смена ставки шлёт Ozon ПОЛНЫЙ список — товары со второй
 * страницы выпали бы из кампании (прожарка 20.10.2026).
 * null — какая-то страница не ответила: неполному списку верить нельзя.
 */
export async function readOzonCampaignProducts(campaignId: string, get: (path: string) => Promise<Response>): Promise<any[] | null> {
  const out: any[] = [];
  for (let page = 1; page <= 100; page++) {
    const r = await get(`api/client/campaign/${encodeURIComponent(campaignId)}/v2/products?page=${page}&pageSize=${OZ_PRODUCTS_PAGE}`);
    if (!r.ok) return null;
    const j: any = await r.json().catch(() => null);
    if (!j) return null;
    const list: any[] = Array.isArray(j.products) ? j.products : [];
    out.push(...list);
    if (list.length < OZ_PRODUCTS_PAGE) return out;
  }
  return out;
}

/**
 * Разбор POST /api/client/statistics/products/sku: строки «кампания × товар × день».
 * Деньги здесь — рубли строкой (не миллионные доли), числа могут прийти с запятой.
 */
export function parseOzonSkuStats(json: unknown): StatDayRow[] {
  const rows: any[] = Array.isArray((json as any)?.rows) ? (json as any).rows : [];
  const n = (v: unknown) => num(typeof v === 'string' ? v.replace(/\s/g, '').replace(',', '.') : v);
  const acc = new Map<string, StatDayRow>();
  for (const r of rows) {
    const cid = r?.campaignId ?? r?.campaign_id;
    const date = String(r?.date ?? '').slice(0, 10);
    if (cid == null || r?.sku == null || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const key = `${cid}|${date}|${r.sku}`;
    const row = acc.get(key) ?? { date, campaign_id: String(cid), sku: String(r.sku), views: 0, clicks: 0, spend: 0, carts: 0, orders: 0, revenue: 0, avg_pos: null };
    row.views += n(r.views); row.clicks += n(r.clicks); row.spend += n(r.expense);
    row.carts += n(r.toCart); row.orders += n(r.orders); row.revenue += n(r.sales);
    acc.set(key, row);
  }
  return [...acc.values()];
}

/**
 * Статистика Ozon по кампаниям и товарам за вчера и сегодня. Метод синхронный
 * и, по спецификации, не расходует лимиты Performance; дальше вчерашнего дня
 * не отдаёт — история копится проходами (раз в 2 ч). Более старые дни по
 * товарам есть в РНП (отчёты Performance).
 */
async function syncOzonStats(token: string, ids: string[]): Promise<string> {
  if (!ids.length) return 'статистика: нет кампаний';
  const MSK = 3 * 3_600_000;
  const day = (back: number) => new Date(Date.now() + MSK - back * 86_400_000).toISOString().slice(0, 10);
  let rows = 0;
  let note = '';
  for (let i = 0; i < ids.length; i += 10) {
    const r = await fetchWithRetry(`${PERF_HOST}/api/client/statistics/products/sku`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ campaignIds: ids.slice(i, i + 10), dateFrom: day(1), dateTo: day(0) }),
    }, { maxRetries: 1 });
    if (!r.ok) { note = ` (ответ ${r.status} ${(await r.text().catch(() => '')).slice(0, 100)})`; continue; }
    const text = await r.text();
    let parsed: StatDayRow[] = [];
    try { parsed = parseOzonSkuStats(JSON.parse(text)); } catch { /* ниже */ }
    if (!parsed.length && text.length > 20 && !note) note = ` (не разобран: ${text.slice(0, 160)})`;
    rows += saveStatDays('ozon', parsed);
  }
  return `статистика: строк ${rows}${note}`;
}

// ─── Точка входа ─────────────────────────────────────────────────────────────

let running: Promise<string[]> | null = null;

/** Синхронизировать хранилище рекламы. Повторный вызов во время работы ждёт текущий. */
export function syncAds(): Promise<string[]> {
  if (running) return running;
  running = (async () => {
    const out: string[] = [];
    for (const [name, step] of [
      ['wb', syncWbCampaigns], ['wb-stats', async () => ingestWbFullstats()], ['wb-pos', syncWbPositions], ['ozon', syncOzonCampaigns],
    ] as [string, () => Promise<string>][]) {
      try { out.push(await step()); } catch (e) { out.push(`${name}: сбой — ${(e as Error).message}`); }
    }
    adsMetaSet('last_sync', JSON.stringify({ at: Date.now(), result: out }));
    return out;
  })().finally(() => { running = null; });
  return running;
}

export function lastAdsSync(): { at: number; result: string[] } | null {
  const v = adsMetaGet('last_sync');
  if (!v) return null;
  try { return JSON.parse(v); } catch { return null; }
}
