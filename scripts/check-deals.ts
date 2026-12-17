/**
 * «Скидки» (17.12.2026): правила «сильная скидка», окна времени, горячий список и сквозной проход
 * «список → цены → скидка» на временной базе (без сети: токена бота нет — сообщение остаётся в очереди).
 * Запуск: node node_modules/tsx/dist/cli.mjs scripts/check-deals.ts
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.CACHE_DIR = mkdtempSync(join(tmpdir(), 'deals-check-'));
delete process.env.DEALS_BOT_TOKEN;

import {
  DEFAULT_DEALS_CONFIG as C, usualPrice, judgeDeal, mayRealert, wbSoldWeekFromStock, pickHot, inWindow, isQuietTime,
  minutesLeftInWindow, mergeDealsConfig, dealCaption, parseProductRef, limitsFor, looseLimits, judgeWatch, type DayPrice,
} from '../shared/deals';

let failed = 0;
const check = (name: string, ok: boolean, got?: unknown) => { if (!ok) failed++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${JSON.stringify(got)}`}`); };
const msk = (s: string) => Date.parse(s + '+03:00');
const days = (from: string, n: number, price: number | ((i: number) => number)): DayPrice[] =>
  Array.from({ length: n }, (_, i) => ({ day: new Date(Date.parse(from) + i * 86_400_000).toISOString().slice(0, 10), price: typeof price === 'number' ? price : price(i) }));

// Обычная цена
const h = days('2026-11-20', 27, 10_000);
const u = usualPrice(h, '2026-12-17');
check('обычная цена — медиана за 28 дней до сегодня', u.usual === 10_000 && u.source === 'history', u);
check('мало истории → средняя площадки', usualPrice(days('2026-12-15', 2, 9000), '2026-12-17', 8000).usual === 8000);
check('нет ни истории, ни средней → нет обычной цены', usualPrice([], '2026-12-17').usual === null);
check('сегодняшняя цена в обычную не входит', usualPrice([...h, { day: '2026-12-17', price: 1 }], '2026-12-17').usual === 10_000);

// Решение
check('−35 % и ниже минимума — скидка', judgeDeal(6500, h, '2026-12-17', C).deal);
check('−25 % — не скидка (порог 30 %)', !judgeDeal(7500, h, '2026-12-17', C).deal);
check('нет в наличии — не скидка', !judgeDeal(6000, h, '2026-12-17', C, { inStock: false }).deal);
check('обычная цена 2 000 ₽ — вне рамок', !judgeDeal(1000, days('2026-11-20', 27, 2000), '2026-12-17', C).deal);
check('обычная цена 250 000 ₽ — вне рамок', !judgeDeal(100_000, days('2026-11-20', 27, 250_000), '2026-12-17', C).deal);
check('мало продаж — не скидка', !judgeDeal(6000, h, '2026-12-17', C, { soldWeek: 2 }).deal);
const dip = [...days('2026-11-20', 20, 10_000), ...days('2026-12-10', 7, 6000)];
check('уже была такая цена неделю назад — не новая скидка', !judgeDeal(6000, dip, '2026-12-17', C).deal, judgeDeal(6000, dip, '2026-12-17', C));
check('процент считается от обычной цены', Math.round(judgeDeal(6500, h, '2026-12-17', C).pct) === 35);

// Повтор
const now = msk('2026-12-17T12:00:00');
check('повтор через 3 дня без нового падения — нет', !mayRealert({ at: now - 3 * 86_400_000, price: 6500 }, 6400, now, C));
check('повтор через 3 дня, цена ещё −10 % — да', mayRealert({ at: now - 3 * 86_400_000, price: 6500 }, 5800, now, C));
check('повтор через 8 дней — да', mayRealert({ at: now - 8 * 86_400_000, price: 6500 }, 6500, now, C));

// Продажи WB по остаткам
check('убыль остатка = продажи, пополнение не считаем',
  wbSoldWeekFromStock([{ day: '2026-12-10', qty: 100 }, { day: '2026-12-12', qty: 90 }, { day: '2026-12-13', qty: 200 }, { day: '2026-12-17', qty: 190 }]) === 20);
check('один замер — оценки нет', wbSoldWeekFromStock([{ day: '2026-12-17', qty: 5 }]) === null);

// Горячий список
const hot = pickHot([
  { sku: 'a', soldWeek: 50, usual: 5000, lastChecked: null }, { sku: 'b', soldWeek: 3, usual: 5000, lastChecked: null },
  { sku: 'c', soldWeek: 90, usual: 1000, lastChecked: null }, { sku: 'd', soldWeek: null, usual: null, lastChecked: null, rank: 1 },
  { sku: 'e', soldWeek: 20, usual: 9000, lastChecked: null },
], 2, C);
check('горячий: больше продаж, в рамках цены', hot.has('a') && hot.has('e') && !hot.has('c') && !hot.has('b'), [...hot]);

// Окна времени (диспетчер API)
check('ночное окно 23:30–04:15 через полночь', inWindow(C.listWindow, msk('2026-12-17T23:45:00')) && inWindow(C.listWindow, msk('2026-12-18T04:00:00')) && !inWindow(C.listWindow, msk('2026-12-18T04:20:00')));
check('до конца ночного окна', minutesLeftInWindow(C.listWindow, msk('2026-12-18T04:00:00')) === 15);
check('по умолчанию ручных «тихих» окон нет (окна других агентов — из их расписаний)', !isQuietTime(C, msk('2026-12-17T11:30:00')) && !isQuietTime(C, msk('2026-12-17T10:20:00')));
const Q = mergeDealsConfig({ quietWindows: ['11:10-11:37'], quietHourly: { fromMin: 18, toMin: 23, hours: [7, 23] }, quietMonthDays: { days: [16], window: '09:20-10:20' } });
check('ручные окна, если заданы, работают', !!isQuietTime(Q, msk('2026-12-17T11:30:00')) && !!isQuietTime(Q, msk('2026-12-17T10:20:00')) && !!isQuietTime(Q, msk('2026-12-16T09:40:00')) && !isQuietTime(Q, msk('2026-12-17T09:40:00')));
check('старые категории (wbMenu, ветки без раздела) читаются', (() => { const c = mergeDealsConfig({ categories: [{ name: 'Э', wbMenu: 'Электрика', ozonBranches: ['Электрика'] }] }).categories[0]; return c.wbPath.join('>') === 'Для ремонта>Электрика' && c.ozonBranches[0] === 'Строительство и ремонт > Электрика'; })());
check('битые настройки → умолчания', mergeDealsConfig({ minDiscountPct: 'x', dayWindow: 'утро' }).minDiscountPct === 30 && mergeDealsConfig({ dayWindow: 'утро' }).dayWindow === C.dayWindow);

// Подпись
const cap = dealCaption({ mp: 'ozon', name: 'Смеситель <A&B>', url: 'https://www.ozon.ru/product/1/', price: 6500, usual: 10_000, min30: 9800, pct: 35, soldWeek: 12, usualSource: 'history', at: now });
check('подпись: проценты, было/сейчас, экранирование, ссылка', cap.includes('−35 %') && cap.includes('10 000 ₽') && cap.includes('6 500 ₽') && cap.includes('&lt;A&amp;B&gt;') && cap.includes('href="https://www.ozon.ru/product/1/"') && cap.length <= 1024, cap);

// 18.12: свои условия у категорий, конкретные товары
check('ссылки на товар: WB, Ozon, артикул', JSON.stringify([
  parseProductRef('https://www.wildberries.ru/catalog/123456789/detail.aspx?size=1'), parseProductRef('https://www.ozon.ru/product/drel-makita-1234567890/?at=x'),
  parseProductRef('123456', 'ozon'), parseProductRef('https://example.com/1'),
]) === JSON.stringify([{ mp: 'wb', sku: '123456789' }, { mp: 'ozon', sku: '1234567890' }, { mp: 'ozon', sku: '123456' }, null]));
const old = mergeDealsConfig({ minDiscountPct: 40, minPrice: 1000, categories: [{ name: 'Э', wbPath: ['Для ремонта', 'Электрика'], ozonBranches: [] }] });
check('старые категории без своих условий берут прежние общие', old.categories[0].minDiscountPct === 40 && old.categories[0].minPrice === 1000 && old.categories[0].maxPrice === C.maxPrice);
const two = mergeDealsConfig({ categories: [{ name: 'А', wbPath: [], ozonBranches: ['x > y'], minDiscountPct: 50, minPrice: 100, maxPrice: 900, minSoldWeek: 1 }, { name: 'Б', wbPath: [], ozonBranches: ['x > z'], minDiscountPct: 20, minPrice: 5000, maxPrice: 90_000, minSoldWeek: 10 }] });
check('условия по категории товара', limitsFor(two, 'А · раздел').minDiscountPct === 50 && limitsFor(two, 'Б').minPrice === 5000 && limitsFor(two, 'нет такой').minDiscountPct === C.minDiscountPct);
check('широкие рамки по всем категориям', JSON.stringify(looseLimits(two)) === JSON.stringify({ minDiscountPct: 20, minPrice: 100, maxPrice: 90_000, minSoldWeek: 1 }));
check('товар без условий не сохраняется', mergeDealsConfig({ watch: [{ mp: 'wb', sku: '123456', targetPrice: null, minDiscountPct: null }] }).watch.length === 0);
check('цель по цене: без истории тоже срабатывает', judgeWatch(4900, [], '2026-12-17', { targetPrice: 5000, minDiscountPct: null }).deal && !judgeWatch(5100, [], '2026-12-17', { targetPrice: 5000, minDiscountPct: null }).deal);

// Сквозной проход на временной базе
(async () => {
  const deals = await import('../api/_lib/deals');
  const t0 = msk('2026-12-17T12:00:00');
  await deals.ingestDeals({ marketplace: 'ozon', mode: 'list', items: [{ sku: '111', name: 'Смеситель', soldWeek: 20, avgPrice: 10_000, category: 'Сантехника' }], doneKeys: ['94637'], requests: 3 }, t0);
  const r1 = await deals.ingestDeals({ marketplace: 'ozon', mode: 'prices', prices: [{ sku: '111', price: 9900, inStock: true }], requests: 1 }, t0);
  check('обычная цена — нет скидки', r1.deals === 0, r1);
  const r2 = await deals.ingestDeals({ marketplace: 'ozon', mode: 'prices', prices: [{ sku: '111', price: 6000, inStock: true }], requests: 1 }, t0 + 60_000);
  check('−40 % к средней Ozon за 28 дней (своей истории нет) — скидка', r2.deals === 1, r2);
  const r3 = await deals.ingestDeals({ marketplace: 'ozon', mode: 'prices', prices: [{ sku: '111', price: 5900, inStock: true }], requests: 1 }, t0 + 120_000);
  check('та же скидка через минуту — второго сообщения нет', r3.deals === 0, r3);
  const st: any = deals.dealsStatus(t0 + 120_000);
  check('сводка: товар, скидка в очереди (бота нет — не отправлено)', st.ok && st.ozon.items === 1 && st.alertsToday === 1 && st.unsent === 1, st);
  check('бюджет часа учтён', st.ozon.budgetLeftThisHour === C.budgetPerHour.ozon - 3, st.ozon);
  const night = await deals.planDealTask(msk('2026-12-17T23:40:00'));
  check('ночью планировщик выдаёт сбор списка', night?.mode === 'list', night);
  const soon = await deals.planDealTask(msk('2026-12-17T11:20:00'), { untilNextScheduleMs: 90_000 });
  check('до задания другого агента меньше 2 мин — ничего', soon === null && /другого агента/.test(deals.lastIdleWhy), deals.lastIdleWhy);
  const capped = await deals.planDealTask(msk('2026-12-17T23:40:00'), { untilNextScheduleMs: 10 * 60_000 });
  check('ночной кусок обрезан до расписания другого агента (10 мин → 9)', capped?.maxMs === 9 * 60_000, capped?.maxMs);
  const first = await deals.planDealTask(msk('2026-12-17T13:30:00'));
  check('списка WB ещё нет — первый сбор и днём, кусок 4 мин', first?.mode === 'list' && first.marketplace === 'wb' && first.maxMs === 4 * 60_000, first);
  // 17.12: список WB собрался пустым — днём должен идти Ozon, а не простой (было: WB «побеждал» и всё стояло).
  await deals.ingestDeals({ marketplace: 'wb', mode: 'list', items: [], doneKeys: ['/a'], totalKeys: 1, requests: 1 }, msk('2026-12-17T13:30:20'));
  const wbEmpty = await deals.planDealTask(msk('2026-12-17T13:30:40'));
  check('список WB пуст — днём выдаётся Ozon, а не ничего', wbEmpty?.marketplace === 'ozon' && wbEmpty.mode === 'prices', wbEmpty ?? deals.lastIdleWhy);
  await deals.ingestDeals({ marketplace: 'wb', mode: 'list', items: [{ sku: '222', name: 'Розетка', rank: 1, qty: 50, price: 3000 }], doneKeys: ['/a'], totalKeys: 1, requests: 2 }, msk('2026-12-17T13:31:00'));
  const day = await deals.planDealTask(msk('2026-12-17T13:32:00'));
  deals.saveDealsConfig({ mpEnabled: { wb: false, ozon: true } }, msk('2026-12-17T13:33:00'));
  const offWb = await deals.planDealTask(msk('2026-12-17T13:34:00'));
  check('WB выключен в разделе — кусков WB нет', offWb === null || offWb.marketplace === 'ozon', offWb);
  // WB: витрина отвечает только странице — агент листает разделы каталога по кругу (не список артикулов).
  check('днём WB — проверка цен листанием разделов, кусок 4 мин', day?.mode === 'prices' && day.marketplace === 'wb' && (day.wbPaths?.length ?? 0) > 0 && day.pagesPerLeaf === 5 && day.maxMs === 4 * 60_000, day);
  await deals.ingestDeals({ marketplace: 'wb', mode: 'prices', prices: [], doneKeys: ['/a'], totalKeys: 2, requests: 1 }, msk('2026-12-17T13:35:00'));
  const next = await deals.planDealTask(msk('2026-12-17T13:36:00'));
  check('WB: через 1 мин после куска — не сразу снова WB', !next || next.marketplace !== 'wb', next);
  deals.saveDealsConfig({ mpEnabled: { wb: true, ozon: true } }, msk('2026-12-17T13:30:00'));
  // 18.12: конкретный товар — сообщение по цели «цена не выше», без истории и продаж.
  deals.saveDealsConfig({ watch: [{ mp: 'ozon', sku: '5550001', title: 'Дрель', targetPrice: 5000, minDiscountPct: null }, { mp: 'wb', sku: '7770001', title: '', targetPrice: null, minDiscountPct: 20 }] }, msk('2026-12-17T14:00:00'));
  const w1 = await deals.ingestDeals({ marketplace: 'ozon', mode: 'prices', prices: [{ sku: '5550001', price: 5200, inStock: true }], requests: 1 }, msk('2026-12-17T14:05:00'));
  const w2 = await deals.ingestDeals({ marketplace: 'ozon', mode: 'prices', prices: [{ sku: '5550001', price: 4900, inStock: true }], requests: 1 }, msk('2026-12-17T14:10:00'));
  check('конкретный товар: 5 200 ₽ при цели 5 000 — молчим, 4 900 — сообщение', w1.deals === 0 && w2.deals === 1, { w1, w2 });
  const ws = deals.watchState();
  check('конкретный товар: последняя цена видна в разделе', ws.find(x => x.sku === '5550001')?.lastPrice === 4900, ws);
  await deals.ingestDeals({ marketplace: 'wb', mode: 'list', items: [], doneKeys: ['/a'], totalKeys: 1, requests: 1 }, msk('2026-12-17T14:20:00'));
  const wbW = await deals.planDealTask(msk('2026-12-17T14:30:00'));
  check('WB: конкретный товар попадает в кусок проверки цен', wbW?.marketplace === 'wb' && wbW.mode === 'prices' && (wbW.watchSkus ?? []).includes('7770001'), wbW);
  deals.saveDealsConfig({ watch: [] }, msk('2026-12-17T14:40:00'));
  check('убрали из «Конкретных товаров» — товар ушёл из слежки', !deals.watchState().length);
  console.log(failed ? `\n✗ ошибок: ${failed}` : '\n✓ «Скидки»: все проверки прошли');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
