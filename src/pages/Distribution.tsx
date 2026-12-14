/**
 * «Распределение» (13.12.2026) — вкладка раздела «Остатки»: что, куда и откуда отправить.
 * Предложения считает сервер (api/_lib/distribution.ts → shared/distribution.ts), ИИ проверяет и поясняет.
 * Менеджер правит количество, выбирает «сразу искать слот» или «создать без слота» и жмёт «Создать»:
 *   Ozon FBO — создаёт сервер по API; WB FBO — агент на Mac в кабинете WB, слот ловят «Таймслоты»;
 *   между своими складами — строки в «Отгрузку» таблицы «Склад» (по ней работает кладовщик), приёмку получателя
 *   сайт видит сам по «Приемке»; товары с Честным знаком — только FBO (список в «Настройках»).
 * Ход заявок виден сверху и обновляется сам каждые 10 секунд, пока есть заявки в работе.
 * Стили — src/distribution.css (префикс .ds-).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowsClockwiseIcon, GearSixIcon, SparkleIcon, WarningIcon, TruckIcon } from '@phosphor-icons/react';
import '../distribution.css';
import { apiGet, apiPost, errText } from '../api/http';
import {
  DIST_SETTING_LIMITS, REQ_OPEN, REQ_STATUS_LABEL, WAREHOUSES, proposalTitle,
  type DistResult, type DistSettings, type Dropoff as Drop, type ItemMode, type Proposal, type ReqMode, type ReqParams, type ReqStatus,
} from '../../shared/distribution';
import { TS_DEFAULT_POINTS, TS_SUPPLY_TYPES } from '../../shared/timeslots';

type Req = {
  id: number; kind: string; mp: string | null; from: string; to: string; lines: { art: string; qty: number; name: string }[]; qty: number;
  mode: ReqMode; params: ReqParams; status: ReqStatus; note: string | null; ext: Record<string, any>;
  createdBy: string; createdAt: number; updatedAt: number; events: { ts: number; level: string; text: string }[];
};
type Ai = { at: number; summary: string; notes: Record<string, string>; warnings: string[]; error?: string } | null;
type Resp = {
  result: DistResult; failed: string[]; fboAt: string; builtAt: number; ai: Ai; aiRunning: boolean;
  requests: Req[]; dropoffs: Record<string, Drop>; chz: string[];
};
type Kind = 'all' | 'ozon-fbo' | 'wb-fbo' | 'move';

const MSK = { timeZone: 'Europe/Moscow' } as const;
const dt = (ms: number | string) => new Date(ms).toLocaleString('ru-RU', { ...MSK, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const n0 = (n: number) => n.toLocaleString('ru-RU');
const tone = (s: ReqStatus) => s === 'done' || s === 'created' || s === 'received' ? 'good' : s === 'need_human' || s === 'failed' ? 'bad' : s === 'cancelled' ? '' : 'info';
const rub = (n: number) => `${n.toLocaleString('ru-RU')} ₽`;
const moving = (s: ReqStatus) => s === 'queued' || s === 'creating' || s === 'hunting';
const daysChip = (d: number) => d >= 999 ? null : <span className={`chip ${d <= 3 ? 'bad' : d <= 10 ? 'warn' : 'info'} ds-chip`}>{d <= 0 ? 'уже ноль' : `хватит на ${d} дн`}</span>;

const SETTING_LABEL: Record<keyof DistSettings, string> = {
  coverDays: 'Держать на FBO запас, дней',
  fbsBufferDays: 'Запас на своём складе, если товар есть на FBO, дней',
  fboMaxWeightKg: 'На FBO — не тяжелее, кг',
  fboMaxCostRub: 'На FBO — себестоимость не выше, ₽',
  minOrders30: 'Кластер Ozon: не меньше заказов за 30 дней',
  minLineQty: 'Не предлагать строку меньше, шт',
  minFboSupply: 'Поставка на FBO — не меньше, шт',
  minMoveQty: 'Перемещение между складами — не меньше, шт',
  minMoveKg: 'Перемещение в другой город — не легче, кг',
};

export function Distribution() {
  const [d, setD] = useState<Resp | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [cmdErr, setCmdErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<Kind>('all');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  const load = useCallback(async () => {
    try {
      const r = await apiGet<Resp & { ok: boolean }>('/api/fbo/dist');
      setD(r.data); setErr(null);
      const live = r.data.aiRunning || r.data.requests.some(q => moving(q.status));
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(load, live ? 10_000 : 60_000);
    } catch (e) { setErr(errText(e)); window.clearTimeout(timer.current); timer.current = window.setTimeout(load, 30_000); }
  }, []);
  useEffect(() => { void load(); return () => window.clearTimeout(timer.current); }, [load]);

  const post = async (url: string, body?: unknown) => {
    setBusy(true); setCmdErr(null);
    try { await apiPost(url, body); await load(); return true; }
    catch (e) { setCmdErr(errText(e)); return false; }
    finally { setBusy(false); }
  };

  if (!d) return err ? <div className="card">Не удалось загрузить расчёт: {err}</div> : <div className="card muted">Считаю распределение… (до минуты)</div>;
  const R = d.result;
  const openReq = d.requests.filter(q => REQ_OPEN.includes(q.status));
  const doneReq = d.requests.filter(q => !REQ_OPEN.includes(q.status)).slice(0, 10);
  const big = R.proposals.filter(p => !p.small && (kind === 'all' || p.kind === kind));
  const small = R.proposals.filter(p => p.small && (kind === 'all' || p.kind === kind));
  const count = (k: Kind) => R.proposals.filter(p => !p.small && (k === 'all' || p.kind === k)).length;
  const warnings = [...d.failed, ...R.warnings, ...(d.ai?.warnings ?? [])];

  return (
    <div className="sa ds">
      {err && <div className="ds-alert"><WarningIcon size={18} weight="fill" /> Связь с сервером прервалась ({err}) — цифры могут быть устаревшими.</div>}
      {cmdErr && <div className="ds-alert"><WarningIcon size={18} weight="fill" /> {cmdErr}</div>}

      <section className="card ds-head">
        <div className="ds-head-row">
          <div className="ds-ai">
            <div className="ds-ai-title"><SparkleIcon size={20} weight="fill" /> Что отправить сегодня</div>
            {d.aiRunning ? <div className="ds-live"><span className="ds-pulse" /> ИИ проверяет расчёт…</div>
              : d.ai?.summary ? <p>{d.ai.summary}</p>
              : d.ai?.error ? <p className="muted">{d.ai.error}. Расчёт ниже — без пояснений.</p>
              : <p className="muted">Пояснения ИИ появятся после первой проверки.</p>}
          </div>
          <div className="ds-head-act">
            <span className="muted">Остатки на {dt(d.fboAt)} · расчёт {dt(d.builtAt)}</span>
            <button className="btn btn-sm" disabled={busy || d.aiRunning} onClick={() => post('/api/fbo/dist/recalc')}><ArrowsClockwiseIcon size={16} weight="bold" /> Пересчитать</button>
            <button className="btn btn-sm" aria-pressed={settingsOpen} onClick={() => setSettingsOpen(v => !v)}><GearSixIcon size={16} /> Настройки</button>
          </div>
        </div>
        {warnings.length > 0 && <ul className="ds-warn">{warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}
      </section>

      {settingsOpen && <Settings d={d} busy={busy} post={post} />}

      {(openReq.length > 0 || doneReq.length > 0) && (
        <section className="card">
          <h2>Заявки {openReq.length > 0 && <span className="ds-count">{openReq.length} в работе</span>}</h2>
          {openReq.map(q => <ReqCard key={q.id} q={q} busy={busy} post={post} />)}
          {doneReq.length > 0 && (
            <details className="ds-more">
              <summary>Завершённые ({doneReq.length})</summary>
              {doneReq.map(q => <ReqCard key={q.id} q={q} busy={busy} post={post} />)}
            </details>
          )}
        </section>
      )}

      <section className="card">
        <div className="ds-props-head">
          <h2>Предложения</h2>
          <div className="fbo-seg fbo-seg--sm" role="group" aria-label="Вид">
            {([['all', 'Все'], ['ozon-fbo', 'Ozon FBO'], ['wb-fbo', 'WB FBO'], ['move', 'Между складами']] as [Kind, string][]).map(([k, l]) =>
              <button key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>{l}{count(k) ? ` (${count(k)})` : ''}</button>)}
          </div>
        </div>
        {big.length === 0 && <div className="ds-empty">Здесь отправлять нечего: запасов хватает или свободного товара на складах нет (см. «Не хватает товара»).</div>}
        {big.map(p => <PropCard key={p.key} p={p} note={d.ai?.notes[p.key]} req={openReq.find(q => q.kind === p.kind && q.from === p.from && q.to === p.to)} dropoff={d.dropoffs?.[p.from] ?? null} busy={busy} post={post} />)}
        {small.length > 0 && (
          <details className="ds-more">
            <summary>Мелкое — пока копим ({small.length}): меньше порога, возить невыгодно</summary>
            {small.map(p => <PropCard key={p.key} p={p} note={d.ai?.notes[p.key]} req={openReq.find(q => q.kind === p.kind && q.from === p.from && q.to === p.to)} dropoff={d.dropoffs?.[p.from] ?? null} busy={busy} post={post} />)}
          </details>
        )}
      </section>

      {R.shortages.length > 0 && (
        <section className="card">
          <h2>Не хватает товара <span className="ds-count">{R.shortages.length} — повод заглянуть в «Закупки»</span></h2>
          <div className="ds-scroll">
            <table className="ds-table">
              <thead><tr><th>Товар</th><th>Куда</th><th className="num">Не хватает</th><th>Запас</th></tr></thead>
              <tbody>{R.shortages.slice(0, 60).map((s, i) => (
                <tr key={i}><td><b>{s.art}</b><div className="muted ds-name">{s.name}</div></td><td>{s.where}</td><td className="num">{n0(s.missing)} шт</td><td>{daysChip(s.daysLeft)}</td></tr>
              ))}</tbody>
            </table>
          </div>
        </section>
      )}

      <Items d={d} busy={busy} post={post} />
    </div>
  );
}

function ReqCard({ q, busy, post }: { q: Req; busy: boolean; post: (u: string, b?: unknown) => Promise<boolean> }) {
  const who = q.mp === 'ozon' ? 'сервер по API Ozon' : q.mp === 'wb' ? 'агент на Mac в кабинете WB' : `склад «${q.from}», приёмка — «${q.to}»`;
  const isMove = q.kind === 'move';
  const sheetFail = isMove && q.status === 'sent' && q.ext.sheet?.ok === false;
  const got: Record<string, number> = q.ext.got ?? {};
  const gotTotal = q.lines.reduce((s, l) => s + Math.min(l.qty, got[l.art] ?? 0), 0);
  return (
    <div className={`ds-req ${moving(q.status) ? 'ds-req--live' : ''}`}>
      <div className="ds-req-head">
        <div className="ds-req-title">
          <span>№{q.id} · {proposalTitle({ kind: q.kind as any, from: q.from as any, to: q.to })} · {n0(q.qty)} шт</span>
          <span className={`chip ${tone(q.status)} ds-chip`}>{moving(q.status) && <span className="ds-pulse" />}{REQ_STATUS_LABEL[q.status]}</span>
          {q.kind !== 'move' && <span className="chip ds-chip">{q.mode === 'slot' ? 'сразу ищет слот' : 'без слота'}</span>}
        </div>
        <div className="ds-req-act">
          {sheetFail && <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => post(`/api/fbo/dist/request/${q.id}`, { cmd: 'sheet' })}>Записать в таблицу ещё раз</button>}
          {q.status === 'sent' && !sheetFail && <button className="btn btn-sm" disabled={busy} onClick={() => post(`/api/fbo/dist/request/${q.id}`, { cmd: 'shipped' })}>Склад отгрузил</button>}
          {isMove && q.status === 'shipped' && <button className="btn btn-sm" disabled={busy} onClick={() => { if (confirm(`Закрыть перемещение №${q.id} вручную? Сделайте это, только если склад принял товар, а приёмка в таблице внесена иначе.`)) void post(`/api/fbo/dist/request/${q.id}`, { cmd: 'close' }); }}>Закрыть</button>}
          {!isMove && q.status !== 'cancelled' && <FileButton q={q} />}
          {(q.status === 'need_human' || q.status === 'failed') && <button className="btn btn-sm" disabled={busy} onClick={() => post(`/api/fbo/dist/request/${q.id}`, { cmd: 'retry' })}>Повторить</button>}
          {REQ_OPEN.includes(q.status) && !(isMove && q.status === 'shipped') && <button className="btn btn-sm" disabled={busy} onClick={() => { if (confirm(isMove ? `Отменить перемещение №${q.id}? Его строки уберу из «Отгрузки» таблицы «Склад».` : `Отменить заявку №${q.id}?`)) void post(`/api/fbo/dist/request/${q.id}`, { cmd: 'cancel' }); }}>Отменить</button>}
        </div>
      </div>
      <div className="ds-req-sub">
        {q.note ? <b className={sheetFail ? 'ds-bad' : undefined}>{q.note}</b> : null}
        <span className="muted"> · {isMove ? '' : 'исполнитель — '}{who} · создал(а) {q.createdBy} {dt(q.createdAt)}{q.ext.huntId ? ` · задание «Таймслотов» №${q.ext.huntId}` : ''}</span>
      </div>
      {MEI_FROM.includes(q.from) && (REQ_OPEN.includes(q.status) || q.status === 'done') && <MeiPanel q={q} busy={busy} post={post} />}
      {isMove && (q.status === 'sent' || q.status === 'shipped') && (
        <div className="ds-steps" aria-label="Ход перемещения">
          <span className={q.ext.sheet?.ok ? 'ok' : sheetFail ? 'bad' : ''}>1. В таблице «Склад»</span>
          <span className={q.status === 'shipped' ? 'ok' : ''}>2. Склад отгрузил</span>
          <span className={gotTotal > 0 ? 'part' : ''}>3. Принято «{q.to}»: {n0(gotTotal)} из {n0(q.qty)}</span>
        </div>
      )}
      <details className="ds-more ds-more--in">
        <summary>Товары и ход работы</summary>
        <div className="ds-req-lines">{q.lines.map(l => <span key={l.art}>{l.art} — {n0(l.qty)}{isMove && got[l.art] !== undefined ? ` (принято ${n0(got[l.art])})` : ''}</span>)}</div>
        <ol className="ds-events">{q.events.map((e, i) => <li key={i} className={e.level === 'error' ? 'bad' : e.level === 'warn' ? 'warn' : ''}><span className="muted">{dt(e.ts)}</span> {e.text}</li>)}</ol>
      </details>
    </div>
  );
}

const MEI_FROM = ['ФФ Подольск', 'Склад Уфа', 'ФФ СПБ', 'ФФ Уфа'];
const MEI_STATUS: Record<string, string> = {
  queued: 'передала Мэй — отправит в течение минуты', sent: 'отправила, ждёт ответа склада', ack: 'склад взял в работу',
  shipped: 'склад отгрузил', stopped: 'снято с контроля', failed: 'не смогла отправить',
};

/** Мэй: отправить складу сообщение (и файл) по заявке и держать её на контроле. */
function MeiPanel({ q, busy, post }: { q: Req; busy: boolean; post: (u: string, b?: unknown) => Promise<boolean> }) {
  const m = q.ext.mei as { status: string; test: boolean; deadline: string; chat?: string; shipDate?: string } | undefined;
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [deadline, setDeadline] = useState('');
  const [test, setTest] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const start = async () => {
    setOpen(true); setErr(null); setLoading(true);
    try { const r = await apiPost<{ text: string; deadline: string }>(`/api/fbo/dist/mei-draft/${q.id}`, {}); setText(r.data.text); setDeadline(r.data.deadline); }
    catch (e) { setErr(errText(e)); }
    finally { setLoading(false); }
  };
  const live = m && ['queued', 'sent', 'ack'].includes(m.status);
  return (
    <div className="ds-mei">
      {m && (
        <div className="ds-mei-line">
          <b>Мэй{m.test ? ' (проба — вам в личку)' : m.chat ? ` · ${m.chat}` : ''}:</b> {MEI_STATUS[m.status] ?? m.status}
          <span className="muted"> · отгрузить до {m.deadline.replace('T', ' ').slice(5).replace(/^(\d\d)-(\d\d)/, '$2.$1')}{m.shipDate ? ` · склад назвал дату ${m.shipDate}` : ''}</span>
        </div>
      )}
      {!open && (
        <div className="ds-req-act">
          <button className="btn btn-sm" disabled={busy} onClick={start}>{m ? (m.test ? 'Мэй: отправить по-настоящему' : 'Мэй: отправить ещё раз') : 'Мэй: отправить складу'}</button>
          {live && <button className="btn btn-sm" disabled={busy} onClick={() => post(`/api/fbo/dist/mei/${q.id}`, { cmd: 'stop' })}>Снять с контроля</button>}
        </div>
      )}
      {open && (
        <div className="ds-mei-form">
          <label>Сообщение в чат «{q.from}»{q.kind !== 'move' ? ' (файл поставки Мэй приложит сама)' : ''}
            <textarea rows={6} value={loading ? 'Готовлю текст…' : text} disabled={loading} onChange={e => setText(e.target.value)} />
          </label>
          <label>Отгрузить до (МСК)
            <input type="datetime-local" value={deadline} onChange={e => setDeadline(e.target.value)} />
          </label>
          <label className="ds-check"><input type="checkbox" checked={test} onChange={e => setTest(e.target.checked)} /> Пробно — сначала мне в личку (отвечайте на её сообщение за склад)</label>
          <div className="ds-mei-help muted">Мэй напишет складу, по ответам отметит «взяли в работу» и «отгрузили», на вопросы ответит или спросит вас. Напоминает только по делу: если за рабочий день склад молчит, утром в день отгрузки и если срок прошёл (не чаще раза в сутки, 10–19 МСК по будням).</div>
          {err && <div className="ds-alert">{err}</div>}
          <div className="ds-req-act">
            <button className="btn btn-sm btn-primary" disabled={busy || loading || !text.trim() || !deadline}
              onClick={async () => { if (!test && !confirm(`Мэй отправит сообщение в рабочий чат «${q.from}» и возьмёт поставку на контроль. Отправить?`)) return; if (await post(`/api/fbo/dist/mei/${q.id}`, { text, deadline, test })) setOpen(false); }}>
              {test ? 'Отправить мне пробно' : 'Отправить складу'}
            </button>
            <button className="btn btn-sm" onClick={() => setOpen(false)}>Отмена</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Файл поставки для склада (Excel в формате владельца) + подпись к нему для чата склада. */
function FileButton({ q }: { q: Req }) {
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const get = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await apiPost<{ name: string; b64: string; text: string }>(`/api/fbo/dist/file/${q.id}`, {});
      const bin = atob(r.data.b64);
      const buf = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      const a = document.createElement('a'); a.href = url; a.download = r.data.name; a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      setText(r.data.text);
    } catch (e) { setErr(errText(e)); }
    finally { setBusy(false); }
  };
  return (
    <>
      <button className="btn btn-sm" disabled={busy} onClick={get} title="Excel для склада: что и сколько положить в поставку">{busy ? 'Готовлю…' : 'Файл для склада'}</button>
      {err && <span className="ds-bad">{err}</span>}
      {text && (
        <div className="ds-filetext">
          <span className="muted">Подпись к файлу для чата склада:</span>
          <pre>{text}</pre>
          <button className="btn btn-sm" onClick={() => { void navigator.clipboard?.writeText(text); }}>Скопировать</button>
          <button className="btn btn-sm" onClick={() => setText(null)}>Скрыть</button>
        </div>
      )}
    </>
  );
}

function PropCard({ p, note, req, dropoff, busy, post }: {
  p: Proposal; note?: string; req?: Req; dropoff: Drop | null; busy: boolean; post: (u: string, b?: unknown) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [qty, setQty] = useState<Record<string, number>>(() => Object.fromEntries(p.lines.map(l => [l.art, l.qty])));
  const [mode, setMode] = useState<ReqMode>('slot');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [points, setPoints] = useState<string[]>(TS_DEFAULT_POINTS);
  const [types, setTypes] = useState<string[]>(['Короб']);
  const [marginPp, setMarginPp] = useState(0);
  const total = Object.values(qty).reduce((a, b) => a + (Number(b) || 0), 0);
  const isMove = p.kind === 'move';
  const needDrop = p.kind === 'ozon-fbo' && !dropoff;

  const create = async () => {
    const lines = p.lines.map(l => ({ art: l.art, qty: Math.max(0, Math.floor(Number(qty[l.art]) || 0)), barcode: l.barcode, name: l.name }));
    const what = isMove ? `Создать перемещение «${p.from}» → «${p.to}» (${total} шт)? Строки сразу запишу в «Отгрузку» таблицы «Склад»: остаток «${p.from}» уменьшится, у «${p.to}» товар появится «в пути».`
      : `${p.kind === 'ozon-fbo' ? 'Создать поставку Ozon' : 'Передать агенту создание поставки WB'} (${total} шт)${mode === 'slot' ? ' и сразу искать слот' : ' без слота'}?`;
    if (!confirm(what)) return;
    if (await post('/api/fbo/dist/request', { key: p.key, lines, mode, params: { dateFrom: dateFrom || null, dateTo: dateTo || null, points, types, marginPp } })) setOpen(false);
  };

  return (
    <div className="ds-prop">
      <div className="ds-prop-head">
        <div className="ds-prop-title">
          {isMove ? <TruckIcon size={20} /> : null}
          <span>{proposalTitle(p)}</span>
          <span className="ds-prop-q">{n0(p.qty)} шт · {p.lines.length} {p.lines.length === 1 ? 'товар' : p.lines.length < 5 ? 'товара' : 'товаров'}{p.weightKg ? ` · ${n0(p.weightKg)} кг` : ''}
            {p.cost ? ` · Magic Trans ≈ ${rub(p.cost.rub)}${p.qty ? ` (${rub(Math.round(p.cost.rub / p.qty))}/шт)` : ''}, от ${p.cost.days} дн в пути` : isMove ? ' · внутри города' : ''}</span>
          {daysChip(p.minDays)}
        </div>
        {req ? <span className={`chip ${tone(req.status)} ds-chip`}>{moving(req.status) && <span className="ds-pulse" />}Заявка №{req.id}: {REQ_STATUS_LABEL[req.status]}</span>
          : <button className="btn btn-primary btn-sm" onClick={() => setOpen(v => !v)}>{open ? 'Свернуть' : isMove ? 'Отправить складу…' : 'Создать поставку…'}</button>}
      </div>
      {note && <div className="ds-prop-note"><SparkleIcon size={16} weight="fill" /> {note}</div>}
      <div className="ds-scroll">
        <table className="ds-table ds-table--prop">
          <colgroup><col className="ds-c-name" /><col /><col /><col /><col /></colgroup>
          <thead><tr><th>Товар</th><th className="c">Спрос в день</th><th className="c">Запас сейчас</th><th className="c">Нужно</th><th className="c">Отправить</th></tr></thead>
          <tbody>{p.lines.map(l => (
            <tr key={l.art}>
              <td><b>{l.art}</b><div className="muted ds-name">{l.name}{l.weightKg ? ` · ${l.weightKg} кг` : ''}</div></td>
              <td className="c">{l.rate}</td>
              <td className="c">{daysChip(l.daysLeft)}</td>
              <td className="c">{n0(l.need)}</td>
              <td className="c">{open
                ? <input className="ds-qty" type="number" min={0} value={qty[l.art] ?? 0} onChange={e => setQty(s => ({ ...s, [l.art]: Number(e.target.value) }))} />
                : n0(l.qty)}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      {open && !req && (
        <div className="ds-form">
          {!isMove && (
            <div className="fbo-seg fbo-seg--sm" role="group" aria-label="Слот">
              <button aria-pressed={mode === 'slot'} onClick={() => setMode('slot')}>Создать и сразу искать слот</button>
              <button aria-pressed={mode === 'noslot'} onClick={() => setMode('noslot')}>Создать без слота</button>
            </div>
          )}
          {!isMove && mode === 'slot' && (
            <div className="ds-form-row">
              <label>Отгрузка с <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} /></label>
              <label>по <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} /></label>
              {p.kind === 'wb-fbo' && <label>Доплата за приёмку, п.п. маржи <input type="number" min={0} max={50} step={0.5} value={marginPp} onChange={e => setMarginPp(Number(e.target.value))} /></label>}
            </div>
          )}
          {p.kind === 'wb-fbo' && mode === 'slot' && (
            <div className="ds-form-row">
              <span className="muted">Склады:</span>
              {TS_DEFAULT_POINTS.map(pt => <label key={pt} className="ds-check"><input type="checkbox" checked={points.includes(pt)} onChange={e => setPoints(s => e.target.checked ? [...s, pt] : s.filter(x => x !== pt))} /> {pt}</label>)}
              <span className="muted">Тип:</span>
              {TS_SUPPLY_TYPES.map(t => <label key={t} className="ds-check"><input type="checkbox" checked={types.includes(t)} onChange={e => setTypes(s => e.target.checked ? [...s, t] : s.filter(x => x !== t))} /> {t}</label>)}
            </div>
          )}
          <div className="ds-form-foot">
            <span className="muted">
              {isMove ? `Строки уйдут в «Отгрузку» таблицы «Склад» с пометкой «Заявка №… с сайта» — кладовщик «${p.from}» видит их как обычно. Когда отгрузит — отметьте «Склад отгрузил»; приёмку «${p.to}» сайт увидит сам по «Приемке».`
                : p.kind === 'ozon-fbo' ? (needDrop ? `Сначала выберите точку отгрузки Ozon для «${p.from}» в «Настройках».` : `Создаст сервер по API Ozon, «${p.from}» везёт на точку отгрузки ${dropoff!.name}.`)
                : 'Черновик в кабинете WB создаст агент на Mac' + (mode === 'slot' ? ', затем «Таймслоты» начнут ловить слот.' : '; слот потом можно поставить во вкладке «Поставки и таймслоты».')}
            </span>
            <button className="btn btn-primary" disabled={busy || total <= 0 || needDrop || (p.kind === 'wb-fbo' && mode === 'slot' && (!points.length || !types.length))} onClick={create}>
              {isMove ? `Отправить заявку · ${n0(total)} шт` : `Создать · ${n0(total)} шт`}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const OZ_SHIP_FROM = ['ФФ Подольск', 'Склад Уфа'];

/** Точка отгрузки Ozon одного своего склада: сейчас + поиск другой. */
function DropoffPick({ wh, cur, busy, post }: { wh: string; cur: Drop | null; busy: boolean; post: (u: string, b?: unknown) => Promise<boolean> }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ id: number; type: string; name: string; address: string }[] | null>(null);
  const [findErr, setFindErr] = useState<string | null>(null);
  const search = async () => {
    setFindErr(null);
    try { const r = await apiPost<{ list: typeof found }>('/api/fbo/dist/dropoff', { search: q }); setFound(r.data.list ?? []); }
    catch (e) { setFindErr(errText(e)); }
  };
  return (
    <div className="ds-dropwh">
      <div className="ds-sub"><b>{wh}</b> везёт поставки Ozon на: <b>{cur ? cur.name : 'не выбрана'}</b></div>
      <div className="ds-form-row">
        <input className="fbo-search" placeholder="Другая точка, например «Щербинка»" value={q} onChange={e => setQ(e.target.value)} />
        <button className="btn btn-sm" disabled={q.trim().length < 4} onClick={search}>Найти</button>
      </div>
      {findErr && <div className="ds-alert">{findErr}</div>}
      {found && (found.length ? (
        <ul className="ds-drop">{found.map(w => (
          <li key={w.id}><span><b>{w.name}</b> <span className="muted">{w.address}</span></span>
            <button className="btn btn-sm" disabled={busy} onClick={async () => { if (await post('/api/fbo/dist/dropoff', { wh, pick: w })) setFound(null); }}>Выбрать</button></li>
        ))}</ul>
      ) : <div className="ds-empty">Ничего не нашлось.</div>)}
    </div>
  );
}

function Settings({ d, busy, post }: { d: Resp; busy: boolean; post: (u: string, b?: unknown) => Promise<boolean> }) {
  const [s, setS] = useState<DistSettings>(d.result.settings);
  const [chz, setChz] = useState(d.chz.join('\n'));
  return (
    <section className="card">
      <h2>Настройки расчёта</h2>
      <div className="ds-sub">Свои склады: {WAREHOUSES.map(w => `${w.name} — ${w.note}`).join('; ')}.</div>
      <div className="ds-settings">
        {(Object.keys(SETTING_LABEL) as (keyof DistSettings)[]).map(k => (
          <label key={k}>{SETTING_LABEL[k]}
            <input type="number" min={DIST_SETTING_LIMITS[k][0]} max={DIST_SETTING_LIMITS[k][1]} value={s[k]} onChange={e => setS(x => ({ ...x, [k]: Number(e.target.value) }))} />
          </label>
        ))}
      </div>
      <label className="ds-chz">
        <span><b>Честный знак — только FBO.</b> <span className="muted">По FBS такие товары не продаём: КИЗы при FBS двигаем сами, при FBO — площадка. Поставки Ozon — из Подольска и «Склада Уфа», WB — из Подольска. Список совпадает со скриптом таблицы «Склад» (там по FBS шлётся ноль) — меняйте в обоих местах. Артикулы — по одному в строке.</span></span>
        <textarea rows={5} value={chz} onChange={e => setChz(e.target.value)} />
      </label>
      <button className="btn btn-primary" disabled={busy} onClick={() => post('/api/fbo/dist/settings', { ...s, chz: chz.split('\n') })}>Сохранить и пересчитать</button>

      <h3 className="ds-h3">Точки отгрузки Ozon (кросс-докинг)</h3>
      <div className="ds-sub">Взяты из истории ваших заявок Ozon. У каждого склада своя точка.</div>
      {OZ_SHIP_FROM.map(wh => <DropoffPick key={wh} wh={wh} cur={d.dropoffs?.[wh] ?? null} busy={busy} post={post} />)}
    </section>
  );
}

function Items({ d, busy, post }: { d: Resp; busy: boolean; post: (u: string, b?: unknown) => Promise<boolean> }) {
  const [q, setQ] = useState('');
  const rows = useMemo(() => d.result.items
    .filter(i => !q || (i.art + ' ' + i.name).toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => (b.rate.ozon + b.rate.wb) - (a.rate.ozon + a.rate.wb)), [d, q]);
  return (
    <section className="card">
      <details className="ds-more">
        <summary>Какие товары можно на FBO ({d.result.items.filter(i => i.fbo).length} из {d.result.items.length})</summary>
        <div className="ds-sub">Тяжёлые и дорогие — только FBS, с Честным знаком — только FBO. Порог и список Честного знака — в «Настройках»; для отдельного товара можно поставить отметку вручную. Товар считается, только если он есть в «Ценах» площадки (не в архиве).</div>
        <input className="fbo-search" type="search" placeholder="Найти товар" value={q} onChange={e => setQ(e.target.value)} />
        <div className="ds-scroll">
          <table className="ds-table">
            <thead><tr><th>Товар</th><th className="num">Спрос Ozon / WB в день</th><th>FBO</th><th>Отметка</th></tr></thead>
            <tbody>{rows.map(i => (
              <tr key={i.art}>
                <td><b>{i.art}</b><div className="muted ds-name">{i.name}</div></td>
                <td className="num">{i.active.ozon ? i.rate.ozon : '—'} / {i.active.wb ? i.rate.wb : '—'}
                  {(!i.active.ozon || !i.active.wb) && <div className="muted ds-name">нет в «Ценах» {!i.active.ozon ? 'Ozon' : 'WB'}</div>}</td>
                <td><span className={`chip ${i.chz ? 'info' : i.fbo ? 'good' : 'warn'} ds-chip`}>{i.chz ? 'Честный знак' : i.fbo ? 'можно' : 'только FBS'}</span> <span className="muted">{i.why}</span></td>
                <td>
                  <select value={i.mode} disabled={busy || i.chz} onChange={e => void post('/api/fbo/dist/mode', { art: i.art, mode: e.target.value as ItemMode })}>
                    <option value="auto">по порогу</option><option value="fbs">только FBS</option><option value="fbo">можно FBO</option>
                  </select>
                </td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      </details>
    </section>
  );
}

export default Distribution;
