/**
 * «Зарплата» → наработка дизайнера по его сайту (31.12.2026). Запуск: npm run check
 * Задачи выдуманные, по образцу ответа сайта дизайнера.
 */
import { countDesigner, trimStudioTasks, type StudioTask } from '../shared/designerStats';

let failed = 0;
function check(name: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failed++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `\n      получили ${JSON.stringify(actual)}\n      ждали    ${JSON.stringify(expected)}`}`);
}
const t = (type: string, q: number | null, extra: Partial<StudioTask> = {}): StudioTask =>
  ({ id: Math.random().toString(36), type, status: 'Готово', date: '2027-01-10', completedAt: '2027-01-12', quantity: q, ...extra });

const tasks: StudioTask[] = [
  t('Обложки', 20), t('Обложки', 15),                       // 2 цикла, 35 слайдов
  t('Адаптация инфо', 30), t('Адаптация обложки', 4), t('Рич-контент', 6), t('Адаптация рич-контента', 2), t('Доп-обложки', 1),
  t('Прочее', 5), t('Инструкция', 3), t('Карточка', 2),      // не слайды
  t('Адаптация инфо', null),                                // без количества
  t('Обложки', 10, { status: 'В работе' }),                  // не готово — не считаем
  t('Адаптация инфо', 50, { deletedAt: '2027-01-15' }),      // удалена — не считаем
  t('Адаптация инфо', 40, { completedAt: '2026-12-31' }),    // завершена в декабре — в январь не идёт
  t('Обложки', 8, { date: '2026-12-29', completedAt: '2027-01-02' }),  // начата в декабре, закончена в январе — январь
];
const jan = countDesigner(tasks, '2027-01', 1);
console.log('Счёт месяца');
check('слайды: обложки, адаптации, рич', jan.slides, 20 + 15 + 8 + 30 + 4 + 6 + 2 + 1);
check('циклы = готовые «Обложки» месяца', jan.cycles, 3);
check('без количества — отдельно', jan.noQty, 1);
check('прочие готовые задачи не слайды', jan.other, 3);
check('по видам', jan.byType['Адаптация инфо'], 30);
check('декабрь: задача по дате завершения', countDesigner(tasks, '2026-12', 1).slides, 40);

console.log('Отбор полей');
const raw = { tasks: [{ id: 'a', type: 'Обложки', status: 'Готово', date: '2026-09-01', completedAt: '2026-09-02', quantity: 5, description: 'x'.repeat(5000) },
  { id: 'b', type: 'Обложки', status: 'Готово', date: '2027-01-01', quantity: '7', description: 'длинный текст' }], products: [1, 2, 3] };
const tr = trimStudioTasks(raw, '2026-11');
check('старые месяцы отброшены', tr.map(x => x.id), ['b']);
check('лишние поля не уходят', Object.keys(tr[0]).includes('description' as never), false);
check('количество-строка → число', tr[0].quantity, 7);
check('пустой ответ — пустой список', trimStudioTasks(null, '2026-11'), []);

if (failed) { console.error(`\nНаработка дизайнера: ошибок ${failed}`); process.exit(1); }
console.log('\nНаработка дизайнера: в порядке.');
