/**
 * Проверка «Распределения» (13.12.2026): тяжёлые и дорогие — только FBS, кластер без спроса не получает
 * поставку, излишек источника не уходит в минус, Уфа: Ozon — «Склад Уфа», WB — «ФФ Уфа», нехватка видна.
 * Запуск: npx tsx scripts/check-distribution.ts
 */
import {
  DEFAULT_DIST_SETTINGS, cleanLines, distribute, fboAllowed, whRate, zoneOfOzonCluster, zoneOfWbRegion,
  type ArticleInput, type WhName,
} from '../shared/distribution';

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

check('строки заявки: ноль выкинут', cleanLines([{ art: 'A', qty: 0 }, { art: 'B', qty: 3 }]), [{ art: 'B', qty: 3, barcode: '', name: '' }]);
check('строки заявки: пусто — ошибка', cleanLines([]), 'в заявке нет товаров');

if (fails) { console.error(`\nРаспределение: ошибок ${fails}`); process.exit(1); }
console.log('\nРаспределение: в порядке.');
