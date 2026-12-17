/**
 * Отчёт финансиста для «Финансов» (17.12.2026): листы «PNL_месяц» и «BS» таблицы финменеджера.
 * Таблица только читается. Перечитываем не чаще раза в час (по открытию вкладки), последнюю удачную
 * копию храним в finance.sqlite (fin_report): сбой Google не оставляет экран пустым.
 * Разбор — по названиям пунктов (shared/finReport.ts), не по номерам строк.
 * Свежесть: финансист вносит неделю по пн–вт, месяц закрывает в первых числах следующего —
 * запоминаем, когда цифры месяца у него в последний раз поменялись (fin_report_seen).
 */
import { finDb } from './finance';
import { parseBs, parsePnl, type BsPoint, type PnlParsed } from '../../shared/finReport';

export const FIN_REPORT_ID = process.env.FIN_REPORT_SHEET_ID || '1ycX0BJfBwN0OkdD1k2moA65ApumI4AYo8Ps9nP4vrR0';
const TTL_MS = 60 * 60 * 1000;

export type FinReport = {
  pnl: PnlParsed;
  bs: BsPoint[];
  bsMissing: string[];
  /** год месяцев отчёта */
  year: number;
  readAt: string;
  /** месяц → когда его цифры у финансиста менялись в последний раз (ISO) */
  changedAt: Record<number, string>;
  /** ошибка последнего чтения, если показана старая копия */
  error: string | null;
};

let schemaOk = false;
function db(): any {
  const d = finDb();
  if (!schemaOk) {
    d.exec(`CREATE TABLE IF NOT EXISTS fin_report (k TEXT PRIMARY KEY, v TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS fin_report_seen (year INTEGER NOT NULL, month INTEGER NOT NULL, hash TEXT NOT NULL, changed_at TEXT NOT NULL, PRIMARY KEY (year, month));`);
    schemaOk = true;
  }
  return d;
}

function reportYear(): number {
  const r = db().prepare(`SELECT v FROM fin_setting WHERE k = 'report_year'`).get() as { v: string } | undefined;
  const y = Number(r?.v);
  return Number.isInteger(y) && y > 2020 ? y : 2026;
}

const hashOf = (v: unknown) => {
  const s = JSON.stringify(v); let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return String(h);
};

function loadCached(): FinReport | null {
  const r = db().prepare(`SELECT v FROM fin_report WHERE k = 'report'`).get() as { v: string } | undefined;
  if (!r) return null;
  try { return JSON.parse(r.v) as FinReport; } catch (e) { console.warn('[finReport] копия отчёта повреждена:', (e as Error).message); return null; }
}

let busy: Promise<FinReport> | null = null;

async function readFresh(): Promise<FinReport> {
  const { readSheetRange } = await import('./googleSheetsApi');
  const [pnlRows, bsRows] = await Promise.all([
    readSheetRange(FIN_REPORT_ID, `'PNL_месяц'!A1:HZ1600`),
    readSheetRange(FIN_REPORT_ID, `'BS'!A1:DZ160`),
  ]);
  const pnl = parsePnl(pnlRows as unknown[][]);
  const bs = parseBs(bsRows as unknown[][]);
  if (!pnl.filled.length) throw new Error('в листе «PNL_месяц» не нашёл ни одного месяца с выручкой');
  const year = reportYear();
  const at = new Date().toISOString();
  const d = db();
  const seen = new Map((d.prepare('SELECT month, hash, changed_at FROM fin_report_seen WHERE year = ?').all(year) as any[]).map(r => [Number(r.month), r]));
  const up = d.prepare(`INSERT INTO fin_report_seen (year, month, hash, changed_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(year, month) DO UPDATE SET hash = excluded.hash, changed_at = excluded.changed_at`);
  const changedAt: Record<number, string> = {};
  for (const m of pnl.filled) {
    const h = hashOf(pnl.months[m]);
    const old = seen.get(m);
    if (!old || old.hash !== h) { up.run(year, m, h, at); changedAt[m] = at; } else changedAt[m] = old.changed_at;
  }
  const rep: FinReport = { pnl, bs: bs.points, bsMissing: bs.missing, year, readAt: at, changedAt, error: null };
  d.prepare(`INSERT INTO fin_report (k, v, at) VALUES ('report', ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at`).run(JSON.stringify(rep), at);
  return rep;
}

/** Отчёт: свежий не старше часа; force — перечитать сейчас (кнопка). Сбой → последняя копия с ошибкой. */
export async function finReport(force = false): Promise<FinReport | { error: string }> {
  const cached = loadCached();
  if (!force && cached && Date.now() - Date.parse(cached.readAt) < TTL_MS) return cached;
  if (!busy) busy = readFresh().finally(() => { busy = null; });
  try { return await busy; } catch (e) {
    const msg = (e as Error).message;
    console.warn('[finReport] отчёт финансиста не прочитан:', msg);
    if (cached) return { ...cached, error: msg };
    return { error: msg };
  }
}
