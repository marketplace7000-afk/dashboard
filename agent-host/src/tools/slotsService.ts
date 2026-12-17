/**
 * Ловец тайм-слотов по заданиям раздела «Таймслоты» (05.12.2026). Служба на Mac (ru.e-avtovibe.wb-slots).
 *
 * Круг работы:
 *   1. ts-poll — отметиться на сайте и забрать открытые задания (и общий стоп).
 *   2. Раз в ~15 мин — черновики кабинета WB (список + состав новых/изменённых) → ts-sync.
 *   3. По каждому заданию «ловит»: сверить черновик (один раз и после стопа), по каждому типу поставки
 *      открыть карту и посмотреть разрешённые склады; открыт — оформить (wbSupplySlots.book).
 *      Перед каждым типом и перед «Создать поставку» — свежий ts-poll: пауза/отмена менеджера срабатывает сразу.
 *   4. ts-report — матрица «склад × тип», события, смена статуса, итог.
 * Пауза между кругами ~25 с; если кабинет WB не отдаёт страницы — 2 → 4 → 8 → 15 мин.
 *
 * Настройки (DOTENV_CONFIG_PATH): DASHBOARD_API_URL, AGENT_API_KEY, AGENT_NAME, CHROME_PATH, CHROME_PROFILE_DIR,
 * CHROME_DEBUG_PORT, CH_BOT_TOKEN / CH_CHAT_ID (Telegram Claude Helper).
 * Журнал: logs/slots/slots-YYYY-MM-DD.log (дата UTC, время МСК). Остановить: файл logs/slots/STOP.
 */
import 'dotenv/config';
import { chromium, type Page, type Response } from 'playwright-core';
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  prepPage, scanType, book, lastSnapshot, checkDraft, readDraftItems, snapshot, looksLikeChallenge, isLogin, bodyText,
  type SlotHuntParams, type SlotReporter, type SlotType,
} from '../scenarios/wbSupplySlots';
import type { TsAgentHunt, TsCell, TsReport } from '../../../shared/timeslots';

const VERSION = 'ts-2 (17.12.2026)';
const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'logs', 'slots');
mkdirSync(DIR, { recursive: true });
const STOP = join(DIR, 'STOP');
const DRAFT_CACHE = join(DIR, 'drafts-cache.json');
if (existsSync(STOP)) unlinkSync(STOP);

const API = (process.env.DASHBOARD_API_URL || '').trim().replace(/\/+$/, '');
const KEY = (process.env.AGENT_API_KEY || '').trim();
const NAME = (process.env.AGENT_NAME || 'mac').trim();
const BASE = 'https://seller.wildberries.ru/supplies-management';
const DRAFTS_EVERY_MS = 15 * 60_000;
const ROUND_PAUSE_MS = 25_000;

const msk = () => new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
const log = (lvl: string, msg: string) => {
  const line = `${msk()} ${lvl} ${msg}`;
  console.log(line);
  try { appendFileSync(join(DIR, `slots-${new Date().toISOString().slice(0, 10)}.log`), line + '\n'); } catch { /* диск — не повод падать */ }
};
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
let stop = false;
process.on('SIGINT', () => { stop = true; });
process.on('SIGTERM', () => { stop = true; });
const stopped = () => stop || existsSync(STOP);

// ─── Сайт ───────────────────────────────────────────────────────────────────
async function api<T>(what: string, body: unknown): Promise<T | null> {
  if (!API || !KEY) { log('✖ ', 'нет DASHBOARD_API_URL / AGENT_API_KEY в настройках'); return null; }
  try {
    const r = await fetch(`${API}/api/agent/${what}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok) { log('⚠ ', `сайт ответил ${r.status} на ${what}`); return null; }
    return await r.json() as T;
  } catch (e) {
    log('⚠ ', `сайт недоступен (${what}): ${(e as Error).message}`);
    return null;
  }
}
type Poll = { ok: boolean; stopAll: boolean; hunts: TsAgentHunt[] };
const poll = () => api<Poll>('ts-poll', { name: NAME, version: VERSION });
const report = (r: TsReport) => api<{ ok: boolean; status: string | null }>('ts-report', r);

// ─── Telegram (Claude Helper) ───────────────────────────────────────────────
const notified = new Map<string, number>();
async function telegram(text: string, key = text): Promise<void> {
  const last = notified.get(key);
  if (last && Date.now() - last < 6 * 3_600_000) return;
  notified.set(key, Date.now());
  const token = process.env.CH_BOT_TOKEN?.trim(), chat = process.env.CH_CHAT_ID?.trim();
  if (process.platform === 'darwin') {
    try { spawn('osascript', ['-e', `display notification "${text.slice(0, 200).replace(/["\\]/g, ' ')}" with title "Таймслоты WB"`], { detached: true, stdio: 'ignore' }).unref(); } catch { /* без уведомления */ }
  }
  if (!token || !chat) return;
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: `Таймслоты WB: ${text}` }), signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) log('⚠ ', `Telegram не принял сообщение: ${r.status}`);
  } catch (e) { log('⚠ ', `Telegram недоступен: ${(e as Error).message}`); }
}

// ─── Chrome ─────────────────────────────────────────────────────────────────
async function ensureChrome(): Promise<boolean> {
  const port = Number(process.env.CHROME_DEBUG_PORT) || 9222;
  const alive = async () => { try { return (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) })).ok; } catch { return false; } };
  if (await alive()) return true;
  const chrome = process.env.CHROME_PATH?.trim(), profile = process.env.CHROME_PROFILE_DIR?.trim();
  if (!chrome || !profile) { log('⚠ ', 'Chrome агента не запущен, а CHROME_PATH / CHROME_PROFILE_DIR не заданы'); return false; }
  log('  ', `Chrome не отвечает на :${port} — запускаю`);
  try {
    spawn(chrome, [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check', '--restore-last-session=false'],
      { detached: true, stdio: 'ignore' }).unref();
  } catch (e) { log('⚠ ', `Chrome не запустился: ${(e as Error).message}`); return false; }
  for (let i = 0; i < 30; i++) { await sleep(1000); if (await alive()) return true; }
  return false;
}

// ─── Черновики ──────────────────────────────────────────────────────────────
type CachedDraft = { id: string; updatedAt: string | null; items: unknown[] | null };
const readCache = (): Record<string, CachedDraft> => { try { return JSON.parse(readFileSync(DRAFT_CACHE, 'utf8')); } catch { return {}; } };

/** Список черновиков (ответ страницы listDrafts) + состав новых/изменённых → сайт. false — нет входа в WB. */
async function syncDrafts(page: Page): Promise<boolean> {
  let drafts: any[] | null = null;
  const onResp = async (r: Response) => {
    if (!r.url().includes('/draft/listDrafts')) return;
    try { const j: any = await r.json(); drafts = j?.result?.drafts ?? []; } catch { /* не JSON */ }
  };
  page.on('response', onResp);
  try {
    await page.goto(`${BASE}/drafts`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    for (let i = 0; i < 30 && drafts === null; i++) await sleep(500);
  } finally { page.off('response', onResp); }
  if (isLogin(page.url())) return false;
  if (drafts === null) { log('⚠ ', 'список черновиков не получен — повторю позже'); return true; }
  const cache = readCache();
  const out: any[] = [];
  for (const d of drafts as any[]) {
    const id = String(d.ID);
    let items = cache[id]?.updatedAt === d.updatedAt ? cache[id].items : null;
    if (!items) {
      const read = await readDraftItems(page, id);
      if (read === null) return false;
      // Сумма строк не сходится с количеством черновика (страница не догрузилась, таблица по страницам) —
      // состав не отправляем: задание по неполному составу сверяло бы не то.
      const sum = read.reduce((a, i) => a + i.qty, 0);
      if (sum !== Number(d.goodQuantity)) { log('⚠ ', `черновик ${id.slice(0, 8)}: в таблице ${sum} шт, а в списке ${d.goodQuantity} — состав пропускаю`); }
      items = sum === Number(d.goodQuantity) ? read : null;
      await sleep(1500);
    }
    cache[id] = { id, updatedAt: d.updatedAt ?? null, items };
    out.push({ id, createdAt: d.createdAt ?? null, updatedAt: d.updatedAt ?? null, author: d.author ?? null, qty: d.goodQuantity, barcodes: d.barcodeQuantity, items });
  }
  writeFileSync(DRAFT_CACHE, JSON.stringify(cache));
  const r = await api<{ saved: number; gone: number }>('ts-sync', { mp: 'wb', drafts: out, complete: true });
  if (r) log('  ', `черновики WB: ${out.length} отправлено на сайт${r.gone ? `, пропали из кабинета: ${r.gone}` : ''}`);
  return true;
}

// ─── Задание ────────────────────────────────────────────────────────────────
/** Когда агент последний раз остановился на задании «нужен человек» — повтор через 30 мин. */
const humanStop = new Map<number, number>();
/** Черновик сверен в этом запуске службы. */
const draftOk = new Set<number>();

function paramsOf(h: TsAgentHunt): SlotHuntParams {
  return {
    draft_id: h.draftId, expect_qty: h.expect.qty, expect_articles: Object.keys(h.expect.articles), expect_by_article: h.expect.articles,
    types: h.params.types as SlotType[], points: h.params.points, mode: h.params.mode === 'notify' ? 'dry' : 'book',
    poll_sec: 25, max_hours: 24 * 365, date_from: h.params.dateFrom ?? null, date_to: h.params.dateTo ?? null, max_extra_rub: h.maxExtraRub ?? 0,
  };
}

/** Свежий статус задания с сайта: можно ли продолжать. */
async function stillActive(id: number): Promise<boolean> {
  const p = await poll();
  if (!p) return true; // сайт недоступен — решения менеджера не знаем, работаем как шли
  if (p.stopAll) return false;
  const h = p.hunts.find(x => x.id === id);
  return !!h && (h.status === 'active' || h.status === 'booking' || h.status === 'need_human');
}

type HuntOutcome = 'ok' | 'scan_failed' | 'need_login' | 'done';

async function runHunt(page: Page, h: TsAgentHunt): Promise<HuntOutcome> {
  const p = paramsOf(h);
  const events: NonNullable<TsReport['events']> = [];
  const ev = (level: 'info' | 'warn' | 'error', kind: string, text: string) => { events.push({ level, kind, text }); log(level === 'info' ? '  ' : '⚠ ', `[№${h.id}] ${text}`); };
  /** Текст снимка страницы — в журнал задания на сайте (видно без доступа к Mac). */
  const ev2 = (kind: string, base: string) => {
    let page = '';
    try { page = readFileSync(`${base}.txt`, 'utf8').split('\n').map(l => l.trim()).filter(l => l.length > 1).join('\n'); } catch (e) { page = `снимок не прочитан: ${(e as Error).message}`; }
    events.push({ level: 'info', kind, text: `снимок страницы: ${base.split('/').pop()}`, data: { page: page.slice(0, 3500) } });
  };
  const flush = async (extra: Partial<TsReport> = {}) => { await report({ huntId: h.id, events: events.splice(0), ...extra }); };

  // Сверка черновика — в начале работы службы и после стопа «нужен человек».
  if (!draftOk.has(h.id)) {
    const bad = await checkDraft(page, h.draftId, p);
    if (bad === 'LOGIN') return 'need_login';
    if (bad) {
      ev('error', 'draft', bad);
      humanStop.set(h.id, Date.now());
      await flush({ status: 'need_human', statusNote: `${bad}. Проверьте черновик в кабинете WB и нажмите «Продолжить» или поставьте новое задание.` });
      await telegram(`задание №${h.id}: ${bad}`, `draft-${h.id}`);
      return 'ok';
    }
    draftOk.add(h.id);
    ev('info', 'draft', `черновик сверен: ${h.expect.qty} шт, ${Object.entries(h.expect.articles).map(([a, q]) => `${a} — ${q}`).join(', ')}`);
    if (h.status === 'need_human') await flush({ status: 'active' });
  }

  const t0 = Date.now();
  const cells: TsCell[] = [];
  let failedTypes = 0;
  for (const type of p.types) {
    if (stopped() || !(await stillActive(h.id))) { await flush(); return 'ok'; }
    let scan: Awaited<ReturnType<typeof scanType>>;
    try {
      scan = await scanType(page, h.draftId, type, p);
    } catch (e) {
      const t = await bodyText(page);
      if (isLogin(page.url())) return 'need_login';
      if (looksLikeChallenge(page.url(), t)) {
        humanStop.set(h.id, Date.now());
        await flush({ status: 'need_human', statusNote: 'WB показал проверку «не робот» — пройдите её в Chrome агента на Mac' });
        await telegram('WB показал проверку «не робот» — нужен человек у Chrome агента на Mac', 'captcha');
        return 'ok';
      }
      failedTypes++;
      ev('warn', 'scan', `проверка «${type}» не удалась: ${(e as Error).message}`);
      continue;
    }
    for (const name of p.points) {
      const pt = scan.seen.get(name);
      const open = scan.open.some(o => o.name === pt?.name);
      cells.push({ point: name, type: type as TsCell['type'], open, note: !pt ? 'нет в списке' : pt.errors?.length ? pt.errors[0] : open ? '' : `баркоды ${pt.barcodes?.accepted ?? 0}/${pt.barcodes?.total ?? 0}` });
    }
    for (const pt of scan.open) {
      ev('info', 'attempt', `«${pt.name}» (${type}) открыт — оформляю`);
      await flush({ status: 'booking', statusNote: `оформляет: ${pt.name}, ${type}` });
      const rep: SlotReporter = {
        info: async m => ev('info', 'step', m),
        warn: async m => ev('warn', 'step', m),
        cancelled: async () => stopped(),
        canCreate: async () => stillActive(h.id),
      };
      const snapBefore = lastSnapshot;
      const res = await book(page, h.draftId, type, pt.name, p, rep, Number(pt.id) || undefined);
      if ((!res || !res.ok) && lastSnapshot && lastSnapshot !== snapBefore) ev2('snapshot', lastSnapshot);
      if (!res) { await flush({ status: 'active' }); continue; }
      if (res.ok) {
        const text = res.created
          ? `Поставка создана: ${res.point}, ${res.date}, ${res.qty} шт, ${res.type}, № ${res.supply_number ?? 'кабинет не показал'}`
          : `Слот найден (режим «только сообщить»): ${res.point}, ${res.date}, ${res.type} — создайте поставку в кабинете WB`;
        ev('info', 'result', text);
        await flush({
          round: { cells, ms: Date.now() - t0 }, status: 'done', statusNote: text,
          result: { point: res.point, type: res.type, date: res.date, qty: res.qty, supplyNumber: res.supply_number, extraRub: res.extra_rub ?? null, note: res.note },
        });
        await telegram(`задание №${h.id}: ${text}`, `done-${h.id}`);
        return 'done';
      }
      if (res.stop_reason === 'cancelled') { ev('info', 'step', res.reason); await flush(); return 'ok'; }
      if (res.stop_reason === 'login') return 'need_login';
      if (res.stop_reason === 'captcha' || res.stop_reason === 'draft_mismatch' || res.stop_reason === 'check_created') {
        // Сомнение «создалась ли поставка» — сам не повторяет: только после «Продолжить» менеджера.
        humanStop.set(h.id, res.stop_reason === 'check_created' ? Infinity : Date.now());
        draftOk.delete(h.id);
        await flush({ status: 'need_human', statusNote: res.reason });
        await telegram(`задание №${h.id}: нужен человек — ${res.reason}`, `human-${h.id}-${res.stop_reason}`);
        return 'ok';
      }
      // Незнакомый экран / сбой кабинета — записать и ловить дальше (снимок уже в logs/slots).
      ev('error', 'step', `${res.reason}`);
      await flush({ status: 'active' });
      await telegram(`задание №${h.id}: слот был, но оформить не вышло — ${res.reason.slice(0, 200)}`, `fail-${h.id}-${res.reason.slice(0, 40)}`);
    }
  }
  await flush({ round: { cells, ms: Date.now() - t0 } });
  return failedTypes === p.types.length ? 'scan_failed' : 'ok';
}

// ─── Главный цикл ───────────────────────────────────────────────────────────
async function main(): Promise<void> {
  log('  ', `служба «Таймслоты» запущена (${VERSION}), сайт ${API || '—'}`);
  if (!(await ensureChrome())) { log('✖ ', 'Chrome агента не отвечает'); await sleep(60_000); process.exit(2); }
  const cdp = `http://127.0.0.1:${Number(process.env.CHROME_DEBUG_PORT) || 9222}`;
  let browser = await chromium.connectOverCDP(cdp);
  let page = await browser.contexts()[0].newPage();
  await prepPage(page);
  // Chrome могли перезапустить или закрыть вкладку агента (так было 15.12: служба двое суток
  // держалась за мёртвую вкладку). Перед каждым кругом проверяем и подключаемся заново.
  const reconnect = async (): Promise<boolean> => {
    if (!page.isClosed() && browser.isConnected()) return true;
    log('⚠ ', 'вкладка агента в Chrome закрыта — подключаюсь заново');
    try {
      if (!browser.isConnected() || !(await ensureChrome())) {
        await browser.close().catch(e => log('⚠ ', `старое подключение не закрылось: ${(e as Error).message}`));
        if (!(await ensureChrome())) return false;
        browser = await chromium.connectOverCDP(cdp);
      }
      page = await browser.contexts()[0].newPage();
      await prepPage(page);
      log('  ', 'снова подключился к Chrome агента');
      return true;
    } catch (e) { log('✖ ', `не подключился к Chrome агента: ${(e as Error).message}`); return false; }
  };
  let draftsAt = 0;
  let badRounds = 0;
  let loginNotified = false;
  let chromeFails = 0;
  try {
    while (!stopped()) {
      if (!(await reconnect())) {
        // Пять неудач подряд — выходим: launchd перезапустит службу с чистого листа.
        if (++chromeFails >= 5) { await telegram('Chrome агента на Mac не отвечает — служба перезапускается', 'chrome'); process.exit(2); }
        await sleep(60_000); continue;
      }
      chromeFails = 0;
      const pl = await poll();
      if (Date.now() - draftsAt > DRAFTS_EVERY_MS) {
        draftsAt = Date.now();
        try {
          if (!(await syncDrafts(page))) {
            log('✖ ', 'нет входа в кабинет WB в Chrome агента');
            if (!loginNotified) { await telegram('нет входа в кабинет WB в Chrome агента на Mac — войдите по номеру телефона', 'login'); loginNotified = true; }
            await sleep(5 * 60_000); draftsAt = 0; continue;
          }
          loginNotified = false;
        } catch (e) { log('⚠ ', `черновики не прочитаны: ${(e as Error).message}`); }
      }
      if (!pl) { await sleep(60_000); continue; }
      const runnable = pl.stopAll ? [] : pl.hunts.filter(h =>
        h.mp === 'wb' && (h.status === 'active' || h.status === 'booking' || (h.status === 'need_human' && Date.now() - (humanStop.get(h.id) ?? 0) > 30 * 60_000)));
      if (!runnable.length) { for (let i = 0; i < 4 && !stopped(); i++) await sleep(5000); continue; }

      let scanFails = 0;
      for (const h of runnable) {
        if (stopped()) break;
        let out: HuntOutcome;
        try { out = await runHunt(page, h); }
        catch (e) {
          log('✖ ', `[№${h.id}] сбой: ${(e as Error).stack ?? e}`);
          await snapshot(page, `hunt-${h.id}-crash`).catch(() => '');
          await report({ huntId: h.id, events: [{ level: 'error', kind: 'crash', text: `сбой агента: ${(e as Error).message}`.slice(0, 500) }] });
          out = 'scan_failed';
        }
        if (out === 'need_login') {
          log('✖ ', 'кабинет WB попросил войти заново');
          for (const x of runnable) await report({ huntId: x.id, status: 'need_human', statusNote: 'нет входа в кабинет WB в Chrome агента на Mac — нужен вход по номеру телефона' });
          await telegram('кабинет WB попросил войти заново в Chrome агента на Mac — ловля стоит', 'login');
          for (const x of runnable) humanStop.set(x.id, Date.now());
          draftOk.clear();
          break;
        }
        if (out === 'scan_failed') scanFails++;
      }
      // Кабинет не отдаёт страницы ни по одному заданию — не долбить: 2 → 4 → 8 → 15 мин.
      badRounds = scanFails && scanFails === runnable.length ? badRounds + 1 : 0;
      const wait = badRounds ? Math.min(15, 2 ** badRounds) * 60_000 : ROUND_PAUSE_MS * (0.85 + Math.random() * 0.3);
      if (badRounds) log('⚠ ', `кабинет WB не отдаёт страницу ${badRounds}-й круг подряд — пауза ${wait / 60_000} мин`);
      for (let w = 0; w < wait && !stopped(); w += 5000) await sleep(Math.min(5000, wait - w));
    }
  } finally {
    await page.close().catch(() => {});
  }
  log('  ', 'служба остановлена');
}

main().then(() => process.exit(0)).catch(async e => {
  log('✖ ', `служба упала: ${(e as Error).stack ?? e}`);
  await sleep(20_000);
  process.exit(2);
});
