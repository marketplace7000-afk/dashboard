/**
 * «Таймслоты» (05.12.2026): лимит доплаты за приёмку из п.п. маржи, параметры задания,
 * черновики от агента, команды менеджера и отчёты агента (пауза менеджера главнее),
 * доступ к разделу только по галочке. Работает на временной базе.
 *
 * Запуск: npm run check
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'timeslots-check-'));
process.env.CACHE_DIR = dir;

let failed = 0;
function check(name: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failed++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `\n      получили ${JSON.stringify(actual)}\n      ждали    ${JSON.stringify(expected)}`}`);
}

async function main() {
  const { tsBudget } = await import('../shared/timeslots');
  const ts = await import('../api/_lib/timeslots');
  ts.setPriceSourceForCheck(async () => new Map([['BOARD-JSK-X08', { price: 1000, marginPct: 30 }], ['BOARD-JSK-X04', { price: 500, marginPct: 25 }]]));
  const { checkSectionAccess } = await import('../api/_lib/permissions');
  const { ROLE_SECTIONS } = await import('../api/_lib/sklad/users');

  console.log('Лимит доплаты');
  const items = [{ barcode: '1', qty: 600, article: 'BOARD-JSK-X08' }, { barcode: '2', qty: 600, article: 'board-jsk-x04' }];
  const prices = new Map([['BOARD-JSK-X08', { price: 1000, marginPct: 30 }], ['BOARD-JSK-X04', { price: 500, marginPct: 25 }]]);
  const b2 = tsBudget(items, prices, 2);
  check('2 п.п. от выручки 900 000 ₽ = 18 000 ₽', b2.maxExtraRub, 18000);
  check('выручка поставки', b2.baseRub, 900000);
  check('порог маржи X08', b2.perArticle.find(a => a.article === 'BOARD-JSK-X08')?.marginFloorPct, 28);
  check('0 п.п. — только бесплатная', tsBudget(items, prices, 0).maxExtraRub, 0);
  const bMiss = tsBudget(items, new Map([['BOARD-JSK-X08', { price: 1000, marginPct: 30 }]]), 2);
  check('артикул без цены — 0 ₽ и в списке «нет цены»', [bMiss.maxExtraRub, bMiss.missing], [12000, ['BOARD-JSK-X04']]);
  check('потолок 50 п.п.', tsBudget(items, prices, 500).marginPp, 50);

  const pm = ts.pricesFromReport({ items: { 'BOARD-JSK-X04': { article: 'BOARD-JSK-X04', base: 849, buyer: 700, retail: 900, marginPct: 27.4 }, 'X': { article: 'x', base: null, buyer: null, retail: 500, marginPct: null } } });
  check('цены берутся из отчёта «Цен» (словарь items)', [pm.get('BOARD-JSK-X04'), pm.get('X')], [{ price: 849, marginPct: 27.4 }, { price: 500, marginPct: null }]);

  console.log('Параметры задания');
  check('без складов — ошибка', ts.normParams({ points: [], types: ['Короб'] }), 'выберите хотя бы один склад');
  check('чужой тип отбрасывается', ts.normParams({ points: ['СЦ Чехов 1'], types: ['Суперсейф'] }), 'выберите хотя бы один тип поставки');
  check('даты наоборот — ошибка', ts.normParams({ points: ['СЦ Чехов 1'], types: ['Короб'], dateFrom: '2026-12-20', dateTo: '2026-12-10' }), 'дата «с» позже даты «по»');
  const p = ts.normParams({ points: ['СЦ Чехов 1', 'СЦ Чехов 1', ' СЦ Подольск '], types: ['Короб'], marginPp: '1.55', mode: 'x' });
  check('дубли складов убраны, п.п. округлён, режим по умолчанию — создать', typeof p === 'string' ? p : [p.points, p.marginPp, p.mode], [['СЦ Чехов 1', 'СЦ Подольск'], 1.6, 'book']);

  console.log('Черновики и задание');
  ts.syncDrafts('wb', [
    { id: 'f5da9f7c-af93-4315-b43d-bdb779309c24', qty: 1200, barcodes: 2, createdAt: '2026-12-02T08:22:14Z', items: [{ barcode: '1', qty: 600, article: 'BOARD-JSK-X08' }, { barcode: '2', qty: 600, article: 'BOARD-JSK-X04' }] },
    { id: '1838d888-b04a-4636-933a-ad88c382405c', qty: 460, barcodes: 11 },
  ], true);
  check('два черновика', ts.listDrafts('wb').length, 2);
  const noItems = await ts.createHunt('wb', '1838d888-b04a-4636-933a-ad88c382405c', { points: ['СЦ Чехов 1'], types: ['Короб'] }, 'Соня');
  check('без состава задание не ставится', noItems, 'агент ещё не прочитал состав черновика — подождите несколько минут');
  const h = await ts.createHunt('wb', 'f5da9f7c-af93-4315-b43d-bdb779309c24', { points: ['СЦ Чехов 1'], types: ['Короб'] }, 'Соня');
  check('задание создано и ловит', typeof h === 'string' ? h : h.status, 'active');
  if (typeof h === 'string') throw new Error(h);
  check('лимит по умолчанию 0 ₽ — только бесплатная', h.budget.maxExtraRub, 0);
  const dup = await ts.createHunt('wb', 'f5da9f7c-af93-4315-b43d-bdb779309c24', { points: ['СЦ Чехов 1'], types: ['Короб'] }, 'Эльвира');
  check('второе задание на тот же черновик — нельзя', dup, `по этому черновику уже есть задание №${h.id}`);

  const poll = ts.agentPoll('mac', 't');
  check('агент получает задание с составом', poll.hunts.map(x => [x.id, x.expect.qty, x.expect.articles]), [[h.id, 1200, { 'BOARD-JSK-X08': 600, 'BOARD-JSK-X04': 600 }]]);

  ts.agentReport({ huntId: h.id, round: { cells: [{ point: 'СЦ Чехов 1', type: 'Короб', open: true, note: '' }], ms: 9000 } });
  ts.agentReport({ huntId: h.id, round: { cells: [{ point: 'СЦ Чехов 1', type: 'Короб', open: false, note: 'нет лимита' }], ms: 11000 } });
  const g = ts.getHunt(h.id)!;
  check('круги, среднее время и «слот открывался»', [g.rounds, g.avgRoundSec, g.opens], [2, 10, 1]);

  ts.commandHunt(h.id, 'pause', 'Джафар');
  ts.agentReport({ huntId: h.id, status: 'active', statusNote: 'вернулся к ловле' });
  check('пауза менеджера главнее статуса агента', ts.getHunt(h.id)!.status, 'paused');
  check('агент видит паузу', ts.agentPoll('mac', 't').hunts[0].status, 'paused');
  ts.commandHunt(h.id, 'resume', 'Джафар');
  ts.agentReport({ huntId: h.id, status: 'done', result: { point: 'СЦ Чехов 1', type: 'Короб', date: '18 декабря', qty: 1200, supplyNumber: '55162844', extraRub: 0, note: '' } });
  check('итог — готово, задание больше не выдаётся агенту', [ts.getHunt(h.id)!.status, ts.agentPoll('mac', 't').hunts.length], ['done', 0]);
  check('отменить готовое нельзя', ts.commandHunt(h.id, 'cancel', 'Соня'), 'задание уже закрыто');

  ts.setStopAll(true, 'Владелец');
  check('общий стоп виден агенту', ts.agentPoll('mac', 't').stopAll, true);
  ts.setStopAll(false, 'Владелец');
  check('черновик пропал из кабинета', ts.syncDrafts('wb', [{ id: '1838d888-b04a-4636-933a-ad88c382405c', qty: 460 }], true).gone, 1);

  console.log('Доступ к разделу');
  const mgr = (sections: string[]) => ({ id: 3, login: 'User3', name: 'Соня', role: 'manager' as const, warehouseIds: null, sections: sections as any });
  check('менеджеру по роли раздел не открыт', ROLE_SECTIONS.manager.includes('timeslots' as any), false);
  check('без галочки — чтение закрыто', !!checkSectionAccess(mgr(['sklad', 'prices']), 'timeslots', [], 'GET'), true);
  check('без галочки — запись закрыта', !!checkSectionAccess(mgr(['sklad', 'collectors']), 'timeslots', ['hunts'], 'POST'), true);
  check('с галочкой — можно ставить задания', checkSectionAccess(mgr(['sklad', 'timeslots']), 'timeslots', ['hunts'], 'POST'), null);
}

main()
  .catch(e => { failed++; console.error(e); })
  .finally(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* временная папка */ }
    if (failed) { console.error(`\ncheck-timeslots: ошибок ${failed}`); process.exit(1); }
    console.log('\ncheck-timeslots: всё верно');
  });
