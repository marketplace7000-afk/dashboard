/**
 * Проверка «Выплаты WB → платёжный календарь» (30.11.2026) на ответе sales-reports/list от 30.11 (проба диспетчера API):
 * заявка = понедельник после отчёта + 14 дней, оба отчёта недели и части на стыке месяцев (в т. ч. минусовая) складываются,
 * деньги — заявка + 22 дня; суммы совпадают с известными заявками 02.11, 09.11, 16.11 до копейки.
 * Запуск: npx tsx scripts/check-fin-wb.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let fails = 0;
const check = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fails++; console.error(`✗ ${name}: получили ${JSON.stringify(got)}, ждали ${JSON.stringify(want)}`); } else console.log(`✓ ${name}`);
};
let rid = 1;
const rep = (from: string, to: string, created: string, pay: string, type = 1) => ({ reportId: rid++, reportType: type, dateFrom: from, dateTo: to, createDate: created, bankPaymentSum: pay, paymentSchedule: '0' });
const WB = [
  rep('2026-10-12', '2026-10-18', '2026-10-19', '1149416.05'), rep('2026-10-12', '2026-10-18', '2026-10-19', '87316.62', 2),
  rep('2026-10-19', '2026-10-25', '2026-10-26', '1112051.73'), rep('2026-10-19', '2026-10-25', '2026-10-26', '75955.13', 2),
  rep('2026-10-26', '2026-10-31', '2026-11-01', '923907.62'), rep('2026-10-26', '2026-10-31', '2026-11-01', '67585.44', 2),
  rep('2026-11-01', '2026-11-01', '2026-11-02', '-16208.62'), rep('2026-11-01', '2026-11-01', '2026-11-02', '11954.56', 2),
  rep('2026-11-02', '2026-11-08', '2026-11-09', '649457.33'), rep('2026-11-02', '2026-11-08', '2026-11-09', '55670.26', 2),
  rep('2026-11-09', '2026-11-15', '2026-11-16', '1108254.1'), rep('2026-11-09', '2026-11-15', '2026-11-16', '126205.17', 2),
];

(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fin-wb-'));
  process.env.CACHE_DIR = dir;
  const f = await import('../api/_lib/finance');
  const w = await import('../api/_lib/financeWb');
  try {
    const reps = w.parseReports(WB);
    const pays = w.payoutsFrom(reps);
    check('заявки и даты поступления', pays.map(p => [p.request, p.date, p.amount]), [
      ['2026-11-02', '2026-11-24', 1236732.67], ['2026-11-09', '2026-12-01', 1188006.86], ['2026-11-16', '2026-12-08', 987239],
      ['2026-11-23', '2026-12-15', 705127.59], ['2026-11-30', '2026-12-22', 1234459.27]]);

    const base = { type: 'in', cat: 'Выплата Wildberries', account: 'Номинальный счёт (Альт1)', resp: '', comment: '', source: 'Агент: выплаты' };
    const done24 = f.saveOp({ ...base, date: '2026-11-24', descr: 'WB · заявка от 02.11', plan: 1236732.67, fact: 1236732.67, status: 'Исполнено', key: 'WB#2026-11-24' }, 'проверка');
    const conf01 = f.saveOp({ ...base, date: '2026-12-02', descr: 'WB · заявка от 09.11', plan: 1188006.86, fact: null, status: 'Подтверждено', key: 'WB#2026-12-01' }, 'проверка');
    const fc15 = f.saveOp({ ...base, date: '2026-12-15', descr: 'WB ИП Алешко · прогноз недельной выплаты', plan: 1064793, fact: null, status: 'Прогноз', key: 'WB#2026-12-15' }, 'проверка');
    const res = w.applyPayouts(reps, '2026-11-30', new Date('2026-11-30T05:06:30Z'));
    const by = (id: number) => f.allOps().find(o => o.id === id)!;
    check('итог: добавлены 08.12 и 22.12, исправлены 01.12 и прогноз 15.12', [res.added, res.updated], [2, 2]);
    check('«Исполнено» 24.11 не тронуто', [by(done24.id).descr, by(done24.id).plan], ['WB · заявка от 02.11', 1236732.67]);
    check('подтверждённая 01.12, сдвинутая человеком на 02.12: дата осталась, сумма до рубля', [by(conf01.id).date, by(conf01.id).plan, by(conf01.id).status], ['2026-12-02', 1188007, 'Подтверждено']);
    check('прогноз 15.12 → сумма заявки 23.11, «Подтверждено», «было»', [by(fc15.id).plan, by(fc15.id).status, by(fc15.id).comment.includes('было 1 064 793 ₽')], [705128, 'Подтверждено', true]);
    const n22 = f.allOps().find(o => o.key === 'WB#2026-12-22');
    check('новая 22.12 по заявке 30.11', [n22?.plan, n22?.status, n22?.account, n22?.source], [1234459, 'Подтверждено', 'Номинальный счёт (Альт1)', 'WB API']);
    const again = w.applyPayouts(reps, '2026-11-30', new Date('2026-11-30T09:06:30Z'));
    check('второй проход ничего не меняет', [again.added, again.updated], [0, 0]);

    // 10.12: срок денег WB — по последним «Исполнено» (дата − заявка), не раньше 15 и не позже 30 дней
    const paid = (key: string, date: string) => ({ ...base, id: 0, date, descr: '', plan: 1, fact: 1, status: 'Исполнено', key } as any);
    const dec = [paid('WB#2026-12-01', '2026-12-04'), paid('WB#2026-12-08', '2026-12-09'), paid('WB#2026-12-15', '2026-12-07'), paid('WB#2026-12-22', '2026-12-10')];
    check('ноябрь–декабрь (25, 23, 14, 10 дн.): по трём последним — 14, но не раньше 15', [f.wbPayLag(dec).seen, f.wbPayLag(dec).lag], [[23, 14, 10], 15]);
    check('WB снова платит позже (25, 30, 25 дн.) — сдвигаем позже', f.wbPayLag([paid('WB#2026-12-01', '2026-12-04'), paid('WB#2026-12-08', '2026-12-16'), paid('WB#2026-12-15', '2026-12-18')]).lag, 25);
    check('нет исполненных — неделя раньше старого правила', f.wbPayLag([]).lag, 15);
    // строка агента после ускорения WB уезжает на заявку + 15, сдвинутая человеком — остаётся
    for (const o of f.allOps().filter(o => o.key === 'WB#2026-12-08' || o.key === 'WB#2026-12-15')) f.saveOp({ ...o, status: 'Исполнено', fact: o.plan, date: o.key === 'WB#2026-12-08' ? '2026-12-01' : '2026-12-07' }, 'Владелец');
    w.applyPayouts(reps, '2026-11-30', new Date('2026-11-30T12:06:30Z'));
    check('после ускорения: 22.12 агента → 15.12 (заявка 30.11 + 15), сдвинутая человеком 01.12 → на месте',
      [f.allOps().find(o => o.key === 'WB#2026-12-22')?.date, by(conf01.id).date], ['2026-12-15', '2026-12-02']);
  } finally { f.closeFinDb(); rmSync(dir, { recursive: true, force: true }); }
  if (fails) { console.error(`check-fin-wb: ошибок ${fails}`); process.exit(1); }
  console.log('check-fin-wb: всё верно');
})();
