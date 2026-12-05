/**
 * Ловец тайм-слотов WB — отдельный запуск без очереди сайта (04.12.2026; с 05.12 — служба на Mac).
 * Работает в Chrome агента (CHROME_DEBUG_PORT, по умолчанию 9222; в нём должен быть вход в кабинет WB).
 *
 *   npx tsx src/tools/slotsLocal.ts            — БОЕВОЙ (решение владельца 04.12 23:05): создаёт поставку, как только поймает слот
 *   --dry                                      — пробный: дойдёт до «Создать поставку» и остановится
 *   --draft <ID>                               — конкретный черновик (иначе первый в списке)
 *   --once                                     — один круг проверки и выход
 *   --service                                  — режим службы Mac (launchd KeepAlive перезапускает при любом выходе):
 *                                                после создания поставки — спит (файл logs/slots/DONE), при стопе «нужен человек» —
 *                                                ждёт 30 мин и пробует снова; сообщение повторно не шлёт.
 * Код выхода: 0 — конец (создано или стоп, где нужен человек), 2 — сбой/незнакомый экран (кнопка ПК перезапустит).
 *
 * Сообщение владельцу: файл logs/slots/РЕЗУЛЬТАТ.txt + окно на экране (Windows msg / macOS уведомление)
 * + Telegram от Claude Helper, если в настройках есть CH_BOT_TOKEN и CH_CHAT_ID.
 * Журнал: logs/slots/slots-YYYY-MM-DD.log (дата UTC, время МСК), снимки шагов — logs/slots/*.png|txt|html.
 * Остановить: Ctrl+C или файл logs/slots/STOP.
 */
import 'dotenv/config';
import { chromium } from 'playwright-core';
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { huntWbSlots, type SlotHuntParams } from '../scenarios/wbSupplySlots';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'logs', 'slots');
mkdirSync(DIR, { recursive: true });
const STOP = join(DIR, 'STOP');
const DONE = join(DIR, 'DONE');
const NOTIFIED = join(DIR, 'last-notify.json');
if (existsSync(STOP)) unlinkSync(STOP);

const msk = () => new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
const log = (lvl: string, msg: string) => {
  const line = `${msk()} ${lvl} ${msg}`;
  console.log(line);
  appendFileSync(join(DIR, `slots-${new Date().toISOString().slice(0, 10)}.log`), line + '\n');
};
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

const args = process.argv.slice(2);
const SERVICE = args.includes('--service');
const params: Partial<SlotHuntParams> = { mode: args.includes('--dry') ? 'dry' : 'book' };
const di = args.indexOf('--draft');
if (di >= 0 && args[di + 1]) params.draft_id = args[di + 1];
if (args.includes('--once')) params.max_hours = 0.01;

async function telegram(text: string): Promise<void> {
  const token = process.env.CH_BOT_TOKEN?.trim(), chat = process.env.CH_CHAT_ID?.trim();
  if (!token || !chat) return;
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: `Ловец слотов WB (${process.env.AGENT_NAME || 'ПК'}): ${text}` }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) log('⚠ ', `Telegram не принял сообщение: ${r.status}`);
  } catch (e) {
    log('⚠ ', `Telegram недоступен: ${(e as Error).message}`);
  }
}

/** Сообщить владельцу. Одинаковое сообщение «нужен человек» — не чаще раза в 6 ч (служба перезапускается). */
async function notify(text: string, key = text): Promise<void> {
  try { writeFileSync(join(DIR, 'РЕЗУЛЬТАТ.txt'), `${msk()}\n${text}\n`); } catch (e) { log('⚠ ', `РЕЗУЛЬТАТ.txt не записан: ${(e as Error).message}`); }
  try {
    const last = existsSync(NOTIFIED) ? JSON.parse(readFileSync(NOTIFIED, 'utf8')) : null;
    if (last?.key === key && Date.now() - last.at < 6 * 3_600_000) { log('  ', 'то же сообщение уже отправлено — не повторяю'); return; }
    writeFileSync(NOTIFIED, JSON.stringify({ key, at: Date.now() }));
  } catch { /* нет файла отметки — отправим */ }
  try {
    if (process.platform === 'win32') {
      spawn('msg', ['*', '/TIME:86400', text.slice(0, 250)], { detached: true, stdio: 'ignore', shell: true }).unref();
    } else if (process.platform === 'darwin') {
      const s = text.slice(0, 200).replace(/["\\]/g, ' ');
      spawn('osascript', ['-e', `display notification "${s}" with title "Ловец слотов WB" sound name "Glass"`], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (e) { log('⚠ ', `окно-сообщение не показано: ${(e as Error).message}`); }
  await telegram(text);
}

/** Chrome агента слушает CDP? Если нет — запустить с профилем агента (как agent-host, но без его настроек сайта). */
async function ensureChrome(): Promise<boolean> {
  const port = Number(process.env.CHROME_DEBUG_PORT) || 9222;
  const alive = async () => { try { return (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) })).ok; } catch { return false; } };
  if (await alive()) return true;
  const chrome = process.env.CHROME_PATH?.trim(), profile = process.env.CHROME_PROFILE_DIR?.trim();
  if (!chrome || !profile) { log("⚠ ", "Chrome агента не запущен, а CHROME_PATH / CHROME_PROFILE_DIR не заданы"); return false; }
  log("  ", `Chrome не отвечает на :${port} — запускаю`);
  try {
    spawn(chrome, [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--no-first-run", "--no-default-browser-check", "--restore-last-session=false"],
      { detached: true, stdio: "ignore" }).unref();
  } catch (e) { log("⚠ ", `Chrome не запустился: ${(e as Error).message}`); return false; }
  for (let i = 0; i < 30; i++) { await sleep(1000); if (await alive()) return true; }
  return false;
}

let stop = false;
process.on('SIGINT', () => { stop = true; log('!!', 'останавливаюсь по Ctrl+C…'); });
process.on('SIGTERM', () => { stop = true; log('!!', 'останавливаюсь (служба выключена)…'); });

/** Служба: подождать (с проверкой стопа), чтобы KeepAlive не перезапускал сразу. */
async function hold(min: number, why: string): Promise<void> {
  log('  ', `${why} — жду ${min} мин`);
  for (let i = 0; i < min * 12 && !stop && !existsSync(STOP); i++) await sleep(5000);
}

if (SERVICE && existsSync(DONE)) {
  // Поставка уже создана — не ловить повторно. Новый заход — удалить файл DONE.
  await hold(360, `поставка уже создана (${readFileSync(DONE, 'utf8').trim().slice(0, 200)}); чтобы ловить снова, удалите logs/slots/DONE`);
  process.exit(0);
}

let exitCode = 0;
if (!(await ensureChrome())) {
  log('✖ ', `Chrome агента не отвечает на порту ${process.env.CHROME_DEBUG_PORT || 9222}`);
  if (SERVICE) await hold(5, 'Chrome не запустился');
  process.exit(2);
}
const port = Number(process.env.CHROME_DEBUG_PORT) || 9222;
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const ctx = browser.contexts()[0];
const page = await ctx.newPage();
let holdMin = 0, holdWhy = '';
try {
  const res = await huntWbSlots(page, params, {
    info: async m => log('  ', m),
    warn: async m => log('⚠ ', m),
    cancelled: async () => stop || existsSync(STOP),
  });
  if (res.ok) {
    const msg = res.created
      ? `Поставка успешно поймана и создана. СЦ: ${res.point}; дата: ${res.date}; ${res.qty} шт; тип: ${res.type}; № ${res.supply_number ?? 'кабинет не показал'}. ${res.note}`
      : `Слот пойман (пробный режим): ${res.point}, ${res.date}, ${res.type}. ${res.note}`;
    log('✔ ', msg);
    if (res.created) writeFileSync(DONE, `${msk()} ${msg}\n`);
    await notify(msg, `ok-${Date.now()}`);
  } else {
    log('✖ ', `Стоп (${res.stop_reason}): ${res.reason}`);
    // Незнакомый экран / сбой кабинета — перезапуск и ловля дальше; капча, вход, платная приёмка,
    // чужой черновик, таймаут — нужен человек: сообщение, ПК — стоп, служба Mac — пауза 30 мин и снова.
    if (res.stop_reason === 'unknown_screen' || res.stop_reason === 'error') exitCode = 2;
    else if (res.stop_reason !== 'cancelled') {
      await notify(`остановился, нужен человек: ${res.reason}`, `stop-${res.stop_reason}`);
      holdMin = 30; holdWhy = 'нужен человек';
    }
  }
} catch (e) {
  log('✖ ', `сбой: ${(e as Error).stack ?? e}`);
  exitCode = 2;
} finally {
  await page.close().catch(() => {});
}
if (SERVICE && holdMin) await hold(holdMin, holdWhy);
else if (SERVICE && exitCode === 2) await sleep(20_000);
process.exit(exitCode);
