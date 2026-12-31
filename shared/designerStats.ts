/**
 * «Зарплата» → дизайнер (31.12.2026): наработка за месяц по сайту дизайнера («Контент-студия»).
 *
 * Данные раз в сутки приносит агент на Mac (задание designer_stats): сервер сайт дизайнера прочитать не может (отказ 403).
 * Правила (решение владельца 31.12): слайд = обложка, адаптация и рич-блок; цикл = завершённая задача «Обложки»
 * (цикл засчитывается и тогда, когда победила старая обложка). Задача относится к месяцу, в котором она завершена.
 * Это подсказка РОПу: в расчёт число попадает, только когда РОП его примет (поле «Принято слайдов»).
 */

/** Поля задачи сайта дизайнера, которые агент отправляет на сервер (остальное не нужно). */
export type StudioTask = {
  id: string; type: string; status: string; date?: string; completedAt?: string;
  quantity?: number | null; withoutQuantity?: boolean; deletedAt?: string | null; title?: string;
};

/** Типы задач, которые считаются слайдами. Остальное («Прочее», «Инструкция», «Карточка», воронки) — нет. */
export const SLIDE_TYPES = ['Обложки', 'Доп-обложки', 'Адаптация обложки', 'Адаптация инфо', 'Рич-контент', 'Адаптация рич-контента'] as const;
/** Тип задачи = один цикл тестирования обложек. */
export const CYCLE_TYPE = 'Обложки';
export const DONE_STATUS = 'Готово';

export type DesignerAuto = {
  month: string;
  slides: number;
  cycles: number;
  /** Слайды по типам задач — чтобы РОП видел, из чего число. */
  byType: Record<string, number>;
  /** Готовые задачи слайдовых типов без количества: их РОП решает сам. */
  noQty: number;
  /** Готовые задачи прочих типов (не слайды): только для справки. */
  other: number;
  /** Когда агент забрал данные (мс). */
  at: number;
};

const monthOf = (t: StudioTask) => String(t.completedAt || t.date || '').slice(0, 7);

export function countDesigner(tasks: StudioTask[], month: string, at: number): DesignerAuto {
  const r: DesignerAuto = { month, slides: 0, cycles: 0, byType: {}, noQty: 0, other: 0, at };
  for (const t of tasks) {
    if (!t || t.deletedAt || t.status !== DONE_STATUS || monthOf(t) !== month) continue;
    if (!(SLIDE_TYPES as readonly string[]).includes(t.type)) { r.other++; continue; }
    if (t.type === CYCLE_TYPE) r.cycles++;
    const q = Number(t.quantity);
    if (!Number.isFinite(q) || q <= 0) { r.noQty++; continue; }
    r.slides += Math.round(q);
    r.byType[t.type] = (r.byType[t.type] ?? 0) + Math.round(q);
  }
  return r;
}

/** Оставить из ответа сайта только нужные поля и последние ~3 месяца (ответ целиком — около 10 МБ). */
export function trimStudioTasks(raw: unknown, fromYm: string): StudioTask[] {
  const list = Array.isArray((raw as any)?.tasks) ? (raw as any).tasks : [];
  const out: StudioTask[] = [];
  for (const t of list) {
    if (!t || typeof t !== 'object') continue;
    const ym = String(t.completedAt || t.date || '').slice(0, 7);
    if (!ym || ym < fromYm) continue;
    out.push({
      id: String(t.id ?? ''), type: String(t.type ?? ''), status: String(t.status ?? ''),
      date: t.date ? String(t.date) : undefined, completedAt: t.completedAt ? String(t.completedAt) : undefined,
      quantity: Number.isFinite(Number(t.quantity)) ? Number(t.quantity) : null,
      withoutQuantity: !!t.withoutQuantity, deletedAt: t.deletedAt ? String(t.deletedAt) : null,
      title: String(t.title ?? '').slice(0, 120),
    });
  }
  return out;
}
