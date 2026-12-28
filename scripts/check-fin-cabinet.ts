/**
 * Проверка «даты выплат из кабинетов → календарь» (28.12.2026) на ответах кабинетов от 28.12:
 * Ozon «ближайшая выплата 28.12» (а правило «среда» ставило 30.12); WB «История платежей»: 920 227,83 оплачено 23.12,
 * 932 892,01 обрабатывается, новая заявка 1 837 405,73 от 28.12. Сверки Ozon/WB после кабинета даты не возвращают,
 * дату, которую владелец передвинул после агента, агент второй раз не навязывает.
 * Запуск: npx tsx scripts/check-fin-cabinet.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let fails = 0;
const check = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fails++; console.error(`✗ ${name}: получили ${JSON.stringify(got)}, ждали ${JSON.stringify(want)}`); } else console.log(`✓ ${name}`);
};
const OZ_CAB = { activePaymentTariff: 'Default', nearestPayment: { date: '2026-12-28', period: { from: '2026-11-30', to: '2026-12-06' }, amount: { amount: 3792665.66, currency: 'Rub' } } };
const wbE = (id: string, status: string, created: string, updated: string, amount: number, text: string) =>
  ({ id, status, statusDescription: text, createDT: `${created}T08:47:46.59+03:00`, updateDT: `${updated}T12:56:38.00+03:00`, change: amount, currency: 'руб.', totalAmount: amount });
const WB_CAB = { error: false, data: { page: { limit: 20, offset: 0, total: 5 }, entries: [
  wbE('535347/88', 'processing', '2026-12-28', '2026-12-28', 1837405.73, 'Поручение в очереди'),
  wbE('535347/87', 'processing', '2026-12-21', '2026-12-28', 932892.01, 'Оплата обрабатывается'),
  wbE('535347/86', 'approved', '2026-12-14', '2026-12-23', 920227.83, 'Оплата успешно проведена банком'),
  wbE('535347/85', 'approved', '2026-12-07', '2026-12-16', 1330922.55, 'Оплата успешно проведена банком'),
  wbE('535347/84', 'approved', '2026-11-30', '2026-12-09', 1234459.27, 'Оплата успешно проведена банком'),
] } };
const WB_CHINA = { error: false, data: { entries: [{ id: 'x', status: 'approved', createDT: '2026-11-30T13:10:39Z', updateDT: '2026-12-11T14:25:07Z', totalAmount: 16632.81, currency: 'CNY' }] } };

(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fin-cab-'));
  process.env.CACHE_DIR = dir;
  const f = await import('../api/_lib/finance');
  const c = await import('../api/_lib/financeCabinet');
  const z = await import('../api/_lib/financeOzon');
  try {
    const by = (id: number) => f.allOps().find(o => o.id === id)!;
    const oz = { type: 'in', cat: 'Выплата Ozon', account: 'Альт1', resp: '', comment: 'сумма из Ozon API', source: 'Ozon API' };
    const o30 = f.saveOp({ ...oz, date: '2026-12-30', descr: 'Ozon · реализация за 07.12–13.12', plan: 3792666, fact: null, status: 'Подтверждено', key: 'OZ#2026-12-30' }, 'Ozon API');
    const o06 = f.saveOp({ ...oz, date: '2027-01-06', descr: 'Ozon · реализация за 14.12–20.12', plan: 3927583, fact: null, status: 'Подтверждено', key: 'OZ#2027-01-06' }, 'Ozon API');

    const r1 = c.applyOzonCabinet(OZ_CAB, '2026-12-28', new Date('2026-12-28T06:10:00Z'));
    check('Ozon: выплата 3 792 666 встала на 28.12 из кабинета, соседняя не тронута', [by(o30.id).date, by(o06.id).date, r1.moved], ['2026-12-28', '2027-01-06', 1]);
    check('Ozon: в комментарии — пометка кабинета, кто правил — «Кабинет Ozon»', [by(o30.id).comment.includes('кабинет: Ozon выплатит 28.12 за 30.11–06.12'), by(o30.id).updatedBy], [true, 'Кабинет Ozon']);
    // серверная сверка Ozon (правило «среда») дату кабинета не возвращает
    const weeks = z.parseWeeks({ result: { details: [{ period: { begin: '2026-12-07T00:00:00Z', end: '2026-12-13T00:00:00Z' }, invoice_transfer: 3792666, payments: [] }] } });
    z.applyPayouts(weeks, '2026-12-28', new Date('2026-12-28T09:06:00Z'));
    check('сверка Ozon после кабинета: дата 28.12 осталась', by(o30.id).date, '2026-12-28');
    const again = c.applyOzonCabinet(OZ_CAB, '2026-12-28', new Date('2026-12-28T12:40:00Z'));
    check('Ozon: второй проход ничего не двигает', again.moved, 0);
    // владелец передвинул после агента — та же дата кабинета не навязывается; новая дата кабинета — ставится
    f.saveOp({ ...by(o30.id), date: '2026-12-29' }, 'Владелец');
    const own = c.applyOzonCabinet(OZ_CAB, '2026-12-28', new Date('2026-12-28T13:00:00Z'));
    check('Ozon: дата владельца после агента осталась', [by(o30.id).date, own.owner], ['2026-12-29', 1]);
    c.applyOzonCabinet({ nearestPayment: { ...OZ_CAB.nearestPayment, date: '2026-12-30' } }, '2026-12-28', new Date('2026-12-28T14:00:00Z'));
    check('Ozon: кабинет перенёс выплату — новая дата встала', by(o30.id).date, '2026-12-30');
    check('Ozon: чужая сумма не цепляется к строке', c.applyOzonCabinet({ nearestPayment: { date: '2027-01-11', amount: { amount: 9000000 } } }, '2026-12-28').missing.length, 1);

    // WB
    const wb = { type: 'in', cat: 'Выплата Wildberries', account: 'Альт1', resp: '', comment: 'сумма из WB API', source: 'Прогноз выплат' };
    const w920 = f.saveOp({ ...wb, date: '2026-12-29', descr: 'WB · заявка от 14.12', plan: 920228, fact: null, status: 'Подтверждено', key: 'WB#2027-01-05' }, 'WB API');
    const w932 = f.saveOp({ ...wb, date: '2027-01-05', descr: 'WB · заявка от 21.12', plan: 932892, fact: null, status: 'Подтверждено', key: 'WB#2027-01-12' }, 'WB API');
    const w133 = f.saveOp({ ...wb, date: '2026-12-16', descr: 'WB · заявка от 07.12', plan: 1330923, fact: 1330923, status: 'Исполнено', key: 'WB#2026-12-29' }, 'Владелец');
    const fc19 = f.saveOp({ ...wb, date: '2027-01-12', descr: 'WB ИП Алешко · прогноз недельной выплаты', plan: 1087623, fact: null, status: 'Прогноз', key: 'WB#2027-01-19' }, 'Прогноз выплат');
    check('WB: срок оплаты по кабинету — 9 дней', c.wbCabinetLag(c.parseWbPayments(WB_CAB)), 9);
    const rw = c.applyWbCabinet(WB_CAB, '2026-12-28', new Date('2026-12-28T06:11:00Z'));
    check('WB: оплаченная 920 228 — на 23.12 с подсказкой «отметьте Исполнено», статус прежний',
      [by(w920.id).date, by(w920.id).status, by(w920.id).comment.includes('WB оплатил банком 23.12')], ['2026-12-23', 'Подтверждено', true]);
    check('WB: ждущая 932 892 — заявка 21.12 + 9 дн. = 30.12', by(w932.id).date, '2026-12-30');
    const n88 = f.allOps().find(o => o.key === 'WB#2027-01-19');
    check('WB: новая заявка 1 837 406 от 28.12 заняла строку прогноза этой недели и встала на 06.01', [n88?.id, n88?.plan, n88?.date, n88?.status, f.allOps().filter(o => o.key === 'WB#2027-01-19').length], [fc19.id, 1837406, '2027-01-06', 'Подтверждено', 1]);
    // серверная сверка WB и прогнозы после кабинета дату не двигают
    f.ensurePayoutForecasts('Прогноз выплат', '2026-12-28');
    check('прогнозы после кабинета: дата заявки осталась', by(fc19.id).date, '2027-01-06');
    check('WB: «Исполнено» не тронуто', [by(w133.id).date, by(w133.id).fact], ['2026-12-16', 1330923]);
    check('WB: итог прохода', [rw.moved, rw.added], [2, 1]);
    check('WB: срок для прогнозов сверки WB теперь из кабинета', f.wbPayLag().lag, 9);
    const rw2 = c.applyWbCabinet(WB_CAB, '2026-12-28', new Date('2026-12-28T12:41:00Z'));
    check('WB: второй проход ничего не меняет и не дублирует', [rw2.moved, rw2.added, f.allOps().filter(o => o.key === 'WB#2027-01-19').length], [0, 0, 1]);
    // владелец передвинул ждущую заявку — оценка агента её не двигает; когда WB оплатит — встанет дата оплаты
    f.saveOp({ ...by(w932.id), date: '2026-12-29' }, 'Владелец');
    c.applyWbCabinet(WB_CAB, '2026-12-29', new Date('2026-12-29T06:11:00Z'));
    check('WB: ждущая заявка на дате владельца осталась', by(w932.id).date, '2026-12-29');
    const paidLater = { data: { entries: WB_CAB.data.entries.map(x => (x.id === '535347/87' ? { ...x, status: 'approved', updateDT: '2026-12-31T11:00:00+03:00' } : x)) } };
    c.applyWbCabinet(paidLater, '2026-12-31', new Date('2026-12-31T12:40:00Z'));
    check('WB: оплатил 31.12 — встала дата оплаты', by(w932.id).date, '2026-12-31');
    check('WB Китай (юани) — не наши выплаты', c.parseWbPayments(WB_CHINA).length, 0);
    check('состояние для сторожа записано', [c.cabinetState().ozon?.ok, c.cabinetState().wb?.ok], [true, true]);
    c.noteCabinetFail('wb', 'в кабинете WB агента выбран продавец «WB Китай»');
    check('сбой агента виден в состоянии', [c.cabinetState().wb?.ok, c.cabinetState().wb?.error?.includes('Китай')], [false, true]);
  } finally { f.closeFinDb(); rmSync(dir, { recursive: true, force: true }); }
  if (fails) { console.error(`check-fin-cabinet: ошибок ${fails}`); process.exit(1); }
  console.log('check-fin-cabinet: всё верно');
})();
