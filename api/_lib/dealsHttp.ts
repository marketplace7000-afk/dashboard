/**
 * Раздел «Скидки» (17.12.2026, только владелец): категории и площадки поиска, пороги, работает ли агент,
 * последние находки. Логика — api/_lib/deals.ts; права — permissions.ts (секция 'deals' — только владелец).
 *
 *   GET  /api/deals           — состояние агента, настройки, последние находки
 *   GET  /api/deals/options   — пути меню WB и ветки дерева Ozon для выбора категорий
 *   POST /api/deals/config    — сохранить настройки { config }
 */
import type { VercelRequest, VercelResponse } from '@vercel/node';

function body(req: VercelRequest): any {
  try { return typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {}); }
  catch { return {}; }
}

/** Работает ли агент: хост на связи, последний кусок «Скидок», паузы площадок, почему простаивает. */
async function agentState() {
  const q = await import('./agentQueue');
  const live: any = q.liveState();
  const host = (live.hosts ?? []).filter((h: any) => h.name === 'mac' || h.online).sort((a: any, b: any) => (b.last_seen_at ?? 0) - (a.last_seen_at ?? 0))[0] ?? null;
  const tasks = q.listTasks({ type: 'deal_watch', limit: 8 }).map(t => ({ id: t.id, status: t.status, startedAt: t.started_at ?? null, finishedAt: t.finished_at ?? null,
    mode: (t.params as any)?.mode, mp: t.params?.marketplace, tier: (t.params as any)?.tier ?? null, summary: t.summary ?? null, error: t.error ?? null,
    progress: t.progress?.message ?? null }));
  return { host: host ? { name: host.name, lastSeenAt: host.last_seen_at, paused: !!host.paused, online: !!host.online } : null, tasks, pauses: q.activePauses() };
}

export async function handleDeals(req: VercelRequest, res: VercelResponse, rest: string[]): Promise<void> {
  const m = await import('./deals');
  const [what] = rest;
  try {
    if (req.method === 'GET' && !what) {
      res.status(200).json({ ok: true, status: m.dealsStatus(), config: m.getDealsConfig(), watch: m.watchState(), recent: m.recentAlerts(30), agent: await agentState(), now: Date.now() });
      return;
    }
    if (req.method === 'GET' && what === 'options') { res.status(200).json({ ok: true, ...(await m.dealCategoryOptions()) }); return; }
    if (req.method === 'POST' && what === 'config') {
      const cfg = m.saveDealsConfig(body(req)?.config ?? {});
      console.warn(`[deals] настройки сохранены: категорий ${cfg.categories.length}, WB ${cfg.mpEnabled.wb ? 'вкл' : 'выкл'}, Ozon ${cfg.mpEnabled.ozon ? 'вкл' : 'выкл'}, агент ${cfg.enabled ? 'вкл' : 'выкл'}`);
      res.status(200).json({ ok: true, config: cfg });
      return;
    }
    res.status(404).json({ ok: false, error: 'not_found' });
  } catch (e) {
    console.warn('[deals] раздел:', (e as Error).message);
    res.status(500).json({ ok: false, error: (e as Error).message });
  }
}
