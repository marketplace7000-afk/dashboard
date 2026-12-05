/**
 * Раздел «Таймслоты» (05.12.2026): задания на ловлю слотов поставки WB (потом Ozon).
 *
 * Хранилище — SQLite .av-cache/timeslots.sqlite (node:sqlite, как agentQueue.ts):
 *   ts_drafts — черновики кабинета, которые прислал агент (состав — со страницы черновика);
 *   ts_hunts  — задания менеджеров (параметры, статус, счётчики, матрица последнего круга, итог);
 *   ts_events — журнал задания (что видел и делал агент);
 *   ts_kv     — «агент на связи», общий стоп.
 *
 * Агент (Mac, служба ru.e-avtovibe.wb-slots) ходит в /api/agent/ts-* по ключу AGENT_API_KEY;
 * страница — в /api/timeslots/* по сессии с галочкой раздела «Таймслоты» (permissions.ts).
 * В площадки этот модуль не ходит: поставки берём из снимка «Остатков» (fboStocks), цены и маржу —
 * из расчёта «Цен» (margin.ts).
 */
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  tsBudget, TS_OPEN, TS_SUPPLY_TYPES, TS_DEFAULT_POINTS, TS_ALIVE_MS,
  type TsAgentHunt, type TsBudget, type TsCell, type TsDraft, type TsDraftItem, type TsParams, type TsReport, type TsStatus,
} from '../../shared/timeslots';

let DatabaseSync: any = null;
try { DatabaseSync = require('node:sqlite').DatabaseSync; } catch { DatabaseSync = null; }

const DB_DIR = process.env.CACHE_DIR || join(process.cwd(), '.av-cache');
let db: any = null;
let initFailed = false;

function getDb(): any {
  if (db) return db;
  if (initFailed || !DatabaseSync) throw new Error('хранилище таймслотов недоступно (node:sqlite)');
  try {
    mkdirSync(DB_DIR, { recursive: true });
    db = new DatabaseSync(join(DB_DIR, 'timeslots.sqlite'));
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS ts_drafts (
        mp TEXT NOT NULL, id TEXT NOT NULL,
        created_at TEXT, updated_at TEXT, author TEXT,
        qty INTEGER NOT NULL DEFAULT 0, barcodes INTEGER NOT NULL DEFAULT 0,
        items TEXT, seen_at INTEGER NOT NULL, gone_at INTEGER,
        PRIMARY KEY (mp, id)
      );
      CREATE TABLE IF NOT EXISTS ts_hunts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mp TEXT NOT NULL, draft_id TEXT NOT NULL,
        draft TEXT NOT NULL,            -- снимок черновика на момент постановки (qty, items)
        params TEXT NOT NULL,
        budget TEXT NOT NULL,
        status TEXT NOT NULL, status_note TEXT,
        created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        rounds INTEGER NOT NULL DEFAULT 0, round_ms_sum INTEGER NOT NULL DEFAULT 0,
        first_round_at INTEGER, last_round_at INTEGER,
        opens INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        matrix TEXT, result TEXT, finished_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS ts_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hunt_id INTEGER, ts INTEGER NOT NULL, level TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, data TEXT
      );
      CREATE INDEX IF NOT EXISTS ts_events_hunt ON ts_events(hunt_id, id);
      CREATE TABLE IF NOT EXISTS ts_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
    return db;
  } catch (e) {
    initFailed = true;
    console.warn('[timeslots] база не открылась:', (e as Error).message);
    throw e;
  }
}

const kvGet = (k: string): string | null => (getDb().prepare('SELECT v FROM ts_kv WHERE k = ?').get(k) as { v: string } | undefined)?.v ?? null;
const kvSet = (k: string, v: string) => getDb().prepare('INSERT INTO ts_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
const json = <T>(s: string | null | undefined, d: T): T => { if (!s) return d; try { return JSON.parse(s) as T; } catch { return d; } };

function addEvent(huntId: number | null, level: string, kind: string, text: string, data?: unknown): void {
  getDb().prepare('INSERT INTO ts_events (hunt_id, ts, level, kind, text, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run(huntId, Date.now(), level, kind, String(text).slice(0, 1000), data === undefined ? null : JSON.stringify(data).slice(0, 4000));
}

// ─── Черновики ───────────────────────────────────────────────────────────────

const draftRow = (r: any): TsDraft => ({
  mp: r.mp, id: r.id, createdAt: r.created_at, updatedAt: r.updated_at, author: r.author,
  qty: r.qty, barcodes: r.barcodes, items: json<TsDraftItem[] | null>(r.items, null), seenAt: r.seen_at,
});

/** Агент прислал список черновиков (последние из кабинета). Пропавшие помечаем gone_at. */
export function syncDrafts(mp: 'wb' | 'ozon', drafts: any[], complete: boolean): { saved: number; gone: number } {
  const d = getDb();
  const now = Date.now();
  const ids = new Set<string>();
  const up = d.prepare(`INSERT INTO ts_drafts (mp, id, created_at, updated_at, author, qty, barcodes, items, seen_at, gone_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(mp, id) DO UPDATE SET created_at = excluded.created_at, updated_at = excluded.updated_at, author = excluded.author,
      qty = excluded.qty, barcodes = excluded.barcodes, items = COALESCE(excluded.items, ts_drafts.items), seen_at = excluded.seen_at, gone_at = NULL`);
  for (const x of drafts.slice(0, 200)) {
    const id = String(x?.id ?? '').trim();
    if (!/^[\w-]{6,64}$/.test(id)) continue;
    ids.add(id);
    const items = Array.isArray(x?.items)
      ? x.items.map((i: any) => ({ barcode: String(i?.barcode ?? ''), qty: Number(i?.qty) || 0, article: String(i?.article ?? '').trim(), subject: i?.subject ? String(i.subject) : undefined }))
        .filter((i: TsDraftItem) => i.article && i.qty > 0)
      : null;
    up.run(mp, id, x?.createdAt ?? null, x?.updatedAt ?? null, x?.author ?? null, Number(x?.qty) || 0, Number(x?.barcodes) || 0,
      items && items.length ? JSON.stringify(items) : null, now);
  }
  let gone = 0;
  if (complete) {
    for (const r of d.prepare('SELECT id FROM ts_drafts WHERE mp = ? AND gone_at IS NULL').all(mp) as { id: string }[]) {
      if (!ids.has(r.id)) { d.prepare('UPDATE ts_drafts SET gone_at = ? WHERE mp = ? AND id = ?').run(now, mp, r.id); gone++; }
    }
  }
  kvSet(`drafts_sync_${mp}`, String(now));
  return { saved: ids.size, gone };
}

export function listDrafts(mp: 'wb' | 'ozon'): TsDraft[] {
  return (getDb().prepare('SELECT * FROM ts_drafts WHERE mp = ? AND gone_at IS NULL ORDER BY created_at DESC LIMIT 50').all(mp) as any[]).map(draftRow);
}

// ─── Задания ────────────────────────────────────────────────────────────────

export type TsHuntView = {
  id: number; mp: 'wb' | 'ozon'; draftId: string; draft: { qty: number; items: TsDraftItem[]; createdAt: string | null };
  params: TsParams; budget: TsBudget; status: TsStatus; statusNote: string | null;
  createdBy: string; createdAt: number; updatedAt: number;
  rounds: number; avgRoundSec: number | null; firstRoundAt: number | null; lastRoundAt: number | null;
  opens: number; attempts: number; matrix: TsCell[] | null; result: TsReport['result'] | null; finishedAt: number | null;
};

const huntRow = (r: any): TsHuntView => ({
  id: r.id, mp: r.mp, draftId: r.draft_id, draft: json(r.draft, { qty: 0, items: [], createdAt: null }),
  params: json(r.params, {} as TsParams), budget: json(r.budget, {} as TsBudget), status: r.status, statusNote: r.status_note,
  createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
  rounds: r.rounds, avgRoundSec: r.rounds ? Math.round(r.round_ms_sum / r.rounds / 1000) : null,
  firstRoundAt: r.first_round_at, lastRoundAt: r.last_round_at, opens: r.opens, attempts: r.attempts,
  matrix: json(r.matrix, null), result: json(r.result, null), finishedAt: r.finished_at,
});

export function getHunt(id: number): TsHuntView | null {
  const r = getDb().prepare('SELECT * FROM ts_hunts WHERE id = ?').get(id);
  return r ? huntRow(r) : null;
}

export function listHunts(limit = 50): TsHuntView[] {
  return (getDb().prepare(`SELECT * FROM ts_hunts ORDER BY CASE WHEN status IN ('active','booking','need_human','paused') THEN 0 ELSE 1 END, id DESC LIMIT ?`).all(limit) as any[]).map(huntRow);
}

/** Проверка и нормализация параметров с экрана. */
export function normParams(p: any): TsParams | string {
  const points = (Array.isArray(p?.points) ? p.points : []).map((s: any) => String(s).trim()).filter(Boolean).slice(0, 12);
  if (!points.length) return 'выберите хотя бы один склад';
  const types = (Array.isArray(p?.types) ? p.types : []).filter((t: any) => (TS_SUPPLY_TYPES as string[]).includes(t));
  if (!types.length) return 'выберите хотя бы один тип поставки';
  const d = (s: any) => (typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);
  const dateFrom = d(p?.dateFrom), dateTo = d(p?.dateTo);
  if (dateFrom && dateTo && dateFrom > dateTo) return 'дата «с» позже даты «по»';
  const marginPp = Math.round(Math.max(0, Math.min(50, Number(p?.marginPp) || 0)) * 10) / 10;
  return { points: [...new Set<string>(points)], types, dateFrom, dateTo, marginPp, mode: p?.mode === 'notify' ? 'notify' : 'book' };
}

/** Цены и маржа артикулов из отчёта «Цен» (словарь items: артикул → строка). */
export function pricesFromReport(rep: { items?: Record<string, { article: string; base?: number | null; buyer: number | null; retail: number | null; marginPct: number | null }> } | null): Map<string, { price: number | null; marginPct: number | null }> {
  const m = new Map<string, { price: number | null; marginPct: number | null }>();
  for (const r of Object.values(rep?.items ?? {})) {
    const price = Number(r.base) > 0 ? Number(r.base) : Number(r.buyer) > 0 ? Number(r.buyer) : Number(r.retail) > 0 ? Number(r.retail) : null;
    m.set(String(r.article).toUpperCase(), { price, marginPct: r.marginPct ?? null });
  }
  return m;
}

async function priceMap(mp: 'wb' | 'ozon'): Promise<Map<string, { price: number | null; marginPct: number | null }>> {
  const { getMargins } = await import('./margin');
  return pricesFromReport(await getMargins(mp));
}

/** Источник цен — расчёт «Цен»; проверка (scripts/check-timeslots.ts) подставляет свой, чтобы не ходить в площадки. */
let priceSource = priceMap;
export function setPriceSourceForCheck(fn: typeof priceMap): void { priceSource = fn; }

export async function budgetFor(mp: 'wb' | 'ozon', items: TsDraftItem[], marginPp: number): Promise<TsBudget> {
  let prices = new Map<string, { price: number | null; marginPct: number | null }>();
  try { prices = await priceSource(mp); } catch (e) { console.warn('[timeslots] расчёт «Цен» не получен:', (e as Error).message); }
  return tsBudget(items, prices, marginPp);
}

export async function createHunt(mp: 'wb' | 'ozon', draftId: string, rawParams: any, who: string): Promise<TsHuntView | string> {
  const params = normParams(rawParams);
  if (typeof params === 'string') return params;
  const r = getDb().prepare('SELECT * FROM ts_drafts WHERE mp = ? AND id = ? AND gone_at IS NULL').get(mp, draftId);
  if (!r) return 'черновик не найден в кабинете (возможно, уже отгружен или удалён) — обновите список';
  const draft = draftRow(r);
  if (!draft.items?.length) return 'агент ещё не прочитал состав черновика — подождите несколько минут';
  const busy = getDb().prepare(`SELECT id FROM ts_hunts WHERE mp = ? AND draft_id = ? AND status IN ('active','booking','need_human','paused')`).get(mp, draftId) as { id: number } | undefined;
  if (busy) return `по этому черновику уже есть задание №${busy.id}`;
  const budget = await budgetFor(mp, draft.items, params.marginPp);
  const now = Date.now();
  const res = getDb().prepare(`INSERT INTO ts_hunts (mp, draft_id, draft, params, budget, status, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`).run(mp, draftId, JSON.stringify({ qty: draft.qty, items: draft.items, createdAt: draft.createdAt }),
    JSON.stringify(params), JSON.stringify(budget), who, now, now);
  const id = Number(res.lastInsertRowid);
  addEvent(id, 'info', 'created', `${who} поставил задание: ${params.points.join(' → ')}; ${params.types.join(', ')}; ` +
    (params.marginPp ? `платная приёмка — до ${budget.maxExtraRub.toLocaleString('ru-RU')} ₽ (−${params.marginPp} п.п. маржи)` : 'только бесплатная приёмка') +
    (params.mode === 'notify' ? '; режим «только сообщить»' : ''));
  return getHunt(id)!;
}

/** Команда менеджера: pause / resume / cancel. */
export function commandHunt(id: number, cmd: string, who: string): TsHuntView | string {
  const h = getHunt(id);
  if (!h) return 'задание не найдено';
  const now = Date.now();
  const set = (status: TsStatus, note: string | null, finished = false) => getDb()
    .prepare('UPDATE ts_hunts SET status = ?, status_note = ?, updated_at = ?, finished_at = COALESCE(?, finished_at) WHERE id = ?')
    .run(status, note, now, finished ? now : null, id);
  if (cmd === 'pause') {
    if (!['active', 'need_human', 'booking'].includes(h.status)) return 'задание сейчас не ловит';
    set('paused', `на паузе: ${who}`);
  } else if (cmd === 'resume') {
    if (!['paused', 'need_human', 'failed'].includes(h.status)) return 'задание не на паузе';
    set('active', null);
  } else if (cmd === 'cancel') {
    if (['done', 'cancelled'].includes(h.status)) return 'задание уже закрыто';
    set('cancelled', `отменил: ${who}`, true);
  } else return 'неизвестная команда';
  addEvent(id, 'info', 'command', `${who}: ${cmd === 'pause' ? 'пауза' : cmd === 'resume' ? 'продолжить' : 'отменить задание'}`);
  return getHunt(id)!;
}

export function setStopAll(on: boolean, who: string): void {
  kvSet('stop_all', on ? JSON.stringify({ by: who, at: Date.now() }) : '');
  addEvent(null, 'info', 'stop_all', on ? `${who}: остановить всю ловлю` : `${who}: ловля снова разрешена`);
}

// ─── Агент ──────────────────────────────────────────────────────────────────

/** ts-poll: агент отмечается и забирает открытые задания (раз в каждый проход по типу, ~10 с). */
export function agentPoll(agent: string, version: string): { stopAll: boolean; hunts: TsAgentHunt[] } {
  kvSet('agent', JSON.stringify({ name: agent.slice(0, 40), version: version.slice(0, 40), at: Date.now() }));
  const stopAll = !!kvGet('stop_all');
  const rows = getDb().prepare(`SELECT * FROM ts_hunts WHERE status IN ('active','booking','need_human','paused') ORDER BY id`).all() as any[];
  const hunts = rows.map(huntRow).map(h => {
    const articles: Record<string, number> = {};
    for (const it of h.draft.items) articles[it.article] = (articles[it.article] ?? 0) + it.qty;
    return { id: h.id, mp: h.mp, draftId: h.draftId, status: h.status, expect: { qty: h.draft.qty, articles }, params: h.params, maxExtraRub: h.budget.maxExtraRub ?? 0 };
  });
  return { stopAll, hunts };
}

/** ts-report: круг, события, смена статуса, итог. Паузу/отмену менеджера агент не перебивает. */
export function agentReport(r: TsReport): { ok: boolean; status: TsStatus | null } {
  const id = Number(r?.huntId);
  const h = getHunt(id);
  if (!h) return { ok: false, status: null };
  const d = getDb();
  const now = Date.now();
  if (r.round && Array.isArray(r.round.cells)) {
    const cells = r.round.cells.slice(0, 60).map(c => ({ point: String(c.point), type: c.type, open: !!c.open, note: String(c.note ?? '').slice(0, 200) }));
    const opened = cells.some(c => c.open) ? 1 : 0;
    d.prepare(`UPDATE ts_hunts SET rounds = rounds + 1, round_ms_sum = round_ms_sum + ?, first_round_at = COALESCE(first_round_at, ?),
      last_round_at = ?, opens = opens + ?, matrix = ?, updated_at = ? WHERE id = ?`)
      .run(Math.max(0, Math.min(600_000, Number(r.round.ms) || 0)), now, now, opened, JSON.stringify(cells), now, id);
  }
  for (const e of (r.events ?? []).slice(0, 20)) {
    addEvent(id, ['info', 'warn', 'error'].includes(e.level) ? e.level : 'info', String(e.kind || 'note').slice(0, 30), e.text, e.data);
    if (e.kind === 'attempt') d.prepare('UPDATE ts_hunts SET attempts = attempts + 1 WHERE id = ?').run(id);
  }
  const fresh = getHunt(id)!;
  // Менеджер мог поставить паузу/отменить, пока агент шёл — его решение главнее (кроме итога «создано»).
  const managerHold = fresh.status === 'paused' || fresh.status === 'cancelled';
  if (r.result && (r.status === 'done')) {
    d.prepare(`UPDATE ts_hunts SET status = 'done', status_note = ?, result = ?, finished_at = ?, updated_at = ? WHERE id = ?`)
      .run(r.statusNote ?? null, JSON.stringify(r.result), now, now, id);
  } else if (r.status && !managerHold && fresh.status !== 'done') {
    const finished = r.status === 'failed';
    d.prepare('UPDATE ts_hunts SET status = ?, status_note = ?, updated_at = ?, finished_at = CASE WHEN ? THEN ? ELSE finished_at END WHERE id = ?')
      .run(r.status, r.statusNote ?? null, now, finished ? 1 : 0, now, id);
  }
  return { ok: true, status: getHunt(id)!.status };
}

export function huntEvents(id: number | null, limit = 100): { id: number; huntId: number | null; ts: number; level: string; kind: string; text: string }[] {
  const rows = id === null
    ? getDb().prepare('SELECT id, hunt_id, ts, level, kind, text FROM ts_events ORDER BY id DESC LIMIT ?').all(limit)
    : getDb().prepare('SELECT id, hunt_id, ts, level, kind, text FROM ts_events WHERE hunt_id = ? ORDER BY id DESC LIMIT ?').all(id, limit);
  return (rows as any[]).map(r => ({ id: r.id, huntId: r.hunt_id, ts: r.ts, level: r.level, kind: r.kind, text: r.text }));
}

/** Состояние для страницы. */
export function liveTimeslots(): {
  agent: { name: string; version: string; at: number; alive: boolean } | null; stopAll: { by: string; at: number } | null;
  draftsSyncedAt: number | null; open: number;
} {
  const a = json<{ name: string; version: string; at: number } | null>(kvGet('agent'), null);
  const open = (getDb().prepare(`SELECT COUNT(*) AS n FROM ts_hunts WHERE status IN (${TS_OPEN.map(s => `'${s}'`).join(',')})`).get() as { n: number }).n;
  return {
    agent: a ? { ...a, alive: Date.now() - a.at < TS_ALIVE_MS } : null,
    stopAll: json(kvGet('stop_all'), null),
    draftsSyncedAt: Number(kvGet('drafts_sync_wb')) || null,
    open,
  };
}

export const TS_POINTS_DEFAULT = TS_DEFAULT_POINTS;

// ─── HTTP ───────────────────────────────────────────────────────────────────

const bodyOf = (req: VercelRequest): any => {
  try { return typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {}); } catch { return {}; }
};

/** Статусы поставок WB (supplies-api statusID). */
const WB_SUPPLY_STATUS: Record<number, string> = {
  1: 'Не запланировано', 2: 'Запланировано', 3: 'Отгрузка разрешена', 4: 'Идёт приёмка', 5: 'Принято', 6: 'Отгружено на воротах',
};

/** Поставки WB из снимка «Остатков» (свой запрос к WB не делаем). */
async function recentSupplies(): Promise<{ list: any[]; ageMin: number | null; note: string | null }> {
  try {
    const { getFbo } = await import('./fboStocks');
    const f = await getFbo();
    const list = (f.data?.wbSupplies ?? [])
      .map(s => ({ ...s, statusLabel: WB_SUPPLY_STATUS[s.status] ?? `статус ${s.status}`, qty: s.items.reduce((a, i) => a + i.q, 0) }))
      .sort((a, b) => String(b.created ?? '').localeCompare(String(a.created ?? '')))
      .slice(0, 40);
    return { list, ageMin: f.ageMin, note: f.data ? null : 'снимок «Остатков» ещё собирается' };
  } catch (e) {
    console.warn('[timeslots] поставки из «Остатков» не прочитаны:', (e as Error).message);
    return { list: [], ageMin: null, note: 'поставки не прочитаны: ' + (e as Error).message };
  }
}

/**
 * /api/timeslots/* — страница раздела (сессия + галочка «Таймслоты», см. permissions.ts).
 *   GET  /api/timeslots                 → состояние агента, черновики, задания, поставки
 *   GET  /api/timeslots/events?hunt=ID  → журнал задания (без hunt — общий)
 *   POST /api/timeslots/budget          → {draftId, marginPp} → пересчёт п.п. → ₽ (для формы)
 *   POST /api/timeslots/hunts           → {draftId, params} → новое задание
 *   POST /api/timeslots/hunts/ID/pause|resume|cancel
 *   POST /api/timeslots/stop-all        → {on: true|false}
 */
export async function handleTimeslots(req: VercelRequest, res: VercelResponse, rest: string[], who: string): Promise<void> {
  const [what, idStr, action] = rest;
  const b = bodyOf(req);
  try {
    if (req.method === 'GET' && !what) {
      const sup = await recentSupplies();
      res.status(200).json({
        ok: true, ...liveTimeslots(), drafts: listDrafts('wb'), hunts: listHunts(), supplies: sup.list, suppliesAgeMin: sup.ageMin, suppliesNote: sup.note,
        defaults: { points: TS_DEFAULT_POINTS, types: TS_SUPPLY_TYPES },
      });
      return;
    }
    if (req.method === 'GET' && what === 'events') {
      const h = Number(req.query?.hunt);
      res.status(200).json({ ok: true, events: huntEvents(Number.isFinite(h) && h > 0 ? h : null, 200) });
      return;
    }
    if (req.method !== 'POST') { res.status(405).json({ error: 'method_not_allowed' }); return; }
    if (what === 'budget') {
      const r = getDb().prepare('SELECT * FROM ts_drafts WHERE mp = ? AND id = ?').get('wb', String(b?.draftId ?? ''));
      if (!r) { res.status(404).json({ ok: false, error: 'черновик не найден' }); return; }
      const items = draftRow(r).items ?? [];
      res.status(200).json({ ok: true, budget: await budgetFor('wb', items, Number(b?.marginPp) || 0) });
      return;
    }
    if (what === 'hunts' && !idStr) {
      const h = await createHunt('wb', String(b?.draftId ?? ''), b?.params, who);
      if (typeof h === 'string') { res.status(400).json({ ok: false, error: h }); return; }
      res.status(200).json({ ok: true, hunt: h });
      return;
    }
    if (what === 'hunts' && idStr && action) {
      const h = commandHunt(Number(idStr), action, who);
      if (typeof h === 'string') { res.status(400).json({ ok: false, error: h }); return; }
      res.status(200).json({ ok: true, hunt: h });
      return;
    }
    if (what === 'stop-all') { setStopAll(!!b?.on, who); res.status(200).json({ ok: true, ...liveTimeslots() }); return; }
    res.status(404).json({ error: 'not_found' });
  } catch (e) {
    console.warn('[timeslots] запрос не выполнен:', (e as Error).message);
    res.status(500).json({ ok: false, error: (e as Error).message });
  }
}
