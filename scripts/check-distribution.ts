/**
 * Проверка «Распределения» (13.12.2026): тяжёлые и дорогие — только FBS, кластер без спроса не получает
 * поставку, излишек источника не уходит в минус, Уфа: Ozon — «Склад Уфа», WB — «ФФ Уфа», нехватка видна.
 * Запуск: npx tsx scripts/check-distribution.ts
 */
import {
  DEFAULT_DIST_SETTINGS, allocateReceipts, cleanLines, distribute, fboAllowed, moveCost, OZ_DROPOFF_DEFAULT, ozonFboSources, whRate, zoneOfOzonCluster, zoneOfWbRegion,
  type ArticleInput, type WhName,
} from '../shared/distribution';
import { makeXlsx } from '../api/_lib/xlsxMini';
import { returnsInWay, RETURN_GOOD } from '../src/utils/fboModel';
import { ozonBusyWindow } from '../api/_lib/fboStocks';

let fails = 0;
const check = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fails++; console.error(`✗ ${name}: получили ${JSON.stringify(got)}, ждали ${JSON.stringify(want)}`); } else console.log(`✓ ${name}`);
};
const S = DEFAULT_DIST_SETTINGS;
const fbs = (p: Partial<Record<WhName, number>>) => ({
  'ФФ Подольск': { stock: p['ФФ Подольск'] ?? 0, way: 0 }, 'ФФ СПБ': { stock: p['ФФ СПБ'] ?? 0, way: 0 },
  'ФФ Уфа': { stock: p['ФФ Уфа'] ?? 0, way: 0 }, 'Склад Уфа': { stock: p['Склад Уфа'] ?? 0, way: 0 },
});
const art = (p: Partial<ArticleInput>): ArticleInput => ({
  art: 'A', name: 'A', weightKg: 1, cost: 1000, barcode: '1',
  ozon: { clusters: {} }, wb: { regions: {}, fbo: 0, going: 0 }, fbs: fbs({}), ...p,
});

check('зоны Ozon', ['Казань', 'Санкт-Петербург и СЗО', 'Ростов', 'Беларусь', 'Новосибирск'].map(zoneOfOzonCluster), ['east', 'nw', 'center', 'center', 'east']);
check('зоны WB', ['Поволжье', 'Северо-Запад', 'Центр', 'Приволжский федеральный округ', 'Казахстан'].map(zoneOfWbRegion), ['east', 'nw', 'center', 'east', 'east']);

check('тяжёлый — только FBS', fboAllowed({ weightKg: 25, cost: 5000 }, S, 'auto').ok, false);
check('дорогой — только FBS', fboAllowed({ weightKg: 2, cost: 60_000 }, S, 'auto').ok, false);
check('без веса — только FBS', fboAllowed({ weightKg: null, cost: 100 }, S, 'auto').ok, false);
check('ручная отметка главнее порога', fboAllowed({ weightKg: 25, cost: 60_000 }, S, 'fbo').ok, true);

// Уфа: Ozon-заказы востока — «Склад Уфа», WB-заказы востока — «ФФ Уфа».
const ufa = art({ ozon: { clusters: { 'Казань': { o30: 30, o7: 7, fbo: 0, going: 0, macro: 1 } } }, wb: { regions: { 'Поволжье': { o30: 60, o7: 14 } }, fbo: 0, going: 0 } });
check('Склад Уфа отгружает только Ozon', whRate(ufa, 'Склад Уфа'), 1);
check('ФФ Уфа отгружает только WB', whRate(ufa, 'ФФ Уфа'), 2);
check('Подольск не отгружает восток', whRate(ufa, 'ФФ Подольск'), 0);

// Лёгкий товар: Ozon Москва 3/день (90 за 30), FBO 10 → нужно 63−10 = 53; в Подольске 200.
const light = art({
  ozon: { clusters: {
    'Москва, МО и Дальние регионы': { o30: 90, o7: 21, fbo: 10, going: 0, macro: 4039 },
    'Тверь': { o30: 2, o7: 1, fbo: 0, going: 0, macro: 4072 },        // меньше 3 заказов — не везём
  } },
  fbs: fbs({ 'ФФ Подольск': 200 }),
});
const r1 = distribute([light], S, {});
const oz = r1.proposals.find(p => p.kind === 'ozon-fbo');
check('Ozon FBO: кластер с заказами', oz?.to, 'Москва, МО и Дальние регионы');
check('Ozon FBO: количество = цель − лежит', oz?.qty, 53);
check('кластер без спроса не получает поставку', r1.proposals.some(p => p.to === 'Тверь'), false);

// Тяжёлый товар с тем же спросом: на FBO не идёт, Подольск держит 21 день своего спроса сам.
const heavy = { ...light, art: 'H', weightKg: 30 };
const r2 = distribute([heavy], S, {});
check('тяжёлый не уходит на FBO', r2.proposals.filter(p => p.kind !== 'move').length, 0);

// Источник не уходит в минус: в Подольске 20 шт., спрос Москвы Ozon 3/день — нужно 53, есть излишек 20 − 21 (буфер 7 дн) = 0.
const poor = { ...light, art: 'P', fbs: fbs({ 'ФФ Подольск': 20 }) };
const r3 = distribute([poor], S, {});
check('нет излишка — нет поставки', r3.proposals.length, 0);
check('нехватка показана (FBO и свой склад)', r3.shortages.map(s => s.where).sort(), ['Ozon FBO · Москва, МО и Дальние регионы', 'ФФ Подольск']);

// Перемещение: СПб продаёт WB 1/день, на складе 0, в Подольске 100 → везём 21 (только FBS из-за веса).
const spb = art({ art: 'S', weightKg: 40, wb: { regions: { 'Северо-Запад': { o30: 30, o7: 7 } }, fbo: 0, going: 0 }, fbs: fbs({ 'ФФ Подольск': 100 }) });
const r4 = distribute([spb], S, {});
const mv = r4.proposals.find(p => p.kind === 'move');
check('перемещение Подольск → СПБ', mv ? [mv.from, mv.to, mv.qty] : null, ['ФФ Подольск', 'ФФ СПБ', 21]);

// Мелкая поставка на FBO (< 20 шт) — отдельно, «копим».
const tiny = { ...light, art: 'T', ozon: { clusters: { 'Омск': { o30: 6, o7: 1, fbo: 0, going: 0, macro: 4068 } } } };
check('мелкая поставка помечена', distribute([tiny], S, {}).proposals.find(p => p.kind === 'ozon-fbo')?.small, true);
check('Ozon FBO только из Подольска', distribute([{ ...light, fbs: fbs({ 'ФФ СПБ': 200 }) }], S, {}).proposals.some(p => p.kind === 'ozon-fbo'), false);

// Честный знак (13.12): тяжёлый/дорогой всё равно на FBO, свой склад запаса не держит, из Уфы везём в Подольск.
check('Честный знак — только FBO', fboAllowed({ weightKg: 25, cost: 60_000, chz: true }, S, 'fbs').ok, true);
const chz = { ...light, art: 'C', chz: true, fbs: fbs({ 'ФФ Подольск': 0, 'Склад Уфа': 200, 'ФФ СПБ': 7 }) };
const r5 = distribute([chz], S, {});
const chzOz = r5.proposals.find(p => p.kind === 'ozon-fbo');
check('ЧЗ: Подольск пуст — поставка Ozon прямо со «Склада Уфа»', chzOz ? [chzOz.from, chzOz.qty] : null, ['Склад Уфа', 53]);
check('ЧЗ: Ozon закрыт Уфой — в Подольск не везём', r5.proposals.filter(p => p.kind === 'move').length, 0);
// ЧЗ со спросом WB (Центр 2/день → 42): WB уходит только из Подольска — везём из Уфы, но после поставки Ozon.
const chzWb = distribute([{ ...chz, wb: { regions: { 'Центр': { o30: 60, o7: 14 } }, fbo: 0, going: 0 } }], S, {});
const chzMv = chzWb.proposals.find(p => p.kind === 'move');
check('ЧЗ + WB: из Уфы в Подольск под WB', chzMv ? [chzMv.from, chzMv.to, chzMv.qty] : null, ['Склад Уфа', 'ФФ Подольск', 42]);
check('ЧЗ + WB: поставка Ozon из Уфы не урезана', chzWb.proposals.find(p => p.kind === 'ozon-fbo')?.qty, 53);
check('Ozon: восточный кластер — сначала «Склад Уфа»', [ozonFboSources('Казань')[0], ozonFboSources('Москва, МО и Дальние регионы')[0]], ['Склад Уфа', 'ФФ Подольск']);
check('точки отгрузки Ozon по истории', [OZ_DROPOFF_DEFAULT['ФФ Подольск']?.name, OZ_DROPOFF_DEFAULT['Склад Уфа']?.name], ['МО_ЩЕРБИНКА_ХАБ', 'УФА_РФЦ_КРОССДОКИНГ']);
check('ЧЗ: не везём на свои склады под FBS', r5.proposals.filter(p => p.kind === 'move' && p.to !== 'ФФ Подольск').length, 0);
check('ЧЗ: остаток на FBS-складе — предупреждение', r5.warnings.some(w => /Честный знак: на «ФФ СПБ»/.test(w)), true);
const chzPod = distribute([{ ...chz, fbs: fbs({ 'ФФ Подольск': 30 }) }], S, {});
check('ЧЗ: из Подольска на FBO весь остаток (без запаса FBS)', chzPod.proposals.find(p => p.kind === 'ozon-fbo')?.qty, 30);

// «Цены» (13.12): нет на площадке — там не продаём; нет нигде — товар не считаем.
check('нет в «Ценах» Ozon — без Ozon FBO', distribute([{ ...light, active: { ozon: false, wb: true } }], S, {}).proposals.filter(p => p.kind === 'ozon-fbo').length, 0);
const gone = distribute([{ ...light, active: { ozon: false, wb: false } }], S, {});
check('нет ни в одних «Ценах» — товар не в расчёте', [gone.items.length, gone.proposals.length], [0, 0]);

// Magic Trans: минимум за 15 кг, межгород легче порога — «копим»; Уфа ↔ Уфа — без перевозчика.
check('Magic Trans МСК → СПб 15 кг', moveCost('ФФ Подольск', 'ФФ СПБ', 15)?.rub, 900 + 1190);
check('Magic Trans Уфа ↔ Уфа — своя машина', moveCost('Склад Уфа', 'ФФ Уфа', 50), null);
check('Magic Trans МСК → Уфа 100 кг', moveCost('ФФ Подольск', 'ФФ Уфа', 100)?.rub, 3200 + 1190);
const lightMove = distribute([{ ...spb, art: 'L', weightKg: 0.3 }], S, {}).proposals.find(p => p.kind === 'move');
check('межгород 2,1 кг (7 шт × 0,3) — «копим»', [lightMove?.weightKg, lightMove?.small], [2.1, true]);
check('межгород 840 кг — везём', r4.proposals.find(p => p.kind === 'move')?.small, false);

// Приёмка перемещений по «Приемке»: раньше даты заявки не считаем, строку не делим дважды.
const got = allocateReceipts(
  [{ id: 1, to: 'ФФ Уфа', day: '2026-12-10', lines: [{ art: 'A', qty: 30 }] }, { id: 2, to: 'ФФ Уфа', day: '2026-12-11', lines: [{ art: 'a', qty: 10 }] }],
  [{ day: '2026-12-09', art: 'A', qty: 50, wh: 'ФФ Уфа' }, { day: '2026-12-11', art: 'A', qty: 35, wh: 'ФФ Уфа' }, { day: '2026-12-12', art: 'A', qty: 3, wh: 'ФФ СПБ' }],
);
check('приёмка: старая строка и чужой склад не в счёт', [got.get(1), got.get(2)], [{ A: 30 }, { a: 5 }]);

check('строки заявки: ноль выкинут', cleanLines([{ art: 'A', qty: 0 }, { art: 'B', qty: 3 }]), [{ art: 'B', qty: 3, barcode: '', name: '' }]);
check('строки заявки: пусто — ошибка', cleanLines([]), 'в заявке нет товаров');

// Файл поставки: zip-книга, текст экранирован, число — числом.
const xl = makeXlsx('Поставка', [['Баркод', 'Кол-во'], ['204', 12], ['A & <B>', null]]);
const xs = xl.toString('latin1');
check('xlsx: zip с листом', [xl.subarray(0, 2).toString(), xs.includes('xl/worksheets/sheet1.xml')], ['PK', true]);
check('xlsx: экранирование и число', [xl.includes(Buffer.from('A &amp; &lt;B&gt;')), xl.includes(Buffer.from('<v>12</v>'))], [true, true]);

// Возвраты покупателей в пути (14.12.2026): едут обратно на склад кластера — считаются как «едет».
const withRet = { ...light, ozon: { clusters: { ...light.ozon.clusters, 'Москва, МО и Дальние регионы': { ...light.ozon.clusters['Москва, МО и Дальние регионы'], ret: 20 * RETURN_GOOD } } } };
check('возвраты в пути уменьшают поставку', distribute([withRet], S, {}).proposals.find(p => p.kind === 'ozon-fbo')?.qty, 53 - 19);
const ret = returnsInWay({
  wbCards: [{ nm: 7, art: 'B', name: '', img: '' }],
  wbStock: [
    { vendorCode: 'A', nmId: 1, warehouses: [{ warehouseName: 'В пути возвраты на склад WB', quantity: 4 }, { warehouseName: 'Склад WB РФ ЦФО', quantity: 50 }, { warehouseName: 'В пути до получателей', quantity: 9 }] },
    { vendorCode: '', nmId: 7, warehouses: [{ warehouseName: 'В пути возврата на склад WB', quantity: 2 }] },
  ],
  ozReturns: [{ art: 'a', cluster: 'Уфа', fromClient: 3, toSeller: 0 }, { art: 'A', cluster: 'Калининград', fromClient: 0, toSeller: 5 }],
});
check('возвраты: WB, Ozon по кластеру, к нам', [ret.get('A'), ret.get('B')], [{ wb: 4, ozon: { 'Уфа': 3 }, toUs: 5 }, { wb: 2, ozon: {}, toUs: 0 }]);

// Окна чужих выгрузок Ozon (МСК = UTC+3): Baloo :x3:04 и :x8:04, сверка :16 чётного часа, заявки на скидку :x0:40.
const at = (hm: string) => new Date(`2026-12-14T${hm}Z`);
check('окна Ozon: заняты', ['09:13:30', '09:28:10', '09:50:59', '07:16:30', '09:01:00'].map(t => ozonBusyWindow(at(t))), [true, true, true, true, true]);
check('окна Ozon: свободны', ['09:13:01', '09:15:00', '08:16:30', '09:06:00', '09:00:30'].map(t => ozonBusyWindow(at(t))), [false, false, false, false, false]);

if (fails) { console.error(`\nРаспределение: ошибок ${fails}`); process.exit(1); }
console.log('\nРаспределение: в порядке.');
