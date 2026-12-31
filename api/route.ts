/**
 * Единый корневой catch-all для всех API-запросов.
 *
 * Vercel в текущей версии (для non-Next проектов) корректно ловит multi-segment
 * только корневым catch-all. Поэтому внутри сами диспатчим по префиксу path:
 *   /api/auth/*       → auth handlers (login/logout/check)
 *   /api/wb/<scope>/* → WB proxy
 *   /api/ozon/*       → Ozon Seller proxy
 *   /api/ozon-perf/*  → Ozon Performance proxy
 *   /api/cron/refresh → cron
 *
 * Здесь остался только диспетчер и короткие обработчики. Крупные куски живут
 * отдельно, потому что менялись в своём темпе и мешали читать маршрутизацию:
 *   _lib/cron.ts            — фоновый сборщик (был третью файла)
 *   _lib/aiHandlers.ts      — всё, что ходит в Claude
 *   _lib/publicHandlers.ts  — выдача конкурентов, публичные данные WB, Ozon Performance
 *   _proxy.ts               — проксирование в WB и Ozon
 */
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { handleProxy, wbUpstream, ozonUpstream } from './_proxy';
import { requireAuth, authUser, checkPassword, signSession, setSessionCookie, clearSessionCookie, authRequiredButMissing, secretEquals } from './_lib/auth';
import { fetchWithRetry } from './_lib/fetchRetry';
import { cacheGet, makeCacheKey, makeUpstreamCacheKey, cacheGetNewestByPrefix } from './_lib/cache';
import { getWbBuyerPrices } from './_lib/wbBuyerPrices';
import { getOzonBuyerPrices } from './_lib/ozonBuyerPrices';
import { getWbBoxTariffs } from './_lib/wbBoxTariffs';
import { getWbStock } from './_lib/wbStock';
import { getWbCardEcon } from './_lib/wbCardEcon';
import { pingAi } from './_lib/anthropic';
import { readRecentAgg, getDailyLimitRub, getUsdRate } from './_lib/aiUsage';
import { getLatestSnapshot } from './_lib/history';
import { CRON_WARM_INTERVAL_MS } from './_lib/cronSchedule';
import { handleCron } from './_lib/cron';
import { handleAi } from './_lib/aiHandlers';
import { handleWbPublic, handleOzonPerf } from './_lib/publicHandlers';


export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Vercel rewrites направляют /api/* → /api/route?p=<full-path>
  const p = req.query.p;
  const pathStr = Array.isArray(p) ? p.join('/') : (p ? String(p) : '');
  const parts = pathStr.split('/').filter(Boolean);

  if (!parts.length) {
    return res.status(404).json({ error: 'not_found' });
  }

  const [section, ...rest] = parts;

  // ─── /api/auth/* ─────────────────────────────────────────────────────────
  if (section === 'auth') {
    const action = rest[0];

    if (action === 'login') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
      if (!process.env.AUTH_PASSWORD) return res.status(503).json({ error: 'auth_not_configured' });
      const body = (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body) as { login?: string; password?: string };
      const password = String(body?.password ?? '');
      const login = String(body?.login ?? '').trim();
      // Подбор пароля: 5 неудач с адреса — пауза 15 минут (api/_lib/loginGuard.ts).
      const { clientIp, loginLockedFor, noteLoginFailure, noteLoginSuccess } = await import('./_lib/loginGuard');
      const ip = clientIp(req);
      // Журнал входов для листа «Активность» в «Доступах»; сбой журнала вход не ломает.
      const track = (kind: 'login' | 'login_fail', uid: number | null) => import('./_lib/activity')
        .then(a => a.noteAuthEvent(req, kind, uid, login, ip)).catch(e => console.warn('[activity]', (e as Error).message));
      const wait = loginLockedFor(ip, login);
      if (wait > 0) {
        res.setHeader('Retry-After', String(wait));
        return res.status(429).json({ error: 'too_many_attempts', retryAfter: wait });
      }
      // С логином — личная учётка раздела «Склад» (сотрудники складов, менеджеры).
      // Без логина — общий пароль владельца, как раньше.
      if (login) {
        try {
          const { loginWithPassword, sessionVersion } = await import('./_lib/sklad/users');
          const u = loginWithPassword(login, password);
          if (!u || u.id === null) {
            noteLoginFailure(ip, login);
            await track('login_fail', null);
            await new Promise(r => setTimeout(r, 800));
            return res.status(401).json({ error: 'wrong_password' });
          }
          noteLoginSuccess(ip, login);
          await track('login', u.id);
          const secret = process.env.AUTH_SECRET || process.env.AUTH_PASSWORD;
          setSessionCookie(res, signSession(secret, { uid: u.id, ver: sessionVersion(u.id) }));
          return res.status(200).json({ ok: true, user: { name: u.name, role: u.role } });
        } catch (e) {
          return res.status(503).json({ error: 'users_unavailable', detail: String((e as Error).message).slice(0, 200) });
        }
      }
      if (!checkPassword(password)) {
        noteLoginFailure(ip, login);
        await track('login_fail', null);
        await new Promise(r => setTimeout(r, 800));
        return res.status(401).json({ error: 'wrong_password' });
      }
      noteLoginSuccess(ip, login);
      await track('login', 0);
      const secret = process.env.AUTH_SECRET || process.env.AUTH_PASSWORD;
      setSessionCookie(res, signSession(secret));
      return res.status(200).json({ ok: true });
    }

    if (action === 'logout') {
      clearSessionCookie(res);
      return res.status(200).json({ ok: true });
    }

    if (action === 'check') {
      // user — чтобы фронт знал роль: сотруднику склада показываем только «Склад».
      const userView = () => { const u = authUser(req); return { name: u.name, login: u.login, role: u.role, warehouseIds: u.warehouseIds, sections: u.sections }; };
      if (!process.env.AUTH_PASSWORD) {
        if (authRequiredButMissing()) return res.status(503).json({ error: 'auth_not_configured' });
        return res.status(200).json({ ok: true, authEnabled: false, user: userView() });
      }
      if (!requireAuth(req, res)) return;
      return res.status(200).json({ ok: true, authEnabled: true, user: userView() });
    }

    return res.status(404).json({ error: 'auth_action_not_found' });
  }

  // ─── /api/cron/refresh ───────────────────────────────────────────────────
  if (section === 'cron') {
    // Cron имеет свою защиту через CRON_SECRET, не требует auth-cookie
    return handleCron(req, res);
  }

  // ─── /api/anthropic-relay ──────────────────────────────────────────────────
  // Релей для обхода гео-блока Anthropic на РФ-IP. Деплоится на не-РФ хост
  // (наш Vercel). Московский сервер шлёт сюда payload + x-relay-secret, мы
  // подставляем ключ и форвардим в api.anthropic.com. См. api/_lib/anthropic.ts.
  // ДОЛЖЕН быть ДО requireAuth: у релея своя авторизация по секрету, сессии нет.
  if (section === 'anthropic-relay') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
    const expected = (process.env.RELAY_SECRET || '').trim();
    const got = String(req.headers['x-relay-secret'] || '').trim();
    if (!expected || !secretEquals(got, expected)) return res.status(401).json({ error: 'relay_unauthorized' });
    const apiKey = (process.env.ANTHROPIC_API_KEY || '').trim();
    if (!apiKey) return res.status(503).json({ error: 'anthropic_key_missing' });

    const payload = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
    try {
      const up = await fetchWithRetry('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: payload,
      });
      const text = await up.text();
      res.status(up.status);
      res.setHeader('content-type', up.headers.get('content-type') ?? 'application/json');
      return res.send(text);
    } catch (e: any) {
      return res.status(502).json({ error: 'relay_upstream_unreachable', detail: String(e?.message ?? e) });
    }
  }

  // ─── /api/agent/* — хост сети агентов (ПК). Своя авторизация: Bearer
  // AGENT_API_KEY (см. agentQueue.agentKeyOk), cookie-сессии у хоста нет —
  // потому ДО requireAuth, по образцу релеев. ТЗ «Сеть агентов», раздел 6.1.
  if (section === 'agent') {
    const { handleAgentApi } = await import('./_lib/agentHandlers');
    return handleAgentApi(req, res, rest);
  }

  // ─── /api/finance/* для агента финансов на сервере (19.11.2026) ───────────
  // Свой ключ FIN_AGENT_KEY в заголовке x-fin-agent-key: агент читает раздел и
  // отмечает строки/остаток. Больше ничего (инвесторы, кредиты, справочники — только владелец).
  if (section === 'finance' && req.headers['x-fin-agent-key']) {
    const expected = (process.env.FIN_AGENT_KEY || '').trim();
    if (!expected || !secretEquals(String(req.headers['x-fin-agent-key']).trim(), expected)) return res.status(401).json({ error: 'fin_agent_unauthorized' });
    const what = rest[0] ?? '';
    if (req.method === 'POST' && what !== 'op' && what !== 'settings') return res.status(403).json({ error: 'forbidden', reason: 'агенту можно только отмечать строки и остаток' });
    if (req.method === 'POST' && what === 'op' && rest[1] === 'delete') return res.status(403).json({ error: 'forbidden', reason: 'агент строки не удаляет' });
    const { handleFinance } = await import('./_lib/finance');
    const r = await handleFinance(parts, req.method ?? 'GET', req.query, req.body, 'Агент финансов');
    return res.status(r.status).json(r.json);
  }

  // ─── /api/purchase для утренней сводки закупок на сервере (19.11.2026) ───────
  // Тот же ключ FIN_AGENT_KEY (агенты финансов и закупок живут рядом в /root): только чтение расчёта.
  if (section === 'purchase' && req.headers['x-fin-agent-key']) {
    const expected = (process.env.FIN_AGENT_KEY || '').trim();
    if (!expected || !secretEquals(String(req.headers['x-fin-agent-key']).trim(), expected)) return res.status(401).json({ error: 'fin_agent_unauthorized' });
    if (req.method !== 'GET') return res.status(403).json({ error: 'forbidden', reason: 'агенту закупок можно только читать расчёт' });
    const { handlePurchase } = await import('./_lib/purchase');
    const r = await handlePurchase(parts, 'GET', req.query, null, 'Агент закупок');
    return res.status(r.status).json(r.json);
  }

  // Ingest витрин принимает ключ агента наравне с сессией (ТЗ, принцип VIII):
  // хост шлёт цены сюда же, куда их слал ручной сценарий.
  const agentIngestOk = (section === 'wb-showcase-ingest' || section === 'ozon-showcase-ingest')
    && (await import('./_lib/agentQueue')).agentKeyOk(req as any);

  // ─── Все остальные секции требуют auth ───────────────────────────────────
  if (!agentIngestOk && !requireAuth(req, res)) return;

  // ─── /api/activity/ping — «человек на месте» для листа «Активность» ───────
  // Раньше проверки разделов: пинг шлют все, включая сотрудников склада.
  if (section === 'activity' && rest[0] === 'ping' && !agentIngestOk) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
    try {
      const b = (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body ?? {}) as { section?: string; active?: boolean; view?: boolean };
      const { notePing, OWNER_UID } = await import('./_lib/activity');
      notePing(authUser(req).id ?? OWNER_UID, String(b.section ?? ''), !!b.active, !!b.view);
    } catch (e) {
      console.warn('[activity] ping:', (e as Error).message);
    }
    return res.status(204).end();
  }

  // ─── Роли: закупщику и сотруднику склада открыт только раздел «Склад» ─────
  // (цены, реклама, финансы и себестоимость им не положены). Проверка здесь,
  // одна на все секции, чтобы новая секция не открылась им случайно.
  if (!agentIngestOk) {
    const { hasFullCabinet } = await import('./_lib/sklad/users');
    if (!hasFullCabinet(authUser(req)) && section !== 'sklad') {
      return res.status(403).json({ error: 'forbidden', reason: 'Этот раздел недоступен для вашей роли' });
    }
    // Галочки разделов из «Доступов» — на сервере, а не только в меню.
    const { checkSectionAccess } = await import('./_lib/permissions');
    const denied = checkSectionAccess(authUser(req), section, rest, req.method ?? 'GET');
    if (denied) return res.status(403).json({ error: 'forbidden', reason: denied.reason });
  }

  // ─── /api/access/* — «Доступы»: учётки сотрудников (только владелец) ──────
  if (section === 'access') {
    const { handleAccess } = await import('./_lib/access');
    return handleAccess(req, res, rest, authUser(req));
  }

  // ─── /api/sklad/* — раздел «Склад»: товары, склады, пользователи ──────────
  if (section === 'sklad') {
    // Раздел в архиве (api/_lib/sklad/archive.ts) — как будто его нет.
    const { SKLAD_ARCHIVED } = await import('./_lib/sklad/archive');
    if (SKLAD_ARCHIVED) return res.status(404).json({ error: 'not_found' });
    const { handleSklad } = await import('./_lib/sklad/handler');
    return handleSklad(req, res, rest, authUser(req));
  }

  // ─── /api/agents/* — панель сети агентов (экран «В работе»). Только после
  // requireAuth: единственный пользователь кабинета = admin. ТЗ, раздел 6.2.
  if (section === 'agents') {
    const { handleAgentsPanel } = await import('./_lib/agentHandlers');
    return handleAgentsPanel(req, res, rest);
  }

  // ─── /api/deals/* — «Скидки» (17.12.2026, только владелец): категории, площадки, состояние агента, находки.
  if (section === 'deals') {
    const { handleDeals } = await import('./_lib/dealsHttp');
    return handleDeals(req, res, rest);
  }

  // ─── /api/timeslots/* — «Таймслоты» (05.12.2026): задания ловцу слотов поставки (api/_lib/timeslots.ts).
  // Доступ — галочка раздела «Таймслоты» (permissions.ts), и чтение, и запись.
  if (section === 'timeslots') {
    const { handleTimeslots } = await import('./_lib/timeslots');
    const u = authUser(req);
    return handleTimeslots(req, res, rest, u.name || u.login || 'владелец');
  }

  // ─── /api/reviews/* — раздел «Отзывы и вопросы» (агент 2, ТЗ-агент-отзывы v0.5).
  if (section === 'reviews') {
    const { handleReviews } = await import('./_lib/reviews');
    return handleReviews(req, res, rest);
  }

  // ─── /api/wb-token-check?scope=statistics ── «Проверить токен» в «Настройках».
  // Прямой /ping к WB с присланным токеном, БЕЗ кэша: прокси /wb кэширует ответы
  // без учёта токена и мог выдать «ок» неверному ключу.
  if (section === 'wb-token-check') {
    const { WB_HOSTS } = await import('./_proxy');
    const scope = String(req.query.scope ?? '');
    const base = (WB_HOSTS as Record<string, string>)[scope];
    const token = String(req.headers['x-wb-token'] ?? '').trim();
    if (!base || !token) return res.status(400).json({ error: 'bad_request' });
    try {
      const r = await fetch(`${base}/ping`, { headers: { Authorization: token }, signal: AbortSignal.timeout(15_000) });
      return res.status(200).json({ ok: r.ok, status: r.status });
    } catch (e) {
      return res.status(200).json({ ok: false, status: 0, error: String((e as Error).message).slice(0, 120) });
    }
  }

  // ─── /api/wb/<scope>/* ───────────────────────────────────────────────────
  if (section === 'wb') {
    const [scope, ...wbRest] = rest;
    if (!scope) return res.status(400).json({ error: 'missing_scope' });
    const clientToken = req.headers['x-wb-token'];
    const override = Array.isArray(clientToken) ? clientToken[0] : clientToken;
    return handleProxy(req, res, wbUpstream(scope, override), wbRest.join('/'), `wb:${scope}`);
  }

  // ─── /api/ads-advisor ── находки по рекламе и нормы ДРР ────────────────────
  // Реализует документы специалистов по рекламе: раздел показывает, что требует
  // внимания, а нормы ДРР задают люди, потому что они зависят от категории.
  if (section === 'ads-advisor') {
    const what = rest[0] ?? 'findings';
    try {
      if (what === 'norms') {
        const { getDrrNorms, saveDrrNorms } = await import('./_lib/ads/norms');
        if (req.method === 'POST') {
          const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {});
          return res.status(200).json({ ok: true, norms: await saveDrrNorms(body?.norms ?? {}) });
        }
        // Отдаём и заданные нормы, и ФАКТИЧЕСКИЙ ДРР по категориям — витрина
        // стратегий показывает их рядом, чтобы клиент сверил норму с реальностью.
        const { getCategoryDrr } = await import('./_lib/ads/categoryDrr');
        return res.status(200).json({
          ok: true,
          norms: await getDrrNorms(),
          actual: await getCategoryDrr().catch(() => []),
        });
      }
      if (what === 'by-sku') {
        // Реклама в разрезе артикулов — таблица раздела «Реклама».
        const { collectAdsBySku } = await import('./_lib/agents/adsAdvisor');
        const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 60);
        return res.status(200).json({ ok: true, ...(await collectAdsBySku(days)) });
      }
      const { collectAdsFindings } = await import('./_lib/agents/adsAdvisor');
      return res.status(200).json({ ok: true, ...(await collectAdsFindings()) });
    } catch (e) {
      return res.status(502).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/ads2/* ── «Реклама 2.0», этап 0 (13.10.2026): хранилище кампаний,
  // ставок и статистики, журнал изменений, отметка «Не рекламировать».
  //   GET  state | campaigns?mp= | log?limit= | flags
  //   POST sync                     — собрать сейчас (обычно идёт в цепочке крона)
  //   POST flags {mp, sku, noAds, reason, note}
  if (section === 'ads2') {
    const what = rest[0] ?? 'state';
    try {
      const store = await import('./_lib/ads/store');
      if (what === 'sync' && req.method === 'POST') {
        const { syncAds } = await import('./_lib/ads/sync');
        return res.status(200).json({ ok: true, result: await syncAds() });
      }
      // Этап 1 (14.10.2026): экран раздела и ручные команды площадкам.
      if (what === 'overview') {
        const mp = req.query.mp === 'ozon' ? 'ozon' : 'wb';
        const { getAdsOverview } = await import('./_lib/ads/overview');
        const q = (k: string) => (typeof req.query[k] === 'string' ? req.query[k] as string : undefined);
        return res.status(200).json(await getAdsOverview(mp, Number(req.query.days) || 14, { from: q('from'), to: q('to') }));
      }
      if (what === 'action' && req.method === 'POST') {
        const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {});
        const { applyAdAction } = await import('./_lib/ads/actions');
        const r = await applyAdAction({
          mp: b.mp, campaignId: String(b.campaignId ?? ''), kind: b.kind,
          sku: b.sku == null ? undefined : String(b.sku),
          placement: b.placement, valueRub: b.valueRub == null ? undefined : Number(b.valueRub),
          enabled: b.enabled, confirmBig: !!b.confirmBig, reason: b.reason ? String(b.reason).slice(0, 300) : null,
        }, 'manager');
        return res.status(200).json(r);
      }
      // Этап 2 (14.10.2026): автопилот-советник.
      //   GET  autopilot?mp=&history=1   — состояние и предложения (или решённые с замером)
      //   POST autopilot {run: true} | {mode} | {id, decision: apply|reject, note?, confirmBig?}
      if (what === 'autopilot') {
        const ap = await import('./_lib/ads/autopilot');
        const mp = req.query.mp === 'wb' || req.query.mp === 'ozon' ? req.query.mp : null;
        if (req.method === 'POST') {
          const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {});
          if (b.mode) ap.setAutopilotMode(b.mode);
          else if (b.run) await ap.runAutopilot();
          else if (b.id != null) {
            if (b.decision !== 'apply' && b.decision !== 'reject') return res.status(400).json({ ok: false, error: 'decision: apply или reject' });
            return res.status(200).json(await ap.decideProposal(Number(b.id), b.decision, 'менеджер',
              b.note ? String(b.note).slice(0, 300) : null, !!b.confirmBig));
          }
        }
        return res.status(200).json({
          ok: true, state: await ap.autopilotState(),
          proposals: await ap.listProposals(mp as any, req.query.history === '1'),
        });
      }
      // Конкуренты и позиции из аналитики кабинетов (Агент 3 на ПК, 14.10.2026).
      //   POST competitors {mp, sku, action: add|remove|archive|unarchive, link?, id?} — правка привязок менеджером и архив карточек (07.11.2026)
      // Советник по продажам дня (15.10.2026): GET advisor?mp=wb|ozon&date=YYYY-MM-DD (по умолчанию вчера).
      if (what === 'advisor') {
        const { getAdvisor } = await import('./_lib/ads/advisor');
        return res.status(200).json(await getAdvisor(req.query.mp === 'ozon' ? 'ozon' : 'wb', typeof req.query.date === 'string' ? req.query.date : undefined));
      }
      // Сигналы и выпуски советника (этап А, 15.10.2026): лист «Советник» в РНП.
      //   GET  signals?mp=&date=&id=          — выпуски дня, выбранный (или последний) выпуск, сигналы со статусами
      //   POST signals {mp, run: true}        — собрать выпуск сейчас
      //   POST signals {id, action: done|snooze|reopen, note?}
      if (what === 'signals') {
        const sg = await import('./_lib/ads/signals');
        const mp = req.query.mp === 'ozon' ? 'ozon' : 'wb';
        if (req.method === 'POST') {
          const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {});
          if (b.run) {
            const issue = await sg.buildIssue(b.mp === 'ozon' ? 'ozon' : 'wb', 'manual', { collect: true });
            return res.status(200).json(sg.getSignals(issue.mp, issue.date, issue.id));
          }
          if (b.id != null) {
            if (!['done', 'snooze', 'reopen'].includes(b.action)) return res.status(400).json({ ok: false, error: 'action: done, snooze или reopen' });
            const r = sg.decideSignal(Number(b.id), b.action, 'менеджер', b.note ? String(b.note).slice(0, 300) : null);
            return res.status(r.ok ? 200 : 404).json(r);
          }
          return res.status(400).json({ ok: false, error: 'нужен run или id' });
        }
        return res.status(200).json(sg.getSignals(mp, typeof req.query.date === 'string' ? req.query.date : undefined, req.query.id ? Number(req.query.id) : undefined));
      }
      if (what === 'competitors') {
        const { getCompetitors, editWatch } = await import('./_lib/ads/cabinet');
        if (req.method === 'POST') {
          const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {});
          // «Обновить сейчас»: быстрый проход агента по витрине (цены, рейтинг, отзывы, остаток).
          if (b.action === 'refresh') {
            const { requestRefresh } = await import('./_lib/ads/cabinet');
            const r = requestRefresh(b.mp === 'ozon' ? 'ozon' : 'wb', 'panel');
            if (!r.ok) return res.status(503).json(r);
            return res.status(200).json({ ...getCompetitors(b.mp === 'ozon' ? 'ozon' : 'wb'), queued: r });
          }
          // Недельные сравнения WB: менеджер выбрал товары (наш + до 4 конкурентов) — агент создаст наборы в кабинете.
          if (b.action === 'compare') {
            const { requestCompare } = await import('./_lib/ads/wbCompare');
            const r = requestCompare(b.items, 'panel', b.when === 'friday' ? 'friday' : 'now');
            if (!r.ok) return res.status(400).json(r);
            return res.status(200).json({ ...getCompetitors('wb'), compareQueued: r });
          }
          if (b.action === 'compare_cancel') {
            const { cancelPlanned } = await import('./_lib/ads/wbCompare');
            const r = cancelPlanned();
            if (!r.ok) return res.status(400).json(r);
            return res.status(200).json(getCompetitors('wb'));
          }
          // Отметки «В сравнение» — на сервере, общие для всех менеджеров.
          if (b.action === 'compare_pick') {
            const { setPick, clearPicks } = await import('./_lib/ads/wbCompare');
            if (b.clear) clearPicks(); else setPick(b.key, b.on !== false, 'panel');
            return res.status(200).json(getCompetitors('wb'));
          }
          const r = editWatch(b);
          if (!r.ok) return res.status(400).json(r);
          return res.status(200).json(getCompetitors(b.mp === 'ozon' ? 'ozon' : 'wb'));
        }
        return res.status(200).json(getCompetitors(req.query.mp === 'ozon' ? 'ozon' : 'wb'));
      }
      if (what === 'campaigns') {
        const mp = req.query.mp === 'wb' || req.query.mp === 'ozon' ? req.query.mp : undefined;
        return res.status(200).json({ ok: true, campaigns: store.listCampaigns(mp as any) });
      }
      if (what === 'log') {
        const logMp = req.query.mp === 'wb' || req.query.mp === 'ozon' ? req.query.mp : undefined;
        // 21.11.2026: ответ площадки — простыми словами (как в «Автопилоте»), а не сырым JSON WB.
        const { humanWbError } = await import('./_lib/ads/wbMinBids');
        const items = store.listChanges(Number(req.query.limit) || 100, logMp).map((i: any) =>
          i.result && typeof i.result === 'object'
            ? { ...i, result: { ...i.result, ...(typeof i.result.message === 'string' ? { message: humanWbError(i.result.message) } : {}), ...(typeof i.result.error === 'string' ? { error: humanWbError(i.result.error) } : {}) } }
            : i);
        return res.status(200).json({ ok: true, items });
      }
      if (what === 'flags') {
        if (req.method === 'POST') {
          const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {});
          if (b.mp !== 'wb' && b.mp !== 'ozon') return res.status(400).json({ ok: false, error: 'mp: wb или ozon' });
          // архив: {mp, skus:[…], archive: true|false, reason} — пачкой, для карточек под самовыкуп
          if (typeof b.archive === 'boolean') {
            const skus: string[] = Array.isArray(b.skus) ? b.skus.map(String) : b.sku ? [String(b.sku)] : [];
            if (!skus.length) return res.status(400).json({ ok: false, error: 'нужен skus' });
            const n = store.setArchived(b.mp, skus, b.archive, b.reason ?? null, 'manager');
            store.logChange({ mp: b.mp, sku: skus.slice(0, 20).join(', ') + (skus.length > 20 ? ` … ещё ${skus.length - 20}` : ''), actor: 'manager',
              action: b.archive ? 'archive_on' : 'archive_off', after: { count: n, reason: b.archive ? b.reason : null }, status: 'applied' });
            return res.status(200).json({ ok: true, count: n });
          }
          if (!b.sku) return res.status(400).json({ ok: false, error: 'нужен sku' });
          const flag = store.setFlag(b.mp, String(b.sku), !!b.noAds, b.reason ?? null, b.note ? String(b.note).slice(0, 300) : null, 'manager');
          store.logChange({ mp: b.mp, sku: String(b.sku), actor: 'manager', action: flag.no_ads ? 'no_ads_on' : 'no_ads_off',
            after: { reason: flag.reason, note: flag.note }, status: 'applied' });
          return res.status(200).json({ ok: true, flag });
        }
        return res.status(200).json({ ok: true, flags: store.listFlags() });
      }
      // state — сводка для проверки и для экрана настроек
      const { lastAdsSync } = await import('./_lib/ads/sync');
      const { gatewayStatus } = await import('./_lib/gateway');
      const campaigns = store.listCampaigns();
      const byStatus: Record<string, number> = {};
      for (const c of campaigns) byStatus[`${c.mp}:${c.status}`] = (byStatus[`${c.mp}:${c.status}`] ?? 0) + 1;
      return res.status(200).json({
        ok: true, storage: !!store.adsDb(), lastSync: lastAdsSync(), campaigns: byStatus,
        stats: store.statSummary(), flags: store.listFlags().length, gateway: gatewayStatus(),
      });
    } catch (e) {
      return res.status(502).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/costs ── справочник себестоимости (свой, вместо листа «Склад») ───
  // GET  → { items, updatedAt }
  // POST { items: {SKU: цена}, source? }  → сохранить пачкой (0/пусто = удалить)
  // POST { csv: "SKU;цена;пометка" }      → импорт файлом
  if (section === 'costs') {
    try {
      const { getCosts, setCosts, parseCostsCsv, syncFromSklad } = await import('./_lib/costs');
      if (req.method === 'POST') {
        const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {});
        // Подтянуть из основной таблицы клиента (лист «Склад», колонка I).
        if (body?.sync === 'sklad') {
          const r = await syncFromSklad();
          return res.status(200).json({ ok: !r.error, ...r });
        }
        if (typeof body?.csv === 'string') {
          const { items, notes, skipped } = parseCostsCsv(body.csv);
          const r = setCosts(items, 'import', notes);
          return res.status(200).json({ ok: true, ...r, skipped });
        }
        const r = setCosts(body?.items ?? {}, 'manual');
        return res.status(200).json({ ok: true, ...r });
      }
      return res.status(200).json({ ok: true, ...getCosts() });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/rnp — «Рука на пульсе»: метрики по дням и товарам (api/_lib/rnp.ts).
  //   GET  /api/rnp?mp=wb|ozon&from=YYYY-MM-DD&to=YYYY-MM-DD
  //   POST /api/rnp/collect?mp=wb|ozon — внеочередной сбор (фоном)
  //   GET  /api/rnp/summary?mp=wb|ozon&from=YYYY-MM-DD&to=YYYY-MM-DD — выжимка для главной
  //   POST /api/rnp/refresh — кнопка «Обновить» на главной (обе площадки, не чаще раза в 10 мин)
  //   GET  /api/rnp/status — идёт ли сбор и когда был последний
  if (section === 'rnp') {
    try {
      const rnp = await import('./_lib/rnp');
      if (parts[1] === 'refresh' && req.method === 'POST') return res.status(200).json(rnp.requestManualCollect());
      if (parts[1] === 'status') return res.status(200).json({ ok: true, collecting: rnp.rnpCollecting(), collectedAt: rnp.rnpLastCollectedAt() });
      const mp = String(req.query.mp ?? 'wb') === 'ozon' ? 'ozon' : 'wb';
      if (parts[1] === 'summary') return res.status(200).json(rnp.getRnpSummary(mp, String(req.query.from ?? ''), String(req.query.to ?? '')));
      if (parts[1] === 'collect') {
        const already = rnp.rnpCollecting();
        void rnp.collectRnp(mp).catch(() => {});
        return res.status(200).json({ ok: true, started: !already });
      }
      return res.status(200).json({ ...(await rnp.getRnp(mp, String(req.query.from ?? ''), String(req.query.to ?? ''))), collecting: rnp.rnpCollecting() });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/finance — «Финансы»: платёжный календарь, инвесторы, кредиты. Только владелец (permissions.ts).
  if (section === 'finance') {
    const { handleFinance } = await import('./_lib/finance');
    const u = authUser(req);
    const r = await handleFinance(parts, req.method ?? 'GET', req.query, req.body, u.name || u.login || 'владелец');
    return res.status(r.status).json(r.json);
  }

  // ─── /api/purchase — «Закупки» (19.11.2026): что, сколько и когда заказать в Китае. Только владелец (permissions.ts).
  if (section === 'purchase') {
    const { handlePurchase } = await import('./_lib/purchase');
    const u = authUser(req);
    const r = await handlePurchase(parts, req.method ?? 'GET', req.query, req.body, u.name || u.login || 'владелец');
    return res.status(r.status).json(r.json);
  }

  // ─── /api/cards — «Ведение карточек», только владелец (permissions.ts)
  //   GET  /api/cards              → закреплённые карточки с цифрами из РНП
  //   GET  /api/cards/catalog?mp=  → товары, которые можно закрепить
  //   POST /api/cards/pin          → закрепить или изменить рамки
  //   POST /api/cards/unpin        → открепить
  if (section === 'cards') {
    try {
      const cards = await import('./_lib/cards');
      if (req.method === 'GET' && parts[1] === 'advice') {
        const { allAdvice } = await import('./_lib/cardAdvice');
        return res.status(200).json({ ok: true, cards: await allAdvice(req.query?.fresh === '1') });
      }
      if (req.method === 'GET' && parts[1] === 'catalog') return res.status(200).json({ ok: true, items: cards.catalog(req.query?.mp) });
      if (req.method === 'POST' && parts[1] === 'pin') { cards.savePin(req.body); return res.status(200).json({ ok: true }); }
      if (req.method === 'POST' && parts[1] === 'unpin') { cards.removePin(req.body); return res.status(200).json({ ok: true }); }
      if (parts[1] === 'seo') {
        const seo = await import('./_lib/cardSeo');
        if (req.method === 'GET') return res.status(200).json({ ok: true, ...(await seo.seoOverview(req.query?.mp, req.query?.sku)) });
        if (req.method === 'POST' && parts[2] === 'draft') return res.status(200).json({ ok: true, draft: await seo.seoMakeDraft(req.body) });
        if (req.method === 'POST' && parts[2] === 'mark') { seo.seoMark(req.body); return res.status(200).json({ ok: true }); }
        if (req.method === 'POST' && parts[2] === 'decide') { seo.seoDecide(req.body); return res.status(200).json({ ok: true }); }
      }
      if (req.method === 'GET' && parts[1] === 'visibility') {
        const { cardVisibility } = await import('./_lib/cardVisibility');
        return res.status(200).json({ ok: true, rows: cardVisibility(req.query?.sku) });
      }
      if (req.method === 'GET' && parts[1] === 'details') return res.status(200).json({ ok: true, ...cards.cardDetails(req.query?.mp, req.query?.sku) });
      if (req.method === 'POST' && parts[1] === 'refresh') { void cards.collectCardQueries(true).catch(() => {}); return res.status(200).json({ ok: true }); }
      if (req.method === 'GET' && !parts[1]) return res.status(200).json({ ok: true, pins: await cards.listPins() });
      return res.status(404).json({ ok: false, error: 'not_found' });
    } catch (e) {
      return res.status(400).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/plan — план заказов по артикулам и месяцам (api/_lib/plan.ts).
  if (section === 'plan') {
    const { handlePlan } = await import('./_lib/plan');
    return handlePlan(req, res, String(parts[1] ?? ''), authUser(req));
  }

  // ─── /api/payroll — «Зарплата»: расчёт и согласование (api/_lib/payroll.ts). Доступ проверяет сам модуль.
  if (section === 'payroll') {
    const { handlePayroll } = await import('./_lib/payroll');
    return handlePayroll(req, res, String(parts[1] ?? ''), authUser(req));
  }

  // ─── /api/discounts — «Цены» → «Заявки на скидку» Ozon (api/_lib/discounts.ts).
  if (section === 'discounts') {
    const { handleDiscounts } = await import('./_lib/discounts');
    return handleDiscounts(req, res, String(parts[1] ?? ''), authUser(req));
  }

  // ─── /api/rnp-actions — «РНП действия»: календарь изменений по карточкам (api/_lib/rnpActions.ts).
  //   GET    /api/rnp-actions?mp=wb|ozon&from&to
  //   POST   /api/rnp-actions/check          — сверить карточки сейчас (фоном)
  //   POST   /api/rnp-actions/note           — { mp, sku, date, text } заметка к дню
  //   POST   /api/rnp-actions/note/delete    — { id } убрать заметку
  //   GET    /api/rnp-actions/photo/<sha1>   — сохранённая копия фото WB
  if (section === 'rnp-actions') {
    try {
      const act = await import('./_lib/rnpActions');
      if (parts[1] === 'photo') {
        const buf = act.readPhoto(String(parts[2] ?? ''));
        if (!buf) return res.status(404).end();
        res.setHeader('Content-Type', 'image/webp');
        res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
        return res.status(200).send(buf);
      }
      if (parts[1] === 'check' && req.method === 'POST') {
        const already = act.actionsCollecting();
        void act.collectActions(true).then(s => console.warn('[actions] ручная сверка:', s)).catch(() => {});
        return res.status(200).json({ ok: true, started: !already });
      }
      if (parts[1] === 'note') {
        if (req.method === 'POST' && parts[2] === 'delete') return res.status(200).json({ ok: act.deleteNote(Number(((req.body ?? {}) as Record<string, unknown>).id)) });
        if (req.method === 'POST') {
          const b = (req.body ?? {}) as Record<string, unknown>;
          const r = act.addNote(b.mp === 'ozon' ? 'ozon' : 'wb', String(b.sku ?? ''), String(b.date ?? ''), String(b.text ?? ''), authUser(req).name);
          return 'error' in r ? res.status(400).json({ ok: false, error: r.error }) : res.status(200).json({ ok: true, note: r });
        }
        return res.status(405).json({ ok: false, error: 'method' });
      }
      const mp = req.query.mp === 'ozon' ? 'ozon' : 'wb';
      return res.status(200).json({ ...act.getActions(mp, String(req.query.from ?? ''), String(req.query.to ?? '')), collecting: act.actionsCollecting() });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/fbo — «Остатки FBO»: склады площадок по кластерам, поставки, спрос (api/_lib/fboStocks.ts).
  //   GET  /api/fbo          → последний снимок (старше 3 ч — фоном собирается новый)
  //   POST /api/fbo/refresh  → собрать заново (фоном)
  if (section === 'fbo' && parts[1] === 'dist') {
    // «Распределение и поставки» (13.12.2026): расчёт, ИИ, заявки на поставки (api/_lib/distribution.ts).
    const { handleDistribution } = await import('./_lib/distribution');
    const u = authUser(req);
    return handleDistribution(req, res, parts.slice(2), u.name || u.login || 'владелец');
  }
  if (section === 'fbo') {
    try {
      const fbo = await import('./_lib/fboStocks');
      if (req.method === 'POST' && parts[1] === 'refresh') {
        const already = fbo.fboCollecting();
        void fbo.collectFbo().catch(() => {});
        return res.status(200).json({ ok: true, started: !already });
      }
      return res.status(200).json({ ok: true, ...(await fbo.getFbo()) });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/product-econ ── экономика товара по артикулу ─────────────────────
  // Одна точка сборки входных данных для расчёта прибыли: себестоимость, ДРР,
  // комиссия и логистика по выбранной схеме работы. Каждое поле несёт признак
  // происхождения, а неизвестное значение приходит как null, а не как дефолт.
  // Подробнее, зачем это отдельным модулем, — в шапке _lib/productEcon.ts.
  if (section === 'product-econ') {
    try {
      const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90);
      const { buildProductEcon } = await import('./_lib/productEcon');
      // Кнопка «Обновить» (x-av-no-cache) — сперва сверяемся с таблицей «Склад»,
      // чтобы новая себестоимость была видна сразу, а не через фоновые 5 минут.
      if (req.headers['x-av-no-cache'] === '1') {
        const { syncFromSkladThrottled } = await import('./_lib/costs');
        await syncFromSkladThrottled(60_000);
      }
      return res.status(200).json({ ok: true, ...(await buildProductEcon(days)) });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/promos ── акции WB и Ozon для «Цен» (15.12.2026) ─────────────────
  // GET — последний проход сборщика (раз в 3 ч, api/_lib/promoCatalog.ts).
  // POST /api/promos/refresh — внеплановый сбор, не чаще раза в 10 минут.
  if (section === 'promos') {
    try {
      const pc = await import('./_lib/promoCatalog');
      if (req.method === 'POST' && rest[0] === 'refresh') return res.status(200).json({ ok: true, ...pc.requestPromosRefresh() });
      // POST /api/promos/act — добавить в акцию / сменить цену / убрать (по кнопке человека после «Точно?»).
      if (req.method === 'POST' && rest[0] === 'act') {
        const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {});
        const mp = b.mp === 'wb' ? 'wb' : b.mp === 'ozon' ? 'ozon' : null;
        const action = ['add', 'price', 'remove'].includes(b.action) ? b.action : null;
        if (!mp || !action || !/^\d+$/.test(String(b.id ?? ''))) return res.status(400).json({ ok: false, text: 'неполный запрос' });
        const pa = await import('./_lib/promoActions');
        const u = authUser(req);
        const r = await pa.promoAct({ mp, action, id: String(b.id), promoId: b.promoId ? String(b.promoId) : undefined, price: Number(b.price) || undefined },
          u.name || u.login || 'владелец', b.article ? String(b.article).slice(0, 80) : undefined);
        return res.status(200).json(r);
      }
      if (rest[0] === 'log') return res.status(200).json({ ok: true, items: await (await import('./_lib/promoActions')).promoActLog() });
      return res.status(200).json({ ok: true, ...(await pc.getPromoCatalog()) });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/settings ── правила расчёта (схема работы FBO/FBS) ───────────────
  if (section === 'settings') {
    try {
      const st = await import('./_lib/settings');
      if (req.method === 'POST') {
        const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {});
        return res.status(200).json({ ok: true, settings: st.setSettings(body?.settings ?? {}) });
      }
      return res.status(200).json({ ok: true, settings: st.getSettings() });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/repricer ── пороги и предложения по цене (этап 2) ────────────────
  // GET                    → настройки + предложения по всем товарам
  // POST { settings: {…} } → сохранить пороги
  //
  // Цены отсюда НИКОГДА не уходят в WB: модуль только считает и объясняет.
  // Автопростановка появится не раньше, чем клиент согласует пороги и отдельно
  // скажет, что готов доверить цены агенту (см. комментарий в _lib/repricer.ts).
  if (section === 'repricer') {
    try {
      const r = await import('./_lib/repricer');
      if (req.method === 'POST') {
        const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {});
        return res.status(200).json({ ok: true, settings: r.setSettings(body?.settings ?? {}) });
      }
      return res.status(200).json({ ok: true, ...(await r.buildSuggestions()) });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/fin-history ── расходы по площадкам за любой период (21.10.2026) ──
  //   GET /api/fin-history?from=YYYY-MM-DD&to=YYYY-MM-DD — из накопленной истории (_lib/finHistory)
  if (section === 'fin-history') {
    const re = /^\d{4}-\d{2}-\d{2}$/;
    const from = String(req.query.from ?? '');
    const to = String(req.query.to ?? '');
    if (!re.test(from) || !re.test(to) || from > to) return res.status(400).json({ ok: false, error: 'bad_dates' });
    try {
      const { getFinRange } = await import('./_lib/finHistory');
      return res.status(200).json({ ok: true, from, to, wb: getFinRange('wb', from, to), ozon: getFinRange('ozon', from, to) });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/ozon-finance ── финансы Ozon за период (18.10.2026) ─────────────
  // Замена отключённых v3/finance/transaction/totals и /list: начисления
  // v1/finance/accrual/by-day по дням, отданные в старом формате (totals + operations),
  // чтобы раздел «Финансы» и сводка считали как раньше. from/to — МСК-даты YYYY-MM-DD.
  if (section === 'ozon-finance') {
    const re = /^\d{4}-\d{2}-\d{2}$/;
    const from = String(req.query.from ?? '');
    const to = String(req.query.to ?? '');
    if (!re.test(from) || !re.test(to) || from > to) return res.status(400).json({ ok: false, error: 'bad_dates' });
    if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 186) return res.status(400).json({ ok: false, error: 'too_long_period' });
    try {
      const { getLegacyOps, legacyTotals } = await import('./_lib/ozonAccruals');
      const { ops, days, failedDays } = await getLegacyOps(from, to);
      const operations = ops.map(({ group: _g, ...o }) => o);
      res.setHeader('cache-control', 'no-store');
      return res.status(200).json({
        ok: true, from, to, days, failedDays,
        totals: { result: legacyTotals(ops) },
        list: { result: { operations, page_count: 1, row_count: operations.length } },
      });
    } catch (e) {
      return res.status(502).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/ozon-sku-ads ── расход рекламы Ozon по каждому SKU (для ДРР) ──────
  if (section === 'ozon-sku-ads') {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 90);
    const noCache = req.query.force === '1';
    try {
      const { getOzonSkuAds } = await import('./_lib/ozonSkuAds');
      return res.status(200).json({ ok: true, ...(await getOzonSkuAds(days, noCache)) });
    } catch (e) {
      return res.status(502).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/wb-answer ── публикация ответа покупателю в WB ───────────────────
  // POST { id, text, kind?: 'question' | 'feedback' }.
  //   вопрос — PATCH /api/v1/questions { id, answer:{text}, state:'wbRu' }
  //   отзыв  — POST  /api/v1/feedbacks/answer { id, text }
  // Отзывы добавлены 09.09: у них не было кнопки отправки вообще — только
  // сгенерировать и скопировать руками (замечание клиента 06.09).
  if (section === 'wb-answer') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
    const body = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body); } catch { return {}; } })() : (req.body || {});
    const id = String(body.id || '').trim();
    const text = String(body.text || '').trim();
    const kind = body.kind === 'feedback' ? 'feedback' : 'question';
    if (!id || !text) return res.status(400).json({ ok: false, error: 'id_and_text_required' });
    try {
      const up = wbUpstream('feedbacks');
      const r = kind === 'feedback'
        ? await fetchWithRetry(`${up.base}/api/v1/feedbacks/answer`, {
            method: 'POST',
            headers: { ...up.headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, text }),
          }, { maxRetries: 1, timeoutMs: 20_000 })
        : await fetchWithRetry(`${up.base}/api/v1/questions`, {
            method: 'PATCH',
            headers: { ...up.headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, answer: { text }, state: 'wbRu' }),
          }, { maxRetries: 1, timeoutMs: 20_000 });
      const t = await r.text().catch(() => '');
      if (!r.ok) return res.status(r.status).json({ ok: false, error: t.slice(0, 300) || `WB ${r.status}` });
      return res.status(200).json({ ok: true });
    } catch (e) {
      return res.status(502).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/ozon/* ─────────────────────────────────────────────────────────
  if (section === 'ozon') {
    return handleProxy(req, res, ozonUpstream(), rest.join('/'), 'ozon-seller');
  }

  // ─── /api/ozon-perf/* ────────────────────────────────────────────────────
  if (section === 'ozon-perf') {
    return handleOzonPerf(req, res, rest.join('/'));
  }

  // ─── /api/ozon-buyer-prices — цена покупателя Ozon с СПП (из акций) ────────
  // Ozon убрал marketing_price из API; берём action_price из /v1/actions/products
  // (цена со скидкой площадки/соинвеста). Фронт использует вместо таблицы.
  if (section === 'ozon-buyer-prices') {
    try {
      const noCache = req.headers['x-av-no-cache'] === '1';
      const data = await getOzonBuyerPrices(noCache);
      res.setHeader('x-av-cache-age', String(Math.round((Date.now() - data.fetchedAt) / 1000)));
      return res.status(200).json(data);
    } catch (e: any) {
      return res.status(502).json({ error: 'ozon_buyer_prices_failed', detail: String(e?.message ?? e) });
    }
  }

  // ─── /api/ozon-prices — цены и комиссии Ozon, склеенные сборщиком ──────────
  // Браузер раньше листал v5/product/info/prices сам, и страницы у Ozon плывут:
  // товар попадал в выдачу по 9 раз (жалоба клиента 07.09), а часть пропадала.
  // Единый источник — склейка сборщика под каноническим ключом, без дублей.
  if (section === 'ozon-prices') {
    const key = makeUpstreamCacheKey('ozon-seller', 'POST', 'v5/product/info/prices', '',
      JSON.stringify({ filter: { visibility: 'ALL' }, limit: 100 }));
    const c = await cacheGet<{ text: string; status: number }>(key);
    if (!c?.data?.text) return res.status(503).json({ ok: false, error: 'цены Ozon ещё не прогреты' });
    res.setHeader('x-av-cache-age', String(Math.round((Date.now() - c.fetchedAt) / 1000)));
    res.setHeader('content-type', 'application/json');
    return res.status(200).send(c.data.text);
  }

  // ─── /api/wb-showcase — живая витринная цена WB по своим nmId ─────────────
  // Снимается с публичной карточки card.wb.ru (там СПП есть, в Seller API — нет).
  // Первая ступень «цены покупателя» на экране цен; см. _lib/wbShowcase.ts.
  if (section === 'wb-showcase') {
    try {
      const { getWbShowcase, collectWbShowcase } = await import('./_lib/wbShowcase');
      const force = req.headers['x-av-no-cache'] === '1';
      const data = force ? await collectWbShowcase() : (await getWbShowcase());
      if (!data) return res.status(200).json({ ok: true, items: {}, count: 0, requested: 0, fetchedAt: null, error: 'витрина ещё не снята — ждём прогрев' });
      res.setHeader('x-av-cache-age', String(Math.round((Date.now() - data.fetchedAt) / 1000)));
      return res.status(200).json({ ok: true, ...data });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ---- /api/wb-showcase-ingest — принять цены с витрины WB, собранные вручную браузером ————
  // ---- /api/ozon-showcase — витрина Ozon (см. wb-showcase — тот же принцип) ----
  if (section === 'ozon-showcase') {
    try {
      const { getOzonShowcase } = await import('./_lib/ozonShowcase');
      const data = await getOzonShowcase();
      if (!data) return res.status(200).json({ ok: true, items: {}, count: 0, requested: 0, fetchedAt: null, error: 'витрина Ozon ещё не снята' });
      res.setHeader('x-av-cache-age', String(Math.round((Date.now() - data.fetchedAt) / 1000)));
      return res.status(200).json({ ok: true, ...data });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ---- /api/ozon-showcase-ingest — принять цены с витрины Ozon, собранные вручную браузером ----
  if (section === 'ozon-showcase-ingest') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
    try {
      const { ingestOzonShowcase } = await import('./_lib/ozonShowcase');
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {});
      const items = (body?.items ?? {}) as Record<string, { price: number; oldPrice?: number }>;
      const data = await ingestOzonShowcase(items);
      return res.status(200).json({ ok: true, received: Object.keys(items).length, ...data });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  if (section === 'wb-showcase-ingest') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
    try {
      const { ingestWbShowcase } = await import('./_lib/wbShowcase');
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {});
      const items = (body?.items ?? {}) as Record<string, { price: number; oldPrice?: number }>;
      const data = await ingestWbShowcase(items);
      return res.status(200).json({ ok: true, received: Object.keys(items).length, ...data });
    } catch (e) {
      return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/wb-buyer-prices — цена покупателя с СПП по nmId (из продаж) ──────
  // Считается из прогретого кэша продаж (finishedPrice), в WB не ходит. Фронт
  // берёт отсюда «цену покупателя с СПП» вместо отстающей таблицы.
  if (section === 'wb-buyer-prices') {
    try {
      const noCache = req.headers['x-av-no-cache'] === '1';
      const data = await getWbBuyerPrices(noCache);
      res.setHeader('x-av-cache-age', String(Math.round((Date.now() - data.fetchedAt) / 1000)));
      return res.status(200).json(data);
    } catch (e: any) {
      return res.status(502).json({ error: 'wb_buyer_prices_failed', detail: String(e?.message ?? e) });
    }
  }

  // ─── /api/wb-card-econ — комиссия + объём по nmId (полный обход карточек) ───
  if (section === 'wb-card-econ') {
    try {
      const noCache = req.headers['x-av-no-cache'] === '1';
      const data = await getWbCardEcon(noCache);
      res.setHeader('x-av-cache-age', String(Math.round((Date.now() - data.fetchedAt) / 1000)));
      return res.status(200).json(data);
    } catch (e: any) {
      return res.status(502).json({ error: 'wb_card_econ_failed', detail: String(e?.message ?? e) });
    }
  }

  // /api/wb-global и /api/wb-global-showcase-ingest убраны 05.12.2026 вместе с листом «WB Global».

  // ─── /api/wb-box-tariffs — тарифы логистики/хранения WB (tariffs/box) ──────
  if (section === 'wb-box-tariffs') {
    try {
      const noCache = req.headers['x-av-no-cache'] === '1';
      const data = await getWbBoxTariffs(noCache);
      res.setHeader('x-av-cache-age', String(Math.round((Date.now() - data.fetchedAt) / 1000)));
      return res.status(200).json(data);
    } catch (e: any) {
      return res.status(502).json({ error: 'wb_box_tariffs_failed', detail: String(e?.message ?? e) });
    }
  }

  // ─── /api/ui-state — общая память интерфейса для всех пользователей (архив, глобальные параметры, сценарии) ───
  if (section === 'ui-state') {
    try {
      const ui = await import('./_lib/uiState');
      if (req.method === 'POST') {
        const body = (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {})) as { key?: unknown; value?: unknown };
        if (!ui.validUiKey(body.key) || !ui.validUiValue(body.value)) return res.status(400).json({ ok: false, error: 'bad_key_or_value' });
        const st = ui.setUiState(body.key, body.value);
        return res.status(200).json({ ok: true, rev: st.rev, state: st.state });
      }
      const st = ui.getUiState();
      res.setHeader('cache-control', 'no-store');
      return res.status(200).json({ ok: true, rev: st.rev, state: st.state });
    } catch (e: any) {
      return res.status(500).json({ ok: false, error: 'ui_state_failed', detail: String(e?.message ?? e).slice(0, 200) });
    }
  }

  // ─── /api/ozon-stock — живые остатки Ozon FBO/FBS по offer_id (01.10.2026) ───
  if (section === 'ozon-stock') {
    try {
      const noCache = req.headers['x-av-no-cache'] === '1';
      const { getOzonStock } = await import('./_lib/ozonStock');
      const data = await getOzonStock(noCache);
      res.setHeader('x-av-cache-age', String(Math.round((Date.now() - data.fetchedAt) / 1000)));
      return res.status(200).json(data);
    } catch (e: any) {
      return res.status(502).json({ error: 'ozon_stock_failed', detail: String(e?.message ?? e) });
    }
  }

  // ─── /api/wb-stock — фактические остатки WB по складам (statistics-api) ───
if (section === 'wb-stock') {
  try {
    const noCache = req.headers['x-av-no-cache'] === '1';
    const data = await getWbStock(noCache);
    res.setHeader('x-av-cache-age', String(Math.round((Date.now() - data.fetchedAt) / 1000)));
    return res.status(200).json(data);
  } catch (e: any) {
    return res.status(502).json({ error: 'wb_stock_failed', detail: String(e?.message ?? e) });
  }
}

  // ─── /api/ai/* ───────────────────────────────────────────────────────────
  if (section === 'ai') {
    // /api/ai/health — статус ключа Anthropic.
    // Раньше отвечал по наличию переменной окружения, то есть «ключ прописан».
    // Клиенту это ничего не говорило: когда кончились кредиты, health показывал
    // «всё хорошо», а каждый ИИ-блок отдавал 400. Теперь делаем дешёвый живой
    // запрос (ответ на один токен) и кэшируем результат на 10 минут.
    if (rest[0] === 'health') {
      const st = await pingAi(req.query.force === '1');
      return res.status(200).json({
        ok: st.state === 'ok',
        configured: st.state !== 'not_configured',
        state: st.state,
        detail: st.detail,
        model: st.model,
        checkedAt: st.checkedAt,
        // Ссылка на консоль — единственное место, где виден остаток кредитов:
        // по API Anthropic его не отдаёт (см. комментарий в _lib/anthropic.ts).
        consoleUrl: st.provider === 'gpt' ? 'https://platform.openai.com/settings/organization/billing/overview' : 'https://console.anthropic.com/settings/billing',
        provider: st.provider,
      });
    }
    // /api/ai/usage — статистика реальных трат.
    if (rest[0] === 'usage') {
      const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90);
      const recent = await readRecentAgg(days);
      const today = recent[recent.length - 1] || null;
      const limitRub = getDailyLimitRub();
      const fx = getUsdRate();
      return res.status(200).json({
        ok: true,
        limitRub,
        today,
        days: recent,
        totalRub: recent.reduce((s, d) => s + d.totalCostRub, 0),
        // Счёт Anthropic выставляется в долларах: эта цифра не зависит от курса
        // и не меняется задним числом, поэтому показываем обе.
        totalUsd: recent.reduce((s, d) => s + (d.totalCostUsd ?? 0), 0),
        totalRequests: recent.reduce((s, d) => s + d.totalRequests, 0),
        // Каким курсом посчитаны рубли и откуда он взят — чтобы подпись под
        // суммой отличала курс ЦБ на сегодня от последнего известного.
        fx: { rub: fx.rub, source: fx.source, at: fx.at },
      });
    }
    return handleAi(req, res, rest[0]);
  }

  // ─── /api/wb-public/* ────────────────────────────────────────────────────
  if (section === 'wb-public') {
    return handleWbPublic(req, res, rest);
  }

  // ─── /api/meta/* ─────────────────────────────────────────────────────────
  if (section === 'meta') {
    return handleMeta(req, res, rest[0]);
  }

  // ─── /api/history/* ──────────────────────────────────────────────────────
  // Последний снимок дня из SQLite. Фронт читает
  // отсюда, когда живой кэш WB пуст (лимит 429) — чтобы цифры не «пропадали».
  if (section === 'history') {
    if (rest[0] === 'latest') {
      const latest = getLatestSnapshot();
      return res.status(200).json({ ok: true, latest });
    }
    return res.status(404).json({ error: 'history_action_not_found' });
  }

  return res.status(404).json({ error: 'unknown_api_section', section });
}

// ────────────────────────────────────────────────────────────────────────────
// Meta — статус кэша и last-updated
// ────────────────────────────────────────────────────────────────────────────
const META_NAMESPACES = [
  'wb:common', 'wb:content', 'wb:statistics', 'wb:feedbacks',
  'wb:discounts', 'wb:promotion', 'wb:analytics', 'wb:supplies', 'wb:finance',
  'ozon-seller', 'ozon-perf',
];

async function handleMeta(_req: VercelRequest, res: VercelResponse, action: string | undefined) {
  if (action !== 'status') return res.status(404).json({ error: 'meta_action_not_found' });

  const entries = await Promise.all(META_NAMESPACES.map(async ns => {
    const marker = await cacheGet<{ at: number; count: number }>(makeCacheKey('meta', 'freshness', ns));
    // ВОЗРАСТ САМИХ ДАННЫХ, а не отметки прогрева. Клиент 11.08 сравнил наши
    // цифры с кабинетом: у нас 122 тыс против 158 у WB и 487 против 515 у Ozon,
    // при плашке «обновлено 3 минуты назад». Плашка показывала момент, когда
    // сборщик В ЦЕЛОМ отработал по namespace, а конкретный датасет мог быть
    // снят часами раньше — выручка за день только растёт, поэтому мы всегда
    // выглядели «ниже кабинета» без объяснения.
    const newest = cacheGetNewestByPrefix<unknown>(ns);
    return [ns, marker || newest
      ? {
          lastRefreshAt: marker?.data.at ?? 0,
          freshness: marker?.data.count ?? 0,
          dataAt: newest?.fetchedAt ?? null,
        }
      : null] as const;
  }));

  const status: Record<string, { lastRefreshAt: number; freshness: number; dataAt?: number | null } | null> = {};
  for (const [ns, v] of entries) status[ns] = v;

  return res.status(200).json({
    ok: true,
    now: Date.now(),
    // Расписание было зашито как 'daily' и «раз в сутки» — при том, что сборщик
    // ходит каждые 2 часа (server.ts scheduleCacheWarm). Клиент читает именно эту
    // плашку, поэтому она не должна расходиться с реальностью.
    cronSchedule: 'every-2h',
    cronIntervalMs: CRON_WARM_INTERVAL_MS,
    cronSource: 'Свой сервер (Москва): фоновый сборщик каждые 2 часа, идемпотентно — свежее не перезапрашивает',
    namespaces: status,
  });
}
