/**
 * Клиент API дашборда (ТЗ раздел 6.1). Связь всегда инициирует хост:
 * ПК за роутером, серверу доступ к ПК не нужен.
 *
 * Локальный журнал: logs/agent.log с ротацией 7 дней — отладка при отсутствии
 * сети. Всё остальное состояние — на сервере (конституция, принцип III).
 */
import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from './config';
import {
  AGENT_HOST_VERSION, DEFAULT_AGENT_SETTINGS,
  type AgentProgress, type AgentSettings, type AgentTask, type AgentTaskType,
  type AgentTaskStatus, type FailReq,
} from '../../shared/agents';

const LOG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'logs');

export function localLog(line: string): void {
  const ts = new Date().toISOString();
  // Сначала файл, потом консоль: вывод в окно Windows может встать (выделение
  // мышью в консоли), и тогда строка хотя бы останется в журнале (11.10.2026).
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    const day = ts.slice(0, 10);
    appendFileSync(join(LOG_DIR, `agent-${day}.log`), `${ts} ${line}\n`);
    // Ротация: файлы старше 7 дней удаляются.
    const cutoff = Date.now() - 7 * 86_400_000;
    for (const f of readdirSync(LOG_DIR)) {
      const m = f.match(/^agent-(\d{4}-\d{2}-\d{2})\.log$/);
      if (m && new Date(m[1]).getTime() < cutoff) unlinkSync(join(LOG_DIR, f));
    }
  } catch { /* локальный журнал не критичен */ }
  console.log(`${ts} ${line}`);
}

async function call<T>(path: string, body: unknown): Promise<{ status: number; json: T | null }> {
  const res = await fetch(`${CONFIG.apiUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CONFIG.apiKey}` },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(45_000),
  });
  if (res.status === 204) return { status: 204, json: null };
  let json: T | null = null;
  try { json = await res.json() as T; } catch { /* не-JSON */ }
  if (res.status === 401) { localLog('[api] сервер не принял ключ агента (401) — проверьте AGENT_API_KEY'); }
  return { status: res.status, json };
}

export async function heartbeat(chromeOk: boolean): Promise<{ paused: boolean } | null> {
  try {
    const r = await call<{ ok: boolean; paused: boolean }>(`/api/agent/heartbeat`, {
      name: CONFIG.name, version: AGENT_HOST_VERSION, chrome_ok: chromeOk,
    });
    return r.json ? { paused: !!r.json.paused } : null;
  } catch (e) { localLog(`[api] heartbeat не прошёл: ${(e as Error).message}`); return null; }
}

export async function claim(types: AgentTaskType[]): Promise<{ task: AgentTask; settings: AgentSettings } | null> {
  try {
    const r = await call<{ task: AgentTask; settings: AgentSettings }>(`/api/agent/tasks/claim`, { name: CONFIG.name, types });
    if (r.status === 204 || !r.json?.task) return null;
    return { task: r.json.task, settings: { ...DEFAULT_AGENT_SETTINGS, ...(r.json.settings ?? {}) } };
  } catch (e) { localLog(`[api] claim не прошёл: ${(e as Error).message}`); return null; }
}

export async function start(taskId: number): Promise<void> {
  await call(`/api/agent/tasks/${taskId}/start`, {}).catch(() => null);
}

/** Возвращает актуальный статус задания — 'cancelled' значит прерваться. */
export async function log(taskId: number, level: 'info' | 'warn' | 'error', message: string, data?: unknown): Promise<AgentTaskStatus | null> {
  localLog(`[task ${taskId}] ${level}: ${message}`);
  try {
    const r = await call<{ status: AgentTaskStatus }>(`/api/agent/tasks/${taskId}/log`, { level, message, data });
    return r.json?.status ?? null;
  } catch { return null; }
}

let lastProgressAt = 0;
/** Прогресс: при смене этапа шлётся всегда, внутри этапа — не чаще раза в 5 с. */
export async function progress(taskId: number, p: AgentProgress, stageChanged = false): Promise<AgentTaskStatus | null> {
  const now = Date.now();
  if (!stageChanged && now - lastProgressAt < 5_000) return null;
  lastProgressAt = now;
  try {
    const r = await call<{ status: AgentTaskStatus }>(`/api/agent/tasks/${taskId}/progress`, p);
    return r.json?.status ?? null;
  } catch { return null; } // ошибка отправки прогресса не прерывает задание
}

export async function complete(taskId: number, summary: string, stats?: Record<string, number>): Promise<void> {
  localLog(`[task ${taskId}] done: ${summary}`);
  await call(`/api/agent/tasks/${taskId}/complete`, { summary, stats }).catch(() => null);
}

export async function fail(taskId: number, body: FailReq): Promise<void> {
  localLog(`[task ${taskId}] fail: ${body.error}${body.pause ? ` (пауза ${body.pause.marketplace}: ${body.pause.reason})` : ''}`);
  await call(`/api/agent/tasks/${taskId}/fail`, body).catch(() => null);
}

export async function ingest(path: 'wb-showcase-ingest' | 'ozon-showcase-ingest' | 'wb-global-showcase-ingest', items: Record<string, { price: number; oldPrice?: number; wallet?: number }>): Promise<boolean> {
  try {
    const r = await call<{ ok: boolean }>(`/api/${path}`, { items });
    return r.status === 200 && !!r.json?.ok;
  } catch (e) { localLog(`[api] ingest не прошёл: ${(e as Error).message}`); return false; }
}

/** Отчёт «разведки кабинета» (Агент 3) → дашборд: какие запросы делает кабинет и как устроены ответы. */
export async function reconIngest(marketplace: 'wb' | 'ozon', pages: unknown[]): Promise<boolean> {
  try {
    const r = await call<{ ok: boolean }>(`/api/agent/recon-ingest`, { marketplace, pages });
    return r.status === 200 && !!r.json?.ok;
  } catch (e) { localLog(`[api] recon-ingest не прошёл: ${(e as Error).message}`); return false; }
}

/** Конкуренты и позиции из аналитики кабинета (Агент 3) → дашборд. Возвращает итог для сводки или null. */
export async function competitorsIngest(marketplace: 'wb' | 'ozon', data: unknown): Promise<string | null> {
  try {
    const r = await call<{ ok: boolean; summary?: string }>(`/api/agent/competitors-ingest`, { marketplace, data });
    return r.status === 200 && r.json?.ok ? (r.json.summary || 'принято') : null;
  } catch (e) { localLog(`[api] competitors-ingest не прошёл: ${(e as Error).message}`); return null; }
}

/** Имена покупателей из списка чатов кабинета Ozon → дашборд («Чаты с покупателями»). */
export async function chatNamesIngest(names: { chat_id: string; name: string }[]): Promise<{ saved: number; threads: number } | null> {
  try {
    const r = await call<{ ok: boolean; saved: number; threads: number }>(`/api/agent/ozon-chat-names`, { names });
    return r.status === 200 && r.json?.ok ? { saved: r.json.saved, threads: r.json.threads } : null;
  } catch (e) { localLog(`[api] ozon-chat-names не прошёл: ${(e as Error).message}`); return null; }
}

/** Отзывы Ozon из кабинета → дашборд (раздел «Отзывы и вопросы»). complete = список полный. */
export async function reviewsIngest(reviews: unknown[], complete: boolean): Promise<boolean> {
  try {
    const r = await call<{ ok: boolean }>(`/api/agent/reviews-ingest`, { marketplace: 'ozon', reviews, complete });
    return r.status === 200 && !!r.json?.ok;
  } catch (e) { localLog(`[api] reviews-ingest не прошёл: ${(e as Error).message}`); return false; }
}

/** «Закупки» → «Сезонность»: частоты запросов по месяцам (кабинет Ozon, Вордстат) → дашборд. */
export async function seasonIngest(rows: { source: 'ozon' | 'wordstat'; category: string; query: string; month: string; value: number }[]): Promise<boolean> {
  try {
    const r = await call<{ ok: boolean; saved: number }>(`/api/agent/season-ingest`, { rows });
    return r.status === 200 && !!r.json?.ok;
  } catch (e) { localLog(`[api] season-ingest не прошёл: ${(e as Error).message}`); return false; }
}

/** «Скидки» (17.12.2026): список товаров с продажами или цены → дашборд. null — не принято. */
export async function dealsIngest(body: Record<string, unknown>): Promise<{ saved: number; deals: number; sent: number } | null> {
  try {
    const r = await call<{ ok: boolean; saved: number; deals: number; sent: number }>(`/api/agent/deals-ingest`, body);
    return r.status === 200 && r.json?.ok ? { saved: r.json.saved, deals: r.json.deals, sent: r.json.sent } : null;
  } catch (e) { localLog(`[api] deals-ingest не прошёл: ${(e as Error).message}`); return null; }
}

/** «Финансы» (28.12.2026): выплаты из кабинета (Ozon — ближайшая, WB — заявки и статусы) → платёжный календарь. */
export async function designerStatsIngest(body: Record<string, unknown>): Promise<{ summary: string } | null> {
  try {
    const r = await call<{ ok: boolean; summary: string }>(`/api/agent/designer-stats-ingest`, body);
    return r.status === 200 && r.json?.ok ? { summary: r.json.summary } : null;
  } catch (e) { localLog(`[api] designer-stats-ingest не прошёл: ${(e as Error).message}`); return null; }
}

export async function payoutDatesIngest(body: Record<string, unknown>): Promise<{ summary: string } | null> {
  try {
    const r = await call<{ ok: boolean; summary: string }>(`/api/agent/payout-dates-ingest`, body);
    return r.status === 200 && r.json?.ok ? { summary: r.json.summary } : null;
  } catch (e) { localLog(`[api] payout-dates-ingest не прошёл: ${(e as Error).message}`); return null; }
}
