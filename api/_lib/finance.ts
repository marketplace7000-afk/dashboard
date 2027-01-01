/**
 * «Финансы» (19.11.2026) — платёжный календарь, инвесторы и кредиты на сайте вместо
 * Google-таблицы «Платежный календарь 2026–2027». Только владелец (permissions.ts).
 *
 * Хранилище — своя база .av-cache/finance.sqlite (node:sqlite, как activity.ts).
 * Каждое изменение пишется в журнал fin_log: кто, когда, что было и что стало.
 * Расчёты (остаток по дням, итоги месяца, инвесторы, кредиты) — в shared/finance.ts.
 *
 *   GET  /api/finance/summary                → сводка
 *   GET  /api/finance/month?m=YYYY-MM        → месяц календаря по дням
 *   GET  /api/finance/meta                   → статьи, счета, настройки
 *   POST /api/finance/op                     → создать/изменить строку { op }
 *   POST /api/finance/op/delete              → удалить строку { id }
 *   POST /api/finance/settings               → остаток, дата остатка, порог
 *   GET  /api/finance/investors              → вклады с расчётом и движениями
 *   POST /api/finance/investors/deal         → новый вклад / правка { deal }
 *   POST /api/finance/investors/move         → выплата %, возврат тела, получение вклада { move }
 *   POST /api/finance/investors/prolong      → пролонгация { id, start, amount, rate, term, mode, name }
 *   GET  /api/finance/loans                  → кредиты с графиками
 *   POST /api/finance/loans                  → новый кредит / правка { loan, schedule? }
 *   POST /api/finance/import                 → перенос из выгрузки Google-таблицы (один раз; только в пустую базу)
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  OP_STATUSES, dealCalc, investorSchedule, isDate, loanCalc, loanSchedule, monthView, mskToday, summary,
  addMonths, dayNum, dayStr, dayOrder, isGuardedKey,
  type DealCalc, type FinOp, type FinSettings, type InvestorDeal, type InvestorMove, type Loan, type MoveKind, type NewOp, type OpItem, type OpStatus,
} from '../../shared/finance';

let DatabaseSync: any = null;
try { DatabaseSync = require('node:sqlite').DatabaseSync; } catch { DatabaseSync = null; }

let db: any = null;
export function finDb(): any {
  if (db) return db;
  if (!DatabaseSync) throw new Error('База финансов недоступна на сервере (нужен Node 22.5+)');
  const dir = process.env.CACHE_DIR || join(process.cwd(), '.av-cache');
  mkdirSync(dir, { recursive: true });
  db = new DatabaseSync(join(dir, 'finance.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS fin_op (
      id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, type TEXT NOT NULL, cat TEXT NOT NULL DEFAULT '', descr TEXT NOT NULL DEFAULT '',
      plan REAL NOT NULL DEFAULT 0, fact REAL, status TEXT NOT NULL DEFAULT 'План', account TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '',
      resp TEXT NOT NULL DEFAULT '', comment TEXT NOT NULL DEFAULT '', key TEXT UNIQUE, updated_at TEXT NOT NULL DEFAULT '', updated_by TEXT NOT NULL DEFAULT '');
    CREATE INDEX IF NOT EXISTS fin_op_date ON fin_op(date);
    CREATE TABLE IF NOT EXISTS fin_setting (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS fin_list (kind TEXT NOT NULL, name TEXT NOT NULL, extra TEXT NOT NULL DEFAULT '', PRIMARY KEY (kind, name));
    CREATE TABLE IF NOT EXISTS fin_deal (
      id TEXT PRIMARY KEY, person TEXT NOT NULL, name TEXT NOT NULL, start TEXT NOT NULL, amount REAL NOT NULL, rate REAL NOT NULL, term INTEGER NOT NULL,
      mode TEXT NOT NULL, status TEXT NOT NULL, from_id TEXT, comment TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS fin_move (
      id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, deal_id TEXT NOT NULL, kind TEXT NOT NULL, amount REAL NOT NULL,
      comment TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '');
    CREATE INDEX IF NOT EXISTS fin_move_deal ON fin_move(deal_id);
    CREATE TABLE IF NOT EXISTS fin_loan (
      id TEXT PRIMARY KEY, lender TEXT NOT NULL, contract TEXT NOT NULL DEFAULT '', purpose TEXT NOT NULL DEFAULT '', issued TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0, received REAL NOT NULL DEFAULT 0, price TEXT NOT NULL DEFAULT '', term TEXT NOT NULL DEFAULT '', how TEXT NOT NULL DEFAULT '',
      payment REAL NOT NULL DEFAULT 0, debt REAL NOT NULL DEFAULT 0, last_date TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'Действует', comment TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS fin_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, who TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL);
    -- товары строки закупки (21.11): артикул и штуки; столбцов календаря не добавляем
    CREATE TABLE IF NOT EXISTS fin_op_item (op_id INTEGER NOT NULL, pos INTEGER NOT NULL, article TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', qty INTEGER NOT NULL,
      PRIMARY KEY (op_id, pos));
    -- 30.11: справочник дней — блоки частых операций, из которых строки копируются в календарь
    CREATE TABLE IF NOT EXISTS fin_tpl_block (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, pos REAL NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS fin_tpl_op (id INTEGER PRIMARY KEY AUTOINCREMENT, block_id INTEGER NOT NULL, pos REAL NOT NULL DEFAULT 0, type TEXT NOT NULL,
      cat TEXT NOT NULL DEFAULT '', descr TEXT NOT NULL DEFAULT '', plan REAL NOT NULL DEFAULT 0, account TEXT NOT NULL DEFAULT '', resp TEXT NOT NULL DEFAULT '',
      comment TEXT NOT NULL DEFAULT '');
    -- 30.11: удалённые будущие строки по графику (кредиты, вклады, выплаты площадок) — сверка возвращает их в календарь
    CREATE TABLE IF NOT EXISTS fin_restore (key TEXT PRIMARY KEY, op TEXT NOT NULL, deleted_at TEXT NOT NULL, deleted_by TEXT NOT NULL);
    -- 30.11: графики кредитов — последний известный вид каждого платежа (ключ K-n#m); кнопка «Выплаты и кредиты» ставит недостающие будущие
    CREATE TABLE IF NOT EXISTS fin_sched (key TEXT PRIMARY KEY, op TEXT NOT NULL, updated_at TEXT NOT NULL);
  `);
  // 30.11: порядок строк внутри дня (перетаскивание мышкой)
  if (!(db.prepare('PRAGMA table_info(fin_op)').all() as Array<{ name: string }>).some(c => c.name === 'pos')) db.exec('ALTER TABLE fin_op ADD COLUMN pos REAL');
  // 01.01.2027: день месяца ежемесячных процентов вклада (NULL — 1-го числа, как раньше)
  if (!(db.prepare('PRAGMA table_info(fin_deal)').all() as Array<{ name: string }>).some(c => c.name === 'pay_day')) db.exec('ALTER TABLE fin_deal ADD COLUMN pay_day INTEGER');
  return db;
}
/** Только для проверок. */
export function closeFinDb(): void { if (db) { try { db.close(); } catch (e) { console.warn('[finance] база не закрылась:', (e as Error).message); } db = null; } }

const now = () => new Date().toISOString();
function log(who: string, action: string, detail: unknown) {
  finDb().prepare('INSERT INTO fin_log (ts, who, action, detail) VALUES (?, ?, ?, ?)').run(now(), who, action, JSON.stringify(detail).slice(0, 4000));
}
let depth = 0;
/** Транзакция; вложенный вызов работает внутри внешней. */
const tx = <T>(fn: () => T): T => {
  if (depth > 0) { depth++; try { return fn(); } finally { depth--; } }
  const d = finDb(); d.exec('BEGIN'); depth = 1;
  try { const r = fn(); d.exec('COMMIT'); return r; } catch (e) { d.exec('ROLLBACK'); throw e; } finally { depth = 0; }
};
const loanParams = (l: Loan) => ({ id: l.id, lender: l.lender, contract: l.contract, purpose: l.purpose, issued: l.issued, amount: l.amount, received: l.received, price: l.price,
  term: l.term, how: l.how, payment: l.payment, debt: l.debt, last_date: l.lastDate, status: l.status, comment: l.comment });

// ─── чтение ────────────────────────────────────────────────────────────────
const rowOp = (r: any): FinOp => ({ id: r.id, date: r.date, type: r.type, cat: r.cat, descr: r.descr, plan: r.plan, fact: r.fact, status: r.status, account: r.account,
  source: r.source, resp: r.resp, comment: r.comment, key: r.key, updatedAt: r.updated_at, updatedBy: r.updated_by, pos: r.pos ?? null });
function itemsByOp(opId?: number): Map<number, OpItem[]> {
  const rows = (opId === undefined ? finDb().prepare('SELECT * FROM fin_op_item ORDER BY op_id, pos').all()
    : finDb().prepare('SELECT * FROM fin_op_item WHERE op_id = ? ORDER BY pos').all(opId)) as Array<{ op_id: number; article: string; name: string; qty: number }>;
  const m = new Map<number, OpItem[]>();
  for (const r of rows) { const l = m.get(r.op_id) ?? []; l.push({ article: r.article, name: r.name, qty: r.qty }); m.set(r.op_id, l); }
  return m;
}
const withItems = (o: FinOp, m: Map<number, OpItem[]>): FinOp => { const it = m.get(o.id); return it ? { ...o, items: it } : o; };
export const allOps = (): FinOp[] => { const m = itemsByOp(); return finDb().prepare('SELECT * FROM fin_op ORDER BY date, id').all().map(rowOp).map((o: FinOp) => withItems(o, m)); };
const oneOp = (id: number | bigint): FinOp => { const o = rowOp(finDb().prepare('SELECT * FROM fin_op WHERE id = ?').get(id)); return withItems(o, itemsByOp(o.id)); };

export function getSettings(): FinSettings {
  const m = new Map<string, string>(finDb().prepare('SELECT k, v FROM fin_setting').all().map((r: any) => [r.k, r.v]));
  return { balance: Number(m.get('balance') ?? 0), balanceDate: m.get('balanceDate') ?? mskToday(), minBalance: Number(m.get('minBalance') ?? 1_000_000) };
}
export function setSettings(p: Partial<FinSettings>, who: string): FinSettings {
  const cur = getSettings(); const next = { ...cur };
  if (p.balance !== undefined) { if (!Number.isFinite(Number(p.balance))) throw new Error('остаток — не число'); next.balance = Number(p.balance); }
  if (p.balanceDate !== undefined) { if (!isDate(p.balanceDate)) throw new Error('дата остатка — не дата'); next.balanceDate = p.balanceDate; }
  if (p.minBalance !== undefined) { if (!Number.isFinite(Number(p.minBalance))) throw new Error('порог — не число'); next.minBalance = Number(p.minBalance); }
  const st = finDb().prepare('INSERT INTO fin_setting (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
  tx(() => {
    st.run('balance', String(next.balance)); st.run('balanceDate', next.balanceDate); st.run('minBalance', String(next.minBalance));
    if (p.balance !== undefined) st.run('balanceAt', now());   // когда остаток последний раз сверяли (агент, кнопка, раз в час)
  });
  log(who, 'settings', { from: cur, to: next });
  return next;
}

/**
 * Остаток на счетах из финучёта (21.11): лист «ДДС», строка «Остаток на конец периода в рублях» (та же, что берёт агент).
 * Кнопка «Обновить» у остатка и раз в час по сетке (SLOTS.finBalance в server.ts). Таблица — только чтение.
 */
const FIN_LEDGER_ID = process.env.FIN_LEDGER_SHEET_ID || '1yedJFus6SQKp1J3AkXUxM6pTskHtmLo18yyQjIGADjk';
let balanceBusy: Promise<unknown> | null = null;
export function balanceAt(): string | null {
  const r = finDb().prepare(`SELECT v FROM fin_setting WHERE k = 'balanceAt'`).get() as { v: string } | undefined;
  return r?.v ?? null;
}
export async function refreshBalance(who: string): Promise<{ settings: FinSettings; at: string; changed: boolean }> {
  if (balanceBusy) await balanceBusy.catch(() => undefined);
  const job = (async () => {
    const { readSheetRange } = await import('./googleSheetsApi');
    const rows = await readSheetRange(FIN_LEDGER_ID, 'ДДС!A1:B10');
    const row = rows.find(r => /Остаток на конец периода в рублях/i.test(String(r?.[0] ?? '')));
    const raw = row?.[1];
    const bal = typeof raw === 'number' ? raw : Number(String(raw ?? '').replace(/[\s ₽]/g, '').replace(',', '.'));
    if (!row || !Number.isFinite(bal) || bal === 0) throw new Error('в финучёте не нашёл остаток (лист «ДДС», «Остаток на конец периода в рублях»)');
    const cur = getSettings(); const today = mskToday(); const value = Math.round(bal);
    const changed = cur.balance !== value || cur.balanceDate !== today;
    const settings = changed ? setSettings({ balance: value, balanceDate: today }, who) : cur;
    const at = now();
    finDb().prepare(`INSERT INTO fin_setting (k, v) VALUES ('balanceAt', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`).run(at);
    return { settings, at, changed };
  })();
  balanceBusy = job;
  try { return await job; } finally { if (balanceBusy === job) balanceBusy = null; }
}

const rowDeal = (r: any): InvestorDeal => ({ id: r.id, person: r.person, name: r.name, start: r.start, amount: r.amount, rate: r.rate, term: r.term, mode: r.mode, status: r.status, fromId: r.from_id, comment: r.comment, payDay: r.pay_day ?? null });
const rowMove = (r: any): InvestorMove => ({ id: r.id, date: r.date, dealId: r.deal_id, kind: r.kind, amount: r.amount, comment: r.comment, source: r.source });
/**
 * 10.12: проценты, отмеченные «Исполнено» прямо в календаре (не кнопкой «Выплатить %»), — тоже выплата.
 * Раньше они не попадали в выплаченное, и в конце срока вставала лишняя строка «остаток процентов».
 * Строки, отмеченные кнопкой, уже есть в fin_move (у них в комментарии «лист «Инвесторы»») — их не считаем второй раз.
 */
const calendarIntMoves = (): InvestorMove[] => (finDb().prepare(`SELECT id, date, key, plan, fact, comment FROM fin_op WHERE status = 'Исполнено' AND key LIKE 'INV-%'`).all() as any[])
  .filter(r => !/выплачено \d\d\.\d\d \(лист «Инвесторы»\)/.test(String(r.comment ?? '')) && (String(r.key).includes('#%') || String(r.key).endsWith('#body')))
  .map(r => ({ id: -r.id, date: r.date, dealId: String(r.key).split('#')[0], kind: (String(r.key).endsWith('#body') ? 'Возврат тела' : 'Проценты') as MoveKind,
    amount: Number(r.fact ?? r.plan) || 0, comment: 'отмечено «Исполнено» в календаре', source: 'Календарь' }));
export function dealsCalc(): DealCalc[] {
  const moves = [...finDb().prepare('SELECT * FROM fin_move ORDER BY date, id').all().map(rowMove), ...calendarIntMoves()];
  // 10.12: тело и проценты выплачены полностью (кнопкой или отметкой «Исполнено» в календаре) — вклад закрыт
  return finDb().prepare('SELECT * FROM fin_deal ORDER BY id').all().map(rowDeal).map((d: InvestorDeal) => dealCalc(d, moves))
    .map((c: DealCalc) => (c.status === 'Действует' && c.returned >= c.amount - 0.5 && c.remInt <= 0.5 ? { ...c, status: 'Возвращён' as const, remBody: 0, remInt: 0, owed: 0 } : c));
}
const rowLoan = (r: any): Loan => ({ id: r.id, lender: r.lender, contract: r.contract, purpose: r.purpose, issued: r.issued, amount: r.amount, received: r.received, price: r.price,
  term: r.term, how: r.how, payment: r.payment, debt: r.debt, lastDate: r.last_date, status: r.status, comment: r.comment });

export function meta() {
  const lists = finDb().prepare('SELECT kind, name, extra FROM fin_list ORDER BY kind, rowid').all() as Array<{ kind: string; name: string; extra: string }>;
  return {
    settings: getSettings(), balanceAt: balanceAt(), today: mskToday(), statuses: OP_STATUSES,
    categories: lists.filter(l => l.kind === 'cat').map(l => ({ name: l.name, type: l.extra === 'in' ? 'in' : 'out' })),
    accounts: lists.filter(l => l.kind === 'account').map(l => l.name),
    people: lists.filter(l => l.kind === 'person').map(l => l.name),
    parties: lists.filter(l => l.kind === 'party').map(l => l.name),
    lastMonth: lastMonth(),
  };
}
function lastMonth(): string {
  const r = finDb().prepare('SELECT MAX(date) AS d FROM fin_op').get() as { d: string | null };
  const m = (r?.d ?? mskToday()).slice(0, 7); return m < '2027-12' ? '2027-12' : m;
}

// ─── строки календаря ──────────────────────────────────────────────────────
function cleanOp(o: any): Omit<FinOp, 'id'> {
  if (!isDate(o?.date)) throw new Error('укажите дату');
  if (o.type !== 'in' && o.type !== 'out') throw new Error('приход или расход?');
  const plan = Number(o.plan); if (!Number.isFinite(plan) || plan < 0) throw new Error('сумма — не число');
  const fact = o.fact === null || o.fact === undefined || o.fact === '' ? null : Number(o.fact);
  if (fact !== null && !Number.isFinite(fact)) throw new Error('факт — не число');
  if (!(OP_STATUSES as readonly string[]).includes(o.status)) throw new Error('неизвестный статус');
  if (!String(o.cat ?? '').trim() && !String(o.descr ?? '').trim()) throw new Error('укажите статью или описание');
  const s = (v: unknown, n = 500) => String(v ?? '').trim().slice(0, n);
  return { date: o.date, type: o.type, cat: s(o.cat, 120), descr: s(o.descr), plan: Math.round(plan * 100) / 100, fact: fact === null ? null : Math.round(fact * 100) / 100,
    status: o.status as OpStatus, account: s(o.account, 120), source: s(o.source, 120), resp: s(o.resp, 120), comment: s(o.comment, 1000), key: o.key ? s(o.key, 120) : null };
}
const INS = `INSERT INTO fin_op (date, type, cat, descr, plan, fact, status, account, source, resp, comment, key, updated_at, updated_by)
             VALUES (@date, @type, @cat, @descr, @plan, @fact, @status, @account, @source, @resp, @comment, @key, @updated_at, @updated_by)`;
const params = (o: Omit<FinOp, 'id'>, who: string) => ({ date: o.date, type: o.type, cat: o.cat, descr: o.descr, plan: o.plan, fact: o.fact, status: o.status, account: o.account,
  source: o.source, resp: o.resp, comment: o.comment, key: o.key, updated_at: now(), updated_by: who });

/** Товары строки: массив {article, name?, qty}. null — не трогать (агент и старые клиенты шлют строку без товаров). */
function cleanItems(v: unknown): OpItem[] | null {
  if (!Array.isArray(v)) return null;
  const out: OpItem[] = [];
  for (const x of v.slice(0, 50)) {
    const article = String((x as any)?.article ?? '').trim().slice(0, 120); if (!article) continue;
    const qty = Math.round(Number((x as any)?.qty));
    if (!(qty > 0 && qty < 10_000_000)) throw new Error(`штук у «${article}» — целое число больше нуля`);
    out.push({ article, name: String((x as any)?.name ?? '').trim().slice(0, 200), qty });
  }
  return out;
}
function writeItems(opId: number, items: OpItem[]) {
  finDb().prepare('DELETE FROM fin_op_item WHERE op_id = ?').run(opId);
  const st = finDb().prepare('INSERT INTO fin_op_item (op_id, pos, article, name, qty) VALUES (?, ?, ?, ?, ?)');
  items.forEach((it, i) => st.run(opId, i, it.article, it.name, it.qty));
}

export function saveOp(body: any, who: string): FinOp {
  const id = Number(body?.id) || 0;
  const o = cleanOp(body);
  const items = cleanItems(body?.items);
  rememberNames(o);
  if (!id) {
    if (!o.source) o.source = who;
    const saved = tx(() => { const r = finDb().prepare(INS).run(params(o, who)); if (items?.length) writeItems(Number(r.lastInsertRowid), items); return oneOp(r.lastInsertRowid); });
    log(who, 'op.add', saved); return saved;
  }
  const old = finDb().prepare('SELECT * FROM fin_op WHERE id = ?').get(id); if (!old) throw new Error('строка уже удалена — обновите страницу');
  const oldOp = oneOp(id);
  o.key = old.key; o.source = old.source || o.source;   // ключ агента и «кто внёс» не меняются из интерфейса
  const saved = tx(() => {
    finDb().prepare(`UPDATE fin_op SET date=@date, type=@type, cat=@cat, descr=@descr, plan=@plan, fact=@fact, status=@status, account=@account, source=@source,
      resp=@resp, comment=@comment, key=@key, updated_at=@updated_at, updated_by=@updated_by WHERE id=@id`).run({ ...params(o, who), id });
    if (items) writeItems(id, items);
    return oneOp(id);
  });
  log(who, 'op.edit', { from: oldOp, to: saved }); return saved;
}
export function deleteOp(id: number, who: string): void {
  const old = finDb().prepare('SELECT * FROM fin_op WHERE id = ?').get(id); if (!old) return;
  const was = oneOp(id);
  tx(() => {
    finDb().prepare('DELETE FROM fin_op_item WHERE op_id = ?').run(id); finDb().prepare('DELETE FROM fin_op WHERE id = ?').run(id);
    // будущая строка по графику — запомнить: сверка (08:06 / 12:06 / 18:06) вернёт её, чтобы платёж не потерялся
    if (isGuardedKey(was.key) && was.date >= mskToday() && was.status !== 'Исполнено')
      finDb().prepare('INSERT OR REPLACE INTO fin_restore (key, op, deleted_at, deleted_by) VALUES (?, ?, ?, ?)').run(was.key, JSON.stringify(was), now(), who);
  });
  log(who, 'op.delete', was);
}

/**
 * Копировать / переместить выбранные строки (21.11, как в Google-таблице).
 * Куда: точная дата `to` или сдвиг от даты каждой строки `shift` = 'week' | 'month' (то же число).
 * Копия — статус «План», без факта и без ключа агента, товары закупки копируются.
 * Перенос меняет только дату (статус и ключ остаются).
 */
export function copyOps(body: any, who: string): { ops: FinOp[]; dates: string[] } {
  const ids = (Array.isArray(body?.ids) ? body.ids : []).map(Number).filter((n: number) => n > 0);
  if (!ids.length) throw new Error('не выбрано ни одной строки');
  if (ids.length > 300) throw new Error('за раз — не больше 300 строк');
  const shift = body?.shift === 'week' || body?.shift === 'month' ? body.shift : null;
  if (!shift && !isDate(body?.to)) throw new Error('укажите дату');
  const move = body?.mode === 'move';
  const target = (d: string) => (shift === 'week' ? dayStr(dayNum(d) + 7) : shift === 'month' ? addMonths(d, 1) : String(body.to));
  const out: FinOp[] = [];
  tx(() => {
    for (const id of ids) {
      const src = finDb().prepare('SELECT * FROM fin_op WHERE id = ?').get(id); if (!src) throw new Error('строка уже удалена — обновите страницу');
      const s = oneOp(id); const date = target(s.date);
      if (move) {
        finDb().prepare('UPDATE fin_op SET date = ?, updated_at = ?, updated_by = ? WHERE id = ?').run(date, now(), who, id);
        out.push(oneOp(id));
      } else {
        // день уже упорядочен мышкой — копия встаёт в конец
        const pos = finDb().prepare('SELECT 1 FROM fin_op WHERE date = ? AND pos IS NOT NULL').get(date) ? nextPos(date) : null;
        const r = finDb().prepare(INS).run(params({ ...s, date, status: 'План', fact: null, key: null, source: who }, who));
        if (s.items?.length) writeItems(Number(r.lastInsertRowid), s.items);
        if (pos !== null) finDb().prepare('UPDATE fin_op SET pos = ? WHERE id = ?').run(pos, r.lastInsertRowid);
        out.push(oneOp(r.lastInsertRowid));
      }
    }
  });
  log(who, move ? 'op.move' : 'op.copy', { ids, to: body?.to ?? null, shift, result: out.map(o => ({ id: o.id, date: o.date })) });
  return { ops: out, dates: [...new Set(out.map(o => o.date))].sort() };
}

/**
 * Для раздела «Закупки» (21.11): строки закупки с товарами.
 *  • open — не оплаченные (не «Исполнено» / «Отменено» / «Перенесено»): партия придёт через срок доставки после даты оплаты;
 *  • paid — «Исполнено» за последние `days` дней (по дате строки): товар уже заказан, пока не появится в «В доставке» или в трекере.
 * Строки без товаров сюда не попадают — «Закупки» понимают их по тексту (shared/purchase.ts).
 */
export type PurchaseOpItems = { opId: number; date: string; status: OpStatus; paid: boolean; plan: number; fact: number | null; cat: string; descr: string; comment: string; items: OpItem[] };
export function purchaseItems(today = mskToday(), days = 60): PurchaseOpItems[] {
  const from = dayStr(dayNum(today) - days);
  return allOps()
    .filter(o => o.items?.length && o.status !== 'Отменено' && o.status !== 'Перенесено' && (o.status !== 'Исполнено' || o.date >= from))
    .map(o => ({ opId: o.id, date: o.date, status: o.status, paid: o.status === 'Исполнено', plan: o.plan, fact: o.fact, cat: o.cat, descr: o.descr, comment: o.comment, items: o.items! }));
}

/** Каталог для поиска товара в окне закупки: артикулы таблицы «Склад» + уже встречавшиеся в закупках. */
async function catalog(): Promise<{ items: Array<{ article: string; name: string }>; error?: string }> {
  const seen = new Map<string, string>();
  for (const r of finDb().prepare('SELECT article, name FROM fin_op_item ORDER BY rowid DESC').all() as Array<{ article: string; name: string }>) if (!seen.has(r.article)) seen.set(r.article, r.name);
  let error: string | undefined;
  try {
    const { getStockSheet } = await import('./stockSheet');
    const sh = await getStockSheet();
    if (sh.error) error = sh.error;
    for (const a of Object.keys(sh.items)) if (!seen.has(a)) seen.set(a, '');
  } catch (e) { error = (e as Error).message; console.warn('[finance] каталог «Склада» не прочитан:', error); }
  return { items: [...seen.entries()].map(([article, name]) => ({ article, name })).sort((a, b) => a.article.localeCompare(b.article)), error };
}
function insertOps(list: NewOp[], who: string) { const st = finDb().prepare(INS); for (const o of list) st.run(params(o, who)); }

// ─── порядок внутри дня, возврат строк по графику (30.11) ─────────────────
/** Новый порядок строк дня (перетащили мышкой): ids — строки дня сверху вниз. */
export function orderDay(body: any, who: string): { ops: FinOp[] } {
  const date = String(body?.date ?? ''); if (!isDate(date)) throw new Error('укажите дату');
  const ids = (Array.isArray(body?.ids) ? body.ids : []).map(Number).filter((n: number) => n > 0);
  // 10.12: строку перетащили из другого дня — сначала переносим её на эту дату (статус и ключ не меняются)
  const foreign = ids.length ? (finDb().prepare(`SELECT id, date FROM fin_op WHERE id IN (${ids.map(() => '?').join(',')}) AND date <> ?`).all(...ids, date) as Array<{ id: number; date: string }>) : [];
  if (foreign.length > 50) throw new Error('за раз — не больше 50 строк');
  if (foreign.length) {
    tx(() => { const st = finDb().prepare('UPDATE fin_op SET date = ?, updated_at = ?, updated_by = ? WHERE id = ?'); for (const f of foreign) st.run(date, now(), who, f.id); });
    log(who, 'op.move', { ids: foreign.map(f => f.id), to: date, from: foreign.map(f => f.date), how: 'перетащили мышкой' });
  }
  const day = allOps().filter(o => o.date === date).sort(dayOrder);
  const dayIds = new Set(day.map(o => o.id));
  // строки дня, которых нет в списке (добавил кто-то другой), — в конец, в прежнем порядке
  const order = [...ids.filter((id: number) => dayIds.has(id)), ...day.map(o => o.id).filter(id => !ids.includes(id))];
  tx(() => { const st = finDb().prepare('UPDATE fin_op SET pos = ? WHERE id = ?'); order.forEach((id, i) => st.run(i + 1, id)); });
  log(who, 'op.order', { date, ids: order });
  return { ops: allOps().filter(o => o.date === date).sort(dayOrder) };
}
/** Позиция в конце дня (для копий и строк из справочника). Строкам дня без позиции раздаёт её в нынешнем порядке, чтобы новая встала последней. */
const nextPos = (date: string): number => {
  const day = finDb().prepare('SELECT id, type, pos FROM fin_op WHERE date = ?').all(date) as Array<{ id: number; type: 'in' | 'out'; pos: number | null }>;
  if (day.some(o => o.pos === null)) {
    const st = finDb().prepare('UPDATE fin_op SET pos = ? WHERE id = ?');
    [...day].sort(dayOrder).forEach((o, i) => { o.pos = i + 1; st.run(i + 1, o.id); });
  }
  return day.reduce((m, o) => Math.max(m, o.pos ?? 0), 0) + 1;
};
/**
 * Вернуть удалённые будущие строки по графику (30.11, решение владельца: «если удалим платежи Ко-Фи, Альт1 и выводы — чтобы не потерялись»).
 * Удалённая человеком строка с ключом K-/INV-/OZ#/WB# и датой не раньше сегодня встаёт обратно, если такого ключа в календаре нет.
 * Убрать платёж насовсем — статус «Отменено» (строка остаётся, в расчёт не идёт).
 */
/**
 * Графики кредитов (30.11): запомнить каждый платёж K-n#m в последнем виде (правки человека тоже).
 * Первый раз — ещё и из журнала (там лежат удалённые 30.11 строки 2027 года).
 */
export function snapSchedules(): number {
  const up = finDb().prepare('INSERT INTO fin_sched (key, op, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET op = excluded.op, updated_at = excluded.updated_at');
  let n = 0;
  tx(() => {
    if (!(finDb().prepare('SELECT 1 FROM fin_sched LIMIT 1').get())) {
      const rows = finDb().prepare("SELECT action, detail FROM fin_log WHERE action IN ('op.add', 'op.edit', 'op.delete') AND detail LIKE '%\"key\":\"K-%' ESCAPE '\\' ORDER BY id").all() as Array<{ action: string; detail: string }>;
      for (const r of rows) {
        let o: any = null; try { const d = JSON.parse(r.detail); o = r.action === 'op.edit' ? d.to : d; } catch (e) { console.warn('[finance] строка журнала не читается:', (e as Error).message); }
        if (o?.key && /^K-\d+#/.test(o.key)) { up.run(o.key, JSON.stringify(o), now()); n++; }
      }
    }
    for (const o of allOps().filter(x => x.key && /^K-\d+#/.test(x.key))) { up.run(o.key, JSON.stringify(o), now()); n++; }
  });
  return n;
}
/** Кредиты, которые сверка не ставит сама (решение владельца 30.11: только Альт1 и Ко-Фи; займ Ozon Ozon удерживает из выплаты сам). */
export function autoLoanSkip(): Set<string> {
  const r = finDb().prepare("SELECT v FROM fin_setting WHERE k = 'auto_loans_skip'").get() as { v: string } | undefined;
  try { return new Set(r ? JSON.parse(r.v) : ['K-5']); } catch (e) { console.warn('[finance] список исключённых кредитов не читается:', (e as Error).message); return new Set(['K-5']); }
}
/**
 * Когда приходят деньги WB (10.12, решение владельца: «сдвинь прогноз WB на неделю раньше, при необходимости — двигай позже»).
 * Ключ строки WB#<дата> остаётся по старому правилу (заявка-понедельник + 22 дня) — по нему строки узнаются и не дублируются.
 * Дата строки = заявка + lag. lag = середина (медиана) по 3 последним выплатам WB, отмеченным «Исполнено»
 * (дата строки − заявка), но не раньше 15 дней (на неделю раньше старого правила) и не позже 30.
 * В ноябре–декабре 2026 деньги шли через 25, 23, 14, 10 дней после заявки.
 */
export const WB_KEY_LAG = 22, WB_LAG_MIN = 15, WB_LAG_MAX = 30;
export function wbPayLag(ops: FinOp[] = allOps()): { lag: number; seen: number[] } {
  // 28.12.2026: если агент на Mac за последние 2 недели читал «Историю платежей» WB — берём срок оттуда
  // (WB в декабре платил через 9 дней, меньше прежнего нижнего предела 15).
  try {
    const r = finDb().prepare("SELECT v FROM fin_setting WHERE k = 'wb_cabinet_lag'").get() as { v: string } | undefined;
    const c = r ? JSON.parse(r.v) : null;
    if (c && Number(c.lag) > 0 && Date.now() - Date.parse(c.at) < 14 * 86_400_000) return { lag: Math.min(WB_LAG_MAX, Math.max(3, Number(c.lag))), seen: [Number(c.lag)] };
  } catch (e) { console.warn('[finance-wb] срок выплат из кабинета не прочитан:', (e as Error).message); }
  const done = ops.filter(o => o.cat === 'Выплата Wildberries' && o.status === 'Исполнено' && /^WB#\d{4}-\d{2}-\d{2}$/.test(o.key ?? ''))
    .map(o => ({ nominal: o.key!.slice(3), date: o.date })).sort((a, b) => a.nominal.localeCompare(b.nominal)).slice(-3);
  const seen = done.map(x => dayNum(x.date) - (dayNum(x.nominal) - WB_KEY_LAG));
  if (!seen.length) return { lag: WB_LAG_MIN, seen };
  const s = [...seen].sort((a, b) => a - b);
  const med = s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2);
  return { lag: Math.min(WB_LAG_MAX, Math.max(WB_LAG_MIN, med)), seen };
}
/** Строку календаря двигает только программа: её последним правил агент WB или прогноз (человек мог сдвинуть дату сам — тогда не трогаем). */
/** Строку последним правил агент (а не человек) — её дату агент вправе двигать. */
export const autoOwned = (o: FinOp) => o.updatedBy === 'WB API' || o.updatedBy === 'Ozon API' || o.updatedBy === 'Прогноз выплат';
const PAYOUT_FC = [
  { cat: 'Выплата Ozon', pre: 'OZ#', wd: 3, descr: 'Ozon Avto Vibe · прогноз недельной выплаты', who: 'Прогноз выплат' },
  { cat: 'Выплата Wildberries', pre: 'WB#', wd: 2, descr: 'WB ИП Алешко · прогноз недельной выплаты', who: 'Прогноз выплат' },
] as const;
/**
 * Будущие выплаты площадок до конца следующего года (30.11): каждую неделю (Ozon — среда, WB — вторник) после последней
 * известной выплаты — строка «Прогноз» с медианой последних 8 выплат. Настоящая сумма из кабинета заменяет её по ключу (OZ#/WB# дата).
 * Нет строки (удалили) — ставим снова; «Отменено» — ключ занят, не ставим. Прогноз, который никто не правил, подтягивает свежую медиану.
 */
export function ensurePayoutForecasts(who: string, today = mskToday()): number {
  const until = `${Number(today.slice(0, 4)) + 1}-12-31`;
  const ops = allOps();
  let n = 0;
  for (const p of PAYOUT_FC) {
    const mine = ops.filter(o => o.type === 'in' && o.cat === p.cat);
    const real = mine.filter(o => o.status !== 'Прогноз' && o.status !== 'Отменено' && o.status !== 'Перенесено' && o.plan > 0).sort((x, y) => x.date.localeCompare(y.date));
    if (real.length < 3) continue;   // не на чем считать
    const last8 = real.slice(-8).map(o => (o.status === 'Исполнено' && o.fact !== null ? o.fact : o.plan)).sort((x, y) => x - y);
    const med = Math.round(last8.length % 2 ? last8[(last8.length - 1) / 2] : (last8[last8.length / 2 - 1] + last8[last8.length / 2]) / 2);
    const acc = real[real.length - 1].account;
    // 10.12: WB — недели считаем по ключу (расчётная дата), строку ставим на lag − 22 дня от неё (сейчас — на неделю раньше)
    const shift = p.pre === 'WB#' ? wbPayLag(ops).lag - WB_KEY_LAG : 0;
    const nominal = (o: FinOp) => (o.key?.startsWith(p.pre) && /^\d{4}-\d{2}-\d{2}$/.test(o.key.slice(p.pre.length)) ? o.key.slice(p.pre.length) : dayStr(dayNum(o.date) - shift));
    let d = Math.max(...real.map(o => dayNum(nominal(o)))) + 7;
    while ((new Date(d * 86_400_000).getUTCDay()) !== p.wd) d++;
    if (d + shift < dayNum(today)) d += Math.ceil((dayNum(today) - d - shift) / 7) * 7;
    for (; dayStr(d + shift) <= until; d += 7) {
      const date = dayStr(d + shift), key = p.pre + dayStr(d);
      const near = mine.find(o => o.key === key) ?? mine.find(o => Math.abs(dayNum(o.date) - (d + shift)) <= 3);
      if (near) {
        if (near.key === key && near.status === 'Прогноз' && near.fact === null && near.updatedBy === p.who && (Math.abs(near.plan - med) > 1 || near.date !== date))
          { finDb().prepare('UPDATE fin_op SET plan = ?, date = ?, updated_at = ? WHERE id = ?').run(med, date, now(), near.id); }
        continue;
      }
      finDb().prepare(INS).run(params({ date, type: 'in', cat: p.cat, descr: p.descr, plan: med, fact: null, status: 'Прогноз', account: acc, source: p.who, resp: '',
        comment: 'медиана последних 8 выплат; сверка заменит суммой из кабинета, когда площадка её покажет', key }, p.who));
      n++;
    }
  }
  return n;
}
/**
 * Поставить недостающие будущие строки (30.11, решение владельца: «если удалили и забыли вернуть — пусть подтягиваются сами»).
 * Сверка в 08:06, 12:06, 18:06 МСК и кнопка «Выплаты и кредиты»:
 *  • кредиты — по запомненному графику (fin_sched): действующие кредиты, кроме исключённых (займ Ozon), дата не раньше сегодня, ключа в календаре нет;
 *    новый кредит, заведённый с графиком во вкладке «Кредиты», попадает сюда сам;
 *  • выплаты Ozon и WB — прогноз по неделям до конца следующего года (ensurePayoutForecasts).
 * Ничего не удаляет. Убрать платёж насовсем — статус «Отменено» (строка остаётся, ключ занят).
 */
export function ensureSchedules(who: string, today = mskToday()): { loans: number; payouts: number; investors: number } {
  snapSchedules();
  const have = new Set((finDb().prepare('SELECT key FROM fin_op WHERE key IS NOT NULL').all() as Array<{ key: string }>).map(r => r.key));
  const skip = autoLoanSkip();
  const active = new Set((finDb().prepare("SELECT id FROM fin_loan WHERE status = 'Действует'").all() as Array<{ id: string }>).map(r => r.id).filter(id => !skip.has(id)));
  const res = { loans: 0, payouts: 0, investors: 0 };
  tx(() => {
    for (const r of finDb().prepare('SELECT key, op FROM fin_sched ORDER BY key').all() as Array<{ key: string; op: string }>) {
      if (have.has(r.key) || !active.has(r.key.split('#')[0])) continue;
      let o: FinOp | null = null; try { o = JSON.parse(r.op); } catch (e) { console.warn('[finance] график не читается:', r.key, (e as Error).message); }
      if (!o || o.date < today) continue;
      const done = o.status === 'Исполнено';
      finDb().prepare(INS).run(params({ ...o, key: r.key, status: done ? 'План' : o.status, fact: done ? null : o.fact }, who));
      have.add(r.key); res.loans++;
    }
    res.payouts = ensurePayoutForecasts(who, today);
    // 04.12 (решение владельца): проценты и возвраты по действующим вкладам — тоже; строки считаются от условий вклада, как при его сохранении
    const openInt = new Map<string, number>();
    for (const r of finDb().prepare(`SELECT key, plan FROM fin_op WHERE key LIKE 'INV-%#%%' AND status NOT IN ('Исполнено', 'Отменено')`).all() as Array<{ key: string; plan: number }>) openInt.set(r.key, r.plan);
    for (const c of dealsCalc()) {
      const miss = investorSchedule(c, today, openInt).filter(o => o.key && !have.has(o.key));
      insertOps(miss, who); miss.forEach(o => have.add(o.key!)); res.investors += miss.length;
    }
  });
  if (res.loans || res.payouts || res.investors) {
    log(who, 'op.schedule', res);
    console.warn(`[finance] поставлены недостающие строки: кредиты ${res.loans}, инвесторы ${res.investors}, прогноз выплат ${res.payouts} (${who})`);
  }
  return res;
}
/** Кнопка «Выплаты и кредиты»: графики кредитов, прогноз выплат, возврат удалённых, выплаты Ozon и WB из кабинетов. */
export async function syncAll(who: string): Promise<{ loans: number; payouts: number; investors: number; restored: number; ozon: string; wb: string }> {
  const restored = restoreGuarded(who).restored;
  const sch = ensureSchedules(who);
  const say = (s: { ok: boolean; error?: string; added: number; updated: number } | null, skip?: string) =>
    skip ?? (!s ? 'не настроено' : s.ok ? `новых ${s.added}, исправлено ${s.updated}` : 'не прочитано: ' + (s.error ?? ''));
  const oz = await import('./financeOzon'); const wb = await import('./financeWb');
  const ozS = await oz.syncOzonPayouts('кнопка ' + who);
  // у WB лимит — 1 запрос в минуту: если только что обновлялись, не ждём очередь
  const last = wb.wbState(); const fresh = last?.ok && Date.now() - Date.parse(last.at) < 90_000;
  const wbS = fresh ? null : await wb.syncWbPayouts('кнопка ' + who);
  return { ...sch, restored, ozon: say(ozS), wb: say(wbS, fresh ? 'обновлялись минуту назад' : undefined) };
}
export function restoreGuarded(who = 'Сверка графиков', today = mskToday()): { restored: number; keys: string[] } {
  const rows = finDb().prepare('SELECT key, op FROM fin_restore').all() as Array<{ key: string; op: string }>;
  const keys: string[] = [];
  tx(() => {
    for (const r of rows) {
      let o: FinOp | null = null;
      try { o = JSON.parse(r.op); } catch (e) { console.warn('[finance] строка для возврата не читается:', r.key, (e as Error).message); }
      const has = finDb().prepare('SELECT 1 FROM fin_op WHERE key = ?').get(r.key);
      finDb().prepare('DELETE FROM fin_restore WHERE key = ?').run(r.key);
      if (!o || has || o.date < today || autoLoanSkip().has(r.key.split('#')[0])) continue;
      const res = finDb().prepare(INS).run(params({ ...o, key: r.key }, who));
      if (o.items?.length) writeItems(Number(res.lastInsertRowid), o.items);
      keys.push(r.key);
    }
  });
  if (keys.length) {
    log(who, 'op.restore', { keys });
    console.warn(`[finance] возвращены удалённые строки по графику: ${keys.length} (${keys.slice(0, 5).join(', ')}${keys.length > 5 ? '…' : ''})`);
  }
  return { restored: keys.length, keys };
}

// ─── справочник дней (30.11) ───────────────────────────────────────────────
// Блоки частых операций («День 1», «Аренда и зарплаты»…): владелец с партнёром собирают их сами,
// потом копируют блок целиком или отдельные строки на нужную дату календаря.
export type TplOp = { id: number; blockId: number; pos: number; type: 'in' | 'out'; cat: string; descr: string; plan: number; account: string; resp: string; comment: string };
export type TplBlock = { id: number; name: string; pos: number; ops: TplOp[] };
export function tplAll(): TplBlock[] {
  const blocks = finDb().prepare('SELECT * FROM fin_tpl_block ORDER BY pos, id').all() as Array<{ id: number; name: string; pos: number }>;
  const ops = (finDb().prepare('SELECT * FROM fin_tpl_op ORDER BY pos, id').all() as any[]).map(r => ({ id: r.id, blockId: r.block_id, pos: r.pos, type: r.type, cat: r.cat,
    descr: r.descr, plan: r.plan, account: r.account, resp: r.resp, comment: r.comment }) as TplOp);
  return blocks.map(b => ({ id: b.id, name: b.name, pos: b.pos, ops: ops.filter(o => o.blockId === b.id) }));
}
const blockExists = (id: number) => !!finDb().prepare('SELECT 1 FROM fin_tpl_block WHERE id = ?').get(id);
const newBlock = (name: string): number => {
  const m = (finDb().prepare('SELECT MAX(pos) AS m FROM fin_tpl_block').get() as { m: number | null }).m ?? 0;
  return Number(finDb().prepare('INSERT INTO fin_tpl_block (name, pos) VALUES (?, ?)').run(name, m + 1).lastInsertRowid);
};
/** Блок: новый { name }, переименовать { id, name }, удалить { id, delete: true }. */
export function tplBlock(body: any, who: string): TplBlock[] {
  const id = Number(body?.id) || 0;
  if (body?.delete) {
    tx(() => { finDb().prepare('DELETE FROM fin_tpl_op WHERE block_id = ?').run(id); finDb().prepare('DELETE FROM fin_tpl_block WHERE id = ?').run(id); });
    log(who, 'tpl.block.delete', { id }); return tplAll();
  }
  const name = String(body?.name ?? '').trim().slice(0, 120); if (!name) throw new Error('назовите блок');
  if (id) { if (!blockExists(id)) throw new Error('блок уже удалён — обновите страницу'); finDb().prepare('UPDATE fin_tpl_block SET name = ? WHERE id = ?').run(name, id); }
  else newBlock(name);
  log(who, id ? 'tpl.block.rename' : 'tpl.block.add', { id, name }); return tplAll();
}
function cleanTplOp(o: any): Omit<TplOp, 'id' | 'pos'> {
  const blockId = Number(o?.blockId) || 0; if (!blockExists(blockId)) throw new Error('блок не найден — обновите страницу');
  if (o.type !== 'in' && o.type !== 'out') throw new Error('приход или расход?');
  const plan = Number(o.plan); if (!Number.isFinite(plan) || plan < 0) throw new Error('сумма — не число');
  if (!String(o.cat ?? '').trim() && !String(o.descr ?? '').trim()) throw new Error('укажите статью или описание');
  const s = (v: unknown, n = 500) => String(v ?? '').trim().slice(0, n);
  return { blockId, type: o.type, cat: s(o.cat, 120), descr: s(o.descr), plan: Math.round(plan * 100) / 100, account: s(o.account, 120), resp: s(o.resp, 120), comment: s(o.comment, 1000) };
}
const tplParams = (o: Omit<TplOp, 'id'>) => ({ block_id: o.blockId, pos: o.pos, type: o.type, cat: o.cat, descr: o.descr, plan: o.plan, account: o.account, resp: o.resp, comment: o.comment });
const TPL_INS = 'INSERT INTO fin_tpl_op (block_id, pos, type, cat, descr, plan, account, resp, comment) VALUES (@block_id, @pos, @type, @cat, @descr, @plan, @account, @resp, @comment)';
const tplEnd = (blockId: number) => ((finDb().prepare('SELECT MAX(pos) AS m FROM fin_tpl_op WHERE block_id = ?').get(blockId) as { m: number | null }).m ?? 0) + 1;
/** Строка блока: новая / правка { id, … } / удалить { ids, delete: true }. */
export function tplOp(body: any, who: string): TplBlock[] {
  if (body?.delete) {
    const ids = (Array.isArray(body.ids) ? body.ids : [body.id]).map(Number).filter((n: number) => n > 0);
    tx(() => { const st = finDb().prepare('DELETE FROM fin_tpl_op WHERE id = ?'); for (const x of ids) st.run(x); });
    log(who, 'tpl.op.delete', { ids }); return tplAll();
  }
  const id = Number(body?.id) || 0;
  const o = cleanTplOp(body); rememberNames(o);
  if (id) {
    const old = finDb().prepare('SELECT * FROM fin_tpl_op WHERE id = ?').get(id) as any; if (!old) throw new Error('строка уже удалена — обновите страницу');
    finDb().prepare('UPDATE fin_tpl_op SET block_id=@block_id, pos=@pos, type=@type, cat=@cat, descr=@descr, plan=@plan, account=@account, resp=@resp, comment=@comment WHERE id=@id')
      .run({ ...tplParams({ ...o, pos: old.block_id === o.blockId ? old.pos : tplEnd(o.blockId) }), id });
  } else finDb().prepare(TPL_INS).run(tplParams({ ...o, pos: tplEnd(o.blockId) }));
  log(who, id ? 'tpl.op.edit' : 'tpl.op.add', { id, ...o }); return tplAll();
}
/** Порядок строк блока (перетаскивание). */
export function tplOrder(body: any): TplBlock[] {
  const blockId = Number(body?.blockId) || 0;
  const ids = (Array.isArray(body?.ids) ? body.ids : []).map(Number);
  tx(() => { const st = finDb().prepare('UPDATE fin_tpl_op SET pos = ? WHERE id = ? AND block_id = ?'); ids.forEach((id: number, i: number) => st.run(i + 1, id, blockId)); });
  return tplAll();
}
/** Справочник → календарь на дату `to`: статус «План», в конец дня, в порядке блока. blockIds — блоки целиком, ids — отдельные строки. */
export function tplApply(body: any, who: string): { ops: FinOp[]; dates: string[] } {
  const to = String(body?.to ?? ''); if (!isDate(to)) throw new Error('выберите день, куда копировать');
  const bIds = new Set((Array.isArray(body?.blockIds) ? body.blockIds : []).map(Number));
  const oIds = new Set((Array.isArray(body?.ids) ? body.ids : []).map(Number));
  const list = tplAll().flatMap(b => b.ops.filter(o => bIds.has(b.id) || oIds.has(o.id)));
  if (!list.length) throw new Error('в выбранном нет ни одной строки');
  if (list.length > 300) throw new Error('за раз — не больше 300 строк');
  const out: FinOp[] = [];
  tx(() => {
    let pos = nextPos(to);
    for (const t of list) {
      const o = { date: to, type: t.type, cat: t.cat, descr: t.descr, plan: t.plan, fact: null, status: 'План' as OpStatus, account: t.account, source: who, resp: t.resp, comment: t.comment, key: null };
      const r = finDb().prepare(INS).run(params(o, who));
      finDb().prepare('UPDATE fin_op SET pos = ? WHERE id = ?').run(pos++, r.lastInsertRowid);
      out.push(oneOp(r.lastInsertRowid));
    }
  });
  log(who, 'tpl.apply', { to, blockIds: [...bIds], ids: [...oIds], count: out.length });
  return { ops: out, dates: [to] };
}
/** Строки календаря → в блок справочника (blockId или новый блок newName). Дата, статус и факт не переносятся. */
export function tplFromOps(body: any, who: string): TplBlock[] {
  const ids = (Array.isArray(body?.ids) ? body.ids : []).map(Number).filter((n: number) => n > 0);
  if (!ids.length) throw new Error('не выбрано ни одной строки');
  if (ids.length > 300) throw new Error('за раз — не больше 300 строк');
  let blockId = Number(body?.blockId) || 0;
  tx(() => {
    if (!blockId) {
      const name = String(body?.newName ?? '').trim().slice(0, 120); if (!name) throw new Error('назовите новый блок');
      blockId = newBlock(name);
    } else if (!blockExists(blockId)) throw new Error('блок не найден — обновите страницу');
    const ops = allOps().filter(o => ids.includes(o.id)).sort((a, b) => (a.date === b.date ? dayOrder(a, b) : a.date < b.date ? -1 : 1));
    let pos = tplEnd(blockId);
    const st = finDb().prepare(TPL_INS);
    for (const o of ops) st.run(tplParams({ blockId, pos: pos++, type: o.type, cat: o.cat, descr: o.descr, plan: o.plan, account: o.account, resp: o.resp, comment: '' }));
  });
  log(who, 'tpl.from', { ids, blockId }); return tplAll();
}

// ─── инвесторы ─────────────────────────────────────────────────────────────
/** Пересобрать будущие строки вклада: неисполненные строки с ключом `${id}#` заменяются новым графиком. */
function rebuildDealOps(id: string, who: string) {
  finDb().prepare(`DELETE FROM fin_op WHERE key LIKE ? AND status NOT IN ('Исполнено')`).run(`${id}#%`);
  const c = dealsCalc().find(d => d.id === id); if (!c) return;
  const have = new Set(finDb().prepare('SELECT key FROM fin_op WHERE key LIKE ?').all(`${id}#%`).map((r: any) => r.key));
  insertOps(investorSchedule(c, mskToday()).filter(o => !have.has(o.key)), who);
}
function nextDealId(): string {
  // 01.01.2027: номер удалённого (отменённого продления) вклада второй раз не выдаём — иначе в «Истории» нового вклада
  // всплывали действия старого (INV-046 был у Татьяны 07.12, потом у Светланы 10.12)
  const r = finDb().prepare(`SELECT id FROM fin_deal`).all() as Array<{ id: string }>;
  const logged = (finDb().prepare(`SELECT detail FROM fin_log WHERE action = 'deal.add'`).all() as Array<{ detail: string }>)
    .map(x => { const m = /"id":"INV-(\d+)"/.exec(x.detail); return m ? Number(m[1]) : 0; });
  const n = Math.max(0, ...r.map(x => Number(x.id.replace(/\D/g, '')) || 0), ...logged) + 1; return 'INV-' + String(n).padStart(3, '0');
}
function cleanDeal(d: any, id: string): InvestorDeal {
  const s = (v: unknown, n = 200) => String(v ?? '').trim().slice(0, n);
  if (!s(d?.person)) throw new Error('укажите инвестора');
  if (!isDate(d?.start)) throw new Error('укажите дату получения');
  const amount = Number(d.amount), rate = Number(d.rate), term = Math.round(Number(d.term));
  if (!(amount > 0)) throw new Error('сумма вклада — больше нуля'); if (!(rate >= 0 && rate < 200)) throw new Error('ставка — % годовых, например 18');
  if (!(term > 0 && term <= 120)) throw new Error('срок — месяцев, от 1 до 120');
  const mode = d.mode === 'Ежемесячно' ? 'Ежемесячно' : 'В конце срока';
  const status = ['Действует', 'Возвращён', 'Пролонгирован'].includes(d.status) ? d.status : 'Действует';
  const pd = d.payDay === null || d.payDay === undefined || d.payDay === '' ? null : Math.round(Number(d.payDay));
  if (pd !== null && !(pd >= 1 && pd <= 31)) throw new Error('день выплаты процентов — число от 1 до 31');
  return { id, person: s(d.person), name: s(d.name) || `${s(d.person)} ${d.start.slice(8, 10)}.${d.start.slice(5, 7)}.${d.start.slice(0, 4)}`, start: d.start, amount, rate, term, mode, status, fromId: d.fromId ? s(d.fromId, 20) : null, comment: s(d.comment, 1000), payDay: mode === 'Ежемесячно' ? pd : null };
}
const UPSERT_DEAL = `INSERT INTO fin_deal (id, person, name, start, amount, rate, term, mode, status, from_id, comment, pay_day) VALUES (@id, @person, @name, @start, @amount, @rate, @term, @mode, @status, @from_id, @comment, @pay_day)
  ON CONFLICT(id) DO UPDATE SET person=excluded.person, name=excluded.name, start=excluded.start, amount=excluded.amount, rate=excluded.rate, term=excluded.term, mode=excluded.mode, status=excluded.status, from_id=excluded.from_id, comment=excluded.comment, pay_day=excluded.pay_day`;
const dealParams = (d: InvestorDeal) => ({ id: d.id, person: d.person, name: d.name, start: d.start, amount: d.amount, rate: d.rate, term: d.term, mode: d.mode, status: d.status, from_id: d.fromId, comment: d.comment, pay_day: d.payDay ?? null });

export function saveDeal(body: any, who: string, opts: { received?: boolean } = {}): DealCalc {
  const isNew = !body?.id;
  const id = isNew ? nextDealId() : String(body.id);
  const old = isNew ? null : finDb().prepare('SELECT * FROM fin_deal WHERE id = ?').get(id);
  if (!isNew && !old) throw new Error('вклад не найден');
  // 01.01.2027: страница, открытая до выкладки поля «День выплаты процентов», его не присылает — тогда день не сбрасываем
  const d = cleanDeal(old && body?.payDay === undefined ? { ...body, payDay: old.pay_day } : body, id);
  tx(() => {
    finDb().prepare(UPSERT_DEAL).run(dealParams(d));
    if (isNew && opts.received !== false) finDb().prepare('INSERT INTO fin_move (date, deal_id, kind, amount, comment, source) VALUES (?, ?, ?, ?, ?, ?)').run(d.start, id, 'Вклад получен', d.amount, d.fromId ? `пролонгация ${d.fromId}` : '', who);
    finDb().prepare('INSERT OR IGNORE INTO fin_list (kind, name) VALUES (?, ?)').run('person', d.person);
    rebuildDealOps(id, who);
  });
  log(who, isNew ? 'deal.add' : 'deal.edit', { from: old ? rowDeal(old) : null, to: d });
  return dealsCalc().find(x => x.id === id)!;
}

/**
 * Выплата по вкладу (10.12): проценты и/или тело одним действием. Больше остатка выплатить нельзя — так случайное второе
 * нажатие не задвоит выплату. Ближайшая неисполненная строка календаря становится «Исполнено»; всё выплачено — вклад «Возвращён».
 * В журнал (deal.pay) пишется всё, что нужно для отмены: номера движений, строки календаря до правки, статус вклада.
 */
export function payDeal(body: any, who: string): DealCalc {
  const dealId = String(body?.dealId ?? ''); const deal = finDb().prepare('SELECT * FROM fin_deal WHERE id = ?').get(dealId); if (!deal) throw new Error('вклад не найден');
  if (!isDate(body?.date)) throw new Error('укажите дату');
  const c0 = dealsCalc().find(x => x.id === dealId)!;
  if (c0.status !== 'Действует') throw new Error(`вклад уже ${c0.status === 'Возвращён' ? 'закрыт — тело и проценты выплачены' : c0.status.toLowerCase()}`);
  const int = Math.round(Number(body?.interest ?? 0) * 100) / 100, bod = Math.round(Number(body?.body ?? 0) * 100) / 100;
  if (!(int >= 0) || !(bod >= 0) || int + bod <= 0) throw new Error('укажите сумму выплаты');
  const r = (n: number) => `${Math.round(n).toLocaleString('ru-RU')} ₽`;
  if (int > c0.remInt + 1) throw new Error(c0.remInt <= 0.5 ? `проценты уже выплачены полностью (${r(c0.paidInt)})` : `по процентам осталось ${r(c0.remInt)} — больше выплатить нельзя`);
  if (bod > c0.remBody + 1) throw new Error(c0.remBody <= 0.5 ? 'тело вклада уже возвращено' : `тела вклада осталось ${r(c0.remBody)} — больше выплатить нельзя`);
  const comment = String(body.comment ?? '').slice(0, 500);
  const parts: Array<{ kind: MoveKind; amount: number; moveId: number; opBefore: FinOp | null }> = [];
  tx(() => {
    for (const [kind, amount] of [['Проценты', int], ['Возврат тела', bod]] as Array<[MoveKind, number]>) {
      if (amount <= 0) continue;
      const ins = finDb().prepare('INSERT INTO fin_move (date, deal_id, kind, amount, comment, source) VALUES (?, ?, ?, ?, ?, ?)').run(body.date, dealId, kind, amount, comment, who);
      // ближайшая неисполненная строка этого вида → «Исполнено» с фактом
      const row = kind === 'Проценты'
        ? finDb().prepare(`SELECT * FROM fin_op WHERE key LIKE ? ESCAPE '\\' AND status NOT IN ('Исполнено','Отменено') ORDER BY date LIMIT 1`).get(`${dealId}#\\%%`)
        : finDb().prepare(`SELECT * FROM fin_op WHERE key = ? AND status NOT IN ('Исполнено','Отменено')`).get(`${dealId}#body`);
      const opBefore = row ? oneOp(row.id) : null;
      if (row) finDb().prepare(`UPDATE fin_op SET status='Исполнено', fact=?, date=?, comment=?, updated_at=?, updated_by=? WHERE id=?`)
        .run(amount, body.date, [row.comment, `выплачено ${body.date.slice(8, 10)}.${body.date.slice(5, 7)} (лист «Инвесторы»)`].filter(Boolean).join('; '), now(), who, row.id);
      parts.push({ kind, amount, moveId: Number(ins.lastInsertRowid), opBefore });
    }
    const c = dealsCalc().find(x => x.id === dealId)!;
    if (c.returned >= c.amount - 0.5 && c.remInt <= 0.5) finDb().prepare(`UPDATE fin_deal SET status='Возвращён' WHERE id=?`).run(dealId);
    rebuildDealOps(dealId, who);
  });
  log(who, 'deal.pay', { dealId, date: body.date, comment, parts, statusBefore: deal.status });
  return dealsCalc().find(x => x.id === dealId)!;
}
/** Старый вызов (агент, прежний экран): одно движение. «Вклад получен» — как раньше, без проверок остатка. */
export function addMove(body: any, who: string): DealCalc {
  const kind = body?.kind as MoveKind; if (!['Проценты', 'Возврат тела', 'Вклад получен'].includes(kind)) throw new Error('что это за движение?');
  if (kind === 'Проценты') return payDeal({ ...body, interest: body.amount, body: 0 }, who);
  if (kind === 'Возврат тела') return payDeal({ ...body, interest: 0, body: body.amount }, who);
  const dealId = String(body?.dealId ?? ''); if (!finDb().prepare('SELECT 1 FROM fin_deal WHERE id = ?').get(dealId)) throw new Error('вклад не найден');
  if (!isDate(body?.date)) throw new Error('укажите дату'); const amount = Number(body.amount); if (!(amount > 0)) throw new Error('сумма — больше нуля');
  const ins = finDb().prepare('INSERT INTO fin_move (date, deal_id, kind, amount, comment, source) VALUES (?, ?, ?, ?, ?, ?)').run(body.date, dealId, kind, amount, String(body.comment ?? '').slice(0, 500), who);
  log(who, 'deal.move', { ...body, moveId: Number(ins.lastInsertRowid) });
  return dealsCalc().find(x => x.id === dealId)!;
}

// ─── история вклада и отмена действий (10.12, просьба владельца: «нажал не то — нужно откатить») ─────────────
export type DealEvent = { id: number; ts: string; who: string; action: string; text: string; canUndo: boolean; undone: boolean; why?: string };
const UNDOABLE = new Set(['deal.pay', 'deal.move', 'deal.edit', 'deal.prolong', 'op.edit']);
const rr = (n: unknown) => `${Math.round(Number(n) || 0).toLocaleString('ru-RU')} ₽`;
const dm = (d: unknown) => (typeof d === 'string' && d.length >= 10 ? `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}` : '');
function dealLogRows(id: string): Array<{ id: number; ts: string; who: string; action: string; d: any }> {
  // номер вклада мог принадлежать удалённому раньше вкладу — берём только события после последнего «вклад записан» с этим номером
  const born = (finDb().prepare(`SELECT id, detail FROM fin_log WHERE action = 'deal.add' AND detail LIKE ? ORDER BY id DESC`).all(`%"${id}"%`) as any[])
    .find(r => { try { return JSON.parse(r.detail)?.to?.id === id; } catch { return false; } })?.id ?? 0;
  return (finDb().prepare(`SELECT id, ts, who, action, detail FROM fin_log WHERE detail LIKE ? AND id >= ? ORDER BY id DESC LIMIT 200`).all(`%"${id}%`, born) as any[])
    .map(r => { let d: any = null; try { d = JSON.parse(r.detail); } catch { d = null; } return { id: r.id, ts: r.ts, who: r.who, action: r.action, d }; })
    .filter(r => r.d && (r.action !== 'op.edit' || String(r.d.to?.key ?? r.d.from?.key ?? '').startsWith(id + '#'))
      && (r.action !== 'deal.add' || r.d.to?.id === id)   // «вклад записан» — только свой, не продления, которое ссылается на этот вклад
      && (r.action !== 'deal.unprolong' || r.d.back === id || r.d.deleted?.id === id));
}
const undoneIds = (): Set<number> => new Set((finDb().prepare(`SELECT detail FROM fin_log WHERE action = 'undo'`).all() as any[]).map(r => { try { return Number(JSON.parse(r.detail).logId); } catch { return 0; } }));
function eventText(id: string, r: { action: string; d: any }): string {
  const d = r.d;
  switch (r.action) {
    case 'deal.add': return `Вклад записан: ${rr(d.to?.amount)}, ${d.to?.rate}% на ${d.to?.term} мес., с ${dm(d.to?.start)}`;
    case 'deal.edit': {
      const ch: string[] = []; const L: Record<string, string> = { amount: 'сумма', rate: 'ставка', term: 'срок', start: 'дата вклада', mode: 'проценты', name: 'название', person: 'инвестор', comment: 'комментарий', status: 'статус', payDay: 'день процентов' };
      for (const k of Object.keys(L)) if (d.from && d.to && String(d.from[k] ?? '') !== String(d.to[k] ?? '')) ch.push(`${L[k]}: ${d.from[k] || '—'} → ${d.to[k] || '—'}`);
      return `Вклад изменён${ch.length ? ': ' + ch.join('; ') : ''}`;
    }
    case 'deal.pay': return `Выплата ${dm(d.date)}: ${(d.parts ?? []).map((p: any) => `${p.kind === 'Проценты' ? 'проценты' : 'тело'} ${rr(p.amount)}`).join(' + ')}`;
    case 'deal.move': return `${d.kind === 'Проценты' ? 'Выплата процентов' : d.kind === 'Возврат тела' ? 'Возврат тела' : d.kind} ${dm(d.date)}: ${rr(d.amount)}`;
    case 'deal.prolong': return d.from === id ? `Продлён — новый вклад ${d.to}` : `Создан продлением вклада ${d.from}`;
    case 'deal.unprolong': return `Продление отменено (${d.deleted?.id ?? ''} удалён)`;
    case 'op.edit': {
      const f = d.from ?? {}, t = d.to ?? {}; const what = String(t.key ?? f.key ?? '').includes('#body') ? 'возврат тела' : 'проценты';
      const ch: string[] = [];
      if (f.status !== t.status) ch.push(`${f.status} → ${t.status}`);
      if (f.date !== t.date) ch.push(`дата ${dm(f.date)} → ${dm(t.date)}`);
      if (Number(f.plan) !== Number(t.plan)) ch.push(`сумма ${rr(f.plan)} → ${rr(t.plan)}`);
      return `Календарь, ${what} ${dm(t.date ?? f.date)}: ${ch.join(', ') || 'правка'}`;
    }
    case 'op.delete': return `Календарь: строка удалена (${d.cat ?? ''} ${rr(d.plan)} на ${dm(d.date)})`;
    case 'undo': return `Отменено: ${d.text ?? d.action}`;
    default: return r.action;
  }
}
export function dealHistory(id: string): DealEvent[] {
  const undone = undoneIds();
  return dealLogRows(id).map((r, i, all) => {
    const ev: DealEvent = { id: r.id, ts: r.ts, who: r.who, action: r.action, text: eventText(id, r), canUndo: false, undone: undone.has(r.id) };
    if (!UNDOABLE.has(r.action) || ev.undone) return ev;
    if (r.action === 'deal.prolong' && r.d.from !== id && r.d.to !== id) return ev;
    if (r.action === 'deal.prolong' && !finDb().prepare('SELECT 1 FROM fin_deal WHERE id = ?').get(r.d.to)) { ev.why = 'продление уже отменено'; return ev; }
    if (r.action === 'op.edit') {
      const cur = finDb().prepare('SELECT * FROM fin_op WHERE id = ?').get(r.d.to?.id ?? r.d.from?.id);
      if (!cur) { ev.why = 'строки уже нет'; return ev; }
      if (cur.status !== r.d.to?.status || cur.date !== r.d.to?.date || Number(cur.plan) !== Number(r.d.to?.plan)) { ev.why = 'строку потом меняли ещё — сначала отмените более поздние правки'; return ev; }
    }
    if (r.action === 'deal.edit' && all.slice(0, i).some(x => x.action === 'deal.edit' && !undone.has(x.id))) { ev.why = 'есть более поздние правки вклада — сначала отмените их'; return ev; }
    ev.canUndo = true; return ev;
  });
}
/** Отменить действие из истории вклада. Каждая отмена тоже пишется в журнал (undo) и видна в истории. */
export function undoAction(body: any, who: string): DealCalc | null {
  const logId = Number(body?.logId); const dealId = String(body?.dealId ?? '');
  const ev = dealHistory(dealId).find(e => e.id === logId); if (!ev) throw new Error('действие не найдено — обновите страницу');
  if (ev.undone) throw new Error('это действие уже отменено');
  if (!ev.canUndo) throw new Error(ev.why ?? 'это действие отменить нельзя');
  const r = finDb().prepare('SELECT * FROM fin_log WHERE id = ?').get(logId) as any; const d = JSON.parse(r.detail);
  let result: DealCalc | null = null;
  const restoreOp = (o: FinOp | null) => { if (o && finDb().prepare('SELECT 1 FROM fin_op WHERE id = ?').get(o.id))
    finDb().prepare('UPDATE fin_op SET date = ?, plan = ?, fact = ?, status = ?, comment = ?, descr = ?, account = ?, resp = ?, updated_at = ?, updated_by = ? WHERE id = ?')
      .run(o.date, o.plan, o.fact, o.status, o.comment ?? '', o.descr ?? '', o.account ?? '', o.resp ?? '', now(), who, o.id); };
  if (r.action === 'deal.prolong') {
    result = unprolong({ id: d.to }, who);
  } else tx(() => {
    if (r.action === 'deal.pay' || r.action === 'deal.move') {
      const parts = r.action === 'deal.pay' ? d.parts : [{ kind: d.kind, amount: Number(d.amount), moveId: d.moveId, opBefore: null }];
      for (const p of parts) {
        // старые записи журнала без номера движения — ищем такое же движение (последнее)
        const mv = p.moveId ? finDb().prepare('SELECT id FROM fin_move WHERE id = ?').get(p.moveId)
          : finDb().prepare('SELECT id FROM fin_move WHERE deal_id = ? AND kind = ? AND date = ? AND abs(amount - ?) < 0.01 ORDER BY id DESC LIMIT 1').get(d.dealId, p.kind, d.date, p.amount);
        if (mv) finDb().prepare('DELETE FROM fin_move WHERE id = ?').run(mv.id);
        restoreOp(p.opBefore);
      }
      const st = d.statusBefore ?? 'Действует';
      finDb().prepare('UPDATE fin_deal SET status = ? WHERE id = ?').run(st === 'Возвращён' ? 'Действует' : st, d.dealId);
      rebuildDealOps(d.dealId, who);
    } else if (r.action === 'deal.edit') {
      finDb().prepare(UPSERT_DEAL).run(dealParams(d.from));
      rebuildDealOps(d.from.id, who);
    } else if (r.action === 'op.edit') {
      restoreOp(d.from);
    }
  });
  log(who, 'undo', { logId, action: r.action, dealId, text: ev.text });
  return result ?? dealsCalc().find(x => x.id === dealId) ?? null;
}

/**
 * Быстрое продление (04.12, 07.12 — на любое число месяцев): с даты окончания старого вклада (прошла — с сегодня) на months мес.
 * под ту же ставку и с тем же порядком выплат. addInt (по умолчанию да) — невыплаченные проценты прибавляются к телу;
 * нет — проценты остаются строкой к выплате в дату окончания старого вклада.
 */
export function prolongYear(body: any, who: string): DealCalc {
  const c = dealsCalc().find(x => x.id === String(body?.id ?? '')); if (!c) throw new Error('вклад не найден');
  if (c.status !== 'Действует') throw new Error('продлить можно только действующий вклад');
  const months = body?.months === undefined ? 12 : Math.round(Number(body.months));
  if (!(months >= 1 && months <= 60)) throw new Error('срок продления — от 1 до 60 месяцев');
  const addInt = body?.addInt !== false;
  // 10.12: при продлении можно сменить ставку и порядок выплаты процентов (было 25 % в конце срока → 18 % ежемесячно)
  const rate = body?.rate === undefined || body?.rate === null || body?.rate === '' ? c.rate : Number(body.rate);
  if (!(rate > 0 && rate <= 100)) throw new Error('ставка — от 0 до 100 % годовых');
  const mode = body?.mode === 'Ежемесячно' || body?.mode === 'В конце срока' ? body.mode : c.mode;
  const int = Math.round(c.remInt);
  const amount = Math.round(c.remBody + (addInt ? int : 0)); if (!(amount > 0)) throw new Error('по вкладу ничего не осталось — продлевать нечего');
  const today = mskToday(); const start = c.end >= today ? c.end : today;
  const r = (n: number) => Math.round(n).toLocaleString('ru-RU');
  const cond = rate !== c.rate || mode !== c.mode ? `, ${rate}% ${mode === 'Ежемесячно' ? 'ежемесячно' : 'в конце срока'}` : '';
  return prolong({ id: c.id, name: c.name, start, amount, rate, term: months, mode,
    comment: addInt ? `продление ${c.id} на ${months} мес.${cond}: тело ${r(c.remBody)} + проценты ${r(int)} ₽`
      : `продление ${c.id} на ${months} мес.${cond}${int > 0.5 ? `; проценты ${r(int)} ₽ выплачиваются отдельно` : ''}` }, who);
}
/**
 * Отменить продление (07.12): новый вклад удаляется, старый снова «Действует» со своим графиком.
 * Можно, пока по новому вкладу ничего не выплачено. Удалённое целиком пишется в журнал (deal.unprolong).
 */
export function unprolong(body: any, who: string): DealCalc {
  const d = finDb().prepare('SELECT * FROM fin_deal WHERE id = ?').get(String(body?.id ?? '')); if (!d) throw new Error('вклад не найден');
  if (!d.from_id) throw new Error('этот вклад — не продление');
  if (d.status !== 'Действует') throw new Error('отменить можно только последнее продление: этот вклад уже продлён или закрыт');
  const old = finDb().prepare('SELECT * FROM fin_deal WHERE id = ?').get(d.from_id); if (!old) throw new Error('прежний вклад не найден');
  if (old.status !== 'Пролонгирован') throw new Error('прежний вклад не в статусе «Пролонгирован»');
  const moves = finDb().prepare('SELECT * FROM fin_move WHERE deal_id = ?').all(d.id) as any[];
  if (moves.some(m => m.kind !== 'Вклад получен')) throw new Error('по новому вкладу уже были выплаты — отменить нельзя, поправьте вклад вручную');
  const ops = finDb().prepare('SELECT * FROM fin_op WHERE key LIKE ?').all(`${d.id}#%`) as any[];
  if (ops.some(o => o.status === 'Исполнено')) throw new Error('по новому вкладу есть исполненные строки в календаре — отменить нельзя');
  tx(() => {
    finDb().prepare('DELETE FROM fin_op WHERE key LIKE ?').run(`${d.id}#%`);
    finDb().prepare('DELETE FROM fin_move WHERE deal_id = ?').run(d.id);
    finDb().prepare('DELETE FROM fin_deal WHERE id = ?').run(d.id);
    finDb().prepare(`UPDATE fin_deal SET status = 'Действует' WHERE id = ?`).run(old.id);
    rebuildDealOps(old.id, who);
  });
  // запись журнала режется до 4000 знаков: строки календаря — коротко, чтобы запись оставалась целой и её видела «История»
  log(who, 'deal.unprolong', { back: old.id, deleted: d, moves, ops: ops.map(o => ({ id: o.id, date: o.date, plan: o.plan, status: o.status, key: o.key })) });
  return dealsCalc().find(x => x.id === old.id)!;
}
export function prolong(body: any, who: string): DealCalc {
  const old = finDb().prepare('SELECT * FROM fin_deal WHERE id = ?').get(String(body?.id ?? '')); if (!old) throw new Error('вклад не найден');
  if (old.status !== 'Действует') throw new Error('продлить можно только действующий вклад');
  const oc = dealsCalc().find(x => x.id === old.id)!;
  // 07.12: проценты, которые не прибавили к новому вкладу, не теряются — строка к выплате в дату окончания старого
  const int = Math.round(oc.remInt);
  const keepInt = Math.min(int, Math.max(0, Math.round(oc.remBody + int - Number(body?.amount ?? 0))));
  let created: DealCalc | null = null;
  tx(() => {
    finDb().prepare(`UPDATE fin_deal SET status='Пролонгирован' WHERE id=?`).run(old.id);
    finDb().prepare(`DELETE FROM fin_op WHERE key LIKE ? AND status NOT IN ('Исполнено')`).run(`${old.id}#%`);
    if (keepInt > 0.5) insertOps(investorSchedule({ ...oc, mode: 'В конце срока', remBody: 0, remInt: keepInt }, mskToday())
      .map(o => ({ ...o, comment: 'вклад продлён без этих процентов — выплатить' })), who);
    created = saveDeal({ person: old.person, name: body.name, start: body.start, amount: body.amount, rate: body.rate, term: body.term, mode: body.mode, fromId: old.id, comment: body.comment ?? '', payDay: body.payDay !== undefined ? body.payDay : old.pay_day }, who);
  });
  log(who, 'deal.prolong', { from: old.id, to: created!.id });
  return created!;
}

// ─── кредиты ───────────────────────────────────────────────────────────────
export function loansCalc() {
  const ops = allOps();
  return finDb().prepare('SELECT * FROM fin_loan ORDER BY id').all().map(rowLoan).map((l: Loan) => loanCalc(l, ops));
}
export function saveLoan(body: any, who: string) {
  const l = body?.loan ?? {}; const s = (v: unknown, n = 300) => String(v ?? '').trim().slice(0, n);
  if (!s(l.lender)) throw new Error('укажите кредитора');
  let id = s(l.id, 20);
  if (!id) { const r = finDb().prepare('SELECT id FROM fin_loan').all() as Array<{ id: string }>; id = 'K-' + (r.reduce((m, x) => Math.max(m, Number(x.id.replace(/\D/g, '')) || 0), 0) + 1); }
  const loan: Loan = { id, lender: s(l.lender), contract: s(l.contract), purpose: s(l.purpose), issued: isDate(l.issued) ? l.issued : '', amount: Number(l.amount) || 0, received: Number(l.received) || 0,
    price: s(l.price), term: s(l.term), how: s(l.how), payment: Number(l.payment) || 0, debt: Number(l.debt) || 0, lastDate: isDate(l.lastDate) ? l.lastDate : '', status: l.status === 'Погашен' ? 'Погашен' : 'Действует', comment: s(l.comment, 1000) };
  tx(() => {
    finDb().prepare(`INSERT INTO fin_loan (id, lender, contract, purpose, issued, amount, received, price, term, how, payment, debt, last_date, status, comment)
      VALUES (@id, @lender, @contract, @purpose, @issued, @amount, @received, @price, @term, @how, @payment, @debt, @last_date, @status, @comment)
      ON CONFLICT(id) DO UPDATE SET lender=excluded.lender, contract=excluded.contract, purpose=excluded.purpose, issued=excluded.issued, amount=excluded.amount, received=excluded.received,
      price=excluded.price, term=excluded.term, how=excluded.how, payment=excluded.payment, debt=excluded.debt, last_date=excluded.last_date, status=excluded.status, comment=excluded.comment`)
      .run(loanParams(loan));
    const g = body?.schedule;
    if (g) {
      const count = Math.round(Number(g.count)), pay = Number(g.payment);
      if (!isDate(g.first) || !(count > 0 && count <= 260) || !(pay > 0)) throw new Error('график: первая дата, число платежей (до 260) и сумма платежа');
      const have = finDb().prepare('SELECT COUNT(*) AS n FROM fin_op WHERE key LIKE ?').get(`${id}#%`) as { n: number };
      if (have.n) throw new Error('у этого кредита уже есть платежи в календаре — правьте их в календаре');
      insertOps(loanSchedule(id, `${loan.lender}${loan.contract ? ' · ' + loan.contract : ''}`, g.first, count, pay, g.every === 'month' ? 'month' : 'week', s(g.account)), who);
    }
  });
  log(who, 'loan.save', body);
  return loansCalc().find((x: any) => x.id === id);
}

// ─── перенос из Google-таблицы ─────────────────────────────────────────────
export type ImportPayload = { settings: FinSettings; ops: Array<Omit<FinOp, 'id'>>; deals: InvestorDeal[]; moves: Array<Omit<InvestorMove, 'id'>>; loans: Loan[];
  categories: Array<{ name: string; type: 'in' | 'out' }>; accounts: string[] };
export function importAll(p: ImportPayload, who: string, force = false) {
  const n = (finDb().prepare('SELECT COUNT(*) AS n FROM fin_op').get() as { n: number }).n;
  if (n && !force) throw new Error(`в базе уже ${n} строк — перенос делается только в пустую базу`);
  tx(() => {
    for (const t of ['fin_op_item', 'fin_op', 'fin_deal', 'fin_move', 'fin_loan', 'fin_list', 'fin_setting']) finDb().exec(`DELETE FROM ${t}`);
    const st = finDb().prepare(INS); for (const o of p.ops) st.run(params(cleanOp(o), o.source || who));
    const sd = finDb().prepare(UPSERT_DEAL); for (const d of p.deals) sd.run(dealParams(d));
    const sm = finDb().prepare('INSERT INTO fin_move (date, deal_id, kind, amount, comment, source) VALUES (?, ?, ?, ?, ?, ?)'); for (const m of p.moves) sm.run(m.date, m.dealId, m.kind, m.amount, m.comment, m.source);
    for (const l of p.loans) finDb().prepare(`INSERT INTO fin_loan (id, lender, contract, purpose, issued, amount, received, price, term, how, payment, debt, last_date, status, comment)
      VALUES (@id, @lender, @contract, @purpose, @issued, @amount, @received, @price, @term, @how, @payment, @debt, @last_date, @status, @comment)`).run(loanParams(l));
    const sl = finDb().prepare('INSERT OR IGNORE INTO fin_list (kind, name, extra) VALUES (?, ?, ?)');
    for (const c of p.categories) sl.run('cat', c.name, c.type); for (const a of p.accounts) sl.run('account', a, '');
    for (const d of p.deals) sl.run('person', d.person, '');
  });
  setSettings(p.settings, who);
  log(who, 'import', { ops: p.ops.length, deals: p.deals.length, moves: p.moves.length, loans: p.loans.length });
  return { ops: p.ops.length, deals: p.deals.length, moves: p.moves.length, loans: p.loans.length };
}

// ─── справочники: статьи, счета, контрагенты (19.11) ──────────────────────
// Новая статья или счёт, вписанные в строку календаря, сами попадают в справочник.
// Удаление из справочника строки календаря не трогает — пропадает только подсказка в форме.
// Переименование меняет название и во всех строках календаря.
export type ListKind = 'cat' | 'account' | 'party';
const LIST_COL: Record<ListKind, 'cat' | 'account' | 'descr'> = { cat: 'cat', account: 'account', party: 'descr' };
function rememberNames(o: { cat: string; account: string; type: string }) {
  const ins = finDb().prepare('INSERT OR IGNORE INTO fin_list (kind, name, extra) VALUES (?, ?, ?)');
  if (o.cat) ins.run('cat', o.cat, o.type);
  if (o.account) ins.run('account', o.account, '');
}
export type ListItem = { name: string; type?: 'in' | 'out'; used: number };
export function lists(): Record<ListKind, ListItem[]> {
  const out: Record<ListKind, ListItem[]> = { cat: [], account: [], party: [] };
  for (const k of Object.keys(LIST_COL) as ListKind[]) {
    const col = LIST_COL[k];
    const used = new Map((finDb().prepare(`SELECT ${col} AS v, COUNT(*) AS n FROM fin_op GROUP BY ${col}`).all() as Array<{ v: string; n: number }>).map(r => [r.v, r.n]));
    out[k] = (finDb().prepare('SELECT name, extra FROM fin_list WHERE kind = ? ORDER BY name COLLATE NOCASE').all(k) as Array<{ name: string; extra: string }>)
      .map(r => (k === 'cat' ? { name: r.name, type: r.extra === 'in' ? 'in' as const : 'out' as const, used: used.get(r.name) ?? 0 } : { name: r.name, used: used.get(r.name) ?? 0 }));
  }
  return out;
}
export function editList(b: any, who: string): Record<ListKind, ListItem[]> {
  const kind = b?.kind as ListKind; if (!Object.prototype.hasOwnProperty.call(LIST_COL, kind)) throw new Error('неизвестный справочник');
  const name = String(b?.name ?? '').trim().slice(0, 200); if (!name) throw new Error('впишите название');
  const act = String(b?.action ?? 'add');
  const type = b?.type === 'in' ? 'in' : 'out';
  const exists = (n: string) => !!finDb().prepare('SELECT 1 FROM fin_list WHERE kind = ? AND name = ?').get(kind, n);
  tx(() => {
    if (act === 'add') {
      if (exists(name)) throw new Error('такое название уже есть');
      finDb().prepare('INSERT INTO fin_list (kind, name, extra) VALUES (?, ?, ?)').run(kind, name, kind === 'cat' ? type : '');
    } else if (act === 'delete') {
      finDb().prepare('DELETE FROM fin_list WHERE kind = ? AND name = ?').run(kind, name);
    } else if (act === 'rename') {
      const to = String(b?.to ?? '').trim().slice(0, 200); if (!to) throw new Error('впишите новое название');
      if (to !== name && exists(to)) throw new Error('такое название уже есть');
      finDb().prepare('UPDATE fin_list SET name = ?, extra = ? WHERE kind = ? AND name = ?').run(to, kind === 'cat' ? type : '', kind, name);
      const col = LIST_COL[kind];
      if (to !== name) finDb().prepare(`UPDATE fin_op SET ${col} = ?, updated_at = ?, updated_by = ? WHERE ${col} = ?`).run(to, now(), who, name);
    } else throw new Error('неизвестное действие');
    log(who, 'list.' + act, { kind, name, to: b?.to, type: b?.type });
  });
  return lists();
}

// ─── обработчик /api/finance/* ─────────────────────────────────────────────
export async function handleFinance(parts: string[], method: string, query: any, body: any, who: string): Promise<{ status: number; json: unknown }> {
  const b = typeof body === 'string' ? JSON.parse(body || '{}') : (body ?? {});
  const [, a, c] = parts; const today = mskToday();
  try {
    if (method === 'GET') {
      if (a === 'lists') return { status: 200, json: { ok: true, lists: lists() } };
      if (a === 'ops') return { status: 200, json: { ok: true, ops: allOps(), settings: getSettings(), today } };
      if (a === 'meta') return { status: 200, json: { ok: true, ...meta() } };
      if (a === 'month') {
        const m = /^\d{4}-\d{2}$/.test(String(query?.m ?? '')) ? String(query.m) : today.slice(0, 7);
        return { status: 200, json: { ok: true, view: monthView(m, allOps(), getSettings(), today) } };
      }
      if (a === 'summary') return { status: 200, json: { ok: true, summary: summary(allOps(), getSettings(), dealsCalc(), today, lastMonth()) } };
      if (a === 'investors' && c === 'history') return { status: 200, json: { ok: true, events: dealHistory(String(query?.id ?? '')) } };
      if (a === 'investors') return { status: 200, json: { ok: true, deals: dealsCalc(), today } };
      if (a === 'loans') return { status: 200, json: { ok: true, loans: loansCalc(), today } };
      if (a === 'catalog') return { status: 200, json: { ok: true, ...(await catalog()) } };
      if (a === 'purchases') return { status: 200, json: { ok: true, today, purchases: purchaseItems(today, Number(query?.days) > 0 ? Math.min(365, Number(query.days)) : 60) } };
      if (a === 'yougile') { const m = await import('./financeYougile'); return { status: 200, json: { ok: true, enabled: !!process.env.YOUGILE_KEY, state: m.ygState() } }; }
      if (a === 'ozon') { const m = await import('./financeOzon'); return { status: 200, json: { ok: true, state: m.ozState() } }; }
      if (a === 'wb') { const m = await import('./financeWb'); return { status: 200, json: { ok: true, state: m.wbState() } }; }
      if (a === 'cabinet') { const m = await import('./financeCabinet'); return { status: 200, json: { ok: true, state: m.cabinetState() } }; }
      if (a === 'tpl') return { status: 200, json: { ok: true, blocks: tplAll() } };
      // 17.12: «Итоги», «Рост», «Баланс», «Налоги» — отчёт финансиста + кабинеты (finAnalytics.ts)
      if (a === 'report' && c === 'range') { const m = await import('./finAnalytics'); return { status: 200, json: await m.rangeView(String(query?.from ?? ''), String(query?.to ?? '')) }; }
      if (a === 'report') { const m = await import('./finAnalytics'); return { status: 200, json: await m.reportView(query?.force === '1') }; }
      if (a === 'plan') { const m = await import('./finAnalytics'); return { status: 200, json: await m.planView() }; }
      if (a === 'tax') { const m = await import('./finAnalytics'); return { status: 200, json: await m.taxView() }; }
      if (a === 'log') return { status: 200, json: { ok: true, log: finDb().prepare('SELECT * FROM fin_log ORDER BY id DESC LIMIT 200').all() } };
    }
    if (method === 'POST') {
      if (a === 'op' && c === 'delete') {
        // 21.11: несколько строк сразу (галочки в календаре) — { ids: [...] }; одна — { id }
        const ids = (Array.isArray(b.ids) ? b.ids : [b.id]).map(Number).filter((n: number) => n > 0);
        if (!ids.length) throw new Error('не выбрано ни одной строки');
        if (ids.length > 300) throw new Error('за раз — не больше 300 строк');
        tx(() => { for (const id of ids) deleteOp(id, who); });
        return { status: 200, json: { ok: true, deleted: ids.length } };
      }
      // агенту (ключ FIN_AGENT_KEY, route.ts пропускает ему POST op/*) копировать и переносить строки нельзя
      if (a === 'op' && c === 'copy' && who === 'Агент финансов') return { status: 403, json: { error: 'forbidden', reason: 'агент строки не копирует и не переносит' } };
      if (a === 'op' && c === 'order' && who === 'Агент финансов') return { status: 403, json: { error: 'forbidden', reason: 'агент порядок строк не меняет' } };
      if (a === 'op' && c === 'order') return { status: 200, json: { ok: true, ...orderDay(b, who) } };
      if (a === 'op' && c === 'copy') return { status: 200, json: { ok: true, ...copyOps(b, who) } };
      if (a === 'op') return { status: 200, json: { ok: true, op: saveOp(b.op ?? b, who) } };
      if (a === 'lists') return { status: 200, json: { ok: true, lists: editList(b, who) } };
      if (a === 'tpl' && c === 'block') return { status: 200, json: { ok: true, blocks: tplBlock(b, who) } };
      if (a === 'tpl' && c === 'op') return { status: 200, json: { ok: true, blocks: tplOp(b, who) } };
      if (a === 'tpl' && c === 'order') return { status: 200, json: { ok: true, blocks: tplOrder(b) } };
      if (a === 'tpl' && c === 'apply') return { status: 200, json: { ok: true, ...tplApply(b, who) } };
      if (a === 'tpl' && c === 'from') return { status: 200, json: { ok: true, blocks: tplFromOps(b, who) } };
      if (a === 'settings') return { status: 200, json: { ok: true, settings: setSettings(b, who) } };
      if (a === 'ozon' && c === 'refresh' && who !== 'Агент финансов') { const m = await import('./financeOzon'); return { status: 200, json: { ok: true, state: await m.syncOzonPayouts('кнопка ' + who) } }; }
      if (a === 'wb' && c === 'refresh' && who !== 'Агент финансов') { const m = await import('./financeWb'); return { status: 200, json: { ok: true, state: await m.syncWbPayouts('кнопка ' + who) } }; }
      if (a === 'sync' && who !== 'Агент финансов') return { status: 200, json: { ok: true, ...(await syncAll(who)) } };
      if (a === 'plan' && c === 'inputs' && who !== 'Агент финансов') { const m = await import('./finAnalytics'); return { status: 200, json: { ok: true, inputs: m.savePlanInputs(b.inputs ?? b, who) } }; }
      if (a === 'tax' && c === 'settings' && who !== 'Агент финансов') { const m = await import('./finAnalytics'); return { status: 200, json: { ok: true, settings: m.saveTaxSettings(b.settings ?? b, who) } }; }
      if (a === 'balance' && c === 'refresh') return { status: 200, json: { ok: true, ...(await refreshBalance(who)) } };
      if (a === 'investors' && c === 'deal') return { status: 200, json: { ok: true, deal: saveDeal(b.deal ?? b, who) } };
      if (a === 'investors' && c === 'move') return { status: 200, json: { ok: true, deal: addMove(b.move ?? b, who) } };
      if (a === 'investors' && c === 'pay') return { status: 200, json: { ok: true, deal: payDeal(b, who) } };
      if (a === 'investors' && c === 'undo') return { status: 200, json: { ok: true, deal: undoAction(b, who) } };
      if (a === 'investors' && c === 'unprolong') return { status: 200, json: { ok: true, deal: unprolong(b, who) } };
      if (a === 'investors' && c === 'prolong-year') return { status: 200, json: { ok: true, deal: prolongYear(b, who) } };
      if (a === 'investors' && c === 'prolong') return { status: 200, json: { ok: true, deal: prolong(b, who) } };
      if (a === 'loans') return { status: 200, json: { ok: true, loan: saveLoan(b, who) } };
      if (a === 'import') return { status: 200, json: { ok: true, imported: importAll(b, who, query?.force === '1') } };
    }
    return { status: 404, json: { error: 'not_found' } };
  } catch (e) {
    const msg = (e as Error).message;
    console.warn('[finance] не выполнено:', parts.join('/'), msg);
    return { status: 400, json: { error: 'bad_request', reason: msg } };
  }
}
