/**
 * Выплаты Wildberries → платёжный календарь (30.11.2026, просьба владельца: «каждое утро или 2 раза в день смотреть
 * реальные выплаты в кабинетах и корректировать календарь»).
 *
 * Источник — POST finance-api.wildberries.ru/api/finance/v1/sales-reports/list, period=weekly (согласовано с диспетчером API 30.11:
 * 08:06:30, 12:06:30, 18:06:30 МСК, повтор 08:36:30 только если утро не прошло; лимит метода 1 запрос в минуту — своё ведро
 * шлюза wb-finance:list). Один запрос за 63 дня, ~18 недель.
 *
 * На каждую неделю WB присылает два отчёта (основной и по выкупам), на стыке месяцев неделя делится ещё на две части.
 * bankPaymentSum — «Итого к оплате» отчёта (реклама, хранение, штрафы, удержания уже вычтены; бывает и минус).
 * Правило (сверено диспетчером 30.11 по пяти выплатам до копейки):
 *   • заявка на выплату — понедельник D = первый понедельник не раньше createDate отчёта + 14 дней;
 *     сумма заявки = сумма bankPaymentSum всех отчётов, попавших в эту заявку;
 *   • деньги приходят во вторник D + 22 дня (бывало 18–23; на праздники уезжает).
 *   • 10.12.2026: с декабря WB платит раньше (14 и 10 дней после заявки) — строка ставится на заявка + lag (wbPayLag: медиана
 *     3 последних «Исполнено», не раньше 15 и не позже 30 дней), ключ остаётся WB#<заявка + 22>.
 * Даты и статуса выплаты WB не отдаёт — «Исполнено» ставит человек.
 *
 * Строки календаря: cat «Выплата Wildberries», ключ WB#<дата поступления>. Прогноз/План с ключом или без в пределах ±6 дней
 * становится «Подтверждено» с суммой из отчётов; у строки «Подтверждено» правим только сумму (дату мог сдвинуть человек);
 * «Исполнено» и факт не трогаем. Сбой WB — календарь не трогаем, пишем в журнал и в fin_setting 'wb_payouts_state' (сторож).
 */
import { dayNum, dayStr, mskToday, type FinOp } from '../../shared/finance';
import { allOps, autoOwned, finDb, saveOp, wbPayLag } from './finance';
import { fetchWithRetry } from './fetchRetry';

const WHO = 'WB API';
const CAT = 'Выплата Wildberries';
const PAY_LAG = 22;   // заявка (пн) → поступление (вт) по старому правилу: по нему считается ключ строки WB#дата

export type WbReport = { id: number; type: number; from: string; to: string; created: string; pay: number };
export type WbPayout = { request: string; date: string; from: string; to: string; amount: number; reports: number };

const ddmm = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
const rub = (n: number) => `${Math.round(n).toLocaleString('ru-RU').replace(/\s/g, ' ')} ₽`;
const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
/** Первый понедельник не раньше даты. */
const mondayOnOrAfter = (d: string) => { const n = dayNum(d); const wd = (new Date(n * 86_400_000).getUTCDay() + 6) % 7; return wd === 0 ? n : n + 7 - wd; };

export function parseReports(json: any): WbReport[] {
  const arr: any[] = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : [];
  return arr.map(r => ({
    id: Number(r?.reportId) || 0, type: Number(r?.reportType) || 0,
    from: String(r?.dateFrom ?? '').slice(0, 10), to: String(r?.dateTo ?? '').slice(0, 10), created: String(r?.createDate ?? '').slice(0, 10),
    pay: Number(String(r?.bankPaymentSum ?? '').replace(',', '.')),
  })).filter(r => isDay(r.created) && isDay(r.from) && isDay(r.to) && Number.isFinite(r.pay));
}
/** Отчёты → заявки на выплату (по понедельникам) с датой поступления. */
export function payoutsFrom(reports: WbReport[]): WbPayout[] {
  const by = new Map<string, WbPayout>();
  const seen = new Set<number>();
  for (const r of reports) {
    if (r.id && seen.has(r.id)) continue; if (r.id) seen.add(r.id);
    const request = dayStr(mondayOnOrAfter(r.created) + 14);
    const p = by.get(request) ?? { request, date: dayStr(dayNum(request) + PAY_LAG), from: r.from, to: r.to, amount: 0, reports: 0 };
    p.amount += r.pay; p.reports++;
    if (r.from < p.from) p.from = r.from; if (r.to > p.to) p.to = r.to;
    by.set(request, p);
  }
  return [...by.values()].map(p => ({ ...p, amount: Math.round(p.amount * 100) / 100 })).sort((a, b) => a.date.localeCompare(b.date));
}

export type WbState = { at: string; ok: boolean; error?: string; added: number; updated: number };
function saveState(s: WbState) {
  finDb().prepare('INSERT INTO fin_setting (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run('wb_payouts_state', JSON.stringify(s));
}
export function wbState(): WbState | null {
  try { const r = finDb().prepare("SELECT v FROM fin_setting WHERE k = 'wb_payouts_state'").get() as { v: string } | undefined; return r ? JSON.parse(r.v) : null; }
  catch (e) { console.warn('[finance-wb] состояние не прочитано:', (e as Error).message); return null; }
}

/** Свести заявки WB с календарём (без сети — для проверок). Берём заявки, деньги по которым ещё не пришли (дата ≥ сегодня − 7). */
export function applyPayouts(reports: WbReport[], today: string, now = new Date()): Omit<WbState, 'at' | 'ok'> {
  const res = { added: 0, updated: 0 };
  const pays = payoutsFrom(reports).filter(p => p.date >= dayStr(dayNum(today) - 7) && p.amount > 0);
  const all = allOps(); const ops = all.filter(o => o.type === 'in' && o.cat === CAT);
  const { lag, seen } = wbPayLag(all);
  const prevLag = Number((finDb().prepare("SELECT v FROM fin_setting WHERE k = 'wb_pay_lag'").get() as { v: string } | undefined)?.v ?? 0);
  if (prevLag !== lag) {
    finDb().prepare("INSERT INTO fin_setting (k, v) VALUES ('wb_pay_lag', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(String(lag));
    console.warn(`[finance-wb] деньги WB ждём через ${lag} дн. после заявки (было ${prevLag || 22}; последние выплаты: ${seen.join(', ') || '—'} дн.)`);
  }
  const used = new Set<number>();
  const stamp = `${ddmm(today)} ${String(new Date(now.getTime() + 3 * 3_600_000).getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}`;
  for (const p of pays) {
    const key = `WB#${p.date}`;
    const due = dayStr(dayNum(p.request) + lag);   // когда ждём деньги
    let row: FinOp | undefined = ops.find(o => o.key === key && !used.has(o.id));
    if (!row) row = ops.filter(o => !used.has(o.id) && o.status !== 'Исполнено' && o.status !== 'Отменено' && o.fact === null
      && (!o.key || (o.key.startsWith('WB#') && !pays.some(q => `WB#${q.date}` === o.key)))
      && Math.abs(dayNum(o.date) - dayNum(due)) <= 6)
      .sort((a, b) => Math.abs(dayNum(a.date) - dayNum(due)) - Math.abs(dayNum(b.date) - dayNum(due)))[0];
    const descr = `WB ИП Алешко · заявка на выплату от ${ddmm(p.request)} (продажи ${ddmm(p.from)}–${ddmm(p.to)})`;
    const base = `сумма из WB API («Итого к оплате» еженедельных отчётов, ${p.reports} шт.), сверено ${stamp}; дата — заявка + ${lag} дн. (по последним выплатам WB), WB её не сообщает`;
    if (!row) {
      const acc = ops.filter(o => o.account).sort((a, b) => b.date.localeCompare(a.date))[0]?.account ?? '';
      saveOp({ date: due, type: 'in', cat: CAT, descr, plan: Math.round(p.amount), fact: null, status: 'Подтверждено', account: acc, source: WHO, resp: '', comment: base, key }, WHO);
      res.added++; continue;
    }
    used.add(row.id);
    if (row.status === 'Исполнено' || row.fact !== null) continue;
    const plan = Math.round(p.amount);
    // подтверждённую строку человек мог сдвинуть на другой день — тогда дату не трогаем; свою (агента или прогноза) двигаем за сроком WB
    const keepDate = row.status === 'Подтверждено' && row.key === key && !autoOwned(row);
    const date = keepDate ? row.date : due;
    if (row.plan === plan && row.date === date && row.descr === descr && row.key === key) continue;
    const prev = row.plan !== plan ? ` (было ${rub(row.plan)})` : '';
    saveOp({ ...row, date, plan, descr, comment: base + prev, status: row.status === 'Прогноз' || row.status === 'План' ? 'Подтверждено' : row.status }, WHO);
    if (row.key !== key) finDb().prepare('UPDATE fin_op SET key = ? WHERE id = ?').run(key, row.id);
    // дату этой строки ставил человек — правка суммы агентом не делает строку «своей», иначе следующий проход сдвинул бы дату
    if (keepDate) finDb().prepare('UPDATE fin_op SET updated_by = ? WHERE id = ?').run(row.updatedBy ?? '', row.id);
    res.updated++;
  }
  return res;
}

let running = false;
export async function syncWbPayouts(why = 'по расписанию', now = Date.now()): Promise<WbState | null> {
  const token = process.env.WB_TOKEN ?? '';
  if (!token) return null;
  if (running) return null; running = true;
  const today = mskToday();
  const st: WbState = { at: new Date(now).toISOString(), ok: true, added: 0, updated: 0 };
  try {
    const r = await fetchWithRetry('https://finance-api.wildberries.ru/api/finance/v1/sales-reports/list', {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateFrom: dayStr(dayNum(today) - 63), dateTo: today, period: 'weekly', limit: 1000 }),
    }, { maxRetries: 3, priority: 1, timeoutMs: 60_000 });
    if (r.status === 204) throw new Error('WB ответил «нет данных» (204) — календарь не трогаю');
    if (!r.ok) throw new Error(`WB ответил ${r.status}`);
    const reports = parseReports(await r.json());
    if (!reports.length) throw new Error('WB вернул пустой список отчётов — календарь не трогаю');
    Object.assign(st, applyPayouts(reports, today, new Date(now)));
    if (st.added || st.updated) console.warn(`[finance-wb] выплаты WB (${why}): добавлено ${st.added}, исправлено ${st.updated}`);
  } catch (e) {
    st.ok = false; st.error = (e as Error).message;
    console.warn('[finance-wb] выплаты WB не прочитаны:', st.error);
  } finally {
    running = false;
    try { saveState(st); } catch (e) { console.warn('[finance-wb] состояние не записано:', (e as Error).message); }
  }
  return st;
}
