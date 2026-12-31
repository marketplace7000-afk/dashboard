/**
 * «Зарплата» (31.12.2026) — расчёт оплаты РОПа, менеджеров и дизайнера.
 *
 * Сайт считает сам, РОП проверяет и отправляет, владелец только утверждает или возвращает.
 * Расчёт и права — на сервере (api/_lib/payroll.ts, shared/payroll.ts); здесь только показ.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { CaretLeftIcon, CaretRightIcon, CheckCircleIcon, TrashIcon } from '@phosphor-icons/react';
import '../payroll.css';
import { apiGet, apiPost, errText } from '../api/http';
import { shiftMonth } from '../../shared/plan';
import {
  PAY_FROM_MONTH, PAY_ROLES, PAY_ROLE_LABEL,
  type Level, type PayLine, type PayPerson, type PayResponse, type PayRole, type PayTerms, type PayTermsResponse,
} from '../../shared/payroll';

const nf = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const rub = (v: number) => `${nf.format(v)} ₽`;
const kpiT = (v: number) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(v);
const signed = (v: number) => `${v > 0 ? '+' : '−'}${rub(Math.abs(v))}`;
const monthName = (m: string) => { const s = new Date(`${m}-15T12:00:00Z`).toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' }).replace(' г.', ''); return s[0].toUpperCase() + s.slice(1); };
const when = (ms: number | null) => (ms ? new Date(ms).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' }) : '');
const LEVEL: Record<Level, string> = { full: 'Выполнено', mid: 'Средний уровень', none: 'Не выполнено' };

type Post = (path: string, body: object) => Promise<boolean>;

export function Payroll() {
  const [month, setMonth] = useState('');
  const [tab, setTab] = useState<'month' | 'terms'>('month');
  const [data, setData] = useState<PayResponse | null>(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [returning, setReturning] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const my = ++seq.current;
    try {
      const r = await apiGet<PayResponse>(`/api/payroll${month ? `?month=${month}` : ''}`);
      if (my === seq.current) { setData(r.data); setErr(''); }
    } catch (e) { if (my === seq.current) setErr(errText(e)); }
  }, [month]);
  useEffect(() => { setData(null); setErr(''); setMsg(''); setReturning(false); void load(); }, [load]);

  const post: Post = async (path, body) => {
    setBusy(true);
    try { await apiPost(`/api/payroll/${path}`, { month: data?.month, ...body }); setMsg(''); await load(); return true; }
    catch (e) { setMsg(errText(e)); return false; }
    finally { setBusy(false); }
  };

  if (err && !data) return <div className="card pay-bad">Не удалось загрузить расчёт: {err}</div>;
  const d = data;
  const boss = d?.access !== 'self';
  const missing = d ? [...new Set(d.persons.flatMap(p => p.missing))] : [];

  return (
    <div className="sa pay">
      <div className="pay-bar">
        {d && <div className="pay-month">
          <button className="btn btn-sm" aria-label="Предыдущий месяц" disabled={!d.months.includes(shiftMonth(d.month, -1))} onClick={() => setMonth(shiftMonth(d.month, -1))}><CaretLeftIcon size={18} /></button>
          <select className="input" aria-label="Месяц" value={d.month} onChange={e => setMonth(e.target.value)}>{d.months.map(m => <option key={m} value={m}>{monthName(m)}</option>)}</select>
          <button className="btn btn-sm" aria-label="Следующий месяц" disabled={!d.months.includes(shiftMonth(d.month, 1))} onClick={() => setMonth(shiftMonth(d.month, 1))}><CaretRightIcon size={18} /></button>
        </div>}
        {d && <span className={`pay-state ${d.trial ? '' : d.state}`}>
          {d.trial ? 'Пример расчёта' : d.state === 'approved' ? <><CheckCircleIcon size={20} weight="fill" /> Утверждён</> : d.state === 'submitted' ? 'На согласовании' : d.ended ? 'Черновик' : 'Месяц идёт'}
        </span>}
        <span className="pay-spacer" />
        {d?.access === 'owner' && <div className="sa-seg" role="group" aria-label="Экран">
          <button className={tab === 'month' ? 'active' : ''} aria-pressed={tab === 'month'} onClick={() => setTab('month')}>Месяц</button>
          <button className={tab === 'terms' ? 'active' : ''} aria-pressed={tab === 'terms'} onClick={() => setTab('terms')}>Условия и доступ</button>
        </div>}
      </div>
      {msg && <div className="pay-alert" role="alert">{msg}</div>}
      {tab === 'terms' && d?.access === 'owner' ? <Terms /> : !d ? <div className="card muted">Считаю…</div> : <>
        {d.trial && <div className="pay-note">Новые условия действуют с января 2027. Здесь показано, сколько вышло бы по ним за {monthName(d.month).toLowerCase()}; отправить этот месяц на согласование нельзя.</div>}
        {!d.trial && !d.ended && <div className="pay-note">Месяц ещё идёт: суммы посчитаны по сегодняшним цифрам и будут меняться.</div>}
        {d.comment && d.state === 'draft' && <div className="pay-warn"><b>Владелец вернул расчёт:</b> {d.comment}</div>}
        {d.warnings.map(w => <div key={w} className="pay-warn">{w}</div>)}
        {d.finDay !== null && d.finDay < d.daysInMonth && <div className="pay-warn">Финансист внёс этот месяц примерно по {d.finDay}-е число: маржа ещё изменится.</div>}
        {missing.length > 0 && <div className="pay-warn"><b>Не хватает данных:</b> {missing.join('; ')}. Пока их нет, эти пункты считаются как 0 ₽. План и цель по марже задаются в разделе «План».</div>}

        {boss && <div className="card pay-total">
          <div><span className="muted">К выплате всем</span><b>{rub(d.total)}</b></div>
          <div className="pay-actions">
            {d.state !== 'draft' && <span className="muted">Отправлен: {d.submittedBy}, {when(d.submittedAt)}{d.state === 'approved' ? `. Утверждён: ${d.approvedBy}, ${when(d.approvedAt)}` : ''}</span>}
            {d.state === 'draft' && !d.trial && <button className="btn btn-primary" disabled={!d.canSubmit || busy} title={d.canSubmit ? '' : d.ended ? 'Сначала нужны все данные' : 'Месяц ещё не закончился'} onClick={() => void post('submit', {})}>Отправить на согласование</button>}
            {d.canApprove && <button className="btn btn-primary" disabled={busy} onClick={() => void post('approve', { submittedAt: d.submittedAt })}>Утвердить</button>}
            {d.access === 'owner' && d.state !== 'draft' && <button className="btn" disabled={busy} onClick={() => setReturning(r => !r)}>{d.state === 'approved' ? 'Снять утверждение' : 'Вернуть'}</button>}
            <button className="btn" onClick={() => setLogOpen(o => !o)}>История</button>
          </div>
          {returning && <ReturnForm busy={busy} onSend={async comment => { if (await post('return', { comment })) setReturning(false); }} />}
        </div>}
        {boss && logOpen && <Log month={d.month} stamp={`${d.state}|${d.submittedAt}|${d.total}`} />}

        <div className="pay-cards">
          {d.persons.map(p => <Person key={p.role} p={p} d={d} post={post} busy={busy} />)}
        </div>
      </>}
    </div>
  );
}

function ReturnForm({ onSend, busy }: { onSend: (c: string) => void; busy: boolean }) {
  const [text, setText] = useState('');
  return (
    <form className="pay-form" onSubmit={e => { e.preventDefault(); onSend(text); }}>
      <input className="input grow" autoFocus placeholder="Что поправить" aria-label="Что поправить" value={text} onChange={e => setText(e.target.value)} />
      <button className="btn btn-primary" disabled={busy || text.trim().length < 3}>Вернуть с комментарием</button>
    </form>
  );
}

function Person({ p, d, post, busy }: { p: PayPerson; d: PayResponse; post: Post; busy: boolean }) {
  const [adding, setAdding] = useState(false);
  // РОП не поправляет собственную сумму: это делает владелец (сервер проверяет то же).
  const canAdj = d.canEdit && !(d.access === 'rop' && p.role === 'rop');
  return (
    <section className="card pay-card">
      <header>
        <div><h2>{PAY_ROLE_LABEL[p.role]}</h2><span className="muted">{p.name || (d.access === 'owner' ? 'учётка не выбрана' : '')}</span></div>
        <div className="pay-sum"><b>{rub(p.toPay)}</b>{p.kpi !== null && <span className="muted">KPI {kpiT(p.kpi)} %</span>}</div>
      </header>
      <ul className="pay-lines">
        {p.lines.map(l => <Line key={l.key} l={l} />)}
        {p.adj.map(a => (
          <li key={`a${a.id}`}>
            <div className="w"><b>Поправка</b><span className="muted">{a.reason} · {a.by}</span></div>
            <div className="a">{signed(a.amount)}
              {canAdj && <button className="btn btn-sm" aria-label="Убрать поправку" disabled={busy} onClick={() => void post('adj-remove', { id: a.id })}><TrashIcon size={16} /></button>}
            </div>
          </li>
        ))}
      </ul>
      {p.liveToPay !== null && <div className="pay-warn">После отправки данные изменились: сейчас вышло бы {rub(p.liveToPay)} ({signed(p.liveToPay - p.toPay)}). Сумма сама не меняется: разницу можно внести поправкой в следующий месяц.</div>}
      {p.role === 'designer' && <DesignerAutoBlock d={d} />}
      {p.role === 'designer' && d.canEdit && d.designer && <DesignerForm key={`${d.month}|${JSON.stringify(d.designer)}`} d={d} post={post} busy={busy} />}
      {canAdj && (adding ? <AdjForm role={p.role} busy={busy} post={post} onClose={() => setAdding(false)} /> : <button className="btn btn-sm pay-add" onClick={() => setAdding(true)}>Добавить поправку</button>)}
    </section>
  );
}

function Line({ l }: { l: PayLine }) {
  return (
    <li>
      <div className="w">
        <b>{l.label}</b>
        {(l.goal || l.fact) && <span className="muted">{l.goal && (l.key === 'okr' || l.key === 'kpi' ? l.goal : `цель ${l.goal}`)}{l.goal && l.fact ? ' · ' : ''}{l.fact && (l.key === 'okr' || l.key === 'kpi' ? l.fact : `факт ${l.fact}`)}</span>}
        {(l.level || l.note) && <span>{l.level && <i className={`pay-pill ${l.level}`}>{LEVEL[l.level]}{l.kpi !== null ? ` · ${kpiT(l.kpi)} % KPI` : ''}</i>} {l.note && <span className="muted">{l.note}</span>}</span>}
      </div>
      <div className="a">{l.amount === null ? '' : rub(l.amount)}</div>
    </li>
  );
}

/** Наработка по сайту дизайнера: агент на Mac забирает её раз в сутки. Это подсказка — в расчёт идёт то, что принял РОП. */
function DesignerAutoBlock({ d }: { d: PayResponse }) {
  const a = d.designerAuto;
  if (!d.designer) return null;
  if (!a) return <div className="pay-auto muted">По сайту дизайнера за этот месяц данных пока нет: агент на Mac забирает их раз в сутки, утром.</div>;
  const old = Date.now() - a.at > 36 * 3_600_000 && !d.ended;
  const when = new Date(a.at).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' });
  const types = Object.entries(a.byType).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k.toLowerCase()} ${nf.format(v)}`).join(' · ');
  return (
    <div className="pay-auto">
      <div className="pay-auto-h"><b>По сайту дизайнера</b><span className="muted">обновлено {when}</span></div>
      <AutoBar label="Слайды" fact={a.slides} plan={a.slidesPlan} />
      <AutoBar label="Циклы обложек" fact={a.cycles} plan={a.cyclesPlan} />
      {types && <p className="muted">Слайды по видам: {types}.</p>}
      {a.noQty > 0 && <p className="muted">Без количества: {a.noQty} {a.noQty === 1 ? 'задача' : 'задач(и)'} — не посчитаны, решает РОП.</p>}
      {old && <div className="pay-warn">Данные старше суток: агент на Mac давно не забирал задачи дизайнера.</div>}
    </div>
  );
}

function AutoBar({ label, fact, plan }: { label: string; fact: number; plan: number | null }) {
  const pc = plan ? Math.round((fact / plan) * 100) : null;
  return (
    <div className="pay-auto-row">
      <span>{label}</span>
      <span className="pay-auto-bar" aria-hidden="true"><i className={pc !== null && pc >= 100 ? 'ok' : ''} style={{ width: `${Math.min(100, pc ?? 0)}%` }} /></span>
      <b>{nf.format(fact)}{plan ? ` из ${nf.format(plan)}` : ''}</b>
      <span className={pc !== null && pc >= 100 ? 'pay-auto-ok' : 'muted'}>{pc === null ? 'план не задан' : `${pc} %`}</span>
    </div>
  );
}

function DesignerForm({ d, post, busy }: { d: PayResponse; post: Post; busy: boolean }) {
  const s = (v: number | null) => (v === null ? '' : String(v));
  const [plan, setPlan] = useState(s(d.designer!.slidesPlan));
  const [slides, setSlides] = useState(s(d.designer!.slidesFact));
  const [cycles, setCycles] = useState(s(d.designer!.cyclesFact));
  return (
    <form className="pay-form" onSubmit={e => { e.preventDefault(); void post('designer', { slidesPlan: plan, slidesFact: slides, cyclesFact: cycles }); }}>
      <label>План слайдов<input className="input" inputMode="numeric" value={plan} onChange={e => setPlan(e.target.value)} /></label>
      <label title="Обложки, адаптации и рич-блоки тоже считаются слайдами">Принято слайдов<input className="input" inputMode="numeric" value={slides} onChange={e => setSlides(e.target.value)} /></label>
      <label title="Цикл засчитывается и тогда, когда победила старая обложка">Завершено циклов<input className="input" inputMode="numeric" value={cycles} onChange={e => setCycles(e.target.value)} /></label>
      {d.designerAuto && <button type="button" className="btn" disabled={busy} title="Вписать числа с сайта дизайнера — потом проверить и сохранить" onClick={() => { setSlides(String(d.designerAuto!.slides)); setCycles(String(d.designerAuto!.cycles)); }}>Подставить с сайта</button>}
      <button className="btn btn-primary" disabled={busy}>Сохранить</button>
      <p className="muted">Слайд – это и обложка, и адаптация, и рич-блок. Цикл засчитывается, даже если победила старая обложка.</p>
    </form>
  );
}

function AdjForm({ role, post, busy, onClose }: { role: PayRole; post: Post; busy: boolean; onClose: () => void }) {
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  return (
    <form className="pay-form" onSubmit={async e => { e.preventDefault(); if (await post('adj', { role, amount: Number(amount.replace(/\s/g, '').replace(',', '.').replace('−', '-')), reason })) onClose(); }}>
      <label>Сумма, ₽<input className="input" autoFocus inputMode="text" placeholder="-5000" value={amount} onChange={e => setAmount(e.target.value)} /></label>
      <label className="grow">Причина<input className="input" value={reason} onChange={e => setReason(e.target.value)} /></label>
      <button className="btn btn-primary" disabled={busy || !amount || reason.trim().length < 3}>Добавить</button>
      <button type="button" className="btn" onClick={onClose}>Отмена</button>
    </form>
  );
}

function Log({ month, stamp }: { month: string; stamp: string }) {
  const [rows, setRows] = useState<{ at: number; user: string; action: string; detail: string }[] | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => { apiGet<{ rows: any[] }>(`/api/payroll/log?month=${month}`).then(r => setRows(r.data.rows)).catch(e => setErr(errText(e))); }, [month, stamp]);
  return (
    <div className="card pay-log">
      <h2>История</h2>
      {err ? <span className="pay-bad">{err}</span> : !rows ? 'Загружаю…' : !rows.length ? <span className="muted">Изменений пока не было.</span>
        : <ul>{rows.map((r, i) => <li key={i}><span className="muted">{when(r.at)} · {r.user}</span> <b>{r.action}</b> {r.detail}</li>)}</ul>}
    </div>
  );
}

// ─── Условия и доступ (только владелец) ─────────────────────────────────────

const FIELDS: { title: string; rows: [string, string][] }[] = [
  { title: 'Руководитель отдела продаж', rows: [['rop.base', 'Оклад, ₽'], ['rop.marginPct', 'KPI, % от маржи WB + Ozon']] },
  ...(['ozon', 'wb'] as const).map(m => ({ title: PAY_ROLE_LABEL[m], rows: [[`${m}.base`, 'Оклад, ₽'], [`${m}.plan`, 'За план продаж, ₽'], [`${m}.margin`, 'За маржу, ₽'], [`${m}.okrPct`, 'OKR, % от маржи']] as [string, string][] })),
  { title: 'Дизайнер', rows: [['designer.base', 'Оклад, ₽'], ['designer.slides', 'За план слайдов, ₽'], ['designer.cycles', 'За циклы обложек, ₽'], ['designer.cyclesPlan', 'Циклов в месяц']] },
  { title: 'Уровни', rows: [['planMidFrom', 'Средний уровень плана от, %'], ['okr.k100', 'KPI 100 % → доля OKR, %'], ['okr.k75', 'KPI 75 % → доля OKR, %'], ['okr.k50', 'KPI 50 % → доля OKR, %'], ['okr.k25', 'KPI 25 % → доля OKR, %']] },
];
const pick = (t: any, path: string) => path.split('.').reduce((x, k) => x?.[k], t);

function Terms() {
  const [data, setData] = useState<PayTermsResponse | null>(null);
  const [vals, setVals] = useState<Record<string, string>>({});
  const [from, setFrom] = useState(PAY_FROM_MONTH);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const fill = (t: PayTerms) => setVals(Object.fromEntries(FIELDS.flatMap(f => f.rows.map(([k]) => [k, String(pick(t, k)).replace('.', ',')]))));
  const load = useCallback(async (first: boolean) => {
    try { const r = await apiGet<PayTermsResponse>('/api/payroll/terms'); setData(r.data); if (first) { fill(r.data.versions[0].terms); setFrom(r.data.versions[0].from); } }
    catch (e) { setMsg({ ok: false, text: errText(e) }); }
  }, []);
  useEffect(() => { void load(true); }, [load]);
  const send = async (path: string, body: object, done: string) => {
    try { await apiPost(`/api/payroll/${path}`, body); setMsg({ ok: true, text: done }); } catch (e) { setMsg({ ok: false, text: errText(e) }); }
    await load(false);
  };
  const save = () => {
    const terms: any = {};
    for (const [k, v] of Object.entries(vals)) { const ks = k.split('.'); let o = terms; ks.slice(0, -1).forEach(x => { o = o[x] ??= {}; }); o[ks[ks.length - 1]] = v.trim() === '' ? '' : Number(v.replace(/\s/g, '').replace(',', '.')); }
    void send('terms', { from, terms }, `Условия сохранены, действуют с месяца «${monthName(from)}».`);
  };
  if (!data) return <div className="card muted">{msg?.text ?? 'Загружаю…'}</div>;
  return (
    <>
      {msg && <div className={msg.ok ? 'pay-ok' : 'pay-alert'} role="status">{msg.text}</div>}
      <section className="card">
        <h2>Кто есть кто</h2>
        <p className="muted">Руководитель продаж увидит зарплаты всех и сможет отправлять расчёт. Остальные увидят только свою. Пока учётка не выбрана, раздел видите только вы.</p>
        <div className="pay-terms">
          {PAY_ROLES.map(r => (
            <label key={r}>{PAY_ROLE_LABEL[r]}
              <select className="input" value={data.bound[r] ?? ''} onChange={e => void send('bind', { role: r, userId: Number(e.target.value) || null }, 'Доступ сохранён.')}>
                <option value="">не выбрано</option>
                {data.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            </label>
          ))}
        </div>
      </section>
      <section className="card">
        <h2>Условия оплаты</h2>
        {FIELDS.map(f => (
          <div key={f.title}>
            <h3>{f.title}</h3>
            <div className="pay-terms">{f.rows.map(([k, l]) => <label key={k}>{l}<input className="input" inputMode="decimal" value={vals[k] ?? ''} onChange={e => setVals(v => ({ ...v, [k]: e.target.value }))} /></label>)}</div>
          </div>
        ))}
        <div className="pay-form">
          <label>Действуют с месяца<input className="input" type="month" min={PAY_FROM_MONTH} value={from} onChange={e => setFrom(e.target.value)} /></label>
          <button className="btn btn-primary" onClick={save}>Сохранить условия</button>
        </div>
        <p className="muted">Отправленные и утверждённые месяцы не пересчитываются. Версии: {data.versions.map(v => `с ${monthName(v.from).toLowerCase()} (${v.by})`).join('; ')}.</p>
      </section>
    </>
  );
}
