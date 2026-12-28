/**
 * «Товары по выручке» на главной (shared/revenueTiers.ts) и поле sold в getRnpSummary.
 * База для второй части — временная, рабочие данные не трогаем. Запуск: npm run check
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { REVENUE_TIERS, revenueTiers, tierOf } from '../shared/revenueTiers';

let failed = 0;
function check(name: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failed++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `\n      получили ${JSON.stringify(actual)}\n      ждали    ${JSON.stringify(expected)}`}`);
}
const many = (n: number, rub: number) => Array.from({ length: n }, () => ({ rub, cnt: 2 }));
const counts = (r: ReturnType<typeof revenueTiers>) => REVENUE_TIERS.map(t => r.tiers[t.key].length);

const ex = revenueTiers([...many(10, 40_000), ...many(3, 150_000), ...many(4, 350_000), ...many(5, 700_000), ...many(7, 1_500_000)]);
check('контрольный пример: ступени', counts(ex), [0, 7, 5, 4, 3, 10]);
check('контрольный пример: всего SKU', ex.all.length, 29);
check('контрольный пример: доля от 300 тыс.', ex.strongPct!.toFixed(2), '55.17');
check('сумма ступеней = всего', counts(ex).reduce((a, b) => a + b, 0), ex.all.length);
check('средний чек = сумма ÷ штуки', ex.avgCheck, ex.rub / 58);
check('сортировка от большей суммы', revenueTiers([{ rub: 1, cnt: 1 }, { rub: 9, cnt: 1 }, { rub: 5, cnt: 1 }]).tiers.t0.map(p => p.rub), [9, 5, 1]);

for (const [rub, key] of [
  [3_000_000, 't3m'], [2_999_999.99, 't1m'], [1_000_000, 't1m'], [999_999.99, 't500'], [500_000, 't500'], [499_999.99, 't300'],
  [300_000, 't300'], [299_999.99, 't100'], [100_000, 't100'], [99_999.99, 't0'], [0, 't0'],
] as const) check(`граница ${rub} ₽ → ${key}`, tierOf(rub), key);
check('ровно 300 000 ₽ входит в долю, 299 999,99 — нет', revenueTiers([{ rub: 300_000, cnt: 1 }, { rub: 299_999.99, cnt: 1 }]).strongPct, 50);

const none = revenueTiers([]);
check('пустой период', [counts(none), none.all.length, none.avgCheck, none.strongPct], [[0, 0, 0, 0, 0, 0], 0, null, null]);
check('строка с нулём заказов — не SKU с заказами', revenueTiers([{ rub: 0, cnt: 0 }]).all.length, 0);

// getRnpSummary: сегодняшний день, воронка WB против supplier/orders, товары без себестоимости, ссылки.
const dir = mkdtempSync(join(tmpdir(), 'av-tiers-'));
process.env.CACHE_DIR = dir;
process.env.COSTS_FILE = join(dir, 'costs.json');
const cost = { cost: 100, source: 'manual', updatedAt: '' };
writeFileSync(process.env.COSTS_FILE, JSON.stringify({ items: { 'WB-A': cost, 'OZ-A': cost, 'OZ-B': cost }, updatedAt: '' }));
const { getRnpSummary } = await import('../api/_lib/rnp');
const today = new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);
const back = (n: number) => new Date(Date.parse(today + 'T00:00:00Z') - n * 86_400_000).toISOString().slice(0, 10);
check('пустая база: sold пуст, суммы неизвестны (не ноль)', [getRnpSummary('wb', back(2), today).sold, getRnpSummary('wb', back(2), today).amount], [[], [null, null, null]]);

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const db = new DatabaseSync(join(dir, 'rnp.sqlite'));
const item = db.prepare('INSERT INTO rnp_item (mp, sku, article, name, photo, ext_id) VALUES (?, ?, ?, ?, ?, ?)');
item.run('wb', '111', 'WB-A', 'Товар', 'ph', '');
item.run('wb', '222', 'WB-ВЫКУП', '', '', '');
item.run('ozon', 'OZ-A', 'OZ-A', '', '', '777');
item.run('ozon', 'OZ-B', 'OZ-B', '', '', '');
const fact = db.prepare('INSERT INTO rnp_fact (mp, date, sku, metric, value) VALUES (?, ?, ?, ?, ?)');
const put = (mp: string, date: string, sku: string, m: string, v: number) => fact.run(mp, date, sku, m, v);
put('wb', back(2), '111', 'ordered_amount', 1000.4); put('wb', back(2), '111', 'ordered_cnt', 1);      // дня воронки нет
put('wb', back(1), '111', 'ordered_amount', 5000); put('wb', back(1), '111', 'ordered_cnt', 5);        // есть воронка — это не берём
put('wb', back(1), '111', 'wbf_order_sum', 7000); put('wb', back(1), '111', 'wbf_order_cnt', 7);
put('wb', today, '111', 'wbf_order_sum', 300); put('wb', today, '111', 'wbf_order_cnt', 1);
put('wb', back(1), '222', 'wbf_order_sum', 9999); put('wb', back(1), '222', 'wbf_order_cnt', 1);       // без себестоимости
put('wb', back(3), '111', 'ordered_amount', 1e6);                                                       // до периода
for (const [s, r] of [['OZ-A', 10], ['OZ-B', 20]] as const) { put('ozon', today, s, 'ordered_amount', r); put('ozon', today, s, 'ordered_cnt', 1); }
db.close();
const w = getRnpSummary('wb', back(2), today), o = getRnpSummary('ozon', back(2), today);
check('WB: воронка + день без воронки + сегодня, без товара для выкупов', w.sold,
  [{ sku: '111', article: 'WB-A', name: 'Товар', photo: 'ph', link: 'https://www.wildberries.ru/catalog/111/detail.aspx', cnt: 9, rub: 8300.4 }]);
check('WB: сумма sold = сумма заказов площадки', w.sold.reduce((s, p) => s + p.rub, 0), w.amount.reduce<number>((s, v) => s + (v ?? 0), 0));
check('Ozon: ссылка по ext_id, без ext_id — null', o.sold.map(p => [p.sku, p.link]), [['OZ-B', null], ['OZ-A', 'https://www.ozon.ru/product/777/']]);
try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows держит открытую базу — временная папка очистится системой */ }

console.log(failed ? `\nРАСХОЖДЕНИЙ: ${failed}` : '\nВсё сходится.');
process.exit(failed ? 1 : 0);
