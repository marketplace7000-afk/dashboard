/**
 * Даты выплат из личных кабинетов → платёжный календарь (28.12.2026, просьба владельца: «агент на Mac проверяет,
 * какие даты выплат проставлены в кабинете Ozon и WB, и ставит выплаты по ним, когда появляется соответствующая строка»).
 *
 * Данные приносит агент на Mac (задание payout_dates, agent-host/src/scenarios/payoutDates.ts) — то, что показывает
 * сам кабинет: API площадок этих дат не отдают (серверные сверки financeOzon/financeWb дату только оценивают).
 *   • Ozon «Баланс» → nearestPayment: дата и сумма ближайшей выплаты (Ozon двигает выплаты на праздники: 28.12 вместо 30.12).
 *   • WB «История платежей» → заявки: дата заявки, статус (processing — в очереди / обрабатывается, approved — оплачено банком
 *     с датой). Плановой даты WB не показывает: у оплаченной ставим дату оплаты, у ждущей — дата заявки + сколько дней
 *     WB платил последние три раза (по этому же кабинету).
 *
 * Правила:
 *   • строку ищем по сумме (у WB сумма заявки совпадает с суммой отчётов до копейки — тот же ключ WB#…; у Ozon — до 2 %);
 *   • меняем только дату (и подпись в комментарии), сумму ведут серверные сверки — иначе они бы спорили;
 *   • «Исполнено» не трогаем и сами не ставим — только подсказка «оплачено банком DD.MM — отметьте Исполнено»;
 *   • у ждущей заявки WB дата — только оценка: строку, которую передвинул человек, не трогаем (у оплаченной — ставим дату оплаты);
 *   • если владелец сам передвинул строку ПОСЛЕ того, как агент поставил дату кабинета, — эту же дату второй раз не навязываем;
 *     новая дата кабинета (Ozon перенёс выплату, WB провёл оплату) — ставим;
 *   • у WB новая заявка, а строки в календаре нет — добавляем «Подтверждено» с ключом, который потом найдёт сверка WB.
 * Строки, которые поставил кабинет, сверки WB/Ozon по дате не двигают (updated_by «Кабинет …» — не автоматическая строка).
 * Состояние для сторожа — fin_setting 'cabinet_payouts_state'.
 */
import { dayNum, dayStr, mskToday, type FinOp } from '../../shared/finance';
import { allOps, autoOwned, finDb, saveOp, WB_KEY_LAG } from './finance';

export const WHO_OZON = 'Кабинет Ozon';
export const WHO_WB = 'Кабинет WB';
const ddmm = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
const rub = (n: number) => `${Math.round(n).toLocaleString('ru-RU').replace(/\s/g, ' ')} ₽`;
const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
/** Дата по Москве из ISO-времени с любым поясом. */
export const mskDay = (iso: unknown): string | null => {
  const t = Date.parse(String(iso ?? '')); if (!Number.isFinite(t)) return null;
  return new Date(t + 3 * 3_600_000).toISOString().slice(0, 10);
};
const stampOf = (now: Date) => { const m = new Date(now.getTime() + 3 * 3_600_000); return `${ddmm(m.toISOString().slice(0, 10))} ${String(m.getUTCHours()).padStart(2, '0')}:${String(m.getUTCMinutes()).padStart(2, '0')}`; };
/** Прежняя пометка кабинета в комментарии заменяется новой, а не копится. */
const withNote = (comment: string, note: string) => [String(comment ?? '').replace(/\s*· кабинет:[^·]*$/, '').replace(/\s*· кабинет:[^·]*(?=·|$)/g, '').trim(), `· кабинет: ${note}`].filter(Boolean).join(' ');

type Applied = Record<string, string>;
const getJson = <T>(k: string, def: T): T => { try { const r = finDb().prepare('SELECT v FROM fin_setting WHERE k = ?').get(k) as { v: string } | undefined; return r ? JSON.parse(r.v) : def; } catch (e) { console.warn(`[finance-cabinet] не прочитано ${k}:`, (e as Error).message); return def; } };
const setJson = (k: string, v: unknown) => finDb().prepare('INSERT INTO fin_setting (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(v));

/** Поставить дату кабинета строке. false — не трогали (уже стоит или владелец передвинул после нас). */
function setDate(row: FinOp, date: string, note: string, who: string, applied: Applied): 'moved' | 'same' | 'owner' {
  if (applied[row.id] === date && row.date !== date) return 'owner';   // мы уже ставили эту дату, владелец передвинул — его решение
  const comment = withNote(row.comment, note);
  if (row.date === date && row.comment === comment) { applied[row.id] = date; return 'same'; }
  saveOp({ ...row, date, comment }, who);
  applied[row.id] = date;
  return row.date === date ? 'same' : 'moved';
}

export type CabinetResult = { summary: string; moved: number; added: number; owner: number; missing: string[] };
type MpState = { at: string; ok: boolean; summary: string; error?: string };
export function cabinetState(): { ozon?: MpState; wb?: MpState } { return getJson('cabinet_payouts_state', {}); }
function saveMpState(mp: 'ozon' | 'wb', s: MpState) { const all = cabinetState(); all[mp] = s; setJson('cabinet_payouts_state', all); }
/** Сбой агента (капча, нет входа, не тот продавец WB) — тоже в состояние: сторож и экран покажут причину. */
export function noteCabinetFail(mp: 'ozon' | 'wb', error: string, now = new Date()) {
  try { saveMpState(mp, { ...(cabinetState()[mp] ?? { summary: '' }), at: now.toISOString(), ok: false, error: error.slice(0, 300) }); }
  catch (e) { console.warn('[finance-cabinet] сбой агента не записан:', (e as Error).message); }
}

// ─── Ozon ─────────────────────────────────────────────────────────────────────
export function applyOzonCabinet(data: any, today = mskToday(), now = new Date()): CabinetResult {
  const res: CabinetResult = { summary: '', moved: 0, added: 0, owner: 0, missing: [] };
  const np = data?.nearestPayment ?? data?.data?.nearestPayment;
  const date = String(np?.date ?? '').slice(0, 10);
  const amount = Number(np?.amount?.amount ?? np?.amount);
  if (!isDay(date) || !(amount > 0)) { res.summary = 'Ozon: ближайшей выплаты в кабинете нет'; return res; }
  const applied = getJson<Applied>('cabinet_dates_applied', {});
  const rows = allOps().filter(o => o.type === 'in' && o.cat === 'Выплата Ozon' && o.status !== 'Отменено' && o.fact === null && o.status !== 'Исполнено'
    && Math.abs(dayNum(o.date) - dayNum(date)) <= 21 && Math.abs(o.plan - amount) <= Math.max(2, amount * 0.02))
    .sort((a, b) => Math.abs(a.plan - amount) - Math.abs(b.plan - amount) || Math.abs(dayNum(a.date) - dayNum(date)) - Math.abs(dayNum(b.date) - dayNum(date)));
  const row = rows[0];
  const per = np?.period?.from && np?.period?.to ? ` за ${ddmm(String(np.period.from))}–${ddmm(String(np.period.to))}` : '';
  if (!row) {
    res.missing.push(`${rub(amount)} на ${ddmm(date)}`);
    res.summary = `Ozon: ближайшая выплата ${rub(amount)} ${ddmm(date)}${per} — такой строки в календаре нет`;
  } else {
    const diff = Math.abs(row.plan - amount) > 1 ? `, в кабинете ${rub(amount)}` : '';
    const r = setDate(row, date, `Ozon выплатит ${ddmm(date)}${per}${diff} (сверено ${stampOf(now)})`, WHO_OZON, applied);
    if (r === 'moved') res.moved++; if (r === 'owner') res.owner++;
    res.summary = `Ozon: ${rub(amount)} — ${ddmm(date)}${r === 'moved' ? ` (было ${ddmm(row.date)})` : r === 'owner' ? ' (владелец поставил другую дату — не трогаю)' : ', уже стоит'}`;
  }
  setJson('cabinet_dates_applied', applied);
  saveMpState('ozon', { at: now.toISOString(), ok: true, summary: res.summary });
  if (res.moved) console.warn(`[finance-cabinet] ${res.summary}`);
  return res;
}

// ─── WB ───────────────────────────────────────────────────────────────────────
export type WbEntry = { id: string; status: string; created: string; paid: string | null; amount: number; text: string };
export function parseWbPayments(data: any): WbEntry[] {
  const arr: any[] = data?.data?.entries ?? data?.entries ?? [];
  return arr.filter(e => /руб|rub/i.test(String(e?.currency ?? ''))).map(e => {
    const created = mskDay(e?.createDT); const approved = String(e?.status) === 'approved';
    return { id: String(e?.id ?? ''), status: String(e?.status ?? ''), created: created ?? '', paid: approved ? mskDay(e?.updateDT) : null,
      amount: Math.round((Number(e?.totalAmount ?? e?.change) || 0) * 100) / 100, text: String(e?.statusDescription ?? e?.status ?? '') };
  }).filter(e => isDay(e.created) && e.amount > 0);
}
/** Сколько дней WB платит после заявки — по трём последним оплаченным заявкам кабинета. */
export function wbCabinetLag(entries: WbEntry[]): number | null {
  const s = entries.filter(e => e.paid).sort((a, b) => b.created.localeCompare(a.created)).slice(0, 3).map(e => dayNum(e.paid!) - dayNum(e.created)).sort((a, b) => a - b);
  if (!s.length) return null;
  const med = s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2);
  return Math.min(30, Math.max(3, med));
}

export function applyWbCabinet(data: any, today = mskToday(), now = new Date()): CabinetResult {
  const res: CabinetResult = { summary: '', moved: 0, added: 0, owner: 0, missing: [] };
  const entries = parseWbPayments(data);
  if (!entries.length) { res.summary = 'WB: в истории платежей нет рублёвых заявок'; saveMpState('wb', { at: now.toISOString(), ok: true, summary: res.summary }); return res; }
  const lag = wbCabinetLag(entries);
  if (lag !== null) setJson('wb_cabinet_lag', { lag, at: now.toISOString() });
  const applied = getJson<Applied>('cabinet_dates_applied', {});
  const ops = allOps().filter(o => o.type === 'in' && o.cat === 'Выплата Wildberries' && o.status !== 'Отменено');
  const used = new Set<number>();
  const st = stampOf(now);
  const notes: string[] = [];
  // Свежие заявки: ждущие и оплаченные за последние 3 недели (старые давно отмечены «Исполнено»)
  for (const e of entries.filter(x => !x.paid || dayNum(x.paid) >= dayNum(today) - 21).sort((a, b) => a.created.localeCompare(b.created))) {
    const key = `WB#${dayStr(dayNum(e.created) + WB_KEY_LAG)}`;
    const target = e.paid ?? dayStr(dayNum(e.created) + (lag ?? 9));
    const near = (o: FinOp) => Math.abs(dayNum(o.date) - dayNum(target)) <= 30;
    const row = ops.find(o => !used.has(o.id) && o.key === key && Math.abs(o.plan - e.amount) <= Math.max(2, e.amount * 0.02))
      ?? ops.filter(o => !used.has(o.id) && near(o) && Math.abs(o.plan - e.amount) <= 1).sort((a, b) => Math.abs(dayNum(a.date) - dayNum(target)) - Math.abs(dayNum(b.date) - dayNum(target)))[0];
    const note = e.paid ? `WB оплатил банком ${ddmm(e.paid)} — проверьте счёт и отметьте «Исполнено» (заявка от ${ddmm(e.created)}, сверено ${st})`
      : `заявка WB от ${ddmm(e.created)}: «${e.text}»; дата — заявка + ${lag ?? 9} дн., как WB платил последние разы (сверено ${st})`;
    // на эту неделю стоит «Прогноз» (с тем же ключом или в пределах 6 дней) — забираем его, а не плодим дубль
    const fc = row ? null : ops.find(o => !used.has(o.id) && o.status === 'Прогноз' && o.fact === null && (o.key === key || (!o.key && Math.abs(dayNum(o.date) - dayNum(target)) <= 6)));
    if (fc) {
      used.add(fc.id);
      saveOp({ ...fc, date: target, plan: Math.round(e.amount), status: 'Подтверждено', descr: `WB ИП Алешко · заявка на выплату от ${ddmm(e.created)}`, comment: withNote('', note), key }, WHO_WB);
      if (fc.key !== key) finDb().prepare('UPDATE fin_op SET key = ? WHERE id = ?').run(key, fc.id);
      applied[fc.id] = target; res.added++; notes.push(`заявка ${rub(e.amount)} вместо прогноза → ${ddmm(target)}`);
      continue;
    }
    if (!row) {
      if (e.paid) continue;   // давно оплаченную без строки не добавляем — её, видимо, внесли иначе
      const acc = ops.filter(o => o.account).sort((a, b) => b.date.localeCompare(a.date))[0]?.account ?? '';
      const saved = saveOp({ date: target, type: 'in', cat: 'Выплата Wildberries', descr: `WB ИП Алешко · заявка на выплату от ${ddmm(e.created)}`, plan: Math.round(e.amount), fact: null,
        status: 'Подтверждено', account: acc, source: WHO_WB, resp: '', comment: `· кабинет: ${note}`, key }, WHO_WB);
      applied[saved.id] = target; used.add(saved.id); res.added++;
      notes.push(`новая заявка ${rub(e.amount)} → ${ddmm(target)}`);
      continue;
    }
    used.add(row.id);
    if (row.status === 'Исполнено' || row.fact !== null) continue;   // человек уже отметил — не трогаем
    // Заявка ещё не оплачена — точной даты WB не показывает, это только наша оценка: дату, которую поставил человек, не трогаем
    if (!e.paid && !autoOwned(row) && row.updatedBy !== WHO_WB) { res.owner++; continue; }
    const r = setDate(row, target, note, WHO_WB, applied);
    if (row.key !== key && /^WB#/.test(row.key ?? '') === false) finDb().prepare('UPDATE fin_op SET key = ? WHERE id = ?').run(key, row.id);
    if (r === 'moved') { res.moved++; notes.push(`${rub(e.amount)}: ${ddmm(row.date)} → ${ddmm(target)}${e.paid ? ' (оплачено)' : ''}`); }
    if (r === 'owner') res.owner++;
  }
  setJson('cabinet_dates_applied', Object.fromEntries(Object.entries(applied).filter(([id]) => finDb().prepare('SELECT 1 FROM fin_op WHERE id = ?').get(Number(id)))));
  res.summary = `WB: ${notes.length ? notes.join('; ') : 'даты совпадают с кабинетом'}${res.owner ? `; ${res.owner} — дата владельца, не трогаю` : ''}${lag !== null ? `; WB платит через ${lag} дн. после заявки` : ''}`;
  saveMpState('wb', { at: now.toISOString(), ok: true, summary: res.summary });
  if (res.moved || res.added) console.warn(`[finance-cabinet] ${res.summary}`);
  return res;
}

/** Приём от агента. */
export function ingestCabinetPayouts(body: any): CabinetResult {
  return body?.marketplace === 'wb' ? applyWbCabinet(body?.data) : applyOzonCabinet(body?.data);
}
