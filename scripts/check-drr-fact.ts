/**
 * Проверка ДРР «Цен» из сверенного рекламного расхода (api/_lib/ads/drrFact.ts, 21.12.2026).
 *
 * Правила, которые здесь закреплены:
 *  • расход разносится по товарным строкам площадки, а не делится поровну;
 *  • официально списанное, но не разнесённое по товарам, видно как «не распределено»
 *    с причиной, а не превращается в ноль у товаров;
 *  • окно, не прошедшее сверку, не даёт ДРР, а 0 % — только при сверенном отсутствии расхода;
 *  • расход без заказов — причина, а не 0 % и не бесконечность.
 *
 * Запуск: npm run check
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'av-check-drr-'));
process.env.CACHE_DIR = dir;
process.env.COSTS_FILE = join(dir, 'costs.json');
process.env.SETTINGS_FILE = join(dir, 'settings.json');

let failed = 0;
function check(name: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failed++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `\n      получили ${JSON.stringify(actual)}\n      ждали    ${JSON.stringify(expected)}`}`);
}

async function main() {
  const { allocate, ozonKeyOf } = await import('../api/_lib/ads/drrFact');
  const { drrFor, pickDrr } = await import('../api/_lib/productEcon');
  const { parseOzonExpense } = await import('../api/_lib/ads/sync');
  const { drrForCalc, drrLabel } = await import('../src/utils/drrLabel');

  const dates = ['2026-12-14', '2026-12-15'];
  const map: Record<string, string> = { '111': 'BOARD-JSK-X04', '222': 'BOARD-JSK-X08' };
  const keyOf = (sku: string) => map[sku] ?? null;
  const orders = new Map([['BOARD-JSK-X04', { amount: 10_000, cnt: 3 }], ['BOARD-JSK-X08', { amount: 20_000, cnt: 9 }], ['NO-ADS', { amount: 5_000, cnt: 5 }]]);
  const base = { mp: 'ozon' as const, from: dates[0], to: dates[1], dates, keyOf, orders, ordersDays: 2 };
  const cov = new Set(dates);

  console.log('Товар в нескольких кампаниях, повторная загрузка строки');
  const ok = allocate({
    ...base,
    stat: [
      { date: dates[0], campaign_id: 'A', sku: '222', spend: 100 },
      { date: dates[0], campaign_id: 'A', sku: '222', spend: 100 },   // та же строка второй раз
      { date: dates[0], campaign_id: 'B', sku: '222', spend: 50 },
      { date: dates[1], campaign_id: 'C', sku: '111', spend: 30 },    // кампания C на паузе с 15.12
    ],
    official: { covered: cov, rows: [
      { date: dates[0], campaign_id: 'A', obj_type: 'SKU', spend: 100 },
      { date: dates[0], campaign_id: 'B', obj_type: 'SKU', spend: 50 },
      { date: dates[1], campaign_id: 'C', obj_type: 'SKU', spend: 30 },
    ] },
  });
  check('расходы кампаний по товару складываются, дубль строки не задваивает', ok.byKey['BOARD-JSK-X08'].spend, 150);
  check('кампания на паузе с прошлым расходом учтена', ok.byKey['BOARD-JSK-X04'].spend, 30);
  check('окно сверено', ok.verified, true);
  check('не распределено — ноль', ok.unallocated, 0);

  console.log('\nНеполная пачка: кампания списала деньги, товарных строк нет');
  const partial = allocate({
    ...base,
    stat: [{ date: dates[0], campaign_id: 'A', sku: '222', spend: 100 }],
    official: { covered: cov, rows: [
      { date: dates[0], campaign_id: 'A', obj_type: 'SKU', spend: 100 },
      { date: dates[0], campaign_id: 'D', obj_type: 'SKU', spend: 70 },
    ] },
  });
  check('окно не сверено', partial.verified, false);
  check('недособранный расход виден как нераспределённый', partial.unallocatedParts.map(p => [p.reason, p.rub]), [['товарная статистика за день не собрана', 70]]);
  const over = allocate({
    ...base,
    stat: [{ date: dates[0], campaign_id: 'A', sku: '222', spend: 1015.39 }],
    official: { covered: cov, rows: [{ date: dates[0], campaign_id: 'A', obj_type: 'SKU', spend: 1000 }] },
  });
  check('перерасход сверх бюджета до 2 % — сверено, превышение видно отдельно', [over.verified, over.overAllocated], [true, 15.39]);
  check('по товарам ложится ровно списанное', [over.allocated, over.byKey['BOARD-JSK-X08'].spend], [1000, 1000]);
  const noCov = allocate({ ...base, stat: [], official: { covered: new Set([dates[0]]), rows: [] } });
  check('день без собранных списаний — не сверено', noCov.verified, false);
  const big = allocate({
    ...base,
    stat: [{ date: dates[0], campaign_id: 'A', sku: '222', spend: 1100 }],
    official: { covered: cov, rows: [{ date: dates[0], campaign_id: 'A', obj_type: 'SKU', spend: 1000 }] },
  });
  check('статистика выше списаний больше чем на 2 % — не сверено', big.verified, false);
  const zeroKey = drrFor(null, partial, 'NO-ADS');
  check('товар без строк в несверенном окне — не 0 %, а неизвестно', zeroKey.value, null);

  console.log('\nВнешний трафик и «Оплата за заказ» — без разбивки по товарам');
  const extra = allocate({
    ...base,
    stat: [{ date: dates[0], campaign_id: 'A', sku: '222', spend: 100 }],
    official: { covered: cov, rows: [
      { date: dates[0], campaign_id: 'A', obj_type: 'SKU', spend: 100 },
      { date: dates[0], campaign_id: 'V', obj_type: 'REF_VK', spend: 40 },
      { date: dates[1], campaign_id: 'P', obj_type: 'SEARCH_PROMO', spend: 25 },
    ] },
  });
  check('сверено (это не дыра в данных, а расход без товаров)', extra.verified, true);
  check('расход площадки = разнесено + не разнесено', [extra.official, extra.allocated, extra.unallocated], [165, 100, 65]);
  check('причины названы', extra.unallocatedParts.map(p => p.rub), [40, 25]);

  console.log('\nНесопоставленный SKU');
  const unm = allocate({
    ...base,
    stat: [{ date: dates[0], campaign_id: 'A', sku: '999', spend: 80 }],
    official: { covered: cov, rows: [{ date: dates[0], campaign_id: 'A', obj_type: 'SKU', spend: 80 }] },
  });
  check('расход SKU без артикула не теряется', unm.unmapped, [{ sku: '999', rub: 80 }]);
  check('и показан как нераспределённый', unm.unallocated, 80);
  const conflict = ozonKeyOf({ '5': 'AAA' }, new Map([['5', 'BBB']]));
  check('две карты расходятся — привязка не проверена', conflict('5'), null);
  const agree = ozonKeyOf({ '6': 'aaa' }, new Map([['6', 'AAA']]));
  check('карты согласны — привязка есть', agree('6'), 'AAA');

  console.log('\nДРР товара');
  check('расход ÷ все заказы', drrFor(ok, ok, 'BOARD-JSK-X08').value, 0.8);
  check('реальный ноль: окно сверено, расхода нет', [drrFor(ok, ok, 'NO-ADS').value, drrFor(ok, ok, 'NO-ADS').origin], [0, 'no-ads']);
  const noOrders = allocate({
    ...base, orders: new Map(),
    stat: [{ date: dates[0], campaign_id: 'A', sku: '222', spend: 100 }],
    official: { covered: cov, rows: [{ date: dates[0], campaign_id: 'A', obj_type: 'SKU', spend: 100 }] },
  });
  const v = drrFor(noOrders, noOrders, 'BOARD-JSK-X08');
  check('расход без заказов — причина, а не 0 %', [v.value, /без|заказов нет/.test(v.note ?? '')], [null, true]);
  const stale = { ...ok, stale: true, from: '2026-12-07', to: '2026-12-13' };
  check('прошлое сверенное окно подписано своими датами', /07\.12–13\.12/.test(drrFor(stale, partial, 'BOARD-JSK-X08').note ?? ''), true);
  check('мало заказов за 7 дн → берётся окно 30 дн',
    pickDrr({ d7: { current: ok, shown: ok }, d30: { current: ok, shown: ok } }, 'BOARD-JSK-X04').drrPick, '30d');

  console.log('\nWB: сверка по наличию статистики за каждый день');
  const wb = allocate({ ...base, mp: 'wb', keyOf: s => s, official: null, stat: [{ date: dates[0], campaign_id: 'A', sku: '777', spend: 10 }] });
  check('дня без статистики нет — не сверено', [wb.verified, wb.problems.length], [false, 1]);

  console.log('\nСписания Ozon: деньги + бонусы + предоплата, по кампании и дню');
  const exp = parseOzonExpense({ rows: [
    { id: '1', date: '2026-12-14', moneySpent: '100,50', bonusSpent: '1000,00', prepaymentSpent: '0,00' },
    { id: '2', date: '2026-12-14', moneySpent: '1 200,00', bonusSpent: '0', prepaymentSpent: '0' },
  ] }, new Map([['2', 'REF_VK']]));
  check('суммы и тип кампании', exp.map(r => [r.campaign_id, r.obj_type, r.spend]), [['1', null, 1100.5], ['2', 'REF_VK', 1200]]);

  console.log('\nКалькулятор маржи не подменяет неизвестный ДРР');
  check('нет факта — 0 и пометка', drrForCalc(undefined, { drr: { value: null, origin: 'none', note: 'не сверено' } }), { drr: 0, unknown: true });
  check('ручное значение главнее', drrForCalc(5, { drr: { value: null, origin: 'none' } }), { drr: 5, unknown: false });
  check('подпись ручного', drrLabel(5, true, false, undefined), 'Реклама ДРР (5%) · вручную');
  check('подпись неизвестного', /неизвестен.*не учтена/.test(drrLabel(0, false, true, { drr: { value: null, origin: 'none', note: 'x' } })), true);
  check('оценка магазина подписана', /оценка/.test(drrLabel(3, false, false, { drr: { value: 3, origin: 'store-avg' } })), true);

  console.log(failed ? `\nРАСХОЖДЕНИЙ: ${failed}` : '\nВсё сходится.');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
