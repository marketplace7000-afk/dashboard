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

    // займ Ozon (K-5) сверка не ставит — решение владельца 30.11
    f.saveLoan({ loan: { id: 'K-5', lender: 'Ozon Кредит', status: 'Действует' } }, 'проверка');
    const oz = mk('Ozon Кредит · платёж 7', 'out', 'K-5#7', '2027-01-13');
    f.snapSchedules(); f.deleteOp(oz.id, 'Владелец');
    check('займ Ozon не возвращается ни сверкой, ни кнопкой', [f.restoreGuarded('Сверка графиков', '2026-11-30').restored, f.ensureSchedules('кнопка', '2026-11-30').loans, f.allOps().some(o => o.key === 'K-5#7')], [0, 0, false]);

    // прогноз выплат до конца следующего года: среды Ozon, медиана последних 8, удалили — встаёт снова, «Отменено» — нет
    const ozPay = (date: string, plan: number) => f.saveOp({ date, type: 'in', cat: 'Выплата Ozon', descr: 'Ozon', plan, fact: null, status: 'Подтверждено', account: 'Альт1', source: 'Ozon API', resp: '', comment: '', key: 'OZ#' + date }, 'Ozon API');
    [['2026-11-25', 2328112], ['2026-12-02', 2702609], ['2026-12-09', 5171321], ['2026-12-16', 12086572]].forEach(([d, v]) => ozPay(d as string, v as number));
    const n1 = f.ensurePayoutForecasts('Прогноз выплат', '2026-11-30');
    const fc = f.allOps().filter(o => o.cat === 'Выплата Ozon' && o.status === 'Прогноз').sort((x, y) => x.date.localeCompare(y.date));
    check('прогноз Ozon: с 23.12 по средам до 29.12.2027, медиана', [n1, fc[0].date, fc[fc.length - 1].date, fc[0].plan], [54, '2026-12-23', '2027-12-29', 3936965]);
    f.deleteOp(fc[3].id, 'Владелец');
    f.saveOp({ ...fc[4], status: 'Отменено' }, 'Владелец');
    f.finDb().prepare('DELETE FROM fin_restore').run();
    check('удалённый прогноз встаёт снова, отменённый — нет', f.ensurePayoutForecasts('Прогноз выплат', '2026-11-30'), 1);

    // 04.12: вклады инвесторов — удалённые проценты/возврат встают сами; «Продлить на год» = тело + невыплаченные проценты на 12 мес.
    const deal = f.saveDeal({ person: 'Иван', name: 'Вклад', start: '2026-06-15', amount: 1000000, rate: 24, term: 12, mode: 'Ежемесячно' }, 'проверка');
    const invRows = () => f.allOps().filter(o => o.key?.startsWith(deal.id + '#'));
    // 01.01.2027: берём ближайшую будущую строку процентов, а не «январь 2027» — проверка не должна стареть
    const jan = invRows().filter(o => o.key?.includes('#%') && !o.key.endsWith('%end')).sort((x, y) => x.date.localeCompare(y.date))[0]!;
    f.deleteOp(jan.id, 'Владелец');
    check('удалённые проценты за месяц вклада встают сверкой', [f.ensureSchedules('Сверка графиков').investors, invRows().some(o => o.key === jan.key)], [1, true]);
    const remInt = f.dealsCalc().find(d => d.id === deal.id)!.remInt;
    const nd = f.prolongYear({ id: deal.id }, 'проверка');
    check('продлить на год: новый вклад = тело + проценты, 12 мес., та же ставка, с даты окончания',
      [nd.amount, nd.term, nd.rate, nd.start, nd.mode, f.dealsCalc().find(d => d.id === deal.id)!.status, invRows().filter(o => o.status !== 'Исполнено').length],
      [1000000 + remInt, 12, 24, '2027-06-15', 'Ежемесячно', 'Пролонгирован', 0]);

    // 07.12: отмена продления; продление на N месяцев; проценты без прибавки не теряются
    const unp = f.unprolong({ id: nd.id }, 'проверка');
    check('отменить продление: новый вклад удалён, прежний снова действует со своими строками',
      [unp.id, unp.status, f.dealsCalc().some(d => d.id === nd.id), invRows().filter(o => o.status !== 'Исполнено').length > 0], [deal.id, 'Действует', false, true]);
    const n3 = f.prolongYear({ id: deal.id, months: 3, addInt: false }, 'проверка');
    const kept = invRows().find(o => o.key === `${deal.id}#%end`);
    check('продлить на 3 мес. без процентов: сумма = тело, срок 3, проценты остались строкой к выплате',
      [n3.amount, n3.term, n3.end, kept?.plan, kept?.date], [1000000, 3, '2027-09-15', remInt, '2027-06-15']);
    let ue = ''; try { f.unprolong({ id: deal.id }, 'проверка'); } catch (e) { ue = (e as Error).message; }
    check('отменить можно только продление', ue, 'этот вклад — не продление');

    // 10.12: случай Светланы — 1 300 000 под 25 % на 2 мес., проценты в конце; проценты отметили «Исполнено» прямо в календаре,
    // тело продлеваем на год под 18 % с выплатой процентов каждый месяц
    const sv = f.saveDeal({ person: 'Светлана', name: 'Вклад С', start: '2026-10-13', amount: 1300000, rate: 25, term: 2, mode: 'В конце срока' }, 'проверка');
    const svRows = (id: string) => f.allOps().filter(o => o.key?.startsWith(id + '#'));
    const svInt = svRows(sv.id).find(o => o.key === `${sv.id}#%end`)!;
    f.saveOp({ ...svInt, status: 'Исполнено', fact: svInt.plan }, 'Владелец');
    check('проценты, отмеченные «Исполнено» в календаре, считаются выплаченными', f.dealsCalc().find(d => d.id === sv.id)!.remInt, 0);
    const svStart = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
    const sv2 = f.prolongYear({ id: sv.id, months: 12, addInt: false, rate: 18, mode: 'Ежемесячно' }, 'проверка');
    const sv2Rows = svRows(sv2.id).sort((a, b) => a.date.localeCompare(b.date));
    check('продление 1 300 000 на год под 18 % ежемесячно: 12 выплат по 19 500, тело 13.12.2027, лишних строк у старого нет',
      [sv2.amount, sv2.rate, sv2.mode, sv2.start, sv2Rows.filter(o => o.cat === 'Инвестор — проценты').length, sv2Rows[0].plan, sv2Rows[0].date,
        sv2Rows.find(o => o.key === `${sv2.id}#body`)?.date, svRows(sv.id).map(o => o.status)],
      // начало продления — не раньше сегодняшнего дня (14.12: проверка была привязана к дате 13.12 и упала)
      (() => { const st = [svStart, '2026-12-13'].sort().pop()!; // 01.01.2027: первая выплата — 1-е число следующего месяца, тело — через год от начала (не зашитые даты)
        const y = Number(st.slice(0, 4)), m = Number(st.slice(5, 7)); const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
        return [1300000, 18, 'Ежемесячно', st, 12, 19500, next, `${y + 1}${st.slice(4)}`, ['Исполнено']]; })());

    // 10.12: строку перетащили в другой день — переезжает на новую дату и встаёт на своё место
    const [m1, m2] = ['2026-12-16', '2026-12-13'].map(date => f.saveOp({ date, type: 'out', cat: 'Статья', descr: 'перенос ' + date, plan: 100, fact: null, status: 'План', account: '', resp: '', comment: '', key: null }, 'проверка'));
    f.orderDay({ date: '2026-12-13', ids: [m1.id, m2.id] }, 'проверка');
    check('перетащили с 16.12 на 13.12: дата сменилась, порядок как бросили',
      f.allOps().filter(o => o.id === m1.id || o.id === m2.id).map(o => [o.id, o.date, o.pos]), [[m1.id, '2026-12-13', 1], [m2.id, '2026-12-13', 2]]);
  } finally { f.closeFinDb(); rmSync(dir, { recursive: true, force: true }); }
  if (fails) { console.error(`check-fin-tpl: ошибок ${fails}`); process.exit(1); }
  console.log('check-fin-tpl: всё верно');
})();
