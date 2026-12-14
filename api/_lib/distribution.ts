/**
 * «Распределение и поставки» (13.12.2026) — вкладка раздела «Остатки». Заменяет «Логиста» таблицы «Склад».
 *
 * Расчёт — shared/distribution.ts (чистые функции). Здесь:
 *   • сбор данных из готовых источников, новых запросов к площадкам для расчёта нет:
 *       остатки FBO, поставки, заказы по кластерам/округам — снимок «Остатков» (fboStocks.ts);
 *       свои склады и «едет» — таблица «Склад» (stockSheet.ts); вес и закуп — readProductInfo (purchase.ts);
 *   • проверка и пояснения ИИ (GPT, раздел «distribution» — модель в «Настройки → Модели ИИ»);
 *   • заявки: менеджер жмёт «Создать» → заявка в базе:
 *       Ozon FBO — создаёт сервер по API (черновик кросс-докинга → склад → слот → заявка), тик ozonTick();
 *       WB FBO   — создаёт агент на Mac в кабинете WB (агенту — ts-poll/creates, отчёт — ts-create),
 *                  дальше «сразу искать слот» = задание «Таймслотам» по созданному черновику;
 *       перемещение между своими складами — строки в «Отгрузку» таблицы «Склад» (как вносил кладовщик:
 *                  дата, артикул, кол-во, куда, «Заявка №… с сайта», откуда); «отгружено» отмечает менеджер,
 *                  приёмку видим сами по «Приемке» получателя (строки «Поставка» без цены) — trackMoves().
 * Хранилище — .av-cache/distribution.sqlite.
 *
 *   GET  /api/fbo/dist                 → расчёт, пояснения ИИ, заявки, настройки
 *   POST /api/fbo/dist/recalc          → пересчитать (и попросить ИИ проверить)
 *   POST /api/fbo/dist/settings        → пороги и дни запаса
 *   POST /api/fbo/dist/mode            → { art, mode: 'fbs'|'fbo'|'auto' }
 *   POST /api/fbo/dist/request         → { key, lines, mode: 'slot'|'noslot', params }
 *   POST /api/fbo/dist/request/:id     → { cmd: 'cancel'|'retry'|'shipped'|'sheet'|'close' }
 *   POST /api/fbo/dist/dropoff         → { search } / { wh, pick: {id, type, name} } — точка отгрузки Ozon своего склада
 *   POST /api/fbo/dist/file/:id        → { name, b64, text } — файл поставки для склада (Excel) и подпись к нему
 *   POST /api/fbo/dist/mei-draft/:id   → { text, deadline } — черновик сообщения складу для Мэй
 *   POST /api/fbo/dist/mei/:id         → { text, deadline, test } — Мэй отправит складу и возьмёт на контроль; { cmd: 'stop' } — снять
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getFbo } from './fboStocks';
import { getStockSheet } from './stockSheet';
import { readProductInfo } from './purchase';
import { purchaseKey } from '../../shared/purchase';
import { buildOzon, buildWb, returnsInWay, RETURN_GOOD, type FboBundle } from '../../src/utils/fboModel';
import { gate, note, GatewayBusy } from './gateway';
import { callAnthropic } from './anthropic';
import {
  DEFAULT_DIST_SETTINGS, DIST_SETTING_LIMITS, REQ_OPEN, WH_NAMES, cleanLines, distribute, proposalTitle,
  type ArticleInput, type DistResult, type DistSettings, type ItemMode, type Proposal, type ReqMode, type ReqParams, type ReqStatus, type WhName,
} from '../../shared/distribution';
import { TS_DEFAULT_POINTS } from '../../shared/timeslots';
import { allocateReceipts, DEFAULT_CHZ, OZ_DROPOFF_DEFAULT, type Dropoff } from '../../shared/distribution';
import { getUiState } from './uiState';
import { cacheGet, makeUpstreamCacheKey } from './cache';
import { makeXlsx } from './xlsxMini';

let DatabaseSync: any = null;
try { DatabaseSync = require('node:sqlite').DatabaseSync; } catch { DatabaseSync = null; }

let db: any = null;
function ddb(): any {
  if (db) return db;
  if (!DatabaseSync) throw new Error('база «Распределения» недоступна (нужен Node 22.5+)');
  const dir = process.env.CACHE_DIR || join(process.cwd(), '.av-cache');
  mkdirSync(dir, { recursive: true });
  db = new DatabaseSync(join(dir, 'distribution.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS dist_setting (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS dist_mode (art TEXT PRIMARY KEY, mode TEXT NOT NULL, who TEXT NOT NULL, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS dist_req (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL, mp TEXT, src TEXT NOT NULL, dst TEXT NOT NULL, macro INTEGER,
      lines TEXT NOT NULL, mode TEXT NOT NULL, params TEXT NOT NULL,
      status TEXT NOT NULL, note TEXT,
      ext TEXT NOT NULL DEFAULT '{}',          -- черновик Ozon, склад, номер заявки, черновик WB, задание «Таймслотов»
      created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, next_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS dist_event (id INTEGER PRIMARY KEY AUTOINCREMENT, req_id INTEGER, ts INTEGER NOT NULL, level TEXT NOT NULL, text TEXT NOT NULL);
  `);
  return db;
}
const now = () => Date.now();
function event(reqId: number | null, level: 'info' | 'warn' | 'error', text: string): void {
  ddb().prepare('INSERT INTO dist_event (req_id, ts, level, text) VALUES (?, ?, ?, ?)').run(reqId, now(), level, text.slice(0, 600));
  if (level !== 'info') console.warn(`[dist] заявка ${reqId ?? '—'}: ${text}`);
}

// ─── Настройки и отметки товаров ────────────────────────────────────────────
export function getSettings(): DistSettings {
  const s: any = { ...DEFAULT_DIST_SETTINGS };
  for (const r of ddb().prepare("SELECT k, v FROM dist_setting WHERE k LIKE 's.%'").all() as any[]) {
    const k = String(r.k).slice(2);
    if (k in s) { const n = Number(r.v); if (Number.isFinite(n)) s[k] = n; }
  }
  return s;
}
function setSettings(b: any): DistSettings | string {
  const up = ddb().prepare('INSERT INTO dist_setting (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
  for (const k of Object.keys(DIST_SETTING_LIMITS) as (keyof DistSettings)[]) {
    if (b?.[k] === undefined) continue;
    const n = Number(String(b[k]).replace(',', '.'));
    const [lo, hi] = DIST_SETTING_LIMITS[k];
    if (!Number.isFinite(n) || n < lo || n > hi) return `«${k}»: нужно число от ${lo} до ${hi}`;
    up.run('s.' + k, String(n));
  }
  return getSettings();
}
function getModes(): Record<string, ItemMode> {
  const out: Record<string, ItemMode> = {};
  for (const r of ddb().prepare('SELECT art, mode FROM dist_mode').all() as any[]) out[r.art] = r.mode;
  return out;
}
function kv(k: string): string | null { return (ddb().prepare('SELECT v FROM dist_setting WHERE k = ?').get(k) as any)?.v ?? null; }
function setKv(k: string, v: string): void { ddb().prepare('INSERT INTO dist_setting (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v); }

/** Товары с Честным знаком — только FBO. Пока список не правили — DEFAULT_CHZ. */
export function getChz(): string[] {
  try { const v = JSON.parse(kv('chz') ?? 'null'); if (Array.isArray(v)) return v.map(String); }
  catch (e) { console.warn('[dist] список Честного знака не прочитан:', (e as Error).message); }
  return DEFAULT_CHZ;
}
function setChz(v: unknown): string[] | string {
  const list = (Array.isArray(v) ? v : String(v ?? '').split(/[\n,;]+/)).map(x => String(x).trim()).filter(Boolean);
  if (list.length > 300) return 'слишком длинный список (больше 300 артикулов)';
  const uniq = [...new Map(list.map(x => [x.toUpperCase(), x])).values()];
  setKv('chz', JSON.stringify(uniq));
  return uniq;
}
/** Архив раздела «Цены» (общая память интерфейса): эти карточки не продаём. */
function priceArchive(mp: 'ozon' | 'wb'): Set<string> {
  try { return new Set((JSON.parse(getUiState().state[`avtovibe_archived_skus_prices-${mp}`] || '[]') as string[]).map(x => String(x).trim().toUpperCase())); }
  catch (e) { console.warn(`[dist] архив «Цен» ${mp} не прочитан:`, (e as Error).message); return new Set(); }
}

// ─── Сбор данных и расчёт ───────────────────────────────────────────────────
const SHEET_TO_WH: Record<string, WhName> = { 'ФФ Подольск': 'ФФ Подольск', 'ФФ СПБ': 'ФФ СПБ', 'ФФ Уфа': 'ФФ Уфа', 'Склад Уфа': 'Склад Уфа' };

type Built = { result: DistResult; fboAt: string; failed: string[]; builtAt: number };
let last: Built | null = null;
let building: Promise<Built> | null = null;

/** Собрать входные данные из снимка «Остатков» и таблицы «Склад». Отдельно — для проверки на живых данных. */
export async function collectInputs(D: FboBundle, failed: string[]): Promise<ArticleInput[]> {
  const oz = buildOzon(D), wb = buildWb(D);
  const macro = new Map(D.ozClusters.map(c => [c.name, c.macro]));
  const map = new Map<string, ArticleInput>();
  const get = (art: string): ArticleInput => {
    const k = art.trim();
    let a = map.get(k.toUpperCase());
    if (!a) {
      a = {
        art: k, name: '', weightKg: null, cost: null, barcode: '',
        ozon: { clusters: {} }, wb: { regions: {}, fbo: 0, going: 0 },
        fbs: Object.fromEntries(WH_NAMES.map(w => [w, { stock: 0, way: 0 }])) as ArticleInput['fbs'],
        active: { ozon: true, wb: true }, chz: false,
      };
      map.set(k.toUpperCase(), a);
    }
    return a;
  };
  const cl = (a: ArticleInput, c: string) => (a.ozon.clusters[c] ??= { o30: 0, o7: 0, fbo: 0, going: 0, macro: macro.get(c) ?? null });

  for (const o of oz.orders) { const c = cl(get(o.art), o.key); c.o30 += o.q; if (o.w7) c.o7 += o.q; }
  for (const r of oz.stock) cl(get(r.art), r.cluster).fbo += r.q;
  for (const s of oz.supplies) {
    if (s.status.kind === 'done' || s.status.inStock) continue;
    for (const i of s.items) cl(get(i.art), s.cluster).going += i.q;
  }
  // Возвраты покупателей в пути (14.12.2026, владелец: возвратов ~20 %, брака 1–3 %): вернутся на склад
  // площадки — считаем как «едет», за вычетом брака. Что едет к нам — склад заранее не известен, только в сноске.
  let retWb = 0, retOz = 0, retUs = 0;
  for (const [art, r] of returnsInWay(D)) {
    const a = get(art);
    if (r.wb > 0) { a.wb.ret = (a.wb.ret ?? 0) + r.wb * RETURN_GOOD; retWb += r.wb; }
    for (const [c, q] of Object.entries(r.ozon)) { const x = cl(a, c); x.ret = (x.ret ?? 0) + q * RETURN_GOOD; retOz += q; }
    if (r.toUs > 0) { a.retToUs = (a.retToUs ?? 0) + r.toUs * RETURN_GOOD; retUs += r.toUs; }
  }
  if (!D.ozReturns) failed.push('возвраты покупателей Ozon в пути ещё не собраны — учтём со следующего снимка «Остатков»');
  if (retWb + retOz + retUs > 0) failed.push(`учтены возвраты покупателей в пути: на склады WB ${retWb} шт., на склады Ozon ${retOz} шт., к нам ${retUs} шт. (брак ${Math.round((1 - RETURN_GOOD) * 100)} % не считаем)`);
  for (const o of wb.orders) { const a = get(o.art); const r = (a.wb.regions[o.key] ??= { o30: 0, o7: 0 }); r.o30 += o.q; if (o.w7) r.o7 += o.q; }
  for (const r of wb.stock) get(r.art).wb.fbo += r.q;
  for (const s of wb.supplies) {
    if (s.status.kind === 'done' || s.status.kind === 'idle') continue;   // черновик без даты — не едет
    for (const i of s.items) get(i.art).wb.going += i.q;
  }

  const sheet = await getStockSheet();
  if (sheet.error) failed.push(`таблица «Склад»: ${sheet.error}`);
  let krasnodar = 0;
  for (const it of Object.values(sheet.items)) {
    const a = get(it.article);
    if (it.barcode && !a.barcode) a.barcode = it.barcode;
    for (const [sh, v] of Object.entries(it.wh)) {
      const wh = SHEET_TO_WH[sh];
      if (wh) { a.fbs[wh].stock += Math.max(0, v.stock); a.fbs[wh].way += Math.max(0, v.transit); }
      else if (/краснодар/i.test(sh)) krasnodar += Math.max(0, v.stock);
    }
  }
  if (krasnodar > 0) failed.push(`на ФФ Краснодар лежит ${krasnodar} шт. — склад не в работе, в расчёт не входит`);

  const info = await readProductInfo(failed);
  const ozName = new Map(D.ozProducts.map(p => [p.art.toUpperCase(), p.name]));
  const wbName = new Map(D.wbCards.map(c => [c.art.toUpperCase(), c.name]));
  for (const a of map.values()) {
    const inf = info.get(purchaseKey(a.art));
    a.weightKg = inf?.weightG ? inf.weightG / 1000 : null;
    a.cost = inf?.landed ? inf.landed : null;
    a.name = inf?.name || ozName.get(a.art.toUpperCase()) || wbName.get(a.art.toUpperCase()) || a.art;
  }
  // «Цены»: товар продаём на площадке, только если он есть в её каталоге и не убран в архив «Цен».
  // Каталог не пришёл — не гадаем, считаем всё живым (и говорим об этом).
  const ozCat = new Set(D.ozProducts.map(p => p.art.trim().toUpperCase()));
  const wbCat = new Set(D.wbCards.map(c => c.art.trim().toUpperCase()));
  if (!ozCat.size) failed.push('каталог Ozon не получен — фильтр по «Ценам» для Ozon не применён');
  if (!wbCat.size) failed.push('карточки WB не получены — фильтр по «Ценам» для WB не применён');
  const ozArch = priceArchive('ozon'), wbArch = priceArchive('wb');
  const chz = new Set(getChz().map(x => x.toUpperCase()));
  for (const a of map.values()) {
    const k = a.art.toUpperCase();
    a.active = { ozon: (!ozCat.size || ozCat.has(k)) && !ozArch.has(k), wb: (!wbCat.size || wbCat.has(k)) && !wbArch.has(k) };
    a.chz = chz.has(k);
  }
  // Без спроса и без остатков на своих складах товар в расчёте не нужен.
  return [...map.values()].filter(a => Object.values(a.ozon.clusters).some(c => c.o30 > 0) || Object.values(a.wb.regions).some(r => r.o30 > 0));
}

async function build(): Promise<Built> {
  const failed: string[] = [];
  const fbo = await getFbo();
  if (!fbo.data) throw new Error('снимок «Остатков» ещё не собран — попробуйте через несколько минут');
  if (fbo.ageMin !== null && fbo.ageMin > 6 * 60) failed.push(`снимок «Остатков» старый: ${Math.round(fbo.ageMin / 60)} ч`);
  for (const n of fbo.data.notes ?? []) failed.push(n);
  const inputs = await collectInputs(fbo.data, failed);
  const result = distribute(inputs, getSettings(), getModes());
  return { result, fboAt: fbo.data.at, failed, builtAt: now() };
}

/** Последний расчёт; пересчёт — если старше 30 мин, снимок «Остатков» обновился или force. */
export async function getResult(force = false): Promise<Built> {
  const fresh = last && now() - last.builtAt < 30 * 60_000;
  if (!force && fresh) {
    const f = await getFbo().catch(() => null);
    if (!f?.data || f.data.at === last!.fboAt) return last!;
  }
  if (!building) building = build().then(b => { last = b; return b; }).finally(() => { building = null; });
  return building;
}

// ─── ИИ: проверка и пояснения ───────────────────────────────────────────────
type AiReview = { at: number; fboAt: string; summary: string; notes: Record<string, string>; warnings: string[]; error?: string };
let aiRunning: Promise<AiReview> | null = null;

function aiStored(): AiReview | null { try { return JSON.parse(kv('ai') ?? 'null'); } catch { return null; } }

const AI_SYSTEM = `Ты — логист продавца на Ozon и Wildberries. Тебе дают готовый расчёт распределения товара (программа уже посчитала количества по правилам). Твоя задача — проверить расчёт глазами опытного логиста и коротко объяснить менеджеру, что и почему отправить.
Правила бизнеса: свои склады — «ФФ Подольск» (Ozon и WB, сюда приходят все грузы из Китая), «ФФ СПБ» (Ozon и WB), «ФФ Уфа» (только WB), «Склад Уфа» (только Ozon). Дорогие и тяжёлые товары на FBO не отправляем — только FBS. Поставка на FBO, которая не угадала со складом, портит логистику: сомнительный спрос (мало заказов, разовый всплеск) — повод уменьшить или отложить.
Не придумывай цифры и не меняй количества — только оценивай. Пиши по-русски, просто, без терминов. Ответ — строго JSON:
{"summary":"2–4 предложения: главное на сегодня","notes":{"<ключ предложения>":"1–2 предложения: почему стоит отправить или в чём сомнение"},"warnings":["короткие предупреждения: странные цифры, риск затоварить FBO, чего не хватает и надо закупить"]}`;

function aiInput(r: DistResult): string {
  const props = r.proposals.slice(0, 25).map(p => ({
    key: p.key, куда: proposalTitle(p), штук: p.qty, вес_кг: p.weightKg, мин_дней_до_нуля: p.minDays,
    товары: p.lines.slice(0, 8).map(l => `${l.art}: ${l.qty} шт (нужно ${l.need}, спрос ${l.rate}/день, хватит на ${l.daysLeft} дн, ${l.weightKg ?? '?'} кг)`),
  }));
  const short = r.shortages.slice(0, 20).map(s => `${s.art} → ${s.where}: не хватает ${s.missing} шт, хватит на ${s.daysLeft} дн`);
  const fbsOnly = r.items.filter(i => !i.fbo && (i.rate.ozon + i.rate.wb) >= 0.5).slice(0, 15).map(i => `${i.art}: ${i.why}, спрос Ozon ${i.rate.ozon}/день, WB ${i.rate.wb}/день`);
  return JSON.stringify({ настройки: r.settings, предложения: props, не_хватает: short, только_FBS_с_хорошим_спросом: fbsOnly });
}

export function runAi(b: Built): Promise<AiReview> {
  if (aiRunning) return aiRunning;
  aiRunning = (async () => {
    const base: AiReview = { at: now(), fboAt: b.fboAt, summary: '', notes: {}, warnings: [] };
    if (!b.result.proposals.length && !b.result.shortages.length) { base.summary = 'Сегодня отправлять нечего: запасов везде хватает.'; setKv('ai', JSON.stringify(base)); return base; }
    try {
      const { text } = await callAnthropic({
        agent: 'distribution', system: AI_SYSTEM, max_tokens: 1800,
        messages: [{ role: 'user', content: aiInput(b.result) }],
      });
      const m = text.match(/\{[\s\S]*\}/);
      const j = m ? JSON.parse(m[0]) : null;
      if (!j || typeof j.summary !== 'string') throw new Error('ИИ ответил не по формату');
      const keys = new Set(b.result.proposals.map(p => p.key));
      for (const [k, v] of Object.entries(j.notes ?? {})) if (keys.has(k) && typeof v === 'string') base.notes[k] = v.slice(0, 400);
      base.summary = j.summary.slice(0, 900);
      base.warnings = (Array.isArray(j.warnings) ? j.warnings : []).filter((w: unknown) => typeof w === 'string').slice(0, 8).map((w: string) => w.slice(0, 300));
    } catch (e) {
      base.error = `ИИ не ответил: ${(e as Error).message}`.slice(0, 300);
      console.warn('[dist] проверка ИИ:', base.error);
    }
    setKv('ai', JSON.stringify(base));
    return base;
  })().finally(() => { aiRunning = null; });
  return aiRunning;
}

// ─── Заявки ─────────────────────────────────────────────────────────────────
export type ReqView = {
  id: number; kind: string; mp: string | null; from: string; to: string; macro: number | null;
  lines: { art: string; qty: number; barcode: string; name: string }[]; qty: number;
  mode: ReqMode; params: ReqParams; status: ReqStatus; note: string | null; ext: Record<string, any>;
  createdBy: string; createdAt: number; updatedAt: number;
  events: { ts: number; level: string; text: string }[];
};
function view(r: any, withEvents = true): ReqView {
  const lines = JSON.parse(r.lines);
  return {
    id: r.id, kind: r.kind, mp: r.mp, from: r.src, to: r.dst, macro: r.macro, lines, qty: lines.reduce((s: number, l: any) => s + l.qty, 0),
    mode: r.mode, params: JSON.parse(r.params), status: r.status, note: r.note, ext: JSON.parse(r.ext || '{}'),
    createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
    events: withEvents ? (ddb().prepare('SELECT ts, level, text FROM dist_event WHERE req_id = ? ORDER BY id DESC LIMIT 30').all(r.id) as any[]) : [],
  };
}
export function listRequests(limit = 60): ReqView[] {
  return (ddb().prepare('SELECT * FROM dist_req ORDER BY id DESC LIMIT ?').all(limit) as any[]).map(r => view(r));
}
function getReq(id: number): any { return ddb().prepare('SELECT * FROM dist_req WHERE id = ?').get(id); }
function setReq(id: number, patch: { status?: ReqStatus; note?: string | null; ext?: Record<string, any>; next_at?: number }): void {
  const r = getReq(id); if (!r) return;
  const ext = patch.ext ? { ...JSON.parse(r.ext || '{}'), ...patch.ext } : JSON.parse(r.ext || '{}');
  ddb().prepare('UPDATE dist_req SET status = ?, note = ?, ext = ?, next_at = ?, updated_at = ? WHERE id = ?')
    .run(patch.status ?? r.status, patch.note === undefined ? r.note : patch.note, JSON.stringify(ext), patch.next_at ?? r.next_at, now(), id);
}

function normParams(p: any, mp: string | null): ReqParams | string {
  const d = (v: any) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const out: ReqParams = { dateFrom: d(p?.dateFrom), dateTo: d(p?.dateTo) };
  if (out.dateFrom && out.dateTo && out.dateFrom > out.dateTo) return 'дата «с» позже даты «по»';
  if (mp === 'wb') {
    out.points = Array.isArray(p?.points) ? p.points.map(String).filter(Boolean).slice(0, 12) : [];
    out.types = Array.isArray(p?.types) ? p.types.map(String).filter(Boolean).slice(0, 3) : [];
    out.marginPp = Math.max(0, Math.min(50, Number(p?.marginPp) || 0));
  }
  return out;
}

export async function createRequest(b: any, who: string): Promise<ReqView | string> {
  const built = await getResult();
  const p: Proposal | undefined = built.result.proposals.find(x => x.key === String(b?.key ?? ''));
  if (!p) return 'предложение устарело — обновите страницу';
  const lines = cleanLines(b?.lines ?? p.lines);
  if (typeof lines === 'string') return lines;
  const mode: ReqMode = b?.mode === 'noslot' ? 'noslot' : 'slot';
  const params = normParams(b?.params ?? {}, p.mp);
  if (typeof params === 'string') return params;
  // Одна открытая заявка на направление — защита от двойного нажатия (едущее перемещение не мешает новому:
  // его товар уже в «В пути» таблицы, и расчёт его учёл).
  const openSt = REQ_OPEN.filter(s => s !== 'shipped');
  const dup = ddb().prepare(`SELECT id FROM dist_req WHERE kind = ? AND src = ? AND dst = ? AND status IN (${openSt.map(() => '?').join(',')})`).get(p.kind, p.from, p.to, ...openSt) as any;
  if (dup) return `по этому направлению уже есть открытая заявка №${dup.id}`;
  // Лимит Ozon — 500 черновиков в сутки, заявка в поиске слота пересоздаёт черновик ~48 раз в сутки (диспетчер API 13.12).
  if (p.kind === 'ozon-fbo' && mode === 'slot') {
    const n = (ddb().prepare("SELECT COUNT(*) AS n FROM dist_req WHERE mp = 'ozon' AND mode = 'slot' AND status IN ('queued', 'creating', 'hunting')").get() as any).n;
    if (n >= OZ_MAX_HUNTING) return `уже ${n} заявок Ozon ищут слот — больше ${OZ_MAX_HUNTING} одновременно нельзя (лимит Ozon на черновики). Дождитесь или отмените одну.`;
  }
  if (p.kind === 'ozon-fbo' && !getDropoffs()[p.from]) return `не выбрана точка отгрузки Ozon для «${p.from}» — выберите её в настройках вкладки`;
  const status: ReqStatus = p.kind === 'move' ? 'sent' : 'queued';
  const r = ddb().prepare(`INSERT INTO dist_req (kind, mp, src, dst, macro, lines, mode, params, status, note, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    p.kind, p.mp, p.from, p.to, p.macro, JSON.stringify(lines), mode, JSON.stringify(params), status,
    p.kind === 'move' ? 'записываю в таблицу «Склад»…' : p.mp === 'wb' ? 'ждёт агента на Mac' : 'сервер начнёт в течение 5 минут',
    who, now(), now(),
  );
  const id = Number(r.lastInsertRowid);
  event(id, 'info', `${who} создал(а) заявку: ${proposalTitle(p)}, ${lines.reduce((s, l) => s + l.qty, 0)} шт${p.kind === 'move' ? '' : `, ${mode === 'slot' ? 'сразу искать слот' : 'без слота'}`}`);
  if (p.kind === 'move') await sheetWrite(id);
  return view(getReq(id));
}

// ─── Перемещения: таблица «Склад» ───────────────────────────────────────────
// Как вносил кладовщик (история «Отгрузки» с 04.11 по 10.12.2026): строка на артикул — A дата, B артикул,
// C кол-во, D куда (имя листа склада), E пометка, F пусто, G откуда. Формулы листов сами уменьшают остаток
// отправителя и показывают «В пути» у получателя; получатель пересчитывает и вносит «Поставку» в «Приемку».
// Новые строки — сверху (после 19-й), как у Baloo. Пишем вне минут Baloo и проверяем, что строки на месте.
const SKLAD_ID = () => (process.env.SKLAD_SHEET_ID || '').trim();
const marker = (id: number) => `Заявка №${id} с сайта`;
const sheetSerial = (ms: number) => Math.floor((ms + 3 * 3600_000) / 864e5) + 25569;   // дата МСК → число дня Google

async function markerRows(id: number): Promise<number[]> {
  const { readSheetRange } = await import('./googleSheetsApi');
  const col = await readSheetRange(SKLAD_ID(), `'Отгрузка'!E20:E12000`);
  const m = marker(id), out: number[] = [];
  col.forEach((r, i) => { if (String(r?.[0] ?? '').startsWith(m)) out.push(19 + i); });   // 0-based индекс строки
  return out;
}
async function deleteMarkerRows(id: number, sid: number): Promise<number> {
  const { sheetBatchUpdate } = await import('./googleSheetsApi');
  await avoidBusyMinutes();
  const rows = await markerRows(id);
  if (!rows.length) return 0;
  // Снизу вверх — индексы верхних не сдвигаются.
  await sheetBatchUpdate(SKLAD_ID(), rows.sort((a, b) => b - a).map(i => ({ deleteDimension: { range: { sheetId: sid, dimension: 'ROWS', startIndex: i, endIndex: i + 1 } } })));
  return rows.length;
}

/** Записать строки перемещения в «Отгрузку». Ошибка не роняет заявку: видна на экране, есть кнопка «Записать ещё раз». */
async function sheetWrite(id: number): Promise<void> {
  const r = getReq(id);
  if (!r) return;
  const lines: { art: string; qty: number }[] = JSON.parse(r.lines);
  try {
    if (!SKLAD_ID()) throw new Error('не задана таблица «Склад» (SKLAD_SHEET_ID)');
    const { sheetIdByTitle, sheetBatchUpdate } = await import('./googleSheetsApi');
    const sid = await sheetIdByTitle(SKLAD_ID(), 'Отгрузка');
    const note = `${marker(id)} (${r.created_by})`;
    const rows = lines.map(l => ({
      values: [
        { userEnteredValue: { numberValue: sheetSerial(r.created_at) }, userEnteredFormat: { numberFormat: { type: 'DATE', pattern: 'dd.mm.yyyy' } } },
        { userEnteredValue: { stringValue: l.art } },
        { userEnteredValue: { numberValue: l.qty } },
        { userEnteredValue: { stringValue: r.dst } },
        { userEnteredValue: { stringValue: note } },
        {},
        { userEnteredValue: { stringValue: r.src } },
      ],
    }));
    for (let attempt = 1; ; attempt++) {
      if ((await markerRows(id)).length) await deleteMarkerRows(id, sid);   // остатки прошлой неудачной попытки
      await avoidBusyMinutes();
      await sheetBatchUpdate(SKLAD_ID(), [
        { insertDimension: { range: { sheetId: sid, dimension: 'ROWS', startIndex: 19, endIndex: 19 + rows.length }, inheritFromBefore: false } },
        { updateCells: { start: { sheetId: sid, rowIndex: 19, columnIndex: 0 }, rows, fields: 'userEnteredValue,userEnteredFormat.numberFormat' } },
      ]);
      const got = (await markerRows(id)).length;
      if (got === rows.length) break;
      if (attempt >= 2) throw new Error(`в «Отгрузке» нашлось ${got} строк из ${rows.length} — проверьте лист руками`);
      event(id, 'warn', `в «Отгрузке» нашлось ${got} строк из ${rows.length} (таблицу правили в ту же секунду) — пишу ещё раз`);
    }
    setReq(id, { note: 'записано в «Отгрузку» таблицы «Склад» — склад собирает', ext: { sheet: { ok: true, rows: rows.length, at: now() } } });
    event(id, 'info', `в «Отгрузку» таблицы «Склад» записано ${rows.length} строк (пометка «${marker(id)}»): остаток «${r.src}» уменьшен, у «${r.dst}» товар в пути`);
  } catch (e) {
    const msg = (e as Error).message.slice(0, 300);
    setReq(id, { note: `в таблицу не записано: ${msg}`, ext: { sheet: { ok: false, error: msg, at: now() } } });
    event(id, 'error', `в таблицу «Склад» не записано: ${msg}`);
  }
}

// Приёмку смотрим не чаще раза в 30 минут и только когда есть едущие перемещения.
let movesCheckedAt = 0;
export async function trackMoves(force = false): Promise<void> {
  const open = ddb().prepare("SELECT * FROM dist_req WHERE kind = 'move' AND status IN ('sent', 'shipped')").all() as any[];
  if (!open.length || (!force && now() - movesCheckedAt < 30 * 60_000)) return;
  movesCheckedAt = now();
  try {
    const { readSheetRange } = await import('./googleSheetsApi');
    const rows = await readSheetRange(SKLAD_ID(), `'Приемка'!A20:G12000`);
    const receipts: { day: string; art: string; qty: number; wh: string }[] = [];
    for (const x of rows) {
      if (String(x?.[4] ?? '').trim() !== 'Поставка' || String(x?.[3] ?? '').trim() !== '') continue;   // как формула «В пути»
      const serial = Number(x?.[0]);
      if (!Number.isFinite(serial) || serial < 40000) continue;
      receipts.push({ day: new Date((serial - 25569) * 864e5).toISOString().slice(0, 10), art: String(x?.[1] ?? ''), qty: Number(x?.[2]) || 0, wh: String(x?.[6] ?? '').trim() });
    }
    const day = (ms: number) => new Date(ms + 3 * 3600_000).toISOString().slice(0, 10);
    const got = allocateReceipts(open.map(r => ({ id: r.id, to: r.dst, day: day(r.created_at), lines: JSON.parse(r.lines) })), receipts);
    for (const r of open) {
      const g = got.get(r.id) ?? {};
      const lines: { art: string; qty: number }[] = JSON.parse(r.lines);
      const total = lines.reduce((s, l) => s + l.qty, 0);
      const have = lines.reduce((s, l) => s + Math.min(l.qty, g[l.art] ?? 0), 0);
      const prev = JSON.parse(r.ext || '{}').got ?? {};
      if (JSON.stringify(prev) === JSON.stringify(g)) continue;
      if (have >= total) {
        setReq(r.id, { status: 'received', note: `«${r.dst}» принял всё: ${have} шт`, ext: { got: g, receivedAt: now() } });
        event(r.id, 'info', `«${r.dst}» внёс приёмку в таблицу: принято ${have} из ${total} шт — перемещение закрыто`);
      } else {
        const miss = lines.filter(l => (g[l.art] ?? 0) < l.qty).map(l => `${l.art} ${g[l.art] ?? 0}/${l.qty}`).join(', ');
        setReq(r.id, { status: 'shipped', note: `принято ${have} из ${total} шт — ждём остальное: ${miss}`.slice(0, 300), ext: { got: g } });
        event(r.id, 'info', `«${r.dst}» принял часть: ${have} из ${total} шт`);
      }
    }
  } catch (e) { console.warn('[dist] приёмка перемещений не прочитана:', (e as Error).message); }
}

async function commandRequest(id: number, cmd: string, who: string): Promise<ReqView | string> {
  const r = getReq(id);
  if (!r) return 'заявка не найдена';
  if (cmd === 'cancel') {
    if (!REQ_OPEN.includes(r.status)) return 'заявка уже закрыта';
    if (r.kind === 'move' && r.status === 'shipped') return 'товар уже уехал — отменить нельзя; когда склад примет, заявка закроется сама (или «Закрыть»)';
    // Перемещение: убрать свои строки из «Отгрузки», иначе остаток отправителя так и останется уменьшенным.
    if (r.kind === 'move' && SKLAD_ID()) {
      try {
        const { sheetIdByTitle } = await import('./googleSheetsApi');
        const n = await deleteMarkerRows(id, await sheetIdByTitle(SKLAD_ID(), 'Отгрузка'));
        if (n) event(id, 'info', `из «Отгрузки» таблицы «Склад» убрано ${n} строк заявки`);
      } catch (e) {
        const msg = (e as Error).message.slice(0, 200);
        event(id, 'error', `строки из «Отгрузки» не убраны: ${msg}`);
        return `не получилось убрать строки из таблицы «Склад»: ${msg}. Заявка не отменена — удалите строки «${marker(id)}» в «Отгрузке» руками или повторите.`;
      }
    }
    setReq(id, { status: 'cancelled', note: `отменил(а) ${who}` });
    event(id, 'info', `${who} отменил(а) заявку`);
    // Связанное задание «Таймслотов» тоже останавливаем.
    const hunt = JSON.parse(r.ext || '{}').huntId;
    if (hunt) void import('./timeslots').then(ts => ts.commandHunt(Number(hunt), 'cancel', who)).catch(e => console.warn('[dist] отмена задания:', (e as Error).message));
  } else if (cmd === 'retry') {
    if (!['need_human', 'failed'].includes(r.status)) return 'повторить можно только остановленную заявку';
    setReq(id, { status: 'queued', note: `повтор: ${who}`, next_at: 0 });
    event(id, 'info', `${who} запустил(а) заявку заново`);
  } else if (cmd === 'shipped') {
    if (r.kind !== 'move' || r.status !== 'sent') return 'отметка «отгружено» — только для перемещения';
    setReq(id, { status: 'shipped', note: `отгрузил «${r.src}» (отметил(а) ${who}) — ждём приёмку «${r.dst}»`, ext: { shippedAt: now() } });
    event(id, 'info', `${who}: склад отгрузил`);
  } else if (cmd === 'sheet') {
    if (r.kind !== 'move' || r.status !== 'sent') return 'записать в таблицу можно только перемещение, которое ещё не отгружено';
    event(id, 'info', `${who}: записать в таблицу «Склад» ещё раз`);
    await sheetWrite(id);
  } else if (cmd === 'close') {
    if (r.kind !== 'move' || r.status !== 'shipped') return 'закрыть вручную можно только едущее перемещение';
    setReq(id, { status: 'received', note: `закрыл(а) ${who} вручную` });
    event(id, 'info', `${who} закрыл(а) перемещение вручную (приёмка в таблице не полная или внесена иначе)`);
  } else return 'неизвестная команда';
  return view(getReq(id));
}

// ─── Ozon: создание поставки по API ─────────────────────────────────────────
// Методы и лимиты — docs.ozon.ru, «Черновики поставок» (сверено 13.12.2026):
//   /v1/draft/crossdock/create — черновик живёт 30 мин; 2 раза в минуту, 50 в час, 500 в день;
//   /v2/draft/create/info → склады кластера; /v2/draft/timeslot/info — слоты (до 28 дней вперёд);
//   /v2/draft/supply/create (2/мин, 50/ч) → /v2/draft/supply/create/status → order_id.
const OZ = 'https://api-seller.ozon.ru/';
class OzBusy extends Error {}
const OZ_MAX_HUNTING = 5;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** Окна чужих запусков (диспетчер API 13.12): Baloo каждые 5 мин в :x3:04–:x4:04 и :x8:04–:x9:04, сверка Baloo :16–:18 чётного часа МСК. */
async function avoidBusyMinutes(): Promise<void> {
  for (;;) {
    const d = new Date(Date.now() + 3 * 3600_000);
    const m = d.getUTCMinutes(), s = d.getUTCSeconds(), m5 = m % 5;
    const baloo = (m5 === 3 && s >= 4) || (m5 === 4 && s < 4);
    const sverka = d.getUTCHours() % 2 === 0 && m >= 16 && m < 18;
    if (!baloo && !sverka) return;
    await sleep(15_000);
  }
}
async function oz(path: string, body: unknown): Promise<any> {
  const url = OZ + path;
  await avoidBusyMinutes();
  await gate(url, 0, 60_000);
  const r = await fetch(url, {
    method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(60_000),
    headers: { 'Client-Id': process.env.OZON_CLIENT_ID ?? '', 'Api-Key': process.env.OZON_API_KEY ?? '', 'Content-Type': 'application/json' },
  });
  note(url, r.status, Number(r.headers.get('retry-after')) || undefined);
  const t = await r.text();
  if (r.status === 429) throw new OzBusy('Ozon просит подождать (лимит запросов)');
  if (!r.ok) throw new Error(`${path} → ${r.status} ${t.slice(0, 300)}`);
  try { return JSON.parse(t); } catch { throw new Error(`${path} → не JSON`); }
}
const mskDay = (plus = 0) => new Date(Date.now() + 3 * 3600_000 + plus * 864e5).toISOString().slice(0, 10);

async function ozSkus(arts: string[]): Promise<Map<string, number>> {
  const j = await oz('v3/product/info/list', { offer_id: arts });
  const m = new Map<string, number>();
  for (const it of (j.items ?? [])) if (it?.offer_id && it?.sku) m.set(String(it.offer_id).toUpperCase(), Number(it.sku));
  return m;
}

/** Черновик (новый, если старого нет или ему больше 25 минут) + склад кластера. */
async function ozDraft(r: any, ext: any): Promise<{ draftId: number; whId: number; whName: string } | string> {
  if (ext.draftId && ext.whId && now() - (ext.draftAt ?? 0) < 25 * 60_000) return { draftId: ext.draftId, whId: ext.whId, whName: ext.whName };
  const lines: { art: string; qty: number }[] = JSON.parse(r.lines);
  const skus = await ozSkus(lines.map(l => l.art));
  const miss = lines.filter(l => !skus.has(l.art.toUpperCase())).map(l => l.art);
  if (miss.length) return `у Ozon нет карточки (SKU) для: ${miss.join(', ')}`;
  const drop = getDropoffs()[r.src];
  if (!drop?.id) return `не выбрана точка отгрузки Ozon для «${r.src}»`;
  const c = await oz('v1/draft/crossdock/create', {
    cluster_info: { items: lines.map(l => ({ sku: skus.get(l.art.toUpperCase()), quantity: l.qty })), macrolocal_cluster_id: r.macro },
    deletion_sku_mode: 'PARTIAL',
    delivery_info: { drop_off_warehouse: { warehouse_id: drop.id, warehouse_type: drop.type }, type: 'DROPOFF' },
  });
  const draftId = Number(c.draft_id);
  if (!draftId) return `Ozon не создал черновик: ${JSON.stringify(c.errors ?? c).slice(0, 300)}`;
  event(r.id, 'info', `Ozon: черновик ${draftId} создан`);
  // Готовность черновика — с паузой (у метода лимит «2 в минуту»).
  let info: any = null;
  for (let i = 0; i < 4; i++) {
    await sleep(i ? 31_000 : 5_000);
    info = await oz('v2/draft/create/info', { draft_id: draftId });
    if (info.status === 'SUCCESS' || info.status === 'FAILED') break;
  }
  if (info?.status !== 'SUCCESS') return `черновик не готов: ${info?.status ?? '—'} ${JSON.stringify(info?.errors ?? '').slice(0, 300)}`;
  const whs: any[] = (info.clusters ?? []).flatMap((x: any) => x.warehouses ?? []);
  const ok = whs.filter(w => !/NOT|UNAVAILABLE|BLOCK|DISABLE/i.test(String(w?.availability_status?.state ?? '')))
    .sort((a, b) => (Number(a.total_rank) || 99) - (Number(b.total_rank) || 99));
  const wh = ok[0];
  if (!wh) return `в кластере нет доступного склада: ${whs.map(w => `${w?.storage_warehouse?.name} — ${w?.availability_status?.state}/${w?.availability_status?.invalid_reason}`).join('; ').slice(0, 300)}`;
  const res = { draftId, whId: Number(wh.storage_warehouse.warehouse_id), whName: String(wh.storage_warehouse.name ?? '') };
  setReq(r.id, { ext: { ...res, draftAt: now() } });
  return res;
}

async function ozSupply(r: any, d: { draftId: number; whId: number }, slot: { from: string; to: string } | null): Promise<{ orderId: number } | string> {
  const sel = [{ macrolocal_cluster_id: r.macro, storage_warehouse_id: d.whId }];
  const c = await oz('v2/draft/supply/create', { draft_id: d.draftId, selected_cluster_warehouses: sel, supply_type: 'CROSSDOCK', ...(slot ? { timeslot: { from_in_timezone: slot.from, to_in_timezone: slot.to } } : {}) });
  if ((c.error_reasons ?? []).filter((x: string) => x !== 'UNSPECIFIED').length) return `Ozon отказал: ${c.error_reasons.join(', ')}`;
  for (let i = 0; i < 4; i++) {
    await sleep(i ? 20_000 : 5_000);
    const s = await oz('v2/draft/supply/create/status', { draft_id: d.draftId });
    if (s.status === 'SUCCESS' && s.order_id) return { orderId: Number(s.order_id) };
    if (s.status === 'FAILED') return `Ozon не создал заявку: ${(s.error_reasons ?? []).join(', ')}`;
  }
  return 'Ozon долго создаёт заявку — проверю на следующем круге';
}

/** Один шаг по заявке Ozon. */
async function ozStep(r: any): Promise<void> {
  const ext = JSON.parse(r.ext || '{}');
  const params: ReqParams = JSON.parse(r.params);
  if (r.status === 'queued') { setReq(r.id, { status: 'creating', note: 'создаю черновик в Ozon' }); }
  const d = await ozDraft(r, ext);
  if (typeof d === 'string') { setReq(r.id, { status: 'need_human', note: d }); event(r.id, 'error', d); return; }

  if (r.mode === 'noslot') {
    const s = await ozSupply(r, d, null);
    if (typeof s === 'string') {
      // Без слота Ozon может не принять — тогда предлагаем перейти в поиск слота.
      setReq(r.id, { status: 'need_human', note: `${s}. Ozon, похоже, не создаёт поставку без слота — нажмите «Повторить», выбрав поиск слота.` });
      event(r.id, 'warn', s); return;
    }
    setReq(r.id, { status: 'created', note: `заявка Ozon № ${s.orderId} (склад ${d.whName}), слот не выбран`, ext: { orderId: s.orderId } });
    event(r.id, 'info', `создана заявка Ozon № ${s.orderId} без слота`); return;
  }

  // Поиск слота: окно дат менеджера, но не дальше 28 дней.
  const from = params.dateFrom && params.dateFrom > mskDay(0) ? params.dateFrom : mskDay(0);
  const toMax = mskDay(27);
  const to = params.dateTo && params.dateTo < toMax ? params.dateTo : toMax;
  const t = await oz('v2/draft/timeslot/info', { draft_id: d.draftId, date_from: from, date_to: to, supply_type: 'CROSSDOCK', selected_cluster_warehouses: [{ macrolocal_cluster_id: r.macro, storage_warehouse_id: d.whId }] });
  const daysList: any[] = t?.result?.drop_off_warehouse_timeslots?.days ?? [];
  const slots = daysList.flatMap(x => (x.timeslots ?? []).map((s: any) => ({ from: String(s.from_in_timezone), to: String(s.to_in_timezone) })));
  const tries = (ext.tries ?? 0) + 1;
  if (!slots.length) {
    setReq(r.id, { status: 'hunting', note: `слотов с ${from} по ${to} нет — проверю через 5 минут (проверок: ${tries})`, ext: { tries, lastCheck: now() } });
    if (tries === 1 || tries % 12 === 0) event(r.id, 'info', `слотов нет (${from} — ${to}), ищу дальше`);
    return;
  }
  const slot = slots.sort((a, b) => a.from.localeCompare(b.from))[0];
  event(r.id, 'info', `найден слот ${slot.from.slice(0, 16).replace('T', ' ')} — создаю заявку`);
  const s = await ozSupply(r, d, slot);
  if (typeof s === 'string') { setReq(r.id, { status: 'hunting', note: s, ext: { tries, draftAt: 0 } }); event(r.id, 'warn', s); return; }
  setReq(r.id, { status: 'done', note: `заявка Ozon № ${s.orderId}, слот ${slot.from.slice(0, 16).replace('T', ' ')}, склад ${d.whName}`, ext: { orderId: s.orderId, slot, tries } });
  event(r.id, 'info', `готово: заявка Ozon № ${s.orderId}`);
}

let ozRunning = false;
/** Тик исполнителя Ozon: по одной заявке за раз, все открытые по очереди. Таймер — SLOTS.distOzon (server.ts). */
export async function ozonTick(): Promise<void> {
  if (ozRunning) return;
  ozRunning = true;
  try {
    const open = ddb().prepare("SELECT * FROM dist_req WHERE mp = 'ozon' AND status IN ('queued', 'creating', 'hunting') AND next_at <= ? ORDER BY id").all(now()) as any[];
    for (const r of open) {
      try { await ozStep(r); }
      catch (e) {
        const busy = e instanceof OzBusy || e instanceof GatewayBusy;
        const msg = (e as Error).message;
        setReq(r.id, { note: busy ? 'Ozon просит подождать — продолжу позже' : `сбой: ${msg.slice(0, 200)}`, next_at: now() + (busy ? 10 : 5) * 60_000 });
        event(r.id, busy ? 'warn' : 'error', msg);
      }
    }
  } finally { ozRunning = false; }
}

/** Точки отгрузки Ozon по своим складам: выбор в настройках поверх истории заявок (OZ_DROPOFF_DEFAULT). */
export function getDropoffs(): Record<string, Dropoff> {
  const out: Record<string, Dropoff> = { ...OZ_DROPOFF_DEFAULT } as Record<string, Dropoff>;
  try {
    const v = JSON.parse(kv('ozon.dropoff') ?? 'null');
    if (v && typeof v === 'object') for (const [wh, d] of Object.entries(v as Record<string, any>)) if (d?.id) out[wh] = d;
  } catch (e) { console.warn('[dist] точки отгрузки не прочитаны:', (e as Error).message); }
  return out;
}

// ─── Файлы поставок для складов (формат владельца 14.12.2026) ───────────────
const ddmm = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;

/** Карточки WB из кэша каталога (его раз в 12 ч обновляет cron.ts): предмет, бренд, размер и цвет по баркоду и артикулу. */
async function wbCardInfo(): Promise<{ byBarcode: Map<string, any>; byArt: Map<string, any> }> {
  const body = JSON.stringify({ settings: { cursor: { limit: 100 }, filter: { withPhoto: -1 } } });
  const c = await cacheGet<{ text: string }>(makeUpstreamCacheKey('wb:content', 'POST', 'content/v2/get/cards/list', '', body));
  const byBarcode = new Map<string, any>(), byArt = new Map<string, any>();
  let cards: any[] = [];
  try { cards = JSON.parse(c?.data?.text ?? '{}').cards ?? []; } catch (e) { console.warn('[dist] каталог WB в кэше не читается:', (e as Error).message); }
  for (const k of cards) {
    const color = (k.characteristics ?? []).find((x: any) => /^цвет/i.test(String(x?.name ?? '')))?.value;
    const base = { subject: String(k.subjectName ?? ''), brand: String(k.brand ?? ''), color: Array.isArray(color) ? color.join(', ') : String(color ?? '') };
    byArt.set(String(k.vendorCode ?? '').toUpperCase(), { ...base, size: k.sizes?.length === 1 ? String(k.sizes[0].techSize ?? '') : '' });
    for (const s of (k.sizes ?? [])) for (const b of (s.skus ?? [])) byBarcode.set(String(b), { ...base, size: String(s.techSize ?? '') });
  }
  return { byBarcode, byArt };
}

export async function supplyFile(id: number): Promise<{ name: string; b64: string; text: string } | string> {
  const r = getReq(id);
  if (!r) return 'заявка не найдена';
  if (r.kind === 'move') return 'для перемещений файл не нужен — склад работает по «Отгрузке» таблицы';
  const lines: { art: string; qty: number; barcode: string; name: string }[] = JSON.parse(r.lines);
  const ext = JSON.parse(r.ext || '{}');
  let date = '', where = '', until = '', number = '';

  if (r.kind === 'wb-fbo') {
    const h = ext.huntId ? (await import('./timeslots')).getHunt(Number(ext.huntId)) : null;
    if (h?.result) { date = h.result.date; where = h.result.point; number = h.result.supplyNumber ?? ''; }
    const info = await wbCardInfo();
    const rows: (string | number)[][] = [['Баркод', 'Количество, шт', 'Предмет', 'Артикул поставщика', 'Бренд', 'Размер', 'Цвет']];
    for (const l of lines) {
      const k = info.byBarcode.get(String(l.barcode)) ?? info.byArt.get(l.art.toUpperCase()) ?? {};
      rows.push([String(l.barcode ?? ''), l.qty, k.subject ?? '', l.art, k.brand ?? '', k.size ?? '', k.color ?? '']);
    }
    const d = /^\d{4}-\d{2}-\d{2}/.test(date) ? ddmm(date) : date;
    const name = `Поставка на ${d || 'дату (слот ещё не выбран)'}${where ? ` — ${where}` : ''}.xlsx`.replace(/[\\/:*?"<>|]/g, ' ');
    const text = [`Поставка WB${d ? ` на ${d}` : ''}${where ? `, склад ${where}` : ''}${number ? `, № ${number}` : ''}.`,
      `Отгружает «${r.src}», ${lines.reduce((s, l) => s + l.qty, 0)} шт.`, d ? `Нужно отгрузить до ${d}.` : 'Дату пришлю, как только будет слот.'].join('\n');
    return { name, b64: makeXlsx('Поставка', rows, [16, 14, 22, 24, 14, 10, 14]).toString('base64'), text };
  }

  // Ozon: номер заявки и склад хранения — из Ozon, объём — из характеристик товара (мм → литры).
  if (ext.orderId) {
    try {
      const g = await oz('v3/supply-order/get', { order_ids: [Number(ext.orderId)] });
      const o = g.orders?.[0];
      number = String(o?.order_number ?? ext.orderId);
      where = String(o?.supplies?.[0]?.storage_warehouse?.name ?? ext.whName ?? '');
    } catch (e) { console.warn('[dist] заявка Ozon для файла:', (e as Error).message); number = String(ext.orderId); }
  }
  where ||= String(ext.whName ?? r.dst);
  if (ext.slot?.from) { date = String(ext.slot.from).slice(0, 10); until = String(ext.slot.from).slice(11, 16); }
  const skus = await ozSkus(lines.map(l => l.art));
  const vol = new Map<string, number>();
  try {
    const a = await oz('v4/product/info/attributes', { filter: { offer_id: lines.map(l => l.art), visibility: 'ALL' }, limit: 100 });
    for (const p of (a.result ?? [])) {
      const u = String(p.dimension_unit ?? 'mm');
      const k = u === 'cm' ? 1e3 : u === 'in' ? 61.024 : 1e6;   // куб. единиц в литре
      const v = (Number(p.depth) || 0) * (Number(p.width) || 0) * (Number(p.height) || 0) / k;
      if (v > 0) vol.set(String(p.offer_id).toUpperCase(), v);
    }
  } catch (e) { console.warn('[dist] размеры товаров Ozon для файла:', (e as Error).message); }
  const rows: (string | number | null)[][] = [['Номер поставки', 'Склад хранения', 'Ozon ID', 'Артикул', 'Наименование товара', 'В поставке (шт)', 'Объём (л)']];
  for (const l of lines) {
    const v = vol.get(l.art.toUpperCase());
    rows.push([number || 'ещё не создана', where, skus.get(l.art.toUpperCase()) ?? '', l.art, l.name, l.qty, v ? Math.round(v * l.qty * 100) / 100 : null]);
  }
  const d = date ? ddmm(date) : '';
  const name = `Поставка на ${d || 'дату (слот ещё не выбран)'} — Ozon ${where}.xlsx`.replace(/[\\/:*?"<>|]/g, ' ');
  const drop = getDropoffs()[r.src];
  const text = [`Поставка Ozon${d ? ` на ${d}` : ''}, склад ${where}${number ? `, № ${number}` : ''}.`,
    `Отгружает «${r.src}», ${lines.reduce((s, l) => s + l.qty, 0)} шт.${drop ? ` Везти на точку отгрузки ${drop.name}.` : ''}`,
    d ? `Нужно отгрузить ${d}${until ? ` к ${until}` : ''}.` : 'Дату пришлю, как только будет слот.'].join('\n');
  return { name, b64: makeXlsx('Поставка', rows, [18, 26, 14, 24, 48, 16, 12]).toString('base64'), text };
}

// ─── Мэй: отправка складу и контроль (14.12.2026) ───────────────────────────
// Сайт кладёт задание в папку, служба Мэй (/opt/ff-inventory/supplies.py) забирает, шлёт в чат склада
// и пишет ход дел в st/<id>.json. Папка av-data не затирается выкладкой.
const MEI_DIR = process.env.MEI_SUPPLY_DIR || join(process.cwd(), 'av-data', 'mei');
const MEI_GROUPS = ['ФФ Подольск', 'Склад Уфа', 'ФФ СПБ', 'ФФ Уфа'];
function writeAtomic(path: string, data: string | Buffer): void {
  const tmp = path + '.tmp';
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}
const mskInput = (ms: number) => new Date(ms + 3 * 3600_000).toISOString().slice(0, 16);

/** Черновик сообщения складу: для поставки — подпись к файлу, для перемещения — список товаров. */
export async function meiDraft(id: number): Promise<{ text: string; deadline: string } | string> {
  const r = getReq(id);
  if (!r) return 'заявка не найдена';
  const ext = JSON.parse(r.ext || '{}');
  if (r.kind === 'move') {
    const lines: { art: string; qty: number }[] = JSON.parse(r.lines);
    const text = [`Перемещение №${r.id}: «${r.src}» → «${r.dst}», ${lines.reduce((s, l) => s + l.qty, 0)} шт.`,
      ...lines.map(l => `• ${l.art} — ${l.qty} шт`),
      'Строки уже в «Отгрузке» таблицы «Склад» с пометкой «Заявка №' + r.id + ' с сайта». Отправить через Magic Trans.'].join('\n');
    return { text, deadline: mskInput(Date.now() + 2 * 864e5).slice(0, 10) + 'T18:00' };
  }
  const f = await supplyFile(id);
  if (typeof f === 'string') return f;
  let deadline = '';
  if (ext.slot?.from) deadline = String(ext.slot.from).slice(0, 16);
  else if (ext.huntId) {
    const h = (await import('./timeslots')).getHunt(Number(ext.huntId));
    if (h?.result?.date && /^\d{4}-\d{2}-\d{2}/.test(h.result.date)) deadline = h.result.date.slice(0, 10) + 'T10:00';
  }
  return { text: f.text, deadline };
}

export async function meiSend(id: number, b: any, who: string): Promise<ReqView | string> {
  const r = getReq(id);
  if (!r) return 'заявка не найдена';
  if (!MEI_GROUPS.includes(r.src)) return `у склада «${r.src}» нет чата с Мэй`;
  if (!REQ_OPEN.includes(r.status) && r.status !== 'done') return 'заявка закрыта';
  const text = String(b.text ?? '').trim().slice(0, 3000);
  if (text.length < 10) return 'напишите сообщение складу';
  const deadline = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(b.deadline ?? '')) ? String(b.deadline) : null;
  if (!deadline) return 'укажите, до какого времени склад должен отгрузить';
  mkdirSync(join(MEI_DIR, 'out'), { recursive: true });
  let file: string | null = null;
  if (r.kind !== 'move') {
    const f = await supplyFile(id);
    if (typeof f === 'string') return f;
    // имя файла в чате — как у менеджера: «Поставка на <дата> — <склад>.xlsx»
    mkdirSync(join(MEI_DIR, 'out', String(id)), { recursive: true });
    file = `out/${id}/${f.name.replace(/[^\p{L}\p{N} .,—-]/gu, ' ')}`;
    writeAtomic(join(MEI_DIR, file), Buffer.from(f.b64, 'base64'));
  }
  const ext = JSON.parse(r.ext || '{}');
  const rev = Date.now();
  const job = { id: String(id), rev, group: r.src, test: b.test !== false, text, deadline, file, by: who,
    title: proposalTitle({ kind: r.kind, from: r.src, to: r.dst }), number: String(ext.orderId ?? '') };
  writeAtomic(join(MEI_DIR, 'out', `${id}.json`), JSON.stringify(job));
  setReq(id, { ext: { mei: { rev, test: job.test, deadline, by: who, at: now(), status: 'queued', seen: 0 } } });
  event(id, 'info', `${who}: Мэй отправит ${job.test ? 'пробно — владельцу в личку' : `в чат «${r.src}»`}, отгрузить до ${deadline.replace('T', ' ')}`);
  return view(getReq(id));
}

function meiStop(id: number, who: string): void {
  const p = join(MEI_DIR, 'out', `${id}.json`);
  if (!existsSync(p)) return;
  try {
    const job = JSON.parse(readFileSync(p, 'utf8'));
    writeAtomic(p, JSON.stringify({ ...job, stop: true, stoppedBy: who }));
  } catch (e) { console.warn('[dist] Мэй: снять с контроля не вышло:', (e as Error).message); }
}

/** Ход дел от Мэй → карточка заявки и журнал событий. Перемещение «склад отгрузил» отмечаем сами. */
function meiSync(): void {
  let rows: any[] = [];
  try { rows = ddb().prepare("SELECT * FROM dist_req WHERE ext LIKE '%\"mei\"%'").all() as any[]; }
  catch (e) { console.warn('[dist] Мэй: заявки не прочитаны:', (e as Error).message); return; }
  for (const r of rows) {
    const ext = JSON.parse(r.ext || '{}');
    const m = ext.mei; if (!m) continue;
    const p = join(MEI_DIR, 'st', `${r.id}.json`);
    if (!existsSync(p)) continue;
    let st: any;
    try { st = JSON.parse(readFileSync(p, 'utf8')); } catch (e) { console.warn('[dist] Мэй: статус не читается:', r.id, (e as Error).message); continue; }
    if (st.rev !== m.rev) continue;   // статус от прошлой отправки
    const evs: any[] = st.events ?? [];
    const fresh = evs.slice(m.seen ?? 0);
    for (const e of fresh) ddb().prepare('INSERT INTO dist_event (req_id, ts, level, text) VALUES (?, ?, ?, ?)').run(r.id, Number(e.ts) || now(), e.kind === 'error' ? 'error' : e.kind === 'warn' ? 'warn' : 'info', `Мэй: ${String(e.text).slice(0, 480)}`);
    if (!fresh.length && st.status === m.status) continue;
    const patch: Parameters<typeof setReq>[1] = { ext: { mei: { ...m, status: st.status, seen: evs.length, chat: st.chat_title, sentAt: st.sent_at, ackAt: st.ack_at, shippedAt: st.shipped_at, shipDate: st.ship_date } } };
    if (st.status === 'shipped' && r.kind === 'move' && r.status === 'sent' && !st.test) {
      patch.status = 'shipped'; patch.note = `отгрузил «${r.src}» (написал Мэй в чате) — ждём приёмку «${r.dst}»`;
      patch.ext = { ...patch.ext, shippedAt: now() };
    }
    setReq(r.id, patch);
  }
}

async function dropoffSearch(q: string): Promise<{ id: number; type: string; name: string; address: string }[]> {
  const j = await oz('v1/warehouse/fbo/list', { filter_by_supply_type: ['CREATE_TYPE_CROSSDOCK'], search: q });
  return (j.search ?? []).slice(0, 20).map((w: any) => ({
    id: Number(w.warehouse_id), type: String(w.warehouse_type ?? '').replace(/^WAREHOUSE_TYPE_/, ''), name: String(w.name ?? ''), address: String(w.address ?? ''),
  }));
}

// ─── WB: агент на Mac ───────────────────────────────────────────────────────
/** Заявки WB для агента (уходят в ответе ts-poll). */
export function agentCreates(): { id: number; mode: ReqMode; items: { article: string; barcode: string; qty: number }[] }[] {
  try {
    return (ddb().prepare("SELECT * FROM dist_req WHERE mp = 'wb' AND status IN ('queued', 'creating') ORDER BY id").all() as any[])
      .map(r => ({ id: r.id, mode: r.mode, items: JSON.parse(r.lines).map((l: any) => ({ article: l.art, barcode: l.barcode, qty: l.qty })) }));
  } catch (e) { console.warn('[dist] заявки для агента:', (e as Error).message); return []; }
}

/** Отчёт агента: { id, status: 'creating'|'created'|'need_human'|'failed', draftId?, note? }. */
export async function agentCreateReport(b: any): Promise<{ ok: boolean }> {
  const id = Number(b?.id);
  const r = getReq(id);
  if (!r || r.mp !== 'wb') return { ok: false };
  const note = String(b?.note ?? '').slice(0, 400) || null;
  if (b?.status === 'creating') { setReq(id, { status: 'creating', note: note ?? 'агент создаёт черновик в кабинете WB' }); return { ok: true }; }
  if (b?.status === 'need_human' || b?.status === 'failed') { setReq(id, { status: b.status, note }); event(id, 'error', note ?? 'агент остановился'); return { ok: true }; }
  if (b?.status === 'created' && b?.draftId) {
    setReq(id, { status: r.mode === 'slot' ? 'hunting' : 'created', note: `черновик WB ${String(b.draftId).slice(0, 8)} создан`, ext: { draftId: String(b.draftId) } });
    event(id, 'info', `агент создал черновик WB ${b.draftId}`);
    await linkHunts();
    return { ok: true };
  }
  return { ok: false };
}

/** «Сразу искать слот»: как только черновик WB пришёл на сайт с составом — ставим задание «Таймслотам». */
export async function linkHunts(): Promise<void> {
  let rows: any[] = [];
  try { rows = ddb().prepare("SELECT * FROM dist_req WHERE mp = 'wb' AND status = 'hunting'").all() as any[]; }
  catch (e) { console.warn('[dist] связь с «Таймслотами»:', (e as Error).message); return; }
  if (!rows.length) return;
  const ts = await import('./timeslots');
  for (const r of rows) {
    const ext = JSON.parse(r.ext || '{}');
    if (!ext.draftId) continue;
    if (ext.huntId) {
      const h = ts.getHunt(Number(ext.huntId));
      if (h && ['done', 'failed', 'cancelled'].includes(h.status)) {
        setReq(r.id, { status: h.status === 'done' ? 'done' : h.status === 'cancelled' ? 'cancelled' : 'need_human', note: h.result ? `поставка WB ${h.result.supplyNumber ?? ''}, ${h.result.point}, ${h.result.date}` : h.statusNote ?? null });
      }
      continue;
    }
    const draft = ts.listDrafts('wb').find(d => d.id === ext.draftId);
    if (!draft?.items) continue;                                   // агент ещё не прислал состав
    const p: ReqParams = JSON.parse(r.params);
    const hunt = await ts.createHunt('wb', ext.draftId, {
      points: p.points?.length ? p.points : TS_DEFAULT_POINTS, types: p.types?.length ? p.types : ['Короб'],
      dateFrom: p.dateFrom, dateTo: p.dateTo, marginPp: p.marginPp ?? 0, mode: 'book',
    }, `${r.created_by} (через «Распределение»)`);
    if (typeof hunt === 'string') { setReq(r.id, { status: 'need_human', note: `задание на слот не создано: ${hunt}` }); event(r.id, 'error', hunt); continue; }
    setReq(r.id, { ext: { huntId: hunt.id }, note: `ищет слот (задание «Таймслотов» №${hunt.id})` });
    event(r.id, 'info', `поставлено задание на слот №${hunt.id}`);
  }
}

// ─── Сторож заявок ──────────────────────────────────────────────────────────
// Раз в 5 минут (тот же таймер): заявка остановилась («нужен человек», сбой) или висит без движения дольше 3 часов
// в «ждёт / создаётся» (агент WB молчит, сервер не может достучаться) — одно сообщение в рабочий чат на заявку и причину.
export async function watchRequests(): Promise<void> {
  await trackMoves();
  let rows: any[] = [];
  try { rows = ddb().prepare("SELECT * FROM dist_req WHERE status IN ('need_human', 'failed', 'queued', 'creating', 'sent', 'shipped')").all() as any[]; }
  catch (e) { console.warn('[dist] сторож заявок:', (e as Error).message); return; }
  const { tgSend, tgEscape } = await import('./telegram');
  const { moveCost } = await import('../../shared/distribution');
  for (const r of rows) {
    const ext = JSON.parse(r.ext || '{}');
    const age = now() - r.updated_at;
    const title = proposalTitle({ kind: r.kind, from: r.src, to: r.dst });
    let why: string | null = null, text = '';
    if (r.status === 'need_human' || r.status === 'failed') {
      why = 'stop'; text = `⚠️ Заявка №${r.id} (${tgEscape(title)}) остановилась: ${tgEscape(r.note ?? 'нужен человек')}\nОткройте «Остатки» → «Распределение».`;
    } else if ((r.status === 'queued' || r.status === 'creating') && age > 3 * 3600_000) {
      why = 'stuck'; text = `⏳ Заявка №${r.id} (${tgEscape(title)}) больше 3 часов ждёт ${r.mp === 'wb' ? 'агента на Mac' : 'сервера'}. Проверьте «Остатки» → «Распределение».`;
    } else if (r.status === 'sent' && ext.sheet?.ok === false) {
      why = 'sheet'; text = `⚠️ Перемещение №${r.id} (${tgEscape(title)}) не записалось в таблицу «Склад»: ${tgEscape(ext.sheet.error ?? '')}`;
    } else if (r.status === 'sent' && age > 2 * 864e5) {
      why = 'noship'; text = `⏳ Перемещение №${r.id} (${tgEscape(title)}) третий день не отгружено. Спросите «${tgEscape(r.src)}» и отметьте «Склад отгрузил».`;
    } else if (r.status === 'shipped') {
      const days = (moveCost(r.src, r.dst, 0)?.days ?? 1) + 4;
      if (now() - (ext.shippedAt ?? r.updated_at) > days * 864e5) {
        why = 'noreceive'; text = `⏳ Перемещение №${r.id} (${tgEscape(title)}) едет больше ${days} дней, а «${tgEscape(r.dst)}» не внёс приёмку в таблицу «Склад». ${tgEscape(r.note ?? '')}`;
      }
    }
    if (!why || ext.alerted === why + r.updated_at) continue;
    if (await tgSend(text)) ddb().prepare('UPDATE dist_req SET ext = ? WHERE id = ?').run(JSON.stringify({ ...ext, alerted: why + r.updated_at }), r.id);
  }
}

// ─── HTTP ───────────────────────────────────────────────────────────────────
export async function handleDistribution(req: VercelRequest, res: VercelResponse, rest: string[], who: string): Promise<void> {
  const what = rest[0] ?? '';
  try {
    if (req.method === 'GET' && !what) {
      const b = await getResult();
      let ai = aiStored();
      // Первый просмотр за день после свежего снимка — ИИ проверяет сам (один вызов в сутки, Sol).
      if (!aiRunning && (!ai || ai.fboAt !== b.fboAt) && (!ai || now() - ai.at > 6 * 3600_000)) void runAi(b);
      res.status(200).json({
        ok: true, result: b.result, failed: b.failed, fboAt: b.fboAt, builtAt: b.builtAt,
        ai, aiRunning: !!aiRunning, requests: (meiSync(), listRequests()), dropoffs: getDropoffs(), chz: getChz(),
      });
      return;
    }
    if (req.method !== 'POST') { res.status(405).json({ error: 'method_not_allowed' }); return; }
    const b: any = req.body ?? {};
    if (what === 'recalc') { const x = await getResult(true); void runAi(x); res.status(200).json({ ok: true }); return; }
    if (what === 'ai') { const x = await getResult(); const a = await runAi(x); res.status(200).json({ ok: true, ai: a }); return; }
    if (what === 'settings') {
      if (b.chz !== undefined) {
        const c = setChz(b.chz);
        if (typeof c === 'string') { res.status(400).json({ ok: false, error: c }); return; }
      }
      const s = setSettings(b);
      if (typeof s === 'string') { res.status(400).json({ ok: false, error: s }); return; }
      await getResult(true); res.status(200).json({ ok: true, settings: s }); return;
    }
    if (what === 'mode') {
      const art = String(b.art ?? '').trim(); const mode = String(b.mode ?? '');
      if (!art || !['fbs', 'fbo', 'auto'].includes(mode)) { res.status(400).json({ ok: false, error: 'нужны артикул и отметка' }); return; }
      if (mode === 'auto') ddb().prepare('DELETE FROM dist_mode WHERE art = ?').run(art);
      else ddb().prepare('INSERT INTO dist_mode (art, mode, who, at) VALUES (?, ?, ?, ?) ON CONFLICT(art) DO UPDATE SET mode = excluded.mode, who = excluded.who, at = excluded.at').run(art, mode, who, new Date().toISOString());
      await getResult(true); res.status(200).json({ ok: true }); return;
    }
    if (what === 'request' && !rest[1]) {
      const r = await createRequest(b, who);
      if (typeof r === 'string') { res.status(400).json({ ok: false, error: r }); return; }
      res.status(200).json({ ok: true, request: r }); return;
    }
    if (what === 'mei-draft' && rest[1]) {
      const f = await meiDraft(Number(rest[1]));
      if (typeof f === 'string') { res.status(400).json({ ok: false, error: f }); return; }
      res.status(200).json({ ok: true, ...f }); return;
    }
    if (what === 'mei' && rest[1]) {
      if (b.cmd === 'stop') {
        const id = Number(rest[1]); meiStop(id, who);
        const r0 = getReq(id); if (r0) { const m = JSON.parse(r0.ext || '{}').mei; if (m) setReq(id, { ext: { mei: { ...m, status: 'stopped' } } }); event(id, 'info', `${who}: снял(а) с контроля Мэй`); }
        res.status(200).json({ ok: true }); return;
      }
      const r = await meiSend(Number(rest[1]), b, who);
      if (typeof r === 'string') { res.status(400).json({ ok: false, error: r }); return; }
      res.status(200).json({ ok: true, request: r }); return;
    }
    if (what === 'file' && rest[1]) {
      const f = await supplyFile(Number(rest[1]));
      if (typeof f === 'string') { res.status(400).json({ ok: false, error: f }); return; }
      res.status(200).json({ ok: true, ...f }); return;
    }
    if (what === 'request' && rest[1]) {
      const r = await commandRequest(Number(rest[1]), String(b.cmd ?? ''), who);
      if (typeof r !== 'string' && b.cmd === 'cancel') meiStop(Number(rest[1]), who);   // отменили — Мэй больше не напоминает
      if (typeof r === 'string') { res.status(400).json({ ok: false, error: r }); return; }
      res.status(200).json({ ok: true, request: r }); return;
    }
    if (what === 'dropoff') {
      if (b.pick?.id) {
        const wh = String(b.wh ?? '');
        if (!['ФФ Подольск', 'Склад Уфа'].includes(wh)) { res.status(400).json({ ok: false, error: 'поставки Ozon уходят только из «ФФ Подольск» и «Склад Уфа»' }); return; }
        const pick = { id: Number(b.pick.id), type: String(b.pick.type ?? ''), name: String(b.pick.name ?? '').slice(0, 200) };
        let all: Record<string, Dropoff> = {};
        try { const v = JSON.parse(kv('ozon.dropoff') ?? '{}'); if (v && !v.id) all = v; } catch (e) { console.warn('[dist] старые точки отгрузки:', (e as Error).message); }
        all[wh] = pick;
        setKv('ozon.dropoff', JSON.stringify(all)); res.status(200).json({ ok: true, dropoffs: getDropoffs() }); return;
      }
      const q = String(b.search ?? '').trim();
      if (q.length < 4) { res.status(400).json({ ok: false, error: 'введите не меньше 4 букв' }); return; }
      res.status(200).json({ ok: true, list: await dropoffSearch(q) }); return;
    }
    res.status(404).json({ ok: false, error: 'not_found' });
  } catch (e) {
    console.warn('[dist]', what || 'get', (e as Error).message);
    res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 300) });
  }
}
