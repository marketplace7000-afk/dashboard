/**
 * «Финансы → Рост»: прогноз по категориям (31.12.2026). Запуск: npm run check. Числа выдуманные.
 */
import { forecast, normSeason, logSlope, ymAdd, type CatMonth } from '../shared/finForecast';
import { groupOf } from '../shared/finCategories';

let failed = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failed++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `\n      ${detail}`}`);
}
const near = (a: number, b: number, tol = 0.02) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
const series = (cat: string, mp: 'wb' | 'ozon', from: string, vals: number[]): CatMonth[] => vals.map((v, i) => ({ cat, mp, ym: ymAdd(from, i), rub: v, rev: v * 0.75 }));

console.log('Помощники');
check('сезон к среднему 1', near(normSeason([1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2], 1).reduce((s, x) => s + x, 0) / 12, 1));
check('сила сезона 0 — без сезона', normSeason([1, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1], 0).every(x => near(x, 1)));
check('нет данных — без сезона', normSeason(null, 1).every(x => x === 1));
check('наклон: +10 % в месяц', near(Math.exp(logSlope([100, 110, 121, 133.1])!.b) - 1, 0.1));
check('группы: «Устройство головное» Ozon = магнитолы WB', groupOf('ozon', 'Устройство головное') === 'Магнитолы автомобильные');
check('группы: WB-название не меняется', groupOf('wb', 'Магнитолы автомобильные') === 'Магнитолы автомобильные');
check('группы: новая категория Ozon — своим названием', groupOf('ozon', 'Новая штука') === 'Новая штука');

console.log('Давняя ровная категория');
const flat = forecast({ hist: series('A', 'ozon', '2026-01', Array(11).fill(10e6)), cats: [{ cat: 'A', season: null, stock: null }], lastYm: '2026-11', capital: [] });
const fa = flat.cats[0];
check('статус «стоит»', fa.status === 'flat', fa.status);
check('месяц прогноза ≈ уровню', near(flat.months[0].orders.base, 10e6), String(flat.months[0].orders.base));
check('коридор: осторожный ≤ базовый ≤ смелый', flat.months.every(m => m.orders.low <= m.orders.base && m.orders.base <= m.orders.high));
check('коридор расширяется со временем', (flat.months[11].orders.high - flat.months[11].orders.low) > (flat.months[0].orders.high - flat.months[0].orders.low));
check('выручка = заказы × доля выкупа', near(flat.months[0].rev.base / flat.months[0].orders.base, 0.75));

console.log('Новая категория');
// запуск: 0,5 → 5 → 20 млн; последние 4 недели упали к прошлым
const nw = forecast({
  hist: [...series('A', 'ozon', '2026-01', Array(11).fill(10e6)), ...series('N', 'ozon', '2026-09', [0.5e6, 5e6, 20e6])],
  cats: [{ cat: 'A', season: null, stock: null }, { cat: 'N', season: null, stock: null, weeks: { last4: 14e6, prev4: 20e6 } }],
  lastYm: '2026-11', capital: [], weeksYm: { last: '2026-12', prev: '2026-11' },
});
const n = nw.cats.find(c => c.cat === 'N')!;
check('статус «новая»', n.status === 'new', n.status);
check('скачок запуска вперёд не тянем: рост не выше 8 %', n.g <= 0.08 + 1e-9, String(n.g));
check('падение 4 недель → рост отрицательный', n.g < 0, String(n.g));
check('уровень — по 4 неделям (≈15 млн)', near(n.level, 14e6 * 30.4 / 28, 0.01), String(n.level));

console.log('Остатки');
const st = forecast({
  hist: series('A', 'wb', '2026-01', Array(11).fill(10e6)),
  cats: [{ cat: 'A', season: null, stock: { retailRub: 4e6, onHandRub: 4e6, costRub: 1e6, daysOnHand: 12, daysTotal: 12 } }],
  lastYm: '2026-11', capital: [], params: { capMonths: 1 },
});
check('первый месяц — не больше остатка', near(st.months[0].orders.base, 4e6), String(st.months[0].orders.base));
check('дальше — новая партия, без среза', st.months[1].orders.base > 9e6, String(st.months[1].orders.base));
check('срезанный месяц отмечен', st.cats[0].cappedMonths.join() === '2026-12');
const stp = forecast({
  hist: series('A', 'wb', '2026-01', Array(12).fill(10e6)),
  cats: [{ cat: 'A', season: null, stock: { retailRub: 4e6, onHandRub: 4e6, costRub: 1e6, daysOnHand: 12, daysTotal: 12 } }],
  lastYm: '2026-11', partial: { ym: '2026-12', factor: 1.1 }, capital: [], params: { capMonths: 1 },
});
check('неполный текущий месяц остатком не режем (он уже продан)', stp.months[0].ym === '2026-12' && stp.months[0].orders.base > 9e6 && near(stp.months[1].orders.base, 4e6), `${stp.months[0].orders.base} ${stp.months[1].orders.base}`);

console.log('Новые деньги');
const cp = forecast({
  hist: series('A', 'ozon', '2026-01', Array(11).fill(10e6)), cats: [{ cat: 'A', season: null, stock: null }], lastYm: '2026-11',
  capital: [{ ym: '2027-01', amount: 3e6, label: 'займ', kind: 'credit', past: false }],
  params: { capitalUse: 0.5, costShare: 0.5, leadMonths: 2, turnMonths: 3 },
});
const capM = cp.months.filter(m => m.capOrders > 0).map(m => m.ym);
check('продажи на новые деньги — через срок закупки, 3 месяца', capM.join() === '2027-03,2027-04,2027-05', capM.join());
check('заказы = деньги × доля в товар ÷ себестоимость', near(cp.capital[0].orders, 3e6), String(cp.capital[0].orders));
check('в месяц — равная часть', near(cp.months.find(m => m.ym === '2027-03')!.capOrders, 1e6));
const old = forecast({
  hist: series('A', 'ozon', '2026-01', Array(11).fill(10e6)), cats: [{ cat: 'A', season: null, stock: null }], lastYm: '2026-11',
  capital: [{ ym: '2026-10', amount: 1e6, label: 'вклад', kind: 'investor', past: true }], params: { leadMonths: 1 },
});
check('прошлые деньги — не раньше первого месяца прогноза', old.capital[0].fromYm === '2026-12', old.capital[0].fromYm);

console.log('Сезон');
const S = [1, 1, 1, 1, 1, 2, 1, 1, 1, 1, 1, 1];
const se = forecast({ hist: series('A', 'ozon', '2026-01', Array(11).fill(10e6)), cats: [{ cat: 'A', season: { wb: S, ozon: S } , stock: null }], lastYm: '2026-11', capital: [] });
const jun = se.months.find(m => m.ym === '2027-06')!.orders.base, may = se.months.find(m => m.ym === '2027-05')!.orders.base;
check('сезонный месяц выше соседнего', jun > may * 1.5, `${jun} ${may}`);

if (failed) { console.error(`\nПрогноз по категориям: ошибок ${failed}`); process.exit(1); }
console.log('\nПрогноз по категориям: в порядке.');
