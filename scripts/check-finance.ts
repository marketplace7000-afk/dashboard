/**
 * Проверка раздела «Финансы» (19.11.2026): остаток по дням, итоги месяца, инвесторы, кредиты,
 * запись в базу (временная папка). Запуск: npx tsx scripts/check-finance.ts
 * С переменной FIN_EXPORT=<путь к выгрузке Google-таблицы> дополнительно сверяет перенос
 * с цифрами таблицы (остаток 23.11, долг инвесторам).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cashDay, dailyCash, dealCalc, investorSchedule, loanSchedule, monthView, opAmount, type FinOp, type FinSettings, type InvestorDeal } from '../shared/finance';

let fails = 0;
const check = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fails++; console.error(`✗ ${name}: получили ${JSON.stringify(got)}, ждали ${JSON.stringify(want)}`); } else console.log(`✓ ${name}`);
};
const op = (id: number, date: string, type: 'in' | 'out', plan: number, status: FinOp['status'] = 'План', fact: number | null = null): FinOp =>
  ({ id, date, type, cat: '', descr: 't', plan, fact, status, account: '', source: '', resp: '', comment: '', key: null });
const S: FinSettings = { balance: 1000, balanceDate: '2026-11-18', minBalance: 500 };

// ─── остаток ───────────────────────────────────────────────────────────────
check('исполненное в прогноз не входит', cashDay(op(1, '2026-11-20', 'in', 100, 'Исполнено', 100), S.balanceDate), null);
check('отменённое не входит', cashDay(op(1, '2026-11-20', 'in', 100, 'Отменено'), S.balanceDate), null);
check('просроченное — на дату остатка', cashDay(op(1, '2026-11-10', 'out', 100), S.balanceDate), '2026-11-18');
check('итог месяца: исполненное по факту', opAmount(op(1, '2026-11-10', 'out', 100, 'Исполнено', 90)), 90);
check('итог месяца: исполненное без факта — по плану', opAmount(op(1, '2026-11-10', 'out', 100, 'Исполнено')), 100);
check('итог месяца: перенесённое не считается', opAmount(op(1, '2026-11-10', 'out', 100, 'Перенесено')), 0);
const ops = [op(1, '2026-11-10', 'out', 300), op(2, '2026-11-19', 'in', 200), op(3, '2026-11-20', 'out', 2000), op(4, '2026-11-21', 'in', 5000, 'Исполнено', 5000)];
const cash = dailyCash(ops, S, '2026-11-21');
check('остаток по дням', cash.map(c => c.end), [700, 900, -1100, -1100]);
const mv = monthView('2026-11', ops, S, '2026-11-18');
check('месяц: дни до даты остатка без остатка', mv.days[0].end, null);
check('месяц: разрыв', mv.days[19].signal, 'gap');
check('месяц: приход и расход', [mv.totals.in, mv.totals.out], [5200, 2300]);
check('месяц: минимум', [mv.totals.min, mv.totals.minDate], [-1100, '2026-11-20']);

// ─── инвесторы ─────────────────────────────────────────────────────────────
const deal: InvestorDeal = { id: 'INV-900', person: 'Тест', name: 'Тест', start: '2026-06-15', amount: 120000, rate: 20, term: 12, mode: 'Ежемесячно', status: 'Действует', fromId: null, comment: '' };
const c = dealCalc(deal, [{ id: 1, date: '2026-07-15', dealId: 'INV-900', kind: 'Проценты', amount: 2000, comment: '', source: '' }]);
check('вклад: проценты за срок и остаток', [c.totalInt, c.paidInt, c.remInt, c.remBody, c.monthly, c.end], [24000, 2000, 22000, 120000, 2000, '2027-06-15']);
const sch = investorSchedule(c, '2026-11-18');
check('вклад: ежемесячные с декабря + остаток в конце + тело', [sch.length, sch[0].date, sch[0].plan, sch.at(-1)!.key, sch.at(-1)!.plan], [9, '2026-12-01', 2000, 'INV-900#body', 120000]);
check('вклад: сумма процентов в графике = остаток процентов', sch.filter(o => o.cat === 'Инвестор — проценты').reduce((s, o) => s + o.plan, 0), 22000);
check('закрытый вклад: долга нет и графика нет', [dealCalc({ ...deal, status: 'Пролонгирован' }, []).owed, investorSchedule(dealCalc({ ...deal, status: 'Возвращён' }, []), '2026-11-18').length], [0, 0]);
const end = investorSchedule(dealCalc({ ...deal, mode: 'В конце срока', start: '2025-01-10' }, []), '2026-11-18');
check('просроченный вклад: выплата на сегодня с пометкой', [end[0].date, end[0].comment.startsWith('срок вклада прошёл')], ['2026-11-18', true]);

// ─── кредиты ───────────────────────────────────────────────────────────────
const ls = loanSchedule('K-9', 'Банк', '2026-11-30', 3, 1000, 'month', 'Точка');
check('кредит: помесячно, конец месяца не уезжает', ls.map(o => o.date), ['2026-11-30', '2026-12-30', '2027-01-30']);
check('кредит: ключи', ls.map(o => o.key), ['K-9#1', 'K-9#2', 'K-9#3']);
check('кредит: раз в неделю', loanSchedule('K-9', 'Б', '2026-12-30', 2, 1, 'week', '').map(o => o.date), ['2026-12-30', '2027-01-06']);

// ─── база ──────────────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), 'fin-'));
process.env.CACHE_DIR = dir;
(async () => {
  const f = await import('../api/_lib/finance');
  try {
    f.importAll({ settings: S, ops: [], deals: [], moves: [], loans: [], categories: [{ name: 'Выплата Ozon', type: 'in' }], accounts: ['Точка'] }, 'проверка');
    const a = f.saveOp({ date: '2026-11-25', type: 'in', cat: 'Выплата Ozon', descr: '', plan: 1000, fact: null, status: 'Прогноз' }, 'проверка');
    const b = f.saveOp({ ...a, status: 'Исполнено', fact: 990 }, 'проверка');
    check('строка: правка сохраняется', [b.id, b.status, b.fact], [a.id, 'Исполнено', 990]);
    let err = ''; try { f.saveOp({ date: '2026-13-01', type: 'in', plan: 1, status: 'План', cat: 'x' }, 'проверка'); } catch (e) { err = (e as Error).message; }
    check('строка: неверная дата не сохраняется', err, 'укажите дату');
    const d = f.saveDeal({ person: 'Тест', start: '2026-06-15', amount: 120000, rate: 20, term: 12, mode: 'Ежемесячно' }, 'проверка');
    check('новый вклад: номер и строки в календаре', [d.id, f.allOps().filter(o => o.key?.startsWith('INV-001#')).length > 0], ['INV-001', true]);
    const afterPay = f.addMove({ dealId: 'INV-001', kind: 'Проценты', date: '2026-12-02', amount: 2000 }, 'проверка');
    check('выплата %: строка календаря исполнена', f.allOps().filter(o => o.key?.startsWith('INV-001#%') && o.status === 'Исполнено').length, 1);
    check('выплата %: остаток процентов уменьшился', afterPay.remInt, 22000);
    const p = f.prolong({ id: 'INV-001', start: '2027-06-15', amount: 120000, rate: 22, term: 6, mode: 'В конце срока' }, 'проверка');
    check('пролонгация: новый вклад ссылается на старый', [p.id, p.fromId], ['INV-002', 'INV-001']);
    check('пролонгация без прибавки процентов: старые строки сняты, исполненная осталась, невыплаченные 22 000 % — строкой к выплате', f.allOps().filter(o => o.key?.startsWith('INV-001#')).map(o => [o.status, o.key?.endsWith('%end') ? o.plan : null]), [['Исполнено', null], ['План', 22000]]);
    check('пролонгация: старый вклад закрыт', f.dealsCalc().find(x => x.id === 'INV-001')!.status, 'Пролонгирован');
    f.addMove({ dealId: 'INV-002', kind: 'Возврат тела', date: '2027-12-15', amount: 120000 }, 'проверка');
    // 10.12: тело вернули, проценты ещё нет — вклад открыт, строка процентов осталась; выплатили и их — закрыт
    check('тело вернули, проценты нет: вклад открыт, к выплате только проценты', [f.dealsCalc().find(x => x.id === 'INV-002')!.status, f.allOps().filter(o => o.key?.startsWith('INV-002#') && o.status !== 'Исполнено').map(o => o.key)], ['Действует', ['INV-002#%end']]);
    let over = ''; try { f.payDeal({ dealId: 'INV-002', date: '2027-12-15', interest: 999999, body: 0 }, 'проверка'); } catch (e) { over = (e as Error).message; }
    check('больше остатка процентов выплатить нельзя', over.startsWith('по процентам осталось'), true);
    const rest = f.dealsCalc().find(x => x.id === 'INV-002')!.remInt;
    f.payDeal({ dealId: 'INV-002', date: '2027-12-15', interest: rest, body: 0 }, 'проверка');
    check('полный возврат: вклад «Возвращён», будущих строк нет', [f.dealsCalc().find(x => x.id === 'INV-002')!.status, f.allOps().filter(o => o.key?.startsWith('INV-002#') && o.status !== 'Исполнено').length], ['Возвращён', 0]);
    let twice = ''; try { f.payDeal({ dealId: 'INV-002', date: '2027-12-16', interest: 100, body: 0 }, 'проверка'); } catch (e) { twice = (e as Error).message; }
    check('закрытый вклад второй раз не выплачивается', twice, 'вклад уже закрыт — тело и проценты выплачены');
    // история и отмена: последнюю выплату отменили — вклад снова открыт, строка процентов снова «План»
    const ev = f.dealHistory('INV-002');
    const pay = ev.find(e => e.action === 'deal.pay' && e.text.includes('проценты'))!;
    check('история: выплата видна и её можно отменить', [!!pay, pay?.canUndo], [true, true]);
    f.undoAction({ dealId: 'INV-002', logId: pay.id }, 'проверка');
    check('отмена выплаты: вклад открыт, строка процентов снова к выплате', [f.dealsCalc().find(x => x.id === 'INV-002')!.status, f.allOps().filter(o => o.key === 'INV-002#%end').map(o => o.status)], ['Действует', ['План']]);
    check('отменённое отмечено в истории, второй раз не отменяется', [f.dealHistory('INV-002').find(e => e.id === pay.id)?.undone, f.dealHistory('INV-002').find(e => e.id === pay.id)?.canUndo], [true, false]);
    // проценты и тело отметили «Исполнено» прямо в календаре — вклад закрыт, кнопка выплаты больше не задвоит
    const d3 = f.saveDeal({ person: 'Тест3', start: '2026-09-01', amount: 100000, rate: 24, term: 3, mode: 'В конце срока' }, 'проверка');
    for (const o of f.allOps().filter(o => o.key?.startsWith(d3.id + '#'))) f.saveOp({ ...o, status: 'Исполнено', fact: o.plan }, 'Владелец');
    let dbl = ''; try { f.payDeal({ dealId: d3.id, date: '2026-12-10', interest: 6000, body: 0 }, 'проверка'); } catch (e) { dbl = (e as Error).message; }
    check('всё отмечено «Исполнено» в календаре: вклад закрыт, повторная выплата не проходит', [f.dealsCalc().find(x => x.id === d3.id)!.status, dbl], ['Возвращён', 'вклад уже закрыт — тело и проценты выплачены']);
    const mark = f.dealHistory(d3.id).find(e => e.action === 'op.edit' && e.text.includes('возврат тела'))!;
    f.undoAction({ dealId: d3.id, logId: mark.id }, 'проверка');
    check('отменили отметку возврата в календаре — вклад снова открыт', f.dealsCalc().find(x => x.id === d3.id)!.status, 'Действует');
    // 01.01.2027: проценты в свой день месяца — Светлана: 1 300 000 под 18 % на год с 13.12.2026, проценты 13-го, тело 13.12.2027
    const sv = f.saveDeal({ person: 'Светлана', start: '2030-12-13', amount: 1300000, rate: 18, term: 12, mode: 'Ежемесячно', payDay: 13 }, 'проверка');
    const svOps = f.allOps().filter(o => o.key?.startsWith(sv.id + '#')).sort((x, y) => x.date.localeCompare(y.date));
    const svInt = svOps.filter(o => o.cat === 'Инвестор — проценты');
    check('проценты 13-го (как у Светланы, даты в будущем, чтобы проверка не старела): 12 выплат по 19 500 с 13.01 по 13.12, тело 13.12',
      [svInt.length, svInt[0]?.date, svInt.at(-1)?.date, svInt.every(o => o.plan === 19500 && o.date.endsWith('-13')), svOps.find(o => o.key === sv.id + '#body')?.date],
      [12, '2031-01-13', '2031-12-13', true, '2031-12-13']);
    const { payDay: _noDay, ...oldPage } = f.dealsCalc().find(x => x.id === sv.id)!;
    f.saveDeal({ ...oldPage, term: 10 }, 'Владелец');   // старая страница без поля «день» — день не сбрасывается
    check('правка со старой страницы: срок 10 мес., день 13 остался', [f.dealsCalc().find(x => x.id === sv.id)!.payDay, f.allOps().filter(o => o.key?.startsWith(sv.id + '#%')).length], [13, 10]);
    // 01.01.2027: 1-го числа сверка не добавляет «остаток процентов», если проценты текущего месяца ещё стоят в календаре
    const tn = f.saveDeal({ person: 'ТестЯнв', start: '2030-04-12', amount: 120000, rate: 12, term: 12, mode: 'Ежемесячно' }, 'проверка');
    const jan = f.allOps().find(o => o.key === tn.id + '#%2031-01')!;
    f.saveOp({ ...jan, date: '2031-01-02' }, 'Владелец');
    f.ensureSchedules('Сверка графиков', '2031-01-01');
    const tnInt = f.allOps().filter(o => o.key?.startsWith(tn.id + '#%') && o.status !== 'Исполнено' && o.date >= '2031-01-01');
    check('1-го числа нет лишнего «остатка процентов»: строк % = невыплаченным', [tnInt.length, tnInt.some(o => o.key === tn.id + '#%end')], [4, false]);
    const sv31 = f.saveDeal({ person: 'Тест31', start: '2030-12-31', amount: 120000, rate: 12, term: 3, mode: 'Ежемесячно', payDay: 31 }, 'проверка');
    check('день 31 в коротком месяце — последний день месяца', f.allOps().filter(o => o.key?.startsWith(sv31.id + '#%')).map(o => o.date).sort(), ['2031-01-31', '2031-02-28', '2031-03-31']);
    let bad = ''; try { f.saveDeal({ person: 'Тест', start: '2026-12-13', amount: 1000, rate: 10, term: 2, mode: 'Ежемесячно', payDay: 40 }, 'проверка'); } catch (e) { bad = (e as Error).message; }
    check('день выплаты вне 1–31 не сохраняется', bad, 'день выплаты процентов — число от 1 до 31');
    const l = f.saveLoan({ loan: { lender: 'Банк' }, schedule: { first: '2026-12-01', count: 3, payment: 500, every: 'week' } }, 'проверка');
    check('новый кредит: номер и график', [l.id, l.leftCount, l.leftSum], ['K-1', 3, 1500]);
    f.deleteOp(a.id, 'проверка');
    check('удаление строки', f.allOps().some(o => o.id === a.id), false);

    // справочники
    f.saveOp({ date: '2026-11-26', type: 'out', cat: 'Новая статья', descr: 'ООО Ромашка', plan: 10, status: 'План', account: 'Сбер' }, 'проверка');
    check('новая статья и счёт из строки попали в справочник', [f.lists().cat.some(i => i.name === 'Новая статья' && i.type === 'out'), f.lists().account.some(i => i.name === 'Сбер')], [true, true]);
    f.editList({ kind: 'party', action: 'add', name: 'ООО Ромашка' }, 'проверка');
    let dup = ''; try { f.editList({ kind: 'party', action: 'add', name: 'ООО Ромашка' }, 'проверка'); } catch (e) { dup = (e as Error).message; }
    check('контрагент: дубль не добавляется', dup, 'такое название уже есть');
    f.editList({ kind: 'party', action: 'rename', name: 'ООО Ромашка', to: 'ООО Лютик' }, 'проверка');
    check('контрагент: переименован и в строках календаря', [f.lists().party.find(i => i.name === 'ООО Лютик')?.used, f.allOps().some(o => o.descr === 'ООО Ромашка')], [1, false]);
    f.editList({ kind: 'cat', action: 'delete', name: 'Новая статья' }, 'проверка');
    check('статья убрана из списка, строка осталась', [f.lists().cat.some(i => i.name === 'Новая статья'), f.allOps().some(o => o.cat === 'Новая статья')], [false, true]);

    // остаток: время сверки (21.11) — ставится при записи остатка, порог его не трогает
    f.setSettings({ minBalance: 500 }, 'проверка');
    f.setSettings({ balance: 1234 }, 'проверка');
    check('остаток: время сверки обновляется при записи остатка', [typeof f.balanceAt(), f.meta().balanceAt === f.balanceAt()], ['string', true]);

    // товары закупки (21.11)
    const pu = f.saveOp({ date: '2026-11-25', type: 'out', cat: 'Закупка товара — поставщик', descr: 'Фабрика', plan: 2_100_000, status: 'План',
      items: [{ article: 'S2000-PRO', name: 'S2000 PRO', qty: 60 }, { article: 'ULTRA2-KRUG', qty: '400' }] }, 'проверка');
    check('закупка: товары сохранились', pu.items, [{ article: 'S2000-PRO', name: 'S2000 PRO', qty: 60 }, { article: 'ULTRA2-KRUG', name: '', qty: 400 }]);
    const { items: _drop, ...noItems } = pu;
    const pu2 = f.saveOp({ ...noItems, status: 'Подтверждено' }, 'проверка');
    check('закупка: правка без поля товаров их не стирает (так пишет агент)', pu2.items?.length, 2);
    let qerr = ''; try { f.saveOp({ ...pu, items: [{ article: 'X', qty: 0 }] }, 'проверка'); } catch (e) { qerr = (e as Error).message; }
    check('закупка: ноль штук не сохраняется', qerr, 'штук у «X» — целое число больше нуля');
    check('закупка: в списке для «Закупок» как неоплаченная', f.purchaseItems('2026-11-21').map(p => [p.opId, p.paid, p.items.length]), [[pu.id, false, 2]]);
    f.saveOp({ ...pu, status: 'Исполнено', fact: 2_050_000 }, 'проверка');
    check('закупка: после оплаты — оплаченная, пока не прошло 60 дней', [f.purchaseItems('2026-11-26')[0]?.paid, f.purchaseItems('2027-02-01').length], [true, 0]);

    // копирование и перенос (21.11)
    const cp = f.copyOps({ ids: [pu.id], shift: 'month' }, 'проверка');
    check('копия: +1 месяц, «План», без факта и ключа, с товарами', [cp.dates, cp.ops[0].status, cp.ops[0].fact, cp.ops[0].key, cp.ops[0].items?.length], [['2026-12-25'], 'План', null, null, 2]);
    check('копия: исходная строка не тронута', f.allOps().find(o => o.id === pu.id)!.status, 'Исполнено');
    const wk = f.copyOps({ ids: [pu.id], shift: 'week' }, 'проверка');
    check('копия: +1 неделя', wk.dates, ['2026-12-02']);
    const mv = f.copyOps({ ids: [cp.ops[0].id], to: '2027-01-10', mode: 'move' }, 'проверка');
    check('перенос: меняется только дата', [mv.ops[0].id, mv.ops[0].date, mv.ops[0].status, mv.ops[0].items?.length], [cp.ops[0].id, '2027-01-10', 'План', 2]);
    let cerr = ''; try { f.copyOps({ ids: [pu.id] }, 'проверка'); } catch (e) { cerr = (e as Error).message; }
    check('копия: без даты не делается', cerr, 'укажите дату');
    const denied = await f.handleFinance(['finance', 'op', 'copy'], 'POST', {}, { ids: [pu.id], shift: 'week' }, 'Агент финансов');
    check('копия: агенту нельзя', denied.status, 403);
    f.deleteOp(wk.ops[0].id, 'проверка');
    check('удаление строки убирает и её товары', (f.finDb().prepare('SELECT COUNT(*) AS n FROM fin_op_item WHERE op_id = ?').get(wk.ops[0].id) as { n: number }).n, 0);
    const twoCopies = f.copyOps({ ids: [pu.id, mv.ops[0].id], to: '2027-02-01' }, 'проверка');
    const del = await f.handleFinance(['finance', 'op', 'delete'], 'POST', {}, { ids: twoCopies.ops.map(o => o.id) }, 'проверка');
    check('удаление нескольких строк сразу', [del.status, (del.json as any).deleted, f.allOps().some(o => o.date === '2027-02-01')], [200, 2, false]);

    if (process.env.FIN_EXPORT) {
      const p2 = JSON.parse(readFileSync(process.env.FIN_EXPORT, 'utf8'));
      f.importAll(p2, 'проверка', true);
      const { summary } = await import('../shared/finance');
      const s = summary(f.allOps(), f.getSettings(), f.dealsCalc(), '2026-11-18', '2027-12');
      const d23 = s.series.find(x => x.date === '2026-11-23');
      console.log('— перенос: строк', f.allOps().length, '· остаток 23.11', d23?.end, '· должны инвесторам', s.investors.owed, '· кредиты впереди', s.loansLeft);
    }
  } finally { f.closeFinDb(); rmSync(dir, { recursive: true, force: true }); }
  if (fails) { console.error(`check-finance: ошибок ${fails}`); process.exit(1); }
  console.log('check-finance: всё верно');
})();
