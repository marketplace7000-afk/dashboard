/**
 * Проверка 30.11.2026: порядок строк внутри дня (перетаскивание), справочник дней (блоки → календарь, календарь → блок)
 * и возврат удалённых будущих строк по графику (Альт1, Ко-Фи, выплаты) при сверке.
 * Запуск: npx tsx scripts/check-fin-tpl.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let fails = 0;
const check = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fails++; console.error(`✗ ${name}: получили ${JSON.stringify(got)}, ждали ${JSON.stringify(want)}`); } else console.log(`✓ ${name}`);
};

(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fin-tpl-'));
  process.env.CACHE_DIR = dir;
  const f = await import('../api/_lib/finance');
  const sh = await import('../shared/finance');
  try {
    const D = '2027-01-15';
    const mk = (descr: string, type: 'in' | 'out', key: string | null = null, date = D) =>
      f.saveOp({ date, type, cat: 'Статья', descr, plan: 100, fact: null, status: 'План', account: 'Точка', resp: '', comment: '', key }, 'проверка');
    const a = mk('А', 'out'), b = mk('Б', 'in'), c = mk('В', 'out');
    const day = () => sh.monthView('2027-01', f.allOps(), f.getSettings(), '2026-11-30').days.find(d => d.date === D)!.ops.map(o => o.descr);
    check('без перетаскивания: приходы сверху', day(), ['Б', 'А', 'В']);
    f.orderDay({ date: D, ids: [c.id, a.id, b.id] }, 'проверка');
    check('после перетаскивания — порядок как поставили', day(), ['В', 'А', 'Б']);
    mk('Г', 'in');
    check('новая строка дня — в конце', day(), ['В', 'А', 'Б', 'Г']);
    f.copyOps({ ids: [c.id], to: D }, 'проверка');
    check('копия в тот же день — в конце', day(), ['В', 'А', 'Б', 'Г', 'В']);

    // справочник
    let bl = f.tplBlock({ name: 'День 1' }, 'проверка');
    const blockId = bl[0].id;
    f.tplOp({ blockId, type: 'out', cat: 'Аренда', descr: 'Склад', plan: 50000, account: 'Точка', resp: 'Александр', comment: '' }, 'проверка');
    bl = f.tplOp({ blockId, type: 'out', cat: 'Зарплата', descr: '', plan: 120000, account: 'Точка', resp: '', comment: '' }, 'проверка');
    const [t1, t2] = bl[0].ops;
    f.tplOrder({ blockId, ids: [t2.id, t1.id] });
    check('порядок строк блока', f.tplAll()[0].ops.map(o => o.cat), ['Зарплата', 'Аренда']);
    const res = f.tplApply({ blockIds: [blockId], to: '2027-02-03' }, 'проверка');
    const feb = sh.monthView('2027-02', f.allOps(), f.getSettings(), '2026-11-30').days.find(d => d.date === '2027-02-03')!.ops;
    check('блок → календарь: 2 строки «План» в порядке блока', [res.ops.length, feb.map(o => [o.cat, o.status, o.plan, o.key])], [2, [['Зарплата', 'План', 120000, null], ['Аренда', 'План', 50000, null]]]);
    f.tplApply({ ids: [t1.id], to: '2027-02-03' }, 'проверка');
    check('отдельная строка → в конец дня', sh.monthView('2027-02', f.allOps(), f.getSettings(), '2026-11-30').days.find(d => d.date === '2027-02-03')!.ops.map(o => o.cat), ['Зарплата', 'Аренда', 'Аренда']);
    bl = f.tplFromOps({ ids: [a.id, b.id], newName: 'Из календаря' }, 'проверка');
    check('календарь → новый блок', bl.map(x => [x.name, x.ops.map(o => o.descr)]), [['День 1', ['', 'Склад']], ['Из календаря', ['А', 'Б']]]);
    let err = ''; try { f.tplApply({ blockIds: [999], to: '2027-02-03' }, 'проверка'); } catch (e) { err = (e as Error).message; }
    check('пустой выбор — понятная ошибка', err, 'в выбранном нет ни одной строки');

    // возврат удалённых строк по графику
    const loan = mk('Альт1 · платёж 9', 'out', 'K-1#9', '2027-01-20');
    const pay = mk('WB выплата', 'in', 'WB#2027-01-19', '2027-01-19');
    const past = mk('Ко-Фи · прошлый', 'out', 'K-4#1', '2026-11-20');
    const own = mk('Своя строка', 'out', null, '2027-01-20');
    f.deleteOp(loan.id, 'Владелец'); f.deleteOp(pay.id, 'Владелец'); f.deleteOp(past.id, 'Владелец'); f.deleteOp(own.id, 'Владелец');
    const r1 = f.restoreGuarded('Сверка графиков', '2026-11-30');
    check('вернулись будущие строки по графику, прошлая и ручная — нет', r1.keys.sort(), ['K-1#9', 'WB#2027-01-19']);
    const back = f.allOps().find(o => o.key === 'K-1#9');
    check('возвращённая строка — та же сумма и дата', [back?.date, back?.plan, back?.descr], ['2027-01-20', 100, 'Альт1 · платёж 9']);
    check('второй проход ничего не возвращает', f.restoreGuarded('Сверка графиков', '2026-11-30').restored, 0);
    const cancelled = f.allOps().find(o => o.key === 'WB#2027-01-19')!;
    f.saveOp({ ...cancelled, status: 'Отменено' }, 'Владелец');
    check('«Отменено» — строка остаётся, возвращать нечего', [f.allOps().filter(o => o.key === 'WB#2027-01-19').length, f.restoreGuarded('Сверка графиков', '2026-11-30').restored], [1, 0]);

    // кнопка «Выплаты и кредиты»: платежи кредита из запомненного графика (в т. ч. из журнала удалённых), погашенный кредит — нет
    f.saveLoan({ loan: { id: 'K-1', lender: 'Альт1', status: 'Действует' } }, 'проверка');
    f.saveLoan({ loan: { id: 'K-9', lender: 'Старый', status: 'Погашен' } }, 'проверка');
    const p1 = mk('Альт1 · платёж 10', 'out', 'K-1#10', '2027-02-01');
    const p2 = mk('Альт1 · платёж 11', 'out', 'K-1#11', '2027-02-08');
    const old = mk('Старый · платёж 1', 'out', 'K-9#1', '2027-02-01');
    f.snapSchedules();
    f.deleteOp(p1.id, 'Владелец'); f.deleteOp(p2.id, 'Владелец'); f.deleteOp(old.id, 'Владелец');
    f.finDb().prepare('DELETE FROM fin_restore').run();   // как 30.11: очередь возврата очищена
    const e1 = f.ensureSchedules('кнопка', '2026-11-30');
    check('кнопка вернула 2 платежа действующего кредита, погашенный — нет', [e1.loans, ['K-1#10', 'K-1#11', 'K-9#1'].map(k => f.allOps().some(o => o.key === k))], [2, [true, true, false]]);
    check('повторное нажатие ничего не добавляет', f.ensureSchedules('кнопка', '2026-11-30').loans, 0);
  } finally { f.closeFinDb(); rmSync(dir, { recursive: true, force: true }); }
  if (fails) { console.error(`check-fin-tpl: ошибок ${fails}`); process.exit(1); }
  console.log('check-fin-tpl: всё верно');
})();
