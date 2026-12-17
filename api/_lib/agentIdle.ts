/**
 * Фоновые задания агентов — только в простой хоста (17.12.2026, правило владельца:
 * агенты делят один Mac, один браузер и один домашний IP; агентов будет больше).
 *
 * Как устроено: хост просит задание (claim). Если рабочих заданий нет, сервер спрашивает
 * планировщики фоновых агентов «есть ли у вас кусок работы» и выдаёт его сразу — в очередь
 * заранее фоновое не ставится, поэтому оно никогда не задерживает рабочие задания дольше
 * одного куска (у «Скидок» 4 мин днём, до 25 мин ночью, в окне без других агентов).
 *
 * Не выдаём фоновое, если: хост поставлен на паузу; в очереди есть рабочее задание; расписание
 * другого агента стартует в ближайшие минуты; площадка на общей паузе (капча) — это проверяет claimTask.
 *
 * Новый фоновый агент: тип в BACKGROUND_TASK_TYPES (shared/agents.ts) + строка в PLANNERS ниже.
 */
import { BACKGROUND_TASK_TYPES, BACKGROUND_PRIORITY, type AgentTask, type AgentTaskType } from '../../shared/agents';
import { busyReason, hasActive, createTask, claimTask, activePauses } from './agentQueue';

type Planner = () => Promise<{ params: Record<string, unknown>; yieldMin: number } | null>;

const PLANNERS: Partial<Record<AgentTaskType, Planner>> = {
  deal_watch: async () => {
    const m = await import('./deals');
    const cfg = m.getDealsConfig();
    const busy = busyReason(cfg.yieldBeforeScheduleMin * 60_000, BACKGROUND_TASK_TYPES);
    if (busy) { m.setIdleWhy(busy); return null; }
    const p = await m.planDealTask();
    // Площадка на общей паузе (капча у любого агента) — этот кусок не выдаём, claimTask его всё равно пропустит.
    if (p && activePauses().some(x => x.marketplace === p.marketplace)) { m.setIdleWhy(`площадка ${p.marketplace} на паузе`); return null; }
    return p ? { params: p as unknown as Record<string, unknown>, yieldMin: cfg.yieldBeforeScheduleMin } : null;
  },
};

let planning = false;

/** Кусок фоновой работы для хоста или null. Вызывается из claim, когда рабочих заданий нет. */
export async function claimIdleTask(agentName: string, types: AgentTaskType[]): Promise<AgentTask | null> {
  if (planning) return null;   // защита от повторного входа: два хоста/два запроса одновременно
  planning = true;
  try {
    for (const type of BACKGROUND_TASK_TYPES) {
      const plan = PLANNERS[type];
      if (!plan || !types.includes(type) || hasActive(type)) continue;
      let p: Awaited<ReturnType<Planner>> = null;
      try { p = await plan(); } catch (e) { console.warn(`[agents] фоновый планировщик ${type} упал:`, (e as Error).message); continue; }
      if (!p) continue;
      const t = createTask(type, p.params, 'idle', { priority: BACKGROUND_PRIORITY });
      if (!t) continue;
      const claimed = claimTask(agentName, [type]);
      if (claimed) return claimed;
    }
    return null;
  } finally { planning = false; }
}
