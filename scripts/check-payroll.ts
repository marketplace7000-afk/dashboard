/**
 * «Зарплата» (31.12.2026): расчёт, доступ, согласование. Запуск: npm run check
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { calcAll, EMPTY_TERMS, marginLevel, okrShare, planLevel, type DesignerFacts, type MpFacts, type PayFacts, type PayTerms } from '../shared/payroll';
import type { AuthUser } from '../api/_lib/sklad/users';

let failed = 0;
function check(name: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failed++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `\n      получили ${JSON.stringify(actual)}\n      ждали    ${JSON.stringify(expected)}`}`);
}
// Числа выдуманные: настоящих условий в открытом коде быть не должно.
const T: PayTerms = {
  rop: { base: 1000, marginPct: 2 }, ozon: { base: 500, plan: 100, margin: 100, okrPct: 1 }, wb: { base: 300, plan: 100, margin: 100, okrPct: 1 },
  designer: { base: 400, slides: 60, cycles: 40, cyclesPlan: 5 }, planMidFrom: 90, okr: { k100: 100, k75: 75, k50: 50, k25: 0 },
};
const mp = (plan: number, fact: number, marginPct: number, marginRub: number, target = 15.2): MpFacts =>
  ({ planApproved: true, planRub: plan, factRub: fact, marginRub, revenue: marginRub / (marginPct / 100), marginTarget: target, marginMid: target - 1 });
const noD: DesignerFacts = { slidesPlan: 50, slidesFact: 50, cyclesFact: 5 };
const totals = (f: PayFacts, d = noD) => Object.fromEntries(calcAll(f, d, T).map(c => [c.role, c.total]));

console.log('Уровни');
check('план 100 % — высший', planLevel(100, 90), 'full');
check('план 99,99 % — средний, не округляем вверх', planLevel(99.99, 90), 'mid');
check('план 90 % — средний', planLevel(90, 90), 'mid');
check('план 89,9 % — ничего', planLevel(89.9, 90), 'none');
check('маржа 15,2 при цели 15,2 — высший', marginLevel(15.2, 15.2, 14.2), 'full');
check('маржа 14,2 — средний', marginLevel(14.2, 15.2, 14.2), 'mid');
check('маржа 14,1 — ничего', marginLevel(14.1, 15.2, 14.2), 'none');
check('OKR по KPI 100/75/50/25/0', [100, 75, 50, 25, 0].map(k => okrShare(k, T.okr)), [1, 0.75, 0.5, 0, 0]);

console.log('Менеджеры');
const M = 10_000;
const oz = (f: MpFacts) => totals({ ozon: f, wb: f }).ozon;
check('оба показателя полные: 500 + 200 + 1 %', oz(mp(100, 100, 16, M)), 800);
check('план средний, маржа полная: 50 + 100 + 0,75 %', oz(mp(100, 95, 16, M)), 725);
check('оба средние: 100 + 0,5 %', oz(mp(100, 95, 14.5, M)), 650);
check('один средний, второй провален: 50 без OKR', oz(mp(100, 95, 10, M)), 550);
check('всё провалено: только оклад', oz(mp(100, 50, 10, M)), 500);
check('WB: свой оклад', totals({ ozon: mp(100, 100, 16, M), wb: mp(100, 100, 16, M) }).wb, 600);
check('убыток не уменьшает оклад', oz({ ...mp(100, 100, 16, M), marginRub: -M }), 600);

console.log('РОП');
const rop = (o: MpFacts, w: MpFacts) => totals({ ozon: o, wb: w }).rop;
check('всё на высшей: 2 % от 20 000', rop(mp(100, 100, 16, M), mp(100, 100, 16, M)), 1400);
check('обе площадки на 95 % плана: 12,5 + 12,5 + 50 = 75 %', rop(mp(100, 95, 16, M), mp(100, 95, 16, M)), 1300);
check('одна площадка на 95 %, другая 100 %: 87,5 %', rop(mp(100, 95, 16, M), mp(100, 100, 16, M)), 1350);
check('одна площадка не тянет вторую: 150 % и 50 % плана = 75 %', rop(mp(100, 150, 16, M), mp(100, 50, 16, M)), 1300);
check('одна на 95 %, другая ниже 90 %: 62,5 %', rop(mp(100, 95, 16, M), mp(100, 50, 16, M)), 1250);
check('план по обеим ниже 90 %: остаётся маржа 50 %', rop(mp(100, 89, 16, M), mp(100, 50, 16, M)), 1200);
const ropCard = calcAll({ ozon: mp(100, 95, 16, M), wb: mp(100, 100, 16, M) }, noD, T)[0];
check('строки плана и их вес', ropCard.lines.filter(l => l.key.startsWith('plan')).map(l => [l.key, l.level, l.kpi]), [['plan-ozon', 'mid', 12.5], ['plan-wb', 'full', 25]]);
const steps = [80, 95, 100].flatMap(a => [80, 95, 100].flatMap(b => [10, 14.5, 16].flatMap(c => [10, 14.5, 16].map(d => calcAll({ ozon: mp(100, a, c, M), wb: mp(100, b, d, M) }, noD, T)[0].kpi! % 12.5))));
check('KPI РОПа всегда кратен 12,5 (81 сочетание)', [steps.length, steps.every(x => x === 0)], [81, true]);
check('дробный KPI пишется по-русски', ropCard.lines.find(l => l.key === 'kpi')!.fact.startsWith('KPI 87,5 % → 1,75 % от'), true);
check('высшая + средняя маржа: 25 %', rop(mp(100, 100, 16, M), mp(100, 100, 14.5, M)), 1300);
check('высшая + провал: 25 % (договор)', rop(mp(100, 100, 16, M), mp(100, 100, 10, M)), 1300);
check('две средние маржи: 0', rop(mp(100, 100, 14.5, M), mp(100, 100, 14.5, M)), 1200);

console.log('Дизайнер — всё или ничего');
const des = (d: DesignerFacts) => totals({ ozon: mp(1, 1, 16, M), wb: mp(1, 1, 16, M) }, d).designer;
check('всё сделано', des(noD), 500);
check('49 слайдов из 50 — без доплаты', des({ ...noD, slidesFact: 49 }), 440);
check('4 цикла из 5 — без доплаты', des({ ...noD, cyclesFact: 4 }), 460);

console.log('Нет данных');
const hole = calcAll({ ozon: { ...mp(100, 100, 16, M), marginTarget: null, marginMid: null }, wb: { ...mp(100, 100, 16, M), planApproved: false } }, { slidesPlan: null, slidesFact: null, cyclesFact: null }, T);
check('нет цели и нет утверждения — названы словами', hole[0].missing, ['не задана цель по марже Ozon', 'план Wildberries не утверждён']);
check('дизайнер без данных — только оклад', [hole[3].total, hole[3].missing.length], [400, 3]);

async function server(): Promise<void> {
  console.log('В коде нет настоящих сумм');
  check('пустые условия — нули', calcAll({ ozon: mp(100, 100, 16, M), wb: mp(100, 100, 16, M) }, noD, EMPTY_TERMS).map(c => c.total), [0, 0, 0, 0]);
  console.log('Доступ и согласование');
  const dir = mkdtempSync(join(tmpdir(), 'payroll-'));
  process.env.CACHE_DIR = dir;
  try {
    const p = await import('../api/_lib/payroll');
    const { DatabaseSync } = await import('node:sqlite');
    const u = (id: number | null, role: AuthUser['role'], name: string): AuthUser => ({ id, login: name, name, role, warehouseIds: null, sections: ['plan'] });
    const owner = u(null, 'owner', 'Владелец'), rop = u(2, 'manager', 'РОП'), man = u(3, 'manager', 'Менеджер'), other = u(9, 'manager', 'Чужой');
    const err = async (fn: () => unknown) => { try { await fn(); return ''; } catch (e) { return (e as Error).message; } };
    check('без привязки доступа нет', p.payAccess(rop), null);
    const raw = new DatabaseSync(join(dir, 'payroll.sqlite'));
    raw.exec("INSERT INTO pay_person (role, user_id) VALUES ('rop', 2), ('ozon', 3)");
    check('РОП видит всех', p.payAccess(rop), { kind: 'rop', role: 'rop' });
    check('менеджер — только себя', p.payAccess(man), { kind: 'self', role: 'ozon' });
    check('чужой не читает', await err(() => p.getPayroll(other, '2026-12')), 'Раздел «Зарплата» для вас не открыт');
    const month = '2026-11';
    check('менеджер не вносит поправку', (await err(() => p.addAdj(man, { month, role: 'ozon', amount: 1000, reason: 'премия' }))).includes('может руководитель'), true);
    check('РОП не правит свою сумму', (await err(() => p.addAdj(rop, { month, role: 'rop', amount: 1000, reason: 'премия' }))).includes('Свою сумму'), true);
    check('РОП вносит поправку менеджеру', await err(() => p.addAdj(rop, { month, role: 'ozon', amount: -500, reason: 'аванс' })), '');
    check('поправка без причины не проходит', await err(() => p.addAdj(owner, { month, role: 'rop', amount: 5, reason: '' })), 'Напишите причину поправки');
    check('РОП не меняет условия', await err(() => p.saveTerms(rop, { from: '2027-01', terms: T })), 'Это может сделать только владелец');
    check('РОП не привязывает учётки', await err(() => p.bindPerson(rop, { role: 'rop', userId: 9 })), 'Это может сделать только владелец');
    check('РОП не утверждает', await err(() => p.approvePay(rop, { month, submittedAt: 1 })), 'Это может сделать только владелец');
    check('пример нельзя отправить', (await err(() => p.submit(rop, { month }))).startsWith('Это пример расчёта'), true);
    raw.exec("INSERT INTO pay_month (month, state, submitted_at) VALUES ('2026-11', 'submitted', 777)");
    check('после отправки поправки закрыты', (await err(() => p.addAdj(rop, { month, role: 'ozon', amount: 1, reason: 'ещё' }))).startsWith('Расчёт уже отправлен'), true);
    check('работа дизайнера после отправки закрыта', (await err(() => p.saveDesigner(rop, { month, slidesFact: 1 }))).startsWith('Расчёт уже отправлен'), true);
    check('владелец утверждает только то, что видел', (await err(() => p.approvePay(owner, { month, submittedAt: 776 }))).startsWith('Расчёт изменился'), true);
    check('владелец утверждает', await err(() => p.approvePay(owner, { month, submittedAt: 777 })), '');
    check('вернуть без комментария нельзя', await err(() => p.returnPay(owner, { month, comment: '' })), 'Напишите, что поправить');
    check('условия с пустым числом не сохраняются', (await err(() => p.cleanTerms({ ...T, rop: { base: '', marginPct: 2 } }))).startsWith('Проверьте число'), true);

    console.log('Цель по марже в «Плане»');
    const plan = await import('../api/_lib/plan');
    const m = '2099-01', pu = { name: 'РОП', role: 'manager' };
    const goal = async () => { const d = new DatabaseSync(join(dir, 'plan.sqlite')); const r = d.prepare('SELECT margin_target t, margin_mid m FROM plan_month WHERE month = ? AND mp = ?').get(m, 'wb') as { t: number; m: number }; d.close(); return [r.t, r.m]; };
    plan.setMarginGoal(pu, { month: m, mp: 'wb', target: '15,2', mid: '' });
    check('средняя граница сама на 1 п. п. ниже', await goal(), [15.2, 14.2]);
    check('средняя выше цели не проходит', await err(() => plan.setMarginGoal(pu, { month: m, mp: 'wb', target: '15', mid: '16' })), 'Средняя граница не может быть выше цели');
    const pd = new DatabaseSync(join(dir, 'plan.sqlite')); pd.exec("UPDATE plan_month SET state = 'approved'"); pd.close();
    check('в утверждённом плане РОП цель не меняет', (await err(() => plan.setMarginGoal(pu, { month: m, mp: 'wb', target: '10' }))).startsWith('План утверждён'), true);
    check('и владелец — только через «Открыть для правок»', (await err(() => plan.setMarginGoal({ name: 'В', role: 'owner' }, { month: m, mp: 'wb', target: '10' }))).startsWith('План утверждён'), true);
    raw.close();
  } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows держит открытую базу: временная папка, уберёт система */ } }
}
void server().then(() => {
  if (failed) { console.error(`\n✗ провалено: ${failed}`); process.exit(1); }
  console.log('\n✓ зарплата считается верно');
}).catch(e => { console.error(e); process.exit(1); });
