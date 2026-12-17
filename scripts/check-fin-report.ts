/**
 * Проверка вкладок «Итоги / Рост / Баланс / Налоги» (17.12.2026):
 * разбор отчёта финансиста по названиям (строки сдвигаются — цифры те же), НДС «внутри цены»,
 * пороги ступеней, план баланса (активы = пассивы), диагностика роста.
 */
import assert from 'node:assert/strict';
import { parsePnl, parseBs, sheetDate, finCoveredDay } from '../shared/finReport';
import { taxYear, vatOf, usnOf, cleanTaxSettings, vatPctFor, TAX_DEFAULTS } from '../shared/finTax';
import { buildPlan, defaults, health, needFunding, seasonIndex, type MonthPL, type BalStart } from '../shared/finPlan';

// ── мини-«PNL_месяц»: шапка как у финансиста, блок «выбранный месяц» (дата 45992) пропускается
const head = (rows: unknown[][]) => {
  const r4 = ['', '', '', '', '', 45992, '', 45992, '', 11, '', 11, '', 11, '', 11];
  const r5 = ['', '', '', '', '', 'ИП Алешко А. О.', '', 'Всего', '', 'ИП Алешко А. О.', '', 'Avto Vibe', '', 'STILTON', '', 'Всего'];
  const r6 = ['', 'Показатели ↓', 'ед', '', '', 'WB', '', '', '', 'WB', '', 'Ozon', '', 'Ozon', '', ''];
  const r7 = ['', '', '', '', '', 'руб.', '%', 'руб.', '%', 'руб.', '%', 'руб.', '%', 'руб.', '%', 'руб.'];
  return [[], [], [], r4, r5, r6, r7, ...rows];
};
const line = (label: string, unit: string, wb: number, ozA: number, ozS: number) =>
  ['', label, unit, '', '', 999, '', 999, '', wb, 0.1, ozA, 0.1, ozS, 0.1, wb + ozA + ozS];
const body = [
  line('Выручка по продажам', 'руб', 100, 300, 10),
  line('Заказы', 'руб', 120, 350, 0),
  line('Заказы', 'шт', 5, 7, 0),
  line('Выручка после СПП (с выкупами)', 'руб', 1, 1, 0), // верхняя — не та
  line('Маржинальная прибыль', 'руб', 30, 60, -1),
  line('Маржа после налога', 'руб', 25, 50, -1),
  line('Операционная прибыль (EBITDA)', 'руб', 20, 40, -2),
  line('Выручка после СПП (с выкупами)', 'руб', 60, 180, 5),
  line('НДС, 5%', 'руб', 3, 9, 0),
  line('УСН 1%', 'руб', 1, 2, 0),
  line('Чистая прибыль', 'руб', 15, 30, -3),
  line('Дивиденды Дмитрий', '', 3, 6, 0),
  line('Дивиденды Александр', '', 3, 6, 0),
  line('Нераспределенная прибыль', '', 9, 18, -3),
];
const p1 = parsePnl(head(body));
assert.deepEqual(p1.missing, []);
assert.deepEqual(p1.filled, [11]);
assert.equal(p1.months[11].wb?.revenue, 100);
assert.equal(p1.months[11].ozon?.revenue, 310, 'Ozon = оба кабинета');
assert.equal(p1.months[11].total?.revenue, 410);
assert.equal(p1.months[11].ozon?.taxBase, 185, 'база налога — нижняя строка «Выручка после СПП»');
assert.equal(p1.months[11].wb?.ordersCnt, 5);
// финансист вставил строки — номера уехали, цифры те же
const shifted = parsePnl(head([['', 'Новая статья', 'руб'], ['', 'Ещё одна', 'руб'], ...body]));
assert.equal(shifted.rows.netProfit, (p1.rows.netProfit ?? 0) + 2);
assert.deepEqual(shifted.months, p1.months);
// пропавший пункт называется, а не роняет разбор
const noEbitda = parsePnl(head(body.filter(r => !String(r[1]).includes('EBITDA'))));
assert.deepEqual(noEbitda.missing, ['ebitda']);

// ── «BS»
assert.equal(sheetDate('14.1.2026'), '2026-01-14');
assert.equal(sheetDate(46359), '2026-12-03');
const bs = parseBs([
  ['', '', 'Управленческий баланс', '', 'входящие данные', '01.11.2026', 'отклонение', 46359],
  ['', '', 'АКТИВЫ', 'руб', '', 100, 0, 200],
  ['', '', 'Запасы', 'руб', '', 50, 0, 90],
  ['', '', 'Денежные средства', 'руб', '', 10, 0, 20],
  ['', '', 'Дебиторская задолж-ть МП (ожидаемая выплата)', 'руб', '', 40, 0, 90],
  ['', '', '3. Собственный капитал', 'руб', '', 60, 0, 120],
  ['', '', '4. Кредиторская задолженность', 'руб', '', 40, 0, 80],
  ['', '', 'Кредиты', 'руб', '', 20, 0, 40],
  ['', 'Инвесторская', 'Займы инвесторов', 'руб', '', 15, 0, 30],
  ['', '', 'Налоги 2025', 'руб', '', 5, 0, 0],
  ['', '', 'Налоги 2026', 'руб', '', 0, 0, 10],
]);
assert.equal(bs.points.length, 2, 'столбцы «отклонение» не берём');
assert.equal(bs.points[1].date, '2026-12-03');
assert.equal(bs.points[1].taxes, 10);
assert.equal(bs.points[0].taxes, 5);

// ── налоги: НДС внутри цены, как у финансиста (ноябрь 2026)
assert.equal(Math.round(vatOf(39_396_205.21, 5)), 1_876_010, "до рубля как у финансиста");
assert.ok(Math.abs(usnOf(39_396_205, 5, 1) - 375_654) < 1000, 'УСН ≈ как у финансиста');
const s = cleanTaxSettings({});
assert.equal(s.vatSteps[2].from, 272_500_000, 'по умолчанию — закон 2026');
assert.equal(vatPctFor(0, s), 5, 'с начала года — ставка по прошлому году');
assert.equal(vatPctFor(280_000_000, s), 7);
assert.equal(vatPctFor(10_000_000, { ...s, vatStartPct: 0 }), 0);
const fact = [20e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6, null, null];
const fc = Array(12).fill(30e6);
const y = taxYear(2026, fact, fc, s, '2026-11-16', {}, 15);
assert.equal(y.months[9].kind, 'fact');
assert.equal(y.months[10].kind, 'partial');
assert.equal(y.months[11].kind, 'forecast');
// 200 млн к октябрю + ноябрь: 0 факта + 30 × 15/30 = 15 → 215; декабрь +30 → 245, порог 272,5 не перейдён
assert.equal(Math.round(y.totalBase / 1e6), 245);
assert.equal(y.crossings.length, 0);
const y2 = taxYear(2026, fact, Array(12).fill(60e6), s, '2026-11-16', {}, 15);
const c7 = y2.crossings.find(c => c.pct === 7);
assert.ok(c7 && c7.date.startsWith('2026-12'), 'порог 7 % — в декабре');
assert.equal(y2.months[11].vatPct, 5, 'ставка меняется со следующего месяца после порога');
assert.equal(TAX_DEFAULTS.yearLimit, 490_500_000);
// ОСНО: одна ставка НДС без ступеней, без УСН и без порогов
const so = cleanTaxSettings({ ...s, regime: 'osno', vatStartPct: 22 });
assert.equal(so.regime, 'osno');
assert.equal(vatPctFor(300_000_000, so), 22);
const yo = taxYear(2026, fact, Array(12).fill(60e6), so, '2026-11-16', {}, 15);
assert.equal(yo.crossings.length, 0);
assert.equal(yo.months[0].usn, 0);
assert.equal(cleanTaxSettings({}).regime, 'usn');

// ── Ozon с 01.12.2026: выручка — цена продавца, удержанное сверх неё — в комиссии (прибыль не меняется)
{
  const sellerP = 4025, saleA = 2031.53, comm = -20.13;
  const rev = sellerP, commission = -comm + (rev - saleA);
  assert.equal(Math.round((rev - commission) * 100) / 100, Math.round((saleA + comm) * 100) / 100, 'выручка − комиссия = как раньше');
}

// ── план баланса
const hist: MonthPL[] = Array.from({ length: 11 }, (_, i) => ({
  ym: `2026-${String(i + 1).padStart(2, '0')}`, rev: 20e6 + i * 2e6, mp: (20e6 + i * 2e6) * 0.2, ebitda: (20e6 + i * 2e6) * 0.2 - 2e6,
  np: ((20e6 + i * 2e6) * 0.2 - 2e6) * 0.75, div: 0, tax: 0, orders: 0,
}));
hist.push({ ym: '2026-12', rev: 5e6, mp: 1e6, ebitda: 0, np: 0, div: 0, tax: 0, orders: 0, partial: true });
const start: BalStart = { date: '2026-12-03', equity: 48e6, credits: 16e6, investors: 11e6, otherLiab: 4e6, stock: 37e6, recv: 39e6, cash: 1e6, otherAssets: 2e6 };
const a = defaults(hist, start);
assert.ok(Math.abs(a.mpPct - 0.2) < 1e-9, 'маржа — по 6 закрытым месяцам');
assert.ok(Math.abs(seasonIndex(a).reduce((x, v) => x + v, 0) / 12 - 1) < 1e-9, 'средний сезон = 1');
const flows = new Map([['2027-01', { creditPay: 2e6, investorPay: 1e6 }]]);
const rows = buildPlan(start, hist, a, [{ date: '2027-02-10', kind: 'investor', amount: 5e6, label: 'вклад', source: 'manual' }], flows, 18);
assert.equal(rows.length, 18);
assert.equal(rows[0].ym, '2027-01');
assert.equal(Math.round(rows[0].credits), 14e6);
assert.equal(Math.round(rows[1].investors), 15e6, '−1 млн возврат, +5 млн новый вклад');
for (const r of rows) assert.ok(Math.abs(r.assets - (r.equity + r.credits + r.investors + r.otherLiab)) < 1, 'активы = пассивы');
const need = needFunding(rows.map(r => ({ ...r, gap: r.ym === '2027-03' ? 1e6 : 0 })));
assert.deepEqual(need, { ym: '2027-03', amount: 1e6 });

// ── диагностика
const sig = health(hist, { equity: 48e6, credits: 16e6, investors: 11e6, stock: 37e6, recv: 39e6, cash: 1e6 }, { name: 'Ozon', share: 0.88 }, 30e6);
assert.equal(sig.find(x => x.id === 'conc')?.level, 'r');
assert.equal(sig[0].level, 'r', 'красные сверху');
assert.ok(sig.find(x => x.id === 'lev'), 'долг к своим деньгам');

// финансист правил в среду 16.12 (МСК) → декабрь внесён по воскресенье 13.12
assert.equal(finCoveredDay('2026-12-16T09:00:00Z', '2026-12'), 13);
assert.equal(finCoveredDay('2026-12-02T09:00:00Z', '2026-11'), 30, 'правка в декабре закрывает ноябрь');
assert.equal(finCoveredDay(undefined, '2026-12'), null);
// декабрь без прошлого года: сезон оценивается по внесённым дням, а не как «средний»
const hist2 = hist.map(h => h.partial ? { ...h, rev: 25e6, coveredDays: 14 } : h);
const s2 = defaults(hist2, start).seasonRaw[11];
assert.ok(s2 > 1.5, 'декабрь 25 млн за 14 дней — сильный месяц');

console.log('check-fin-report: ok');
