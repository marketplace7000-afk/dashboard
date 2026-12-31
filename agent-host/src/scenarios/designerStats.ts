/**
 * Сценарий designer_stats — «наработка дизайнера» для раздела «Зарплата» (31.12.2026, просьба владельца:
 * «фактическую наработку дизайнера подтягивал агент с Mac раз в сутки и мы видели фактический процент исполнения»).
 *
 * Только чтение: один запрос к сайту дизайнера («Контент-студия») — /api/state, тот же, что делает сама страница.
 * Сервер этот сайт прочитать не может (отказ 403), поэтому ходит агент. Сначала обычный запрос; если сайт
 * отказал — открываем сайт в Chrome агента и берём тот же ответ изнутри страницы. Ничего не нажимаем и не меняем.
 * На сервер уходят только нужные поля задач за последние ~3 месяца (ответ целиком — около 10 МБ).
 */
import type { Page } from 'playwright-core';
import { SCENARIO_STAGES, type AgentSettings, type AgentTask } from '../../../shared/agents';
import { trimStudioTasks } from '../../../shared/designerStats';
import * as api from '../api';
import { newPage } from '../chrome';

const STAGES = SCENARIO_STAGES.designer_stats;
const stage = (i: number, message: string) => ({ stage: STAGES[i].stage, stage_index: i + 1, stages_total: STAGES.length, message });


/** С какого месяца отправлять: прошлый-позапрошлый месяц нужен, чтобы закрыть месяц после 1-го числа. */
function fromYm(): string {
  const d = new Date(Date.now() + 3 * 3_600_000);   // МСК
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 2);
  return d.toISOString().slice(0, 7);
}

async function viaFetch(SITE: string): Promise<{ data: unknown } | { error: string }> {
  try {
    const r = await fetch(`${SITE}/api/state`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(90_000) });
    if (r.status !== 200) return { error: `сайт ответил ${r.status}` };
    return { data: await r.json() };
  } catch (e) { return { error: String((e as Error)?.message ?? e).slice(0, 160) }; }
}

async function viaChrome(SITE: string): Promise<{ data: unknown } | { error: string }> {
  const page: Page = await newPage();
  try {
    await page.goto(SITE, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const res = await page.evaluate(async () => {
      const r = await fetch('/api/state', { headers: { accept: 'application/json' } });
      return r.status === 200 ? { ok: true, text: await r.text() } : { ok: false, text: `сайт ответил ${r.status}` };
    });
    if (!res.ok) return { error: res.text };
    return { data: JSON.parse(res.text) };
  } catch (e) { return { error: String((e as Error)?.message ?? e).slice(0, 160) }; }
  finally { await page.close().catch(() => {}); }
}

export async function runDesignerStats(task: AgentTask, _settings: AgentSettings): Promise<void> {
  // Адрес сайта присылает сервер (DESIGNER_SITE_URL в его .env): в открытый код адрес не пишем.
  const site = String(task.params?.site ?? '');
  if (!/^https:\/\//.test(site)) { await api.fail(task.id, { error: 'сервер не прислал адрес сайта дизайнера (DESIGNER_SITE_URL)', retryable: false }); return; }
  await api.progress(task.id, stage(0, 'Читаю сайт дизайнера'), true);
  let got = await viaFetch(site);
  if ('error' in got) {
    await api.log(task.id, 'warn', `обычный запрос не прошёл (${got.error}) — пробую через Chrome`);
    got = await viaChrome(site);
  }
  if ('error' in got) { await api.fail(task.id, { error: `сайт дизайнера не отдал задачи: ${got.error}`, retryable: false }); return; }
  const tasks = trimStudioTasks(got.data, fromYm());
  if (!tasks.length) { await api.fail(task.id, { error: 'сайт дизайнера ответил, но задач за последние месяцы нет — не отправляю, чтобы не затереть прошлые данные', retryable: false }); return; }
  await api.progress(task.id, stage(1, `Отправляю ${tasks.length} задач`), true);
  const r = await api.designerStatsIngest({ tasks });
  if (!r) { await api.fail(task.id, { error: 'дашборд не принял задачи дизайнера', retryable: true }); return; }
  await api.complete(task.id, r.summary);
}
