/**
 * Сценарий competitor_watch — Агент 3 «Реклама»: конкуренты и позиции из аналитики
 * кабинетов (14.10.2026). Запросы и форматы — docs/ads-system/КАБИНЕТЫ_ДАННЫЕ_2026-10-14.md.
 *
 * Как ozon_reviews: открываем страницу раздела аналитики в профиле агента и делаем
 * ТЕ ЖЕ запросы чтения, что делает сама страница. Никаких кликов и записей.
 *
 *   WB   «Поисковые запросы: ваши товары» — средняя позиция, показы, CTR, заказы по
 *        каждой нашей карточке (7 дней против прошлых 7) и факторы ранжирования;
 *        «Сравнение карточек» — список наборов «наш товар + конкуренты», лимит и
 *        отчёты (30 дней) по наборам, которые открываются бесплатно (status.available).
 *        Платное открытие (wb_comparisons_month_limit, 130/мес) — когда будет снят
 *        запрос создания сравнения; истёкшие наборы кабинет без списания не отдаёт.
 *        Аналитика WB требует заголовков сессии (authorizev3, seller-lk): берём их
 *        из собственного запроса страницы, держим только в памяти, никуда не пишем.
 *   Ozon «Товары на Ozon» по нашим категориям (топ-50 по выручке за неделю) и
 *        «Конкурентная позиция» (наше место среди продавцов, ближайший конкурент);
 *        тот же отчёт по каждому привязанному конкуренту и нашему товару — фильтр по SKU
 *        без категорий, за 7 и за 28 дней (bySku).
 *   Обе  карточки конкурентов, привязанных к нашим товарам (params.watch — сервер
 *        заполняет при выдаче), и наших товаров (params.ours) на витрине покупателя.
 *
 * Этапы (shared/agents SCENARIO_STAGES.competitor_watch): open_cabinet → collect → ingest
 */
import type { Page } from 'playwright-core';
import { SCENARIO_STAGES, type AgentSettings, type AgentTask } from '../../../shared/agents';
import * as api from '../api';
import { newPage, sleep, randBetween, looksLikeChallenge } from '../chrome';

const STAGES = SCENARIO_STAGES.competitor_watch;
const WB_PAGE = 'https://seller.wildberries.ru/search-analytics/my-search-queries';
const OZ_PAGE = 'https://seller.ozon.ru/app/analytics/what-to-sell/ozon-bestsellers';

function stage(i: number, message: string, extra: Partial<{ items_done: number; items_total: number }> = {}) {
  return { stage: STAGES[i].stage, stage_index: i + 1, stages_total: STAGES.length, message, ...extra };
}

/** Открыть страницу кабинета; false — капча или нет входа (задание уже завершено с паузой площадки). */
async function openCabinet(task: AgentTask, page: Page, url: string, allow: RegExp, mp: 'wb' | 'ozon', settings: AgentSettings): Promise<boolean> {
  await sleep(randBetween(settings.page_pause_ms));
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await sleep(7000);
  const cur = page.url();
  const body = await page.evaluate('document.body ? document.body.innerText.slice(0, 4000) : ""').catch(() => '') as string;
  if (looksLikeChallenge(cur, body)) {
    await api.fail(task.id, { error: `${mp === 'wb' ? 'WB' : 'Ozon'} показал проверку «не робот» — стоп`, retryable: false, pause: { marketplace: mp, reason: 'captcha' } });
    return false;
  }
  if (!allow.test(cur)) {
    await api.fail(task.id, {
      error: `Нет входа в кабинет ${mp === 'wb' ? 'seller.wildberries.ru' : 'seller.ozon.ru'} в профиле агента (открылось ${cur.slice(0, 80)}). Войдите один раз в окне Chrome агента.`,
      retryable: false, pause: { marketplace: mp, reason: 'login_required' },
    });
    return false;
  }
  return true;
}

// Код для page.evaluate — строками: tsx оборачивает вложенные функции в __name(), которой нет в странице.
const WB_COLLECT = (auth: Record<string, string>) => `(async (A) => {
  const H = 'https://seller-content.wildberries.ru/ns/analytics-api/content-analytics/api';
  const j = async (u, body) => {
    const r = await fetch(H + u, { method: body ? 'POST' : 'GET', credentials: 'include', headers: Object.assign({}, A, { 'Content-Type': 'application/json' }), body: body ? JSON.stringify(body) : undefined });
    const t = await r.text();
    let json = null; try { json = JSON.parse(t); } catch (e) {}
    return { status: r.status, json: json, error: r.ok ? null : (u + ' ' + r.status + ' ' + t.slice(0, 120)) };
  };
  const d = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const errors = [];
  const rep = await j('/v3/search-report/report', { currentPeriod: { start: d(7), end: d(1) }, pastPeriod: { start: d(14), end: d(8) },
    nmIds: [], subjectIds: [], brandNames: [], tagIds: [], orderBy: { field: 'openCard', mode: 'desc' }, positionCluster: 'all',
    includeSubstitutedSKUs: true, includeSearchTexts: true });
  if (rep.error) errors.push(rep.error);
  const data = rep.json && rep.json.data || null;
  const nmIds = [];
  for (const g of (data && data.groups) || []) for (const it of g.items || []) if (it.nmId) nmIds.push(it.nmId);
  let reco = null;
  if (nmIds.length) {
    const r = await j('/v2/search-report/table/recommendations', { currentPeriod: { start: d(7), end: d(1) }, nmIDs: nmIds.slice(0, 200) });
    if (r.error) errors.push(r.error); else reco = r.json && r.json.data && r.json.data.recommendations || null;
  }
  const lim = await j('/v1/competitor-comparison/limits');
  if (lim.error) errors.push(lim.error);
  // История наборов — постранично (по 50): при 50+ товарах наборов больше одной страницы.
  const hist = { json: { data: [] }, error: null };
  for (let off = 0; off < 500; off += 50) {
    const h = await j('/v1/competitor-comparison/history', { orderBy: { field: 'date', mode: 'desc' }, limit: 50, offset: off });
    if (h.error) { errors.push(h.error); break; }
    const page = (h.json && h.json.data) || [];
    hist.json.data.push(...page);
    if (page.length < 50) break;
    await new Promise(r => setTimeout(r, 800 + Math.random() * 700));
  }
  // Отчёты сравнений: только наборы со status.available — их открытие лимит не тратит
  // (проверено 14.10: счётчик comparisonsThisMonth не меняется). Истёкший набор кабинет
  // не отдаёт без списания (RequiresLimitCharge) — такие не трогаем.
  const compDetails = [];
  // Открытый набор живёт 3–4 дня — читаем все открытые за ночь (до 80, ≈2–3 с на набор).
  const sets = ((hist.json && hist.json.data) || []).filter(h => h && h.status && h.status.available).slice(0, 80);
  for (const h of sets) {
    const scope = (h.nms || []).map(n => n.nmID);
    // Период — целые дни до дня создания набора (29.10.2026): набор от пятницы — с прошлой пятницы по четверг.
    // Привязка к дате набора, а не к сегодня: ночные перечитывания дают ту же неделю, цифры не «уезжают».
    const ad = n => h.date ? new Date(Date.parse(h.date + 'T00:00:00Z') - n * 86400000).toISOString().slice(0, 10) : d(n);
    const q = { limit: 5, offset: 0, orderBy: { field: 'frequency', mode: 'desc', nmID: scope[0] }, scopeNmIDs: scope };
    let per30 = { start: ad(30), end: ad(1) }, per7 = { start: ad(7), end: ad(1) };
    let r = await j('/v4/competitor-comparison/nms/detail', { period: per30, id: h.ID, searchQueriesRequest: q, sizeDetails: true });
    if (!(r.json && !r.json.error && r.json.data)) {
      // Наборы до 29.10 созданы на период «по день создания» — для них прежний период.
      await new Promise(r => setTimeout(r, 1500 + Math.random() * 1000));
      per30 = { start: d(29), end: d(0) }; per7 = { start: d(6), end: d(0) };
      r = await j('/v4/competitor-comparison/nms/detail', { period: per30, id: h.ID, searchQueriesRequest: q, sizeDetails: true });
    }
    const det = r.json && !r.json.error && r.json.data;
    if (!det) { errors.push(r.error || ('сравнение ' + h.date + ': ' + JSON.stringify(r.json && r.json.additionalErrors || '').slice(0, 120))); continue; }
    const c = x => x && typeof x === 'object' ? x.current : x;
    const dy = x => x && typeof x === 'object' ? x.dynamics : null;
    const mapQuery = q => ({ text: q.text, freq: c(q.frequency), nms: (q.nms || []).map(n => ({ nmId: n.nmId, shown: typeof n.isShownInSearch === 'boolean' ? n.isShownInSearch : null, pos: c(n.avgPosition), open: c(n.openCard), cart: c(n.addToCart), orders: c(n.orders) })) });
    // Отчёт «Показатели» как в кабинете (27.10.2026): только значения WB, без пересчётов; нет поля — null.
    const cv = x => x == null ? null : typeof x === 'object' && 'current' in x ? (x.current == null ? null : x.current) : x;
    const rep = p => ({ created: p.nmCreated || null, brand: p.brandName || null, cardRating: p.isCardRated === false ? null : cv(p.nmRating),
      fbRating: cv(p.feedbacksRating), fbCount: cv(p.feedbacksCount), minPrice: cv(p.minPrice), delivery: cv(p.timeToReady), avgPos: cv(p.avgPosition),
      ads: typeof p.inAdvertising === 'boolean' ? p.inAdvertising : null, promo: p.promo ? (p.promo.inPromo ? (p.promo.promoNames || []) : []) : null, subst: !!p.isSubstitutedSKU,
      views: cv(p.viewCount), open: cv(p.openCard), ctr: cv(p.CTR), cart: cv(p.addToCart), toCart: cv(p.openToCart), orders: cv(p.orders), toOrder: cv(p.cartToOrder),
      buyouts: cv(p.buyoutCount), buyoutPct: cv(p.buyoutPercent), cancels: cv(p.cancelCount) });
    compDetails.push({ id: h.ID, date: h.date, per30: per30, per7: per7,
      nms: (det.commonParams || []).map(p => ({ nmId: p.nmId, name: p.nmName, brand: p.brandName, photo: p.mainPhoto,
        minPrice: p.minPrice, medianPrice: p.medianPrice, rating: p.feedbacksRating, feedbacks: c(p.feedbacksCount),
        avgPos: c(p.avgPosition), avgPosDyn: dy(p.avgPosition), openCard: c(p.openCard), orders: c(p.orders), ordersDyn: dy(p.orders),
        ctr: c(p.CTR), views: c(p.viewCount), buyoutPercent: c(p.buyoutPercent), inAds: !!p.inAdvertising, inPromo: !!(p.promo && p.promo.inPromo), rep: rep(p) })),
      queries: (det.searchQueries || []).map(mapQuery) });
    // Больше запросов набора и цифры по каждой карточке (31.10.2026, «Ведение карточек»). Открытый набор лимит не тратит.
    await new Promise(r => setTimeout(r, 1200 + Math.random() * 1000));
    const rq = await j('/v4/competitor-comparison/nms/detail', { period: per30, id: h.ID, searchQueriesRequest: Object.assign({}, q, { limit: 30 }), sizeDetails: true });
    const dq = rq.json && !rq.json.error && rq.json.data;
    if (dq && (dq.searchQueries || []).length) compDetails[compDetails.length - 1].queries = dq.searchQueries.map(mapQuery);
    else errors.push('сравнение ' + h.date + ': расширенные запросы не получены');
    // Тот же набор за 7 дней (26.10.2026: сравнения раз в неделю — «неделя к неделе»). Период лимит не тратит.
    await new Promise(r => setTimeout(r, 1200 + Math.random() * 1000));
    const body7 = { period: per7, id: h.ID, searchQueriesRequest: q, sizeDetails: true };
    let r7 = await j('/v4/competitor-comparison/nms/detail', body7);
    // 27.10.2026: второй запрос подряд кабинет иногда не отдаёт — одна повторная попытка через паузу.
    if (!(r7.json && !r7.json.error && r7.json.data)) {
      await new Promise(r => setTimeout(r, 4000 + Math.random() * 2000));
      r7 = await j('/v4/competitor-comparison/nms/detail', body7);
    }
    const det7 = r7.json && !r7.json.error && r7.json.data;
    if (!det7) errors.push('сравнение ' + h.date + ' за 7 дней: ' + (r7.error || JSON.stringify(r7.json && (r7.json.additionalErrors || r7.json.errorText) || '').slice(0, 120)));
    if (det7) compDetails[compDetails.length - 1].nms7 = (det7.commonParams || []).map(p => ({ nmId: p.nmId,
      avgPos: c(p.avgPosition), openCard: c(p.openCard), orders: c(p.orders), ordersDyn: dy(p.orders), ctr: c(p.CTR), ctrDyn: dy(p.CTR), views: c(p.viewCount),
      addToCart: c(p.addToCart), inAds: !!p.inAdvertising, inPromo: !!(p.promo && p.promo.inPromo), rep: rep(p) }));
    await new Promise(r => setTimeout(r, 1500 + Math.random() * 1500));
  }
  // Позиция и воронка каждой нашей карточки за вчера и позавчера — отчёт за один день
  // (для советника по продажам: «позиция упала 6 → 14», 15.10.2026).
  const daily = [];
  for (const n of [1, 2]) {
    const r = await j('/v3/search-report/report', { currentPeriod: { start: d(n), end: d(n) }, pastPeriod: { start: d(n + 1), end: d(n + 1) },
      nmIds: [], subjectIds: [], brandNames: [], tagIds: [], orderBy: { field: 'openCard', mode: 'desc' }, positionCluster: 'all',
      includeSubstitutedSKUs: true, includeSearchTexts: false });
    if (r.error) errors.push(r.error); else daily.push({ date: d(n), report: r.json && r.json.data || null });
    await new Promise(r => setTimeout(r, 1200 + Math.random() * 1000));
  }
  return { period: { start: d(7), end: d(1) }, report: data, recommendations: reco, daily: daily,
    comparisons: { limits: lim.json && lim.json.data || null, history: hist.json && hist.json.data || null }, compDetails: compDetails, errors: errors };
})(${JSON.stringify(auth)})`;

// Создать сравнения «Сравнение карточек» WB (26.10.2026, запуск менеджером из «Конкурентов»).
// Как это делает сама страница кабинета (записано 26.10.2026, когда владелец создал сравнение
// в окне Chrome агента; догадка про v3 с startDate/endDate дала 400 invalidRequestBody):
// POST v4/competitor-comparison/nms {period, nmIDs, searchQueriesRequest, sizeDetails} без id
// набора — WB формирует отчёт и списывает 1 сравнение из лимита;
// набор 72 часа открывается бесплатно (его потом читает WB_COLLECT). Те же артикулы в пределах
// 72 часов лимит повторно не тратят (availableWithoutCharge в limits).
const WB_CREATE = (auth: Record<string, string>, sets: { key: string; nmIDs: number[] }[]) => `(async (A, SETS) => {
  const H = 'https://seller-content.wildberries.ru/ns/analytics-api/content-analytics/api';
  const d = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const out = [];
  for (const s of SETS) {
    let res = { key: s.key, nmIDs: s.nmIDs, id: null, ok: false, error: null };
    try {
      const r = await fetch(H + '/v4/competitor-comparison/nms', { method: 'POST', credentials: 'include',
        headers: Object.assign({}, A, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ period: { start: d(30), end: d(1) }, nmIDs: s.nmIDs,
          searchQueriesRequest: { limit: 5, offset: 0, orderBy: { field: 'frequency', mode: 'desc', nmID: s.nmIDs[0] }, scopeNmIDs: s.nmIDs },
          sizeDetails: true }) });
      const t = await r.text();
      let j = null; try { j = JSON.parse(t); } catch (e) {}
      const data = j && (j.data || j);
      // Номер набора — из ответа; если его там нет, сервер найдёт набор в истории по составу карточек.
      if (r.ok && data && !(j && j.error)) { res.id = data.ID || data.id || null; res.ok = true; }
      else {
        const keys = ((j && j.additionalErrors && j.additionalErrors.errors) || []).map(e => e.trKey).filter(Boolean);
        res.error = r.status + ' ' + (keys.join(', ') || (j && j.errorText) || t.slice(0, 160));
      }
    } catch (e) { res.error = 'обрыв связи: ' + e.message; }
    out.push(res);
    // Лимит кончился — дальше не пробуем.
    if (res.error && /[Ll]imit/.test(res.error)) break;
    await new Promise(r => setTimeout(r, 3000 + Math.random() * 2000));
  }
  return out;
})(${JSON.stringify(auth)}, ${JSON.stringify(sets)})`;

// Набор с теми же карточками, созданный за последние 3 часа (04.12.2026): после перезагрузки страницы
// не знаем, дошёл ли запрос до WB, — сначала ищем набор в истории, чтобы не списать лимит дважды.
const WB_FIND_RECENT = (auth: Record<string, string>, nmIDs: number[]) => `(async (A, NMS) => {
  const r = await fetch('https://seller-content.wildberries.ru/ns/analytics-api/content-analytics/api/v1/competitor-comparison/history', {
    method: 'POST', credentials: 'include', headers: Object.assign({}, A, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ orderBy: { field: 'date', mode: 'desc' }, limit: 20, offset: 0 }) });
  if (!r.ok) return null;
  const j = await r.json().catch(() => null);
  const want = NMS.map(Number).sort((a, b) => a - b).join(',');
  for (const h of (j && j.data) || []) {
    const have = (h.nms || []).map(n => Number(n.nmID)).sort((a, b) => a - b).join(',');
    const t = Date.parse(h.date);
    const recent = Number.isFinite(t) ? Date.now() - t < 3 * 3600000 : String(h.date || '').slice(0, 10) === new Date().toISOString().slice(0, 10);
    if (have === want && recent) return h.ID || h.id || 'найден в истории';
  }
  return null;
})(${JSON.stringify(auth)}, ${JSON.stringify(nmIDs)})`;

/** Ошибка из-за того, что страница кабинета перезагрузилась посреди запроса (после включения ПК / возврата сети). */
const NAV_ERR = /Execution context was destroyed|because of a navigation|Target (page, context or browser )?(has been )?closed|frame was detached/i;

/**
 * Создать сравнения по одному набору (04.12.2026). Раньше все наборы создавались одним вызовом, и перезагрузка
 * страницы сразу после старта агента роняла их все (20.11 и 04.12). Теперь: ждём, пока страница успокоится;
 * при обрыве из-за перезагрузки — ждём ещё, проверяем историю (не создан ли уже) и пробуем снова, до 3 раз.
 */
async function wbCreateCompares(task: AgentTask, page: Page, getAuth: () => Record<string, string> | null, compare: { key: string; nmIDs: number[] }[]): Promise<any[]> {
  await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
  await sleep(3000);
  const out: any[] = [];
  for (const s of compare) {
    let res: any = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try { res = ((await page.evaluate(WB_CREATE(getAuth() ?? {}, [s]))) as any[])[0]; }
      catch (e) { res = { key: s.key, nmIDs: s.nmIDs, id: null, error: (e as Error).message.slice(0, 160) }; }
      if (!res?.error || !NAV_ERR.test(String(res.error)) || attempt === 3) break;
      await api.log(task.id, 'warn', `сравнение ${s.key}: страница кабинета перезагрузилась — жду и пробую снова (попытка ${attempt + 1} из 3)`);
      await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
      await sleep(8000);
      const found = await page.evaluate(WB_FIND_RECENT(getAuth() ?? {}, s.nmIDs)).catch(() => null);
      if (found) { res = { key: s.key, nmIDs: s.nmIDs, id: typeof found === 'number' || /^d+$/.test(String(found)) ? found : null, ok: true, error: null }; break; }
    }
    out.push(res);
    if (res?.error && /[Ll]imit/.test(String(res.error))) break;
  }
  return out;
}

// Показы карточек WB по дням (26.10.2026, для CTR в РНП): «Воронка продаж» кабинета
// (v1/sales-funnel/report). В открытом API показов нет. Отчёт отдаёт не больше 50 товаров
// и пагинацию не понимает, поэтому список товаров передаём сами пачками по 50 — так сумма
// по товарам сходится с итогом дня (проверено 24.10: 44 210 против 44 211). День засчитываем,
// только если ответили все пачки, иначе сервер записал бы неполные показы.
const WB_FUNNEL_VIEWS = (auth: Record<string, string>, nms: number[], days: string[]) => `(async (A, NMS, DAYS) => {
  const U = 'https://seller-content.wildberries.ru/ns/analytics-api/content-analytics/api/v1/sales-funnel/report';
  const prev = d => new Date(Date.parse(d + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
  const out = [], errors = [];
  for (const day of DAYS) {
    const items = [];
    let ok = true;
    for (let i = 0; i < NMS.length && ok; i += 50) {
      const body = { currentPeriod: { start: day, end: day }, prevPeriod: { start: prev(day), end: prev(day) }, subjects: [], brands: [],
        nms: NMS.slice(i, i + 50), tagIds: [], skipDeletedNm: false, orderBy: { field: 'orders', mode: 'desc' } };
      try {
        const r = await fetch(U, { method: 'POST', credentials: 'include', headers: Object.assign({}, A, { 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
        const t = await r.text();
        if (!r.ok) { ok = false; errors.push('показы WB ' + day + ' ' + r.status + ' ' + t.slice(0, 100)); break; }
        const data = JSON.parse(t).data;
        for (const g of (data && data.groups) || []) for (const it of g.itemsGroup || []) {
          items.push({ nmId: it.nmId, views: it.viewCount && it.viewCount.current, open: it.openCard && it.openCard.current });
        }
      } catch (e) { ok = false; errors.push('показы WB ' + day + ': ' + String(e).slice(0, 100)); }
      await new Promise(r => setTimeout(r, 1200 + Math.random() * 800));
    }
    if (ok) out.push({ date: day, items: items });
  }
  return { days: out, errors: errors };
})(${JSON.stringify(auth)}, ${JSON.stringify(nms)}, ${JSON.stringify(days)})`;

// Карточки WB на витрине пачкой — повтор собственного запроса страницы товара
// (/__internal/card/cards/v4/detail) с нашими номерами. Цены там в копейках.
const WB_CARDS = (url: string, headers: Record<string, string>, ids: number[]) => `(async (U, H, IDS) => {
  const out = [], errors = [], asked = [];
  for (let i = 0; i < IDS.length; i += 40) {
    const u = U.replace(/([?&])nm=[^&]*/, '$1nm=' + IDS.slice(i, i + 40).join(';'));
    try {
      const r = await fetch(u, { credentials: 'include', headers: H });
      if (!r.ok) { errors.push('витрина WB ' + r.status); continue; }
      const j = await r.json();
      asked.push(...IDS.slice(i, i + 40));
      for (const p of (j.products || (j.data && j.data.products) || [])) {
        const sz = (p.sizes || []).find(s => s.price) || {};
        out.push({ id: p.id, name: p.name, brand: p.brand, supplier: p.supplier, rating: p.reviewRating, feedbacks: p.feedbacks,
          price: sz.price ? Math.round(sz.price.product / 100) : null, basic: sz.price ? Math.round(sz.price.basic / 100) : null, qty: p.totalQuantity });
      }
    } catch (e) { errors.push('витрина WB: ' + e.message); }
    await new Promise(r => setTimeout(r, 1500 + Math.random() * 1000));
  }
  // Номера из ответивших пачек, которых витрина не вернула, — карточка покупателю не показывается
  // (скрыта, заблокирована или недоступна для адреса доставки браузера агента).
  const got = new Set(out.map(c => Number(c.id)));
  return { cards: out, errors: errors, notShown: asked.filter(id => !got.has(Number(id))) };
})(${JSON.stringify(url)}, ${JSON.stringify(headers)}, ${JSON.stringify(ids)})`;

/** WB: открыть страницу первого товара на витрине, взять заголовки её запроса карточки и снять все номера. */
async function wbShowcaseCards(page: Page, ids: number[]): Promise<{ cards: any[]; errors: string[]; notShown?: number[] }> {
  if (!ids.length) return { cards: [], errors: [] };
  let req: { url: string; headers: Record<string, string> } | null = null;
  page.on('request', rq => {
    if (req || !/__internal\/card\/cards\/v4\/detail/.test(rq.url())) return;
    void rq.allHeaders().then(h => {
      if (req) return;
      const keep: Record<string, string> = {};
      for (const [k, v] of Object.entries(h)) if (!/^(:|host|cookie|content-length|accept-encoding|connection|sec-|user-agent|referer)/i.test(k)) keep[k] = v;
      req = { url: rq.url(), headers: keep };
    }).catch(() => {});
  });
  await page.goto(`https://www.wildberries.ru/catalog/${ids[0]}/detail.aspx`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  for (let i = 0; i < 15 && !req; i++) await sleep(1000);
  if (!req) return { cards: [], errors: ['витрина WB не сделала запрос карточки — карточки конкурентов не сняты'] };
  const r = req as { url: string; headers: Record<string, string> };
  return await page.evaluate(WB_CARDS(r.url, r.headers, ids)) as { cards: any[]; errors: string[]; notShown: number[] };
}

/** Ozon: карточки по SKU через страничный API витрины (как у покупателя). Цены — строки «1 528 ₽». */
// Пауза между карточками витрины Ozon: это запрос JSON страницы, а не открытие страницы, — 1,5–3,5 с
// вместо общих 3–8 с (20.10: 137 карточек шли ~12 мин, кнопка «Обновить сейчас» крутилась слишком долго).
const OZ_CARD_PAUSE: [number, number] = [1500, 3500];

async function ozonShowcaseCards(page: Page, ids: number[], settings: AgentSettings, onStep?: (done: number) => Promise<unknown>): Promise<{ cards: any[]; errors: string[]; notShown: number[] }> {
  const cards: any[] = [], errors: string[] = [], notShown: number[] = [];
  const pause: [number, number] = [Math.min(settings.page_pause_ms[0], OZ_CARD_PAUSE[0]), Math.min(settings.page_pause_ms[1], OZ_CARD_PAUSE[1])];
  let n = 0;
  const rub = (s: unknown) => { const n = Number(String(s ?? '').replace(/[^\d,.]/g, '').replace(',', '.')); return Number.isFinite(n) && n > 0 ? Math.round(n) : null; };
  const pick = (ws: Record<string, string>, re: RegExp): any => {
    const k = Object.keys(ws).find(x => re.test(x));
    if (!k) return null;
    try { return JSON.parse(ws[k]); } catch { return null; }
  };
  for (const sku of ids) {
    try {
      const r = await page.context().request.get(`https://www.ozon.ru/api/entrypoint-api.bx/page/json/v2?url=${encodeURIComponent(`/product/${sku}/`)}`, { timeout: 30_000 });
      // 404 — товара нет на витрине (скрыт, снят с продажи или не продаётся в регионе браузера агента)
      if (r.status() === 404) { notShown.push(sku); continue; }
      if (!r.ok()) { errors.push(`витрина Ozon ${sku}: ${r.status()}`); if (r.status() === 403 || r.status() === 429) break; continue; }
      const j: any = await r.json();
      const ws: Record<string, string> = j?.widgetStates ?? {};
      const price = pick(ws, /^webPrice-/), head = pick(ws, /^webProductHeading-/), score = pick(ws, /^webReviewProductScore-/),
        sticky = pick(ws, /^webStickyProducts-/), sale = pick(ws, /^webSale-/);
      // Страница ответила, но без заголовка и цены товара — вместо карточки «товар не найден» или подборка.
      if (!head && !price && !sticky) { notShown.push(sku); continue; }
      cards.push({
        id: sku, name: head?.title ?? sticky?.name ?? '', seller: sticky?.seller?.name ?? '', photo: sticky?.coverImageUrl ?? '',
        price: rub(price?.cardPrice) ?? rub(price?.price), priceNoCard: rub(price?.price), originalPrice: rub(price?.originalPrice),
        rating: score?.totalScore ?? null, reviews: score?.reviewsCount ?? null, available: price?.isAvailable ?? sale?.offer?.isAvailable ?? null,
      });
    } catch (e) { errors.push(`витрина Ozon ${sku}: ${(e as Error).message.slice(0, 80)}`); }
    if (onStep && ++n % 20 === 0) await onStep(n).catch(() => {});
    await sleep(randBetween(pause));
  }
  return { cards, errors, notShown };
}

const OZ_COLLECT = (companyId: string, ourCats: string[]) => `(async (CID, OUR) => {
  const HD = { 'Content-Type': 'application/json', 'x-o3-app-name': 'seller-ui', 'x-o3-company-id': CID, 'x-o3-language': 'ru' };
  const j = async (u, body) => {
    const r = await fetch(u, { method: 'POST', credentials: 'include', headers: HD, body: JSON.stringify(body) });
    const t = await r.text();
    let json = null; try { json = JSON.parse(t); } catch (e) {}
    return { status: r.status, json: json, error: r.ok ? null : (u.replace(/^https:\\/\\/[^/]+/, '') + ' ' + r.status + ' ' + t.slice(0, 120)) };
  };
  const errors = [];
  // Категории — типы наших товаров по выручке (даёт сервер). get_categories кабинета
  // возвращает сохранённый фильтр страницы, а не ассортимент, — только запасной вариант.
  let cats = OUR.slice(0, 8);
  if (!cats.length) {
    const c = await j('/api/site/seller-analytics/what_to_sell/get_categories', { seller_id: CID });
    if (c.error) errors.push(c.error);
    cats = (c.json && c.json.categoryIds || []).slice(0, 8);
  }
  const markets = [];
  for (const cat of cats) {
    const w = await j('https://api.seller.ozon.ru/api/site/seller-analytics/what_to_sell/data/v3',
      { limit: '50', offset: '0', filter: { stock: 'any_stock', period: 'weekly', categories: [cat] }, sort: { key: 'sum_gmv_desc' } });
    if (w.error) { errors.push(w.error); continue; }
    markets.push({ category3Id: cat, items: w.json && w.json.items || [], benchmark: w.json && w.json.benchmark || null, updateDate: w.json && w.json.updateDate || null });
    await new Promise(r => setTimeout(r, 1500 + Math.random() * 1500));
  }
  const c2 = [];
  for (const m of markets) for (const it of m.items) if (it.category2Id && c2.indexOf(it.category2Id) < 0) { c2.push(it.category2Id); break; }
  const d = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10) + 'T00:00:00Z';
  const positions = [];
  for (const id of c2.slice(0, 6)) {
    const body = { date_from: d(28), date_to: d(1), filter: { category: { level: '2', id: id } }, group_by: 'day', metric: 'revenue' };
    const p = await j('/api/site/analytics-competitive-pos/analytics/competitive_position', body);
    const ch = await j('/api/site/analytics-competitive-pos/analytics/competitive_position/chart_revenue', body);
    if (p.error) errors.push(p.error);
    if (ch.error) errors.push(ch.error);
    positions.push({ category2Id: id, days: p.json && p.json.data || [], chart: ch.json && ch.json.data || null });
    await new Promise(r => setTimeout(r, 1000 + Math.random() * 1000));
  }
  return { categories: cats, markets: markets, positions: positions, errors: errors };
})(${JSON.stringify(companyId)}, ${JSON.stringify(ourCats)})`;

// «Товары на Ozon» по конкретным SKU — как поле «Название или SKU» на странице (20.10.2026).
// Несколько SKU через пробел страница шлёт как текст поиска (filter.name) — так и делаем,
// пачками по 10: проверено, 92 конкурента → 84 найдено за 10 запросов. Поиск по тексту иногда
// теряет карточку, поэтому ненайденные добираем по одной (filter.sku — одно число; список
// через запятую или пробел в sku кабинет обрезает до первого, 100+ SKU в name → 404).
const OZ_BY_SKU = (companyId: string, skus: number[]) => `(async (CID, SKUS) => {
  const HD = { 'Content-Type': 'application/json', 'x-o3-app-name': 'seller-ui', 'x-o3-company-id': CID, 'x-o3-language': 'ru' };
  const out = { weekly: [], monthly: [] }, errors = [];
  let stop = false;
  // 20.10: один запрос из многих иногда обрывается («Failed to fetch») — раньше это роняло всё задание.
  // Повторяем до 2 раз с паузой; не вышло — пропускаем этот запрос и идём дальше.
  let netFails = 0;
  const ask = async (filter) => {
    let r = null;
    for (let t = 0; t < 3 && !r; t++) {
      try {
        r = await fetch('https://api.seller.ozon.ru/api/site/seller-analytics/what_to_sell/data/v3', { method: 'POST', credentials: 'include', headers: HD,
          body: JSON.stringify({ limit: '50', offset: '0', filter: filter, sort: { key: 'sum_gmv_desc' } }) });
      } catch (e) {
        netFails++;
        await new Promise(r => setTimeout(r, 4000 + t * 4000));
      }
    }
    await new Promise(r => setTimeout(r, 1000 + Math.random() * 800));
    if (!r) { errors.push('товары Ozon по SKU: обрыв связи 3 раза подряд'); if (netFails > 15) stop = true; return []; }
    if (r.status === 404) return [];
    if (!r.ok) {
      errors.push('товары Ozon по SKU: ' + r.status);
      if (r.status === 429 || r.status === 403) stop = true;
      return [];
    }
    let j = null; try { j = await r.json(); } catch (e) {}
    return (j && j.items) || [];
  };
  for (const period of ['weekly', 'monthly']) {
    const got = new Map();
    for (let i = 0; i < SKUS.length && !stop; i += 10) {
      const part = SKUS.slice(i, i + 10).map(String);
      for (const x of await ask({ stock: 'any_stock', period: period, name: part.join(' ') })) if (part.indexOf(String(x.sku)) >= 0) got.set(String(x.sku), x);
    }
    for (const s of SKUS.map(String)) {
      if (stop) break;
      if (got.has(s)) continue;
      const x = (await ask({ stock: 'any_stock', period: period, sku: s })).find(x => String(x.sku) === s);
      if (x) got.set(s, x);
    }
    out[period] = [...got.values()];
  }
  return { bySku: out, errors: errors, netFails: netFails };
})(${JSON.stringify(companyId)}, ${JSON.stringify(skus)})`;

/**
 * «Видимость в поиске» → «Что влияет на место в поиске» по закреплённым карточкам (01.11.2026). Только чтение.
 * Значения кабинет отдаёт текстом («84,90», «1 998 ₽»), поэтому разбираем их здесь.
 */
async function ozonVisibility(task: AgentTask, page: Page, cid: string, data: any): Promise<void> {
  const plan = Array.isArray(task.params.visibility) ? task.params.visibility as any[] : [];
  const total = plan.reduce((n, p) => n + (p.queries?.length ?? 0), 0);
  if (!total) return;
  await api.progress(task.id, stage(1, `Видимость в поиске: ${total} запросов`), true);
  // tsx оборачивает функции внутри evaluate в __name(), а на странице кабинета такого помощника нет.
  await page.evaluate('globalThis.__name = globalThis.__name || (f => f)');
  const rows: any[] = [];
  let done = 0, failed = 0;
  outer: for (const p of plan) for (const query of p.queries as string[]) {
    let r: any = null;
    // Ozon иногда отдаёт пустую выдачу по запросу, где минуту назад были данные: пробуем ещё два раза.
    for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await page.waitForTimeout(8000);
    try {
      r = await page.evaluate(async (a: any) => {
        const res = await fetch('/api/search-query-analytics/v2/external/explanation_by_id', {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json', 'x-o3-company-id': a.cid, 'x-o3-app-name': 'seller-ui' },
          body: JSON.stringify({ sellerId: a.cid, query: a.query, skus: [a.sku], sortOption: { headerKey: 'position', direction: 'SortDirectionAscending' }, coordinates: a.region, itemsPerPage: '36', pageNumber: '1', onlyCurSellerItems: false, applicationScope: 'SCOPE_BIG_OZON' }),
        });
        if (!res.ok) return { status: res.status };
        const j = await res.json();
        const numOf = (s: any) => { const m = String(s ?? '').replace(/\s/g, '').replace(',', '.').match(/\d+(\.\d+)?/); return m ? Number(m[0]) : null; };
        const keys = (j.headers ?? []).map((h: any) => h.key);
        const parse = (it: any) => {
          const of = (k: string) => it.values?.[keys.indexOf(k)]?.values?.[0];
          const label = (k: string) => of(k)?.label;
          const info = of('itemInfo')?.itemInfo ?? {};
          return {
            sku: String(it.sku), ours: !!it.isCurSellerItem, name: String(info.name ?? ''), seller: String(info.sellerName ?? ''),
            pos: numOf(label('position')?.value), relevance: numOf(label('textRelevance')?.value), popularity: numOf(label('generalPopularity')?.value),
            rating: numOf(label('reviews')?.value), reviews: numOf(label('reviews')?.subvalue), price: numOf(label('price')?.value),
            delivery: String(label('deliveryPeriod')?.value ?? ''), promo: String(label('salePromotions')?.value ?? ''), cpc: numOf(label('promotionCpcRate')?.value),
          };
        };
        const items = j.items ?? [];
        const exact = items.find((i: any) => i.isExactSku && i.foundWithQuery !== false);
        return { status: 200, done: j.status, total: j.totalNumberOfItems ?? null, ours: exact ? parse(exact) : null, top: items.filter((i: any) => !i.isExactSku).slice(0, 10).map(parse) };
      }, { cid, query, sku: String(p.ozonSku), region: p.region });
    } catch (e) { failed++; await api.log(task.id, 'warn', `видимость: ${(e as Error).message.slice(0, 120)}`); break; }
    if (r?.status !== 200 || r.top?.length) break;
    }
    if (r?.status === 403 || r?.status === 429) { await api.log(task.id, 'warn', `видимость: кабинет ответил ${r.status}, стоп`); break outer; }
    if (r?.status === 200) rows.push({ sku: p.sku, query, region: p.region.title, why: p.why, total: r.total, ours: r.ours, top: r.top });
    else if (r) failed++;
    done++;
    await api.progress(task.id, stage(1, `Видимость в поиске: ${done} из ${total}`, { items_done: done, items_total: total }), true);
    await page.waitForTimeout(2500 + Math.random() * 2000);
  }
  data.visibility = rows;
  if (failed) data.errors = [...(data.errors ?? []), `видимость: не сняты ${failed} запросов`];
}

/** Сколько мест выдачи просматриваем: дальше — «дальше N». */
const LIVE_DEPTH = 160;

/**
 * Места в живом поиске Ozon для «Конкурентов» (07.11.2026, отдельное задание competitor_watch с positions).
 * «Видимость в поиске» кабинета считает место по своей модели и с выдачей не совпадает (AFERIY: кабинет 94,
 * в поиске у владельца 9), поэтому открываем ozon.ru/search как покупатель (адрес доставки — из браузера агента)
 * и плавно листаем: выдача — виртуальный список, верхние плитки при прокрутке удаляются, собираем по ходу.
 * Порядок плиток в сетке = место. Только чтение.
 */
const LIVE_COLLECT = (depth: number) => `(async (DEPTH) => {
  const seen = [];
  const grab = () => { for (const g of document.querySelectorAll('[data-widget^="tileGrid"]')) for (const a of g.querySelectorAll('a[href*="/product/"]')) {
    const m = (a.getAttribute('href') || '').match(/(\\d{6,})\\/?(\\?|$)/); if (m && !seen.includes(m[1])) seen.push(m[1]); } };
  window.scrollTo(0, 0);
  await new Promise(r => setTimeout(r, 1200));
  let last = 0, stall = 0;
  for (let i = 0; i < 160 && seen.length < DEPTH; i++) {
    grab();
    window.scrollBy(0, Math.round(innerHeight * 0.8));
    await new Promise(r => setTimeout(r, 700));
    if (seen.length === last) { if (++stall > 8) break; } else { stall = 0; last = seen.length; }
  }
  grab();
  const addr = ((document.querySelector('[data-widget="addressBookBarWeb"]') || {}).innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
  return { skus: seen.slice(0, DEPTH), addr };
})(${depth})`;

async function ozonLivePositions(task: AgentTask, page: Page, data: any): Promise<void> {
  const plan = Array.isArray(task.params.searchPos) ? task.params.searchPos as any[] : [];
  data.searchPos = [];
  if (!plan.length) return;
  const rows: any[] = data.searchPos;
  let done = 0, failed = 0;
  for (const p of plan) {
    const url = `https://www.ozon.ru/search/?text=${encodeURIComponent(p.query)}&from_global=true`;
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await sleep(3500);
      const body = await page.evaluate('document.body ? document.body.innerText.slice(0, 3000) : ""').catch(() => '') as string;
      if (looksLikeChallenge(page.url(), body)) { await api.log(task.id, 'warn', 'витрина Ozon показала проверку — стоп'); failed += plan.length - done; break; }
      const r = await page.evaluate(LIVE_COLLECT(LIVE_DEPTH)) as { skus: string[]; addr: string };
      if (!r?.skus?.length) { failed++; await api.log(task.id, 'warn', `позиции: пустая выдача «${p.query}»`); }
      else {
        const pos: Record<string, number | null> = {};
        for (const k of [String(p.ozonSku), ...(p.comps as string[]).map(String)]) { const i = r.skus.indexOf(k); pos[k] = i >= 0 ? i + 1 : null; }
        rows.push({ key: p.key, query: p.query, region: r.addr, total: r.skus.length, pos });
      }
    } catch (e) { failed++; await api.log(task.id, 'warn', `позиции «${p.query}»: ${(e as Error).message.slice(0, 120)}`); }
    done++;
    await api.progress(task.id, stage(1, `Позиции в поиске Ozon: ${done} из ${plan.length}`, { items_done: done, items_total: plan.length }), true);
    await sleep(2000 + Math.random() * 2000);
  }
  if (failed) data.errors = [...(data.errors ?? []), `позиции в поиске: не сняты ${failed} товаров`];
}

/** Продажи, выручка, CTR, корзина, ДРР, акции по каждому привязанному конкуренту и нашему товару («Товары на Ozon»). */
async function ozonSales(task: AgentTask, page: Page, cid: string, data: any): Promise<void> {
  const skus = [...new Set([...(task.params.watch as number[] ?? []), ...(task.params.ours as number[] ?? [])].map(Number).filter(n => n > 0))].slice(0, 700);
  if (!skus.length) return;
  await api.progress(task.id, stage(1, `Продажи по артикулам: ${skus.length} шт., за 7 и 28 дней`), true);
  // Причина обрывов — из сети браузера (в самой странице fetch видит только «Failed to fetch»).
  const why = new Map<string, number>();
  const onFail = (rq: any) => { if (rq.url().includes('what_to_sell/data')) { const k = rq.failure()?.errorText ?? '?'; why.set(k, (why.get(k) ?? 0) + 1); } };
  const onResp = (rs: any) => { if (rs.url().includes('what_to_sell/data') && rs.status() >= 400) { const k = `HTTP ${rs.status()}`; why.set(k, (why.get(k) ?? 0) + 1); } };
  page.on('requestfailed', onFail);
  page.on('response', onResp);
  let r: any = null;
  try {
    r = await page.evaluate(OZ_BY_SKU(cid, skus));
  } catch (e) {
    await api.log(task.id, 'warn', `продажи по артикулам не сняты: ${(e as Error).message.slice(0, 160)} (страница ${page.url().slice(0, 80)})`);
  } finally {
    page.off('requestfailed', onFail);
    page.off('response', onResp);
  }
  if (why.size) await api.log(task.id, 'warn', `«Товары на Ozon»: сбои запросов — ${[...why].map(([k, n]) => `${k} ×${n}`).join(', ')}${r?.netFails ? ` (повторов ${r.netFails})` : ''}`);
  data.bySku = r?.bySku ?? null;
  data.errors = [...(data.errors ?? []), ...((r?.errors ?? []) as string[]).slice(0, 5)];
  await api.progress(task.id, stage(1, `Продажи по артикулам: найдено ${data.bySku?.monthly?.length ?? 0} из ${skus.length}`, { items_done: data.bySku?.monthly?.length ?? 0, items_total: skus.length }), true);
}

/** Заголовки сессии аналитики WB — из собственного запроса страницы (держим только в памяти). */
function watchWbAuth(page: Page): () => Record<string, string> | null {
  let auth: Record<string, string> | null = null;
  page.on('request', rq => {
    if (auth || !/analytics-api/.test(rq.url())) return;
    void rq.allHeaders().then(h => {
      if (!auth && h.authorizev3) auth = { authorizev3: h.authorizev3, 'seller-lk': h['seller-lk'] ?? '', 'root-version': h['root-version'] ?? '' };
    }).catch(() => {});
  });
  return () => auth;
}

/** Показы карточек WB по дням из «Воронки продаж» (товары и дни — из задания) → data.funnelViews. */
async function wbViews(task: AgentTask, page: Page, auth: Record<string, string>, data: any): Promise<void> {
  const wbNms = Array.isArray(task.params.wb_nms) ? task.params.wb_nms.map(Number).filter((n: number) => n > 0) : [];
  const viewDays = Array.isArray(task.params.view_days) ? task.params.view_days.map(String).filter((s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s)) : [];
  if (!wbNms.length || !viewDays.length) return;
  await api.progress(task.id, stage(1, `Показы карточек по дням: ${viewDays.length} дн`), true);
  const fv = await page.evaluate(WB_FUNNEL_VIEWS(auth, wbNms, viewDays)) as { days: unknown[]; errors: string[] };
  data.funnelViews = fv.days;
  data.errors = [...(data.errors ?? []), ...fv.errors.slice(0, 3)];
}

export async function runCompetitorWatch(task: AgentTask, settings: AgentSettings): Promise<void> {
  const mp = task.params.marketplace === 'ozon' ? 'ozon' : 'wb';
  const page = await newPage();
  try {
    // 07.11.2026: отдельное задание — места наших товаров и конкурентов в живом поиске Ozon.
    if (mp === 'ozon' && task.params.positions) {
      const t0 = Date.now();
      await api.progress(task.id, stage(0, 'Позиции в поиске Ozon'), true);
      const data: any = { positions: true, errors: [] };
      await ozonLivePositions(task, page, data);
      await api.progress(task.id, stage(2, 'Отправляю в дашборд'), true);
      const r = await api.competitorsIngest(mp, data);
      if (!r) { await api.fail(task.id, { error: 'дашборд не принял позиции', retryable: true }); return; }
      await api.complete(task.id, `${r} · за ${Math.round((Date.now() - t0) / 60_000)} мин${data.errors.length ? ` · ${data.errors.join('; ')}` : ''}`);
      return;
    }
    const light = !!task.params.light;
    let data: any;
    if (light) {
      // Быстрый проход днём / по кнопке: витрина, а у Ozon ещё и продажи по артикулам (≈1,5 мин) —
      // их отправляем сразу, до витрины, чтобы цифры появились в «Конкурентах» быстрее (20.10.2026).
      await api.progress(task.id, stage(0, mp === 'ozon' ? 'Быстрое обновление: продажи по артикулам и витрина' : 'Быстрое обновление: только карточки на витрине'), true);
      data = { light: true, errors: [] };
      const cid = String(task.params.company_id || '');
      if (mp === 'ozon' && cid) {
        await page.goto(OZ_PAGE, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
        await sleep(6000);
        const body = await page.evaluate('document.body ? document.body.innerText.slice(0, 4000) : ""').catch(() => '') as string;
        if (page.url().startsWith('https://seller.ozon.ru/app/') && !looksLikeChallenge(page.url(), body)) {
          const part: any = { light: true, errors: [] };
          await ozonSales(task, page, cid, part);
          if (part.bySku && await api.competitorsIngest(mp, part)) data.salesSent = part.bySku.monthly?.length ?? 0;
          data.errors.push(...part.errors);
        } else {
          await api.log(task.id, 'warn', `кабинет Ozon не открылся (${page.url().slice(0, 80)}) — продажи по артикулам пропускаю, снимаю только витрину`);
        }
      }
      // 26.10.2026: днём WB — ещё и показы карточек за сегодня и вчера (CTR в РНП 3 раза в день).
      // Отправляем сразу, до витрины. Кабинет не открылся — только предупреждение, витрину снимаем.
      if (mp === 'wb' && Array.isArray(task.params.view_days) && task.params.view_days.length) {
        const getAuth = watchWbAuth(page);
        await page.goto(WB_PAGE, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
        await sleep(6000);
        for (let i = 0; i < 10 && !getAuth(); i++) await sleep(1000);
        const body = await page.evaluate('document.body ? document.body.innerText.slice(0, 4000) : ""').catch(() => '') as string;
        const auth = getAuth();
        if (auth && page.url().startsWith('https://seller.wildberries.ru/') && !looksLikeChallenge(page.url(), body)) {
          const part: any = { light: true, errors: [] };
          await wbViews(task, page, auth, part);
          if (part.funnelViews?.length && await api.competitorsIngest(mp, part)) data.viewsSent = part.funnelViews.length;
          data.errors.push(...part.errors);
        } else {
          await api.log(task.id, 'warn', `аналитика WB не открылась (${page.url().slice(0, 80)}) — показы карточек пропускаю, снимаю только витрину`);
        }
      }
    } else if (mp === 'wb') {
      await api.progress(task.id, stage(0, 'Открываю аналитику кабинета WB'), true);
      // Заголовки сессии аналитики — из собственного запроса страницы.
      const getAuth = watchWbAuth(page);
      if (!await openCabinet(task, page, WB_PAGE, /^https:\/\/seller\.wildberries\.ru\//, 'wb', settings)) return;
      for (let i = 0; i < 10 && !getAuth(); i++) await sleep(1000);
      const auth = getAuth();
      if (!auth) { await api.fail(task.id, { error: 'страница аналитики WB не сделала запрос — нет заголовков сессии', retryable: true }); return; }
      // Запуск сравнений менеджером: сначала создать наборы, потом обычный проход их прочитает.
      const compare = Array.isArray(task.params.compare) ? task.params.compare as { key: string; nmIDs: number[] }[] : [];
      let created: any[] | null = null;
      if (compare.length) {
        await api.progress(task.id, stage(1, `Создаю сравнения в кабинете WB: ${compare.length}`, { items_done: 0, items_total: compare.length }), true);
        created = await wbCreateCompares(task, page, () => getAuth() ?? auth, compare);
        const ok = created.filter(c => c.id || c.ok).length;
        await api.progress(task.id, stage(1, `Сравнений создано: ${ok} из ${compare.length}`, { items_done: ok, items_total: compare.length }), true);
        for (const c of created.filter(c => c.error)) await api.log(task.id, 'warn', `сравнение ${c.key}: ${String(c.error).slice(0, 200)}`);
        await sleep(4000);
      }
      await api.progress(task.id, stage(1, 'Позиции по запросам и сравнения карточек'), true);
      data = await page.evaluate(WB_COLLECT(auth));
      if (data && created) { data.compareCreated = created; data.compareRun = task.params.compare_run ?? null; }
      const items = (data?.report?.groups ?? []).reduce((s: number, g: any) => s + (g.items?.length ?? 0), 0);
      await api.progress(task.id, stage(1, `Карточек с позициями: ${items}, наборов сравнения: ${data?.comparisons?.history?.length ?? 0}`, { items_done: items, items_total: items }), true);
      // Показы карточек по дням для CTR в РНП: какие товары и дни — решает сервер (вчера, позавчера и пропуски истории).
      if (data) await wbViews(task, page, auth, data);
    } else {
      await api.progress(task.id, stage(0, 'Открываю аналитику кабинета Ozon'), true);
      if (!await openCabinet(task, page, OZ_PAGE, /^https:\/\/seller\.ozon\.ru\/app\//, 'ozon', settings)) return;
      const cid = String(task.params.company_id || '');
      if (!cid) { await api.fail(task.id, { error: 'сервер не передал company_id Ozon', retryable: false }); return; }
      await api.progress(task.id, stage(1, 'Товары на Ozon по нашим категориям и конкурентная позиция'), true);
      const cats = Array.isArray(task.params.categories) ? task.params.categories.map(String) : [];
      data = await page.evaluate(OZ_COLLECT(cid, cats));
      const items = (data?.markets ?? []).reduce((s: number, m: any) => s + (m.items?.length ?? 0), 0);
      await api.progress(task.id, stage(1, `Категорий ${data?.markets?.length ?? 0}, товаров рынка ${items}`, { items_done: items, items_total: items }), true);
      await ozonSales(task, page, cid, data);
      await ozonVisibility(task, page, cid, data);
    }
    // Карточки привязанных конкурентов и наших товаров на витрине (цена, рейтинг, отзывы, остаток).
    const ids = [...new Set([...(task.params.ours as number[] ?? []), ...(task.params.watch as number[] ?? [])].map(Number).filter(n => n > 0))]
      .slice(0, 700);
    if (light && !ids.length) { await api.complete(task.id, 'Быстрое обновление: привязанных конкурентов нет'); return; }
    if (data && ids.length) {
      await api.progress(task.id, stage(1, `Карточки конкурентов на витрине: ${ids.length}`), true);
      const sc = mp === 'wb' ? await wbShowcaseCards(page, ids)
        : await ozonShowcaseCards(page, ids, settings, done => api.progress(task.id, stage(1, `Карточки на витрине: ${done} из ${ids.length}`, { items_done: done, items_total: ids.length }), true));
      data.cards = sc.cards;
      data.notShown = sc.notShown ?? [];
      data.errors = [...(data.errors ?? []), ...sc.errors.slice(0, 5)];
      await api.progress(task.id, stage(1, `Карточек снято: ${sc.cards.length} из ${ids.length}${sc.notShown?.length ? `, не видны на витрине: ${sc.notShown.length}` : ''}`, { items_done: sc.cards.length, items_total: ids.length }), true);
    }
    for (const e of (data?.errors ?? []).slice(0, 5)) await api.log(task.id, 'warn', `кабинет ответил ошибкой: ${String(e).slice(0, 200)}`);

    await api.progress(task.id, stage(2, 'Отправляю в дашборд'), true);
    const r = await api.competitorsIngest(mp, data);
    if (!r) { await api.fail(task.id, { error: 'дашборд не принял данные конкурентов', retryable: true }); return; }
    const errs = data?.errors?.length ?? 0;
    const sales = data?.salesSent ? ` · продажи по артикулам: ${data.salesSent}` : '';
    const views = data?.viewsSent ? ` · показы карточек: ${data.viewsSent} дн` : '';
    await api.complete(task.id, `${r}${sales}${views}${errs ? ` · ошибок кабинета: ${errs}` : ''}`);
  } finally {
    await page.close().catch(() => {});
  }
}
