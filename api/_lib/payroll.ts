/**
 * Раздел «Зарплата» (31.12.2026): расчёт оплаты РОПа, менеджеров WB/Ozon и дизайнера.
 *
 * Порядок: сайт считает сам → РОП проверяет, вносит работу дизайнера и поправки → «На согласование» →
 * владелец утверждает или возвращает. Отправленный расчёт хранится копией: владелец утверждает ровно те
 * цифры, которые отправлены, а поздние правки финансиста показываются отдельно и задним числом сумму не меняют.
 *
 * Откуда цифры (одна цифра — один источник):
 *   план, заказы ₽, цели маржи — «План» (plan.ts); маржа после налога и выручка — «PNL_месяц» финансиста (finReport.ts);
 *   слайды и циклы дизайнера — вносит РОП: сайт дизайнера с сервера не читается.
 * Доступ — не галочкой, а привязкой учётки к роли (вкладка «Условия», только владелец): РОП видит всех,
 * остальные — только себя, без привязки — ничего. Хранение — .av-cache/payroll.sqlite.
 */
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { mskDate } from './mskDate';
import { finReport } from './finReport';
import { payrollPlan } from './plan';
import type { AuthUser } from './sklad/users';
import { monthEnd, shiftMonth } from '../../shared/plan';
import { finCoveredDay } from '../../shared/finReport';
import { countDesigner, type DesignerAuto, type StudioTask } from '../../shared/designerStats';
import {
  calcAll, EMPTY_TERMS, PAY_FIRST_MONTH, PAY_FROM_MONTH, PAY_ROLES, PAY_ROLE_LABEL,
  type DesignerFacts, type MpFacts, type PayAccess, type PayAdj, type PayCalc, type PayFacts, type PayPerson, type PayResponse, type PayRole, type PayState, type PayTerms, type PayTermsResponse,
} from '../../shared/payroll';

let DatabaseSync: any = null;
try { DatabaseSync = require('node:sqlite').DatabaseSync; } catch { DatabaseSync = null; }
const DB_DIR = process.env.CACHE_DIR || join(process.cwd(), '.av-cache');

let db: any = null;
function getDb(): any {
  if (db) return db;
  if (!DatabaseSync) throw new Error('База зарплаты недоступна на сервере (нужен Node 22.5+)');
  mkdirSync(DB_DIR, { recursive: true });
  db = new DatabaseSync(join(DB_DIR, 'payroll.sqlite'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS pay_month (
      month TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT 'draft', submitted_by TEXT, submitted_at INTEGER,
      approved_by TEXT, approved_at INTEGER, comment TEXT NOT NULL DEFAULT '', snapshot TEXT);
    CREATE TABLE IF NOT EXISTS pay_terms (from_month TEXT PRIMARY KEY, terms TEXT NOT NULL, user TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS pay_person (role TEXT PRIMARY KEY, user_id INTEGER NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS pay_designer (month TEXT PRIMARY KEY, slides_plan INTEGER, slides_fact INTEGER, cycles_fact INTEGER);
    CREATE TABLE IF NOT EXISTS pay_designer_auto (month TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS pay_adj (id INTEGER PRIMARY KEY AUTOINCREMENT, month TEXT NOT NULL, role TEXT NOT NULL, amount INTEGER NOT NULL, reason TEXT NOT NULL, user TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS pay_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, user TEXT NOT NULL, month TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL);
  `);
  return db;
}

export class PayError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

const isMonth = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
const isRole = (s: unknown): s is PayRole => (PAY_ROLES as readonly string[]).includes(String(s));
const who = (u: AuthUser) => u.name || u.login;
const log = (u: AuthUser, month: string, action: string, detail = '') =>
  getDb().prepare('INSERT INTO pay_log (at, user, month, action, detail) VALUES (?, ?, ?, ?, ?)').run(Date.now(), who(u), month, action, detail.slice(0, 2000));

// ─── Доступ ─────────────────────────────────────────────────────────────────

export function payAccess(u: AuthUser): { kind: PayAccess; role: PayRole | null } | null {
  if (u.role === 'owner') return { kind: 'owner', role: null };
  if (u.id === null) return null;
  const r = getDb().prepare('SELECT role FROM pay_person WHERE user_id = ?').get(u.id) as { role: string } | undefined;
  if (!r || !isRole(r.role)) return null;
  return { kind: r.role === 'rop' ? 'rop' : 'self', role: r.role };
}

// ─── Условия ────────────────────────────────────────────────────────────────

function termsFor(month: string): PayTerms | null {
  const r = getDb().prepare('SELECT terms FROM pay_terms WHERE from_month <= ? ORDER BY from_month DESC LIMIT 1').get(month) as { terms: string } | undefined;
  // Для примера за месяцы до начала условий берём самые ранние.
  const x = r ?? getDb().prepare('SELECT terms FROM pay_terms ORDER BY from_month LIMIT 1').get() as { terms: string } | undefined;
  return x ? JSON.parse(x.terms) as PayTerms : null;
}

/** Проверка чисел условий: те же поля, что в EMPTY_TERMS, все неотрицательные. */
export function cleanTerms(raw: any): PayTerms {
  const walk = (def: any, v: any, path: string): any => {
    if (typeof def === 'number') {
      const n = Number(v);
      if (v === '' || v === null || v === undefined || !Number.isFinite(n) || n < 0 || n > 10_000_000) throw new PayError(`Проверьте число в условиях: ${path}`);
      return n;
    }
    return Object.fromEntries(Object.keys(def).map(k => [k, walk(def[k], v?.[k], path ? `${path}.${k}` : k)]));
  };
  const t = walk(EMPTY_TERMS, raw, '') as PayTerms;
  if (t.planMidFrom > 100) throw new PayError('Средний уровень плана не может быть выше 100 %');
  if (Object.values(t.okr).some(x => x > 100)) throw new PayError('Доля OKR не может быть выше 100 %');
  if ([t.rop.marginPct, t.ozon.okrPct, t.wb.okrPct].some(x => x > 100)) throw new PayError('Процент от маржи не может быть выше 100 %');
  return t;
}

async function getTerms(): Promise<PayTermsResponse> {
  const { listUsers } = await import('./sklad/users');
  const rows = getDb().prepare('SELECT from_month, terms, user, at FROM pay_terms ORDER BY from_month DESC').all() as any[];
  const versions = rows.map(r => ({ from: String(r.from_month), terms: JSON.parse(r.terms) as PayTerms, by: String(r.user), at: Number(r.at) }));
  if (!versions.length) versions.push({ from: PAY_FROM_MONTH, terms: EMPTY_TERMS, by: 'ещё не внесены', at: 0 });
  const bound = Object.fromEntries((getDb().prepare('SELECT role, user_id FROM pay_person').all() as any[]).map(r => [r.role, Number(r.user_id)]));
  return { ok: true, versions, bound, accounts: listUsers().filter(u => u.active && u.role !== 'owner' && u.role !== 'warehouse').map(u => ({ id: u.id, name: u.name })) };
}

// ─── Цифры месяца ───────────────────────────────────────────────────────────

async function readFacts(month: string): Promise<{ facts: PayFacts; finDay: number | null; warnings: string[] }> {
  const warnings: string[] = [];
  const blank = (): MpFacts => ({ planApproved: false, planRub: null, factRub: null, marginRub: null, revenue: null, marginTarget: null, marginMid: null });
  const facts: PayFacts = { wb: blank(), ozon: blank() };
  for (const mp of ['wb', 'ozon'] as const) {
    try { Object.assign(facts[mp], await payrollPlan(mp, month)); }
    catch (e) { warnings.push(`«План» ${mp === 'wb' ? 'WB' : 'Ozon'} не прочитан: ${(e as Error).message}`); console.warn('[payroll] план не прочитан:', mp, (e as Error).message); }
  }
  let finDay: number | null = null;
  const [y, m] = month.split('-').map(Number);
  const rep = await finReport();
  if (!('pnl' in rep)) warnings.push(`Отчёт финансиста не прочитан: ${rep.error}`);
  else {
    if (rep.error) warnings.push(`Отчёт финансиста сейчас не прочитался, показана последняя копия: ${rep.error}`);
    if (rep.pnl.missing.includes('marginAfterTax') || rep.pnl.missing.includes('revenue')) warnings.push('В отчёте финансиста не нашлась строка «Маржа после налога» или «Выручка по продажам»');
    else if (rep.year !== y || !rep.pnl.filled.includes(m)) warnings.push('Финансист ещё не внёс этот месяц');
    else {
      for (const mp of ['wb', 'ozon'] as const) {
        const v = rep.pnl.months[m]?.[mp];
        if (v?.revenue) { facts[mp].revenue = v.revenue; facts[mp].marginRub = v.marginAfterTax ?? null; }
      }
      finDay = finCoveredDay(rep.changedAt[m], month);
    }
  }
  return { facts, finDay, warnings };
}

function designerFacts(month: string): DesignerFacts {
  const r = getDb().prepare('SELECT slides_plan, slides_fact, cycles_fact FROM pay_designer WHERE month = ?').get(month) as any;
  return { slidesPlan: r?.slides_plan ?? null, slidesFact: r?.slides_fact ?? null, cyclesFact: r?.cycles_fact ?? null };
}
const adjOf = (month: string): PayAdj[] => (getDb().prepare('SELECT id, role, amount, reason, user, at FROM pay_adj WHERE month = ? ORDER BY id').all(month) as any[])
  .map(r => ({ id: Number(r.id), role: r.role as PayRole, amount: Number(r.amount), reason: String(r.reason), by: String(r.user), at: Number(r.at) }));

type Snapshot = { calc: PayCalc[]; adj: PayAdj[]; designer: DesignerFacts; finDay: number | null; facts: PayFacts; terms: PayTerms };
type MonthRow = { state: PayState; submitted_by: string | null; submitted_at: number | null; approved_by: string | null; approved_at: number | null; comment: string; snapshot: string | null };
const monthRow = (month: string): MonthRow => (getDb().prepare('SELECT * FROM pay_month WHERE month = ?').get(month) as MonthRow | undefined)
  ?? { state: 'draft', submitted_by: null, submitted_at: null, approved_by: null, approved_at: null, comment: '', snapshot: null };

const adjSum = (list: PayAdj[], role: PayRole) => list.filter(a => a.role === role).reduce((s, a) => s + a.amount, 0);

async function liveSnapshot(month: string): Promise<{ snap: Snapshot; warnings: string[] }> {
  const { facts, finDay, warnings } = await readFacts(month);
  const stored = termsFor(month), terms = stored ?? EMPTY_TERMS, designer = designerFacts(month);
  const calc = calcAll(facts, designer, terms);
  if (!stored) for (const c of calc) c.missing.push('не внесены условия оплаты');
  return { snap: { calc, adj: adjOf(month), designer, finDay, facts, terms }, warnings };
}

async function names(): Promise<Partial<Record<PayRole, string>>> {
  const { listUsers } = await import('./sklad/users');
  const by = new Map(listUsers().map(u => [u.id, u.name]));
  return Object.fromEntries((getDb().prepare('SELECT role, user_id FROM pay_person').all() as any[]).map(r => [r.role, by.get(Number(r.user_id)) ?? '']));
}

function knownMonths(today: string): string[] {
  const out: string[] = [];
  for (let m = today.slice(0, 7); m >= PAY_FIRST_MONTH; m = shiftMonth(m, -1)) out.push(m);
  return out;
}

export async function getPayroll(user: AuthUser, monthIn: unknown): Promise<PayResponse> {
  const acc = payAccess(user);
  if (!acc) throw new PayError('Раздел «Зарплата» для вас не открыт', 403);
  const today = mskDate(0);
  const months = knownMonths(today);
  const month = isMonth(monthIn) && months.includes(monthIn) ? monthIn : months[0];
  const row = monthRow(month);
  const live = await liveSnapshot(month);
  const frozen = row.state !== 'draft' && row.snapshot ? JSON.parse(row.snapshot) as Snapshot : null;
  const cur = frozen ?? live.snap;
  const nm = await names();
  const boss = acc.kind !== 'self';
  const persons: PayPerson[] = cur.calc.filter(c => boss || c.role === acc.role).map(c => {
    const toPay = c.total + adjSum(cur.adj, c.role);
    const lc = live.snap.calc.find(x => x.role === c.role)!;
    // Сравниваем, только когда живые данные полные: сбой чтения не должен выглядеть как «сумма изменилась».
    const liveToPay = frozen && !lc.missing.length ? lc.total + adjSum(cur.adj, c.role) : null;
    return { ...c, name: nm[c.role] ?? '', adj: cur.adj.filter(a => a.role === c.role), toPay, liveToPay: liveToPay !== null && liveToPay !== toPay ? liveToPay : null };
  });
  const ended = monthEnd(month) < today, trial = month < PAY_FROM_MONTH;
  const missing = cur.calc.flatMap(c => c.missing);
  const draft = row.state === 'draft';
  return {
    ok: true, month, months, today, access: acc.kind, myRole: acc.role, state: row.state, trial, ended,
    submittedBy: row.submitted_by, submittedAt: row.submitted_at, approvedBy: row.approved_by, approvedAt: row.approved_at,
    comment: boss ? row.comment : '', persons, total: persons.reduce((s, p) => s + p.toPay, 0),
    designer: boss || acc.role === 'designer' ? cur.designer : null,
    designerAuto: boss || acc.role === 'designer' ? withPlans(designerAuto(month), cur.designer.slidesPlan, cur.terms.designer.cyclesPlan) : null,
    finDay: cur.finDay, daysInMonth: Number(monthEnd(month).slice(8)),
    warnings: boss ? live.warnings : [],
    canEdit: boss && draft, canSubmit: boss && draft && !trial && ended && !missing.length, canApprove: acc.kind === 'owner' && row.state === 'submitted',
  };
}

// ─── Действия ───────────────────────────────────────────────────────────────

function needBoss(user: AuthUser, b: any): { month: string; owner: boolean } {
  const acc = payAccess(user);
  if (!acc || acc.kind === 'self') throw new PayError('Менять расчёт может руководитель продаж или владелец', 403);
  if (!isMonth(b?.month) || !knownMonths(mskDate(0)).includes(b.month)) throw new PayError('Неверный месяц');
  return { month: b.month, owner: acc.kind === 'owner' };
}
function needOwner(user: AuthUser): void {
  if (payAccess(user)?.kind !== 'owner') throw new PayError('Это может сделать только владелец', 403);
}
function needDraft(month: string): void {
  if (monthRow(month).state !== 'draft') throw new PayError('Расчёт уже отправлен: чтобы изменить его, владелец должен вернуть расчёт');
}

// ─── Наработка дизайнера с его сайта (агент на Mac, задание designer_stats, 31.12.2026) ─────────────

function designerAuto(month: string): DesignerAuto | null {
  const r = getDb().prepare('SELECT data FROM pay_designer_auto WHERE month = ?').get(month) as any;
  if (!r) return null;
  try { return JSON.parse(r.data) as DesignerAuto; } catch (e) { console.warn('[payroll] наработка дизайнера не читается:', (e as Error).message); return null; }
}

const withPlans = (a: DesignerAuto | null, slidesPlan: number | null, cyclesPlan: number) =>
  a && { ...a, slidesPlan, cyclesPlan: cyclesPlan > 0 ? cyclesPlan : null };

/** Приём задач от агента: пересчитать текущий и два прошлых месяца. Пустой список прошлые данные не затирает. */
export function ingestDesignerTasks(b: any): { summary: string; months: string[] } {
  const tasks = (Array.isArray(b?.tasks) ? b.tasks : []) as StudioTask[];
  if (!tasks.length) throw new Error('агент прислал пустой список задач');
  const cur = mskDate(0).slice(0, 7), at = Date.now();
  const months = [shiftMonth(cur, -2), shiftMonth(cur, -1), cur];
  const st = getDb().prepare('INSERT OR REPLACE INTO pay_designer_auto (month, data, at) VALUES (?, ?, ?)');
  const parts: string[] = [];
  for (const m of months) {
    const a = countDesigner(tasks, m, at);
    st.run(m, JSON.stringify(a), at);
    parts.push(`${m}: слайдов ${a.slides}, циклов ${a.cycles}${a.noQty ? `, без количества ${a.noQty}` : ''}`);
  }
  return { summary: `задач ${tasks.length}; ${parts.join('; ')}`, months };
}

export function saveDesigner(user: AuthUser, b: any): void {
  const { month } = needBoss(user, b); needDraft(month);
  const int = (v: unknown, label: string): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 100_000) throw new PayError(`${label}: нужно целое число`);
    return n;
  };
  const before = designerFacts(month);
  const next = { slidesPlan: int(b.slidesPlan, 'План слайдов'), slidesFact: int(b.slidesFact, 'Принято слайдов'), cyclesFact: int(b.cyclesFact, 'Завершено циклов') };
  getDb().prepare('INSERT OR REPLACE INTO pay_designer (month, slides_plan, slides_fact, cycles_fact) VALUES (?, ?, ?, ?)').run(month, next.slidesPlan, next.slidesFact, next.cyclesFact);
  if (JSON.stringify(before) !== JSON.stringify(next)) log(user, month, 'Работа дизайнера', `слайды ${before.slidesFact ?? '–'} из ${before.slidesPlan ?? '–'} → ${next.slidesFact ?? '–'} из ${next.slidesPlan ?? '–'}; циклы ${before.cyclesFact ?? '–'} → ${next.cyclesFact ?? '–'}`);
}

export function addAdj(user: AuthUser, b: any): void {
  const { month, owner } = needBoss(user, b); needDraft(month);
  if (!isRole(b.role)) throw new PayError('Выберите, кому поправка');
  if (b.role === 'rop' && !owner) throw new PayError('Свою сумму поправить нельзя: это делает владелец', 403);
  const amount = Math.round(Number(b.amount));
  if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 10_000_000) throw new PayError('Укажите сумму поправки, со знаком минус — если вычесть');
  const reason = String(b.reason ?? '').trim().slice(0, 300);
  if (reason.length < 3) throw new PayError('Напишите причину поправки');
  getDb().prepare('INSERT INTO pay_adj (month, role, amount, reason, user, at) VALUES (?, ?, ?, ?, ?, ?)').run(month, b.role, amount, reason, who(user), Date.now());
  log(user, month, 'Поправка', `${PAY_ROLE_LABEL[b.role as PayRole]}: ${amount} ₽ — ${reason}`);
}

export function removeAdj(user: AuthUser, b: any): void {
  const { month, owner } = needBoss(user, b); needDraft(month);
  const a = adjOf(month).find(x => x.id === Number(b.id));
  if (!a) throw new PayError('Такой поправки уже нет');
  if (a.role === 'rop' && !owner) throw new PayError('Поправку к своей сумме убирает владелец', 403);
  getDb().prepare('DELETE FROM pay_adj WHERE id = ? AND month = ?').run(a.id, month);
  log(user, month, 'Поправка убрана', `${PAY_ROLE_LABEL[a.role]}: ${a.amount} ₽ — ${a.reason}`);
}

export async function submit(user: AuthUser, b: any): Promise<void> {
  const { month } = needBoss(user, b);
  if (month < PAY_FROM_MONTH) throw new PayError('Это пример расчёта: новые условия действуют с января 2027');
  if (monthEnd(month) >= mskDate(0)) throw new PayError('Месяц ещё не закончился');
  const { snap } = await liveSnapshot(month);
  const missing = [...new Set(snap.calc.flatMap(c => c.missing))];
  if (missing.length) throw new PayError(`Расчёт неполный: ${missing.join('; ')}`);
  // Проверка состояния — после чтения данных и сразу перед записью: пока читали, расчёт мог отправить другой.
  needDraft(month);
  getDb().prepare(`INSERT INTO pay_month (month, state, submitted_by, submitted_at, comment, snapshot) VALUES (?, 'submitted', ?, ?, '', ?)
    ON CONFLICT(month) DO UPDATE SET state = 'submitted', submitted_by = excluded.submitted_by, submitted_at = excluded.submitted_at, approved_by = NULL, approved_at = NULL, comment = '', snapshot = excluded.snapshot`)
    .run(month, who(user), Date.now(), JSON.stringify(snap));
  log(user, month, 'Отправлен на согласование', snap.calc.map(c => `${PAY_ROLE_LABEL[c.role]} ${c.total + adjSum(snap.adj, c.role)} ₽`).join('; '));
}

/** Утверждается именно тот расчёт, который видел владелец: экран присылает время отправки. */
export function approvePay(user: AuthUser, b: any): void {
  needOwner(user);
  if (!isMonth(b?.month)) throw new PayError('Неверный месяц');
  const r = getDb().prepare(`UPDATE pay_month SET state = 'approved', approved_by = ?, approved_at = ? WHERE month = ? AND state = 'submitted' AND submitted_at = ?`)
    .run(who(user), Date.now(), b.month, Number(b.submittedAt));
  if (!Number(r.changes)) throw new PayError('Расчёт изменился, пока вы его смотрели. Обновите страницу');
  log(user, b.month, 'Утверждён');
}

export function returnPay(user: AuthUser, b: any): void {
  needOwner(user);
  if (!isMonth(b?.month)) throw new PayError('Неверный месяц');
  const comment = String(b.comment ?? '').trim().slice(0, 500);
  if (comment.length < 3) throw new PayError('Напишите, что поправить');
  const was = monthRow(b.month);
  if (was.state === 'draft') throw new PayError('Расчёт ещё не отправлен');
  getDb().prepare(`UPDATE pay_month SET state = 'draft', approved_by = NULL, approved_at = NULL, comment = ? WHERE month = ?`).run(comment, b.month);
  log(user, b.month, was.state === 'approved' ? 'Утверждение снято' : 'Возвращён', comment);
}

export function saveTerms(user: AuthUser, b: any): void {
  needOwner(user);
  if (!isMonth(b?.from) || b.from < PAY_FROM_MONTH) throw new PayError('Условия действуют с января 2027 и позже');
  const t = cleanTerms(b.terms);
  // Утверждённые месяцы хранятся копией и не изменятся, но менять условия под уже отправленный расчёт — путаница.
  const busy = getDb().prepare(`SELECT month FROM pay_month WHERE state <> 'draft' AND month >= ? ORDER BY month LIMIT 1`).get(b.from) as { month: string } | undefined;
  if (busy) throw new PayError(`Расчёт за ${busy.month.slice(5)}.${busy.month.slice(0, 4)} уже отправлен или утверждён: выберите более поздний месяц`);
  getDb().prepare('INSERT OR REPLACE INTO pay_terms (from_month, terms, user, at) VALUES (?, ?, ?, ?)').run(b.from, JSON.stringify(t), who(user), Date.now());
  log(user, b.from, 'Условия', JSON.stringify(t));
}

export async function bindPerson(user: AuthUser, b: any): Promise<void> {
  needOwner(user);
  if (!isRole(b?.role)) throw new PayError('Неизвестная роль');
  const d = getDb();
  if (!b.userId) { d.prepare('DELETE FROM pay_person WHERE role = ?').run(b.role); log(user, '', 'Доступ', `${PAY_ROLE_LABEL[b.role as PayRole]}: убран`); return; }
  const acc = (await getTerms()).accounts.find(a => a.id === Number(b.userId));
  if (!acc) throw new PayError('Такой учётной записи нет');
  const taken = d.prepare('SELECT role FROM pay_person WHERE user_id = ? AND role <> ?').get(acc.id, b.role) as { role: PayRole } | undefined;
  if (taken) throw new PayError(`${acc.name} уже выбран(а) как «${PAY_ROLE_LABEL[taken.role]}»`);
  d.prepare('INSERT OR REPLACE INTO pay_person (role, user_id) VALUES (?, ?)').run(b.role, acc.id);
  log(user, '', 'Доступ', `${PAY_ROLE_LABEL[b.role as PayRole]}: ${acc.name}`);
}

/** /api/payroll/* */
export async function handlePayroll(req: any, res: any, sub: string, user: AuthUser): Promise<any> {
  try {
    if (req.method === 'GET') {
      // Для меню: показывать ли раздел.
      if (sub === 'me') return res.status(200).json({ ok: true, access: payAccess(user)?.kind ?? null });
      if (sub === 'terms') { needOwner(user); return res.status(200).json(await getTerms()); }
      if (sub === 'log') {
        const { month } = needBoss(user, { month: req.query.month });
        return res.status(200).json({ ok: true, rows: getDb().prepare('SELECT at, user, action, detail FROM pay_log WHERE month = ? ORDER BY id DESC LIMIT 100').all(month) });
      }
      if (sub) return res.status(404).json({ ok: false, error: 'not_found' });
      return res.status(200).json(await getPayroll(user, req.query.month));
    }
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method' });
    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {});
    switch (sub) {
      case 'designer': saveDesigner(user, b); break;
      case 'adj': addAdj(user, b); break;
      case 'adj-remove': removeAdj(user, b); break;
      case 'submit': await submit(user, b); break;
      case 'approve': approvePay(user, b); break;
      case 'return': returnPay(user, b); break;
      case 'terms': saveTerms(user, b); break;
      case 'bind': await bindPerson(user, b); break;
      default: return res.status(404).json({ ok: false, error: 'not_found' });
    }
    return res.status(200).json({ ok: true });
  } catch (e) {
    if (e instanceof PayError) return res.status(e.status).json({ ok: false, error: e.message });
    console.warn('[payroll] запрос не выполнен:', (e as Error)?.message);
    return res.status(500).json({ ok: false, error: String((e as Error)?.message ?? e).slice(0, 200) });
  }
}
