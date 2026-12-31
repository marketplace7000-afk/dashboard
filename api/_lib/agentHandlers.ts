/**
 * HTTP-слой сети агентов (ТЗ раздел 6).
 *
 *   /api/agent/*   — для хоста на ПК. Авторизация: Bearer AGENT_API_KEY.
 *                    Вызывается ДО requireAuth (у хоста нет cookie-сессии),
 *                    по образцу anthropic-relay.
 *   /api/agents/*  — для панели. Вызывается ПОСЛЕ requireAuth: единственный
 *                    пользователь кабинета и есть admin (ролей в дашборде нет,
 *                    зафиксировано как отступление от ТЗ в docs/agents/).
 */
import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  agentKeyOk, heartbeat, claimTask, startTask, setProgress, completeTask, failTask,
  cancelTask, addRun, maintainQueue, getSettings, patchSettings, liveState,
  taskTimeline, taskRuns, listTasks, createTask, getTask, listSchedules,
  upsertSchedule, setAgentPaused, clearPause, startDevTask,
} from './agentQueue';
import type { AgentTaskType, Marketplace } from '../../shared/agents';

function body(req: VercelRequest): any {
  try { return typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {}); }
  catch { return {}; }
}

/** Наши артикулы для задания showcase_prices: WB — nmId+серая цена (якорь), Ozon — из кэша цен. */
async function fillShowcaseParams(marketplace: Marketplace, cabinet?: unknown): Promise<Record<string, unknown>> {
  const params: Record<string, unknown> = { marketplace };
  try {
    // WB Global отключён 05.12.2026: старое задание (если осталось) не снимает ничего.
    if (marketplace === 'wb' && cabinet === 'global') return { marketplace, cabinet: 'global', skus: [] };
    if (marketplace === 'wb') {
      const { cacheGet, makeUpstreamCacheKey } = await import('./cache');
      const key = makeUpstreamCacheKey('wb:discounts', 'GET', 'api/v2/list/goods/filter', '?limit=1000', undefined);
      const c = await cacheGet<{ text: string }>(key);
      const anchors: Record<string, number> = {};
      if (c?.data?.text) {
        for (const g of (JSON.parse(c.data.text)?.data?.listGoods ?? [])) {
          const nm = Number(g?.nmID ?? g?.nmId) || 0;
          if (nm) anchors[String(nm)] = Number(g?.sizes?.[0]?.discountedPrice) || 0;
        }
      }
      params.skus = Object.keys(anchors);
      params.anchors = anchors;
    } else {
      // sku витрины (число из ссылки ozon.ru/product/<sku>) — из карты
      // sku→offer_id, которую уже строит ozonShowcase для ingest.
      const { getSkuMap } = await import('./ozonShowcase');
      const map = await getSkuMap().catch(() => ({} as Record<string, string>));
      const skus = Object.keys(map);
      if (skus.length) params.skus = skus;
      // Какие товары в наличии и их sku — агент откроет карточки тех из них,
      // кого Ozon не вывел на страницы магазина (03.10.2026: S2000-PRO и ещё
      // два товара с остатком числились «не продаются»). Только при полных
      // остатках: неполный ответ не повод открывать или хоронить карточки.
      try {
        const { getOzonStock } = await import('./ozonStock');
        const { inStockOffers } = await import('../../shared/ozonInStock');
        const st = await getOzonStock();
        if (st.complete && skus.length) params.in_stock_offers = inStockOffers(map, st.byOffer);
      } catch { /* без остатков — старое поведение: только витрина магазина */ }
    }
  } catch { /* пустые skus = агент снимет всё, что найдёт на витрине */ }
  return params;
}

// ─── /api/agent/* (хост) ────────────────────────────────────────────────────

export async function handleAgentApi(req: VercelRequest, res: VercelResponse, rest: string[]): Promise<void> {
  if (!agentKeyOk(req)) { res.status(401).json({ error: 'agent_unauthorized' }); return; }
  if (req.method !== 'POST') { res.status(405).json({ error: 'method_not_allowed' }); return; }
  const b = body(req);
  const [what, idStr, action] = rest;

  if (what === 'heartbeat') {
    maintainQueue();
    const r = heartbeat(String(b?.name || 'unknown'), String(b?.version || ''), !!b?.chrome_ok);
    res.status(200).json({ ok: true, paused: r.paused });
    return;
  }

  // «Таймслоты» (05.12.2026): ловец слотов на Mac — черновики, задания, отчёты. См. api/_lib/timeslots.ts.
  // «Распределение» (13.12.2026): ts-poll отдаёт ещё заявки «создать черновик WB» (creates), ts-create — отчёт по ним.
  if (what === 'ts-sync' || what === 'ts-poll' || what === 'ts-report' || what === 'ts-create') {
    try {
      const ts = await import('./timeslots');
      const dist = await import('./distribution');
      if (what === 'ts-sync') {
        res.status(200).json({ ok: true, ...ts.syncDrafts(b?.mp === 'ozon' ? 'ozon' : 'wb', Array.isArray(b?.drafts) ? b.drafts : [], !!b?.complete) });
        void dist.linkHunts();   // состав нового черновика пришёл — можно ставить задание на слот
      }
      else if (what === 'ts-poll') res.status(200).json({ ok: true, ...ts.agentPoll(String(b?.name || 'unknown'), String(b?.version || '')), creates: dist.agentCreates() });
      else if (what === 'ts-create') res.status(200).json(await dist.agentCreateReport(b));
      else { res.status(200).json(ts.agentReport(b)); void dist.linkHunts(); }
    } catch (e) {
      console.warn(`[timeslots] ${what}:`, (e as Error).message);
      res.status(500).json({ ok: false, error: (e as Error).message });
    }
    return;
  }

  // Имена покупателей из списка чатов кабинета Ozon (сценарий ozon_reviews, шаг 4) → «Чаты с покупателями».
  // 13.12.2026: блок был случайно удалён коммитом f2c5e7d (21.11) — с тех пор имена не сохранялись. Не удалять:
  // наличие проверяет scripts/check-chat-docs.ts.
  if (what === 'ozon-chat-names') {
    const { saveOzonBuyerNames } = await import('./reviews/chatStore');
    const r = saveOzonBuyerNames(Array.isArray(b?.names) ? b.names : []);
    if (r.saved) console.warn(`[chats] имена покупателей Ozon от агента: получено ${r.received}, сохранено ${r.saved}, чатов обновлено ${r.threads}`);
    res.status(200).json({ ok: true, ...r });
    return;
  }

  // Отзывы Ozon из кабинета (сценарий ozon_reviews) → раздел «Отзывы и вопросы».
  if (what === 'reviews-ingest') {
    const { ingestOzonReviews } = await import('./reviews/collect');
    const r = ingestOzonReviews(Array.isArray(b?.reviews) ? b.reviews : [], !!b?.complete);
    res.status(200).json({ ok: true, ...r });
    return;
  }

  // Конкуренты и позиции из аналитики кабинетов (Агент 3, сценарий competitor_watch).
  if (what === 'competitors-ingest') {
    const { saveCabinetSnapshot } = await import('./ads/cabinet');
    const mp = b?.marketplace === 'ozon' ? 'ozon' : 'wb';
    const summary = saveCabinetSnapshot(mp, b?.data ?? null);
    res.status(200).json({ ok: true, summary });
    return;
  }

  // «Финансы» (сценарий payout_dates, 28.12.2026): даты выплат из кабинетов Ozon и WB → платёжный календарь.
  if (what === 'payout-dates-ingest') {
    try {
      const { ingestCabinetPayouts } = await import('./financeCabinet');
      res.status(200).json({ ok: true, ...ingestCabinetPayouts(b ?? {}) });
    } catch (e) {
      console.warn('[finance-cabinet] приём дат выплат от агента:', (e as Error).message);
      res.status(500).json({ ok: false, error: (e as Error).message });
    }
    return;
  }

  // «Зарплата» (сценарий designer_stats, 31.12.2026): задачи дизайнера с его сайта → наработка месяца.
  if (what === 'designer-stats-ingest') {
    try {
      const { ingestDesignerTasks } = await import('./payroll');
      res.status(200).json({ ok: true, ...ingestDesignerTasks(b ?? {}) });
    } catch (e) {
      console.warn('[payroll] приём задач дизайнера от агента:', (e as Error).message);
      res.status(500).json({ ok: false, error: (e as Error).message });
    }
    return;
  }

  // «Закупки» → «Сезонность» (сценарий season_collect, 21.11.2026): частоты запросов по месяцам из кабинета Ozon и Вордстата.
  if (what === 'season-ingest') {
    const { saveAgentRows } = await import('./season');
    const r = saveAgentRows(Array.isArray(b?.rows) ? b.rows : []);
    res.status(200).json({ ok: true, ...r });
    return;
  }

  // «Скидки» (сценарий deal_watch, 17.12.2026): список товаров с продажами и цены → решение «скидка» → Telegram.
  if (what === 'deals-ingest') {
    try {
      const { ingestDeals } = await import('./deals');
      res.status(200).json({ ok: true, ...(await ingestDeals(b ?? {})) });
    } catch (e) {
      console.warn('[deals] приём данных агента:', (e as Error).message);
      res.status(500).json({ ok: false, error: (e as Error).message });
    }
    return;
  }

  // Разведка кабинета (Агент 3, сценарий cabinet_recon) — отчёт о запросах кабинета.
  if (what === 'recon-ingest') {
    const { saveRecon } = await import('./agentRecon');
    const r = saveRecon(b?.marketplace === 'ozon' ? 'ozon' : 'wb', Array.isArray(b?.pages) ? b.pages : []);
    res.status(200).json({ ok: true, ...r });
    return;
  }

  if (what === 'tasks' && idStr === 'claim') {
    maintainQueue();
    const name = String(b?.name || 'unknown');
    const types = (Array.isArray(b?.types) ? b.types : []) as AgentTaskType[];
    let task = claimTask(name, types);
    // 17.12.2026: рабочих заданий нет — фоновый кусок («Скидки»), только в простой (api/_lib/agentIdle.ts).
    if (!task) {
      const { claimIdleTask } = await import('./agentIdle');
      task = await claimIdleTask(name, types).catch(e => { console.warn('[agents] фоновое задание не выдано:', (e as Error).message); return null; });
    }
    if (!task) { res.status(204).end(); return; }
    // Дозаполнить параметры showcase_prices списком наших товаров на момент выдачи.
    if (task.type === 'showcase_prices' && !(task.params.skus?.length)) {
      const filled = await fillShowcaseParams(task.params.marketplace, task.params.cabinet);
      task.params = { ...task.params, ...filled };
    }
    // Наработка дизайнера: адрес его сайта — только в .env сервера (репозиторий открытый, а сайт пока без входа).
    if (task.type === 'designer_stats') {
      task.params = { ...task.params, site: String(process.env.DESIGNER_SITE_URL || '').trim().replace(/\/+$/, '') };
    }
    // Отзывы Ozon: id компании в кабинете = Client-Id Seller API.
    if (task.type === 'ozon_reviews' && !task.params.company_id) {
      task.params = { ...task.params, marketplace: 'ozon', company_id: String(process.env.OZON_CLIENT_ID || '').trim() };
    }
    // Конкуренты Ozon (Агент 3): id компании и типы наших товаров по выручке.
    // Быстрому проходу тоже нужен id компании — он снимает продажи по артикулам (20.10.2026).
    if (task.type === 'competitor_watch' && task.params.marketplace === 'ozon') {
      task.params = { ...task.params, company_id: String(process.env.OZON_CLIENT_ID || '').trim() };
      if (!task.params.light && !task.params.positions) {
        const { ozonTopTypeIds } = await import('./rnp');
        const top = await ozonTopTypeIds(8).catch(() => []);
        task.params = { ...task.params, categories: top.map(t => t.typeId) };
      }
    }
    // Конкуренты, привязанные к товарам (менеджерами или предложенные системой), и наши
    // товары с привязками — агент снимает их карточки на витрине для сравнения.
    if (task.type === 'competitor_watch' && task.params.positions) {
      // 07.11.2026: отдельное задание — места в живом поиске Ozon по главному запросу каждого товара с конкурентами.
      try {
        const { searchPosPlan } = await import('./ozSearchPos');
        task.params = { ...task.params, searchPos: await searchPosPlan() };
      } catch (e) { console.warn('[competitors] план позиций Ozon не собран:', (e as Error)?.message); }
    } else if (task.type === 'competitor_watch') {
      const { watchParams } = await import('./ads/cabinet');
      task.params = { ...task.params, ...watchParams(task.params.marketplace === 'ozon' ? 'ozon' : 'wb', !!task.params.light) };
      // 26.10.2026: проходы WB заодно снимают показы карточек по дням — для CTR в РНП
      // (ночной — вчера, позавчера и пропуски истории; дневные — сегодня и вчера).
      if (task.params.marketplace !== 'ozon') {
        const { wbViewsPlan } = await import('./rnp');
        task.params = { ...task.params, ...wbViewsPlan(!!task.params.light) };
      } else if (!task.params.light) {
        // Снимок «Видимости в поиске» по закреплённым карточкам: только в полном проходе.
        try {
          const { visibilityPlan } = await import('./cardVisibility');
          task.params = { ...task.params, visibility: await visibilityPlan() };
        } catch (e) { console.warn('[cards] план видимости не собран:', (e as Error)?.message); }
      }
    }
    // Имена покупателей из чатов: пока имён мало — проход листает список глубже.
    if (task.type === 'ozon_reviews') {
      const { ozonNamedCount } = await import('./reviews/chatStore');
      task.params = { ...task.params, chat_names_scrolls: ozonNamedCount() < 300 ? 80 : 12 };
    }
    // Сезонность: что осталось собрать в текущем цикле (месяцы Ozon × запросы, запросы Вордстата).
    // План считается при постановке задания (пересчёт «Закупок» дольше, чем агент ждёт ответа); здесь — только запасной путь.
    if (task.type === 'season_collect' && !Array.isArray((task.params as any).ozon)) {
      try {
        const { seasonAgentParams } = await import('./season');
        task.params = { ...task.params, ...((await seasonAgentParams()) ?? { ozon: [], wordstat: [] }) };
      } catch (e) { console.warn('[season] план агента не собран:', (e as Error)?.message); }
    }
    res.status(200).json({ task, settings: getSettings() });
    return;
  }

  if (what === 'tasks' && idStr && action) {
    const id = Number(idStr);
    const t = getTask(id);
    if (!t) { res.status(404).json({ error: 'task_not_found' }); return; }
    if (action === 'start') {
      const u = startTask(id, t.claimed_by ?? undefined);
      res.status(200).json({ ok: true, status: u?.status ?? 'running' });
      return;
    }
    if (action === 'log') {
      addRun(id, (b?.level === 'warn' || b?.level === 'error') ? b.level : 'info', String(b?.message ?? ''), b?.data, t.claimed_by ?? undefined);
      res.status(200).json({ ok: true, status: getTask(id)?.status });
      return;
    }
    if (action === 'progress') {
      const status = setProgress(id, b);
      res.status(200).json({ ok: true, status: status ?? t.status });
      return;
    }
    if (action === 'complete') {
      const u = completeTask(id, String(b?.summary ?? ''), b?.stats);
      res.status(200).json({ ok: true, status: u?.status });
      // Сезонность собирается кусками: доделано не всё — сервер ставит следующий кусок.
      if (t.type === 'season_collect') void import('./season').then(m => m.agentChunkDone(String(b?.summary ?? ''), true)).catch(e => console.warn('[season] следующий кусок не поставлен:', (e as Error)?.message));
      return;
    }
    if (action === 'fail') {
      const u = failTask(id, String(b?.error ?? 'unknown'), !!b?.retryable, b?.pause);
      res.status(200).json({ ok: true, status: u?.status });
      if (t.type === 'payout_dates') void import('./financeCabinet').then(m => m.noteCabinetFail((t.params as any)?.marketplace === 'wb' ? 'wb' : 'ozon', String(b?.error ?? ''))).catch(e => console.warn('[finance-cabinet] сбой агента не записан:', (e as Error)?.message));
      if (t.type === 'season_collect') void import('./season').then(m => m.agentChunkDone(`сбой: ${String(b?.error ?? '')}`, false)).catch(e => console.warn('[season] сбой агента не записан:', (e as Error)?.message));
      return;
    }
  }

  res.status(404).json({ error: 'unknown_agent_endpoint' });
}

// ─── /api/agents/* (панель, после requireAuth) ──────────────────────────────

export async function handleAgentsPanel(req: VercelRequest, res: VercelResponse, rest: string[]): Promise<void> {
  const [what, idStr, action] = rest;
  const b = body(req);

  if (!what || what === 'live') { res.status(200).json(liveState()); return; }
  // «Скидки» (17.12.2026): сколько товаров в списке, когда проверены, бюджет часа, сообщения за день, почему агент простаивает.
  if (what === 'deals') {
    const { dealsStatus } = await import('./deals');
    res.status(200).json(dealsStatus());
    return;
  }

  if (what === 'tasks') {
    if (idStr === undefined) {
      if (req.method === 'POST') {
        // «Запустить сейчас»
        const type = String(b?.type || 'showcase_prices') as AgentTaskType;
        const mp = (b?.marketplace === 'ozon' ? 'ozon' : 'wb') as Marketplace;
        const params = type === 'showcase_prices'
          ? { ...(await fillShowcaseParams(mp, b?.cabinet ?? b?.params?.cabinet)), ...(Array.isArray(b?.skus) && b.skus.length ? { skus: b.skus } : {}) }
          : { marketplace: mp, ...(b?.params ?? {}) };
        const t = createTask(type, params, 'panel');
        res.status(200).json({ ok: true, task: t });
        return;
      }
      res.status(200).json({ ok: true, tasks: listTasks({ limit: Number(req.query.limit) || 50 }) });
      return;
    }
    const id = Number(idStr);
    if (action === 'cancel' && req.method === 'POST') { res.status(200).json({ ok: true, task: cancelTask(id) }); return; }
    if (action === 'timeline') { res.status(200).json(taskTimeline(id)); return; }
    if (action === 'runs') { res.status(200).json({ ok: true, runs: taskRuns(id) }); return; }
    res.status(200).json({ ok: true, task: getTask(id) });
    return;
  }

  if (what === 'schedules') {
    if (req.method === 'POST' || req.method === 'PATCH') {
      res.status(200).json({ ok: true, schedules: upsertSchedule(b) });
      return;
    }
    res.status(200).json({ ok: true, schedules: listSchedules() });
    return;
  }

  // Отчёты разведки кабинета: список или один отчёт целиком.
  if (what === 'recon') {
    const { listRecon, readRecon } = await import('./agentRecon');
    if (idStr) { const r = readRecon(idStr); res.status(r ? 200 : 404).json(r ? { ok: true, report: r } : { ok: false, error: 'not_found' }); return; }
    res.status(200).json({ ok: true, reports: listRecon() });
    return;
  }

  if (what === 'hosts' && idStr && (action === 'pause' || action === 'resume') && req.method === 'POST') {
    res.status(200).json({ ok: setAgentPaused(idStr, action === 'pause') });
    return;
  }

  if (what === 'pauses' && idStr && action === 'clear' && req.method === 'POST') {
    res.status(200).json({ ok: clearPause(Number(idStr), 'panel') });
    return;
  }

  if (what === 'settings') {
    if (req.method === 'PATCH' || req.method === 'POST') { res.status(200).json({ ok: true, settings: patchSettings(b) }); return; }
    res.status(200).json({ ok: true, settings: getSettings() });
    return;
  }

  if (what === 'dev' && idStr === 'fake-task' && req.method === 'POST') {
    const t = startDevTask(b?.marketplace === 'ozon' ? 'ozon' : 'wb');
    res.status(200).json({ ok: !!t, task: t });
    return;
  }

  res.status(404).json({ error: 'unknown_agents_endpoint' });
}
