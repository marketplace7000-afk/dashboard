/**
 * Раздел «Таймслоты» (05.12.2026): менеджер ставит агенту задание поймать слот поставки по
 * черновику кабинета WB, видит, идёт ли ловля и как часто открываются склады, и может
 * остановить её в любой момент. Поставки WB — из снимка «Остатков».
 *
 * Данные — GET /api/timeslots раз в 10 с, пока вкладка видима (скрыта — раз в 60 с).
 * Сервер — api/_lib/timeslots.ts, агент — agent-host/src/tools/slotsService.ts (Mac).
 * Стили — src/timeslots.css (префикс .ts-).
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownIcon, ArrowUpIcon, PauseIcon, PlayIcon, StopIcon, XIcon, PlusIcon, WarningIcon } from '@phosphor-icons/react';
import '../timeslots.css';
import { apiGet, apiPost, errText } from '../api/http';
import {
  TS_STATUS_LABEL, TS_SUPPLY_TYPES,
  type TsBudget, type TsCell, type TsDraft, type TsParams, type TsStatus, type TsSupplyType,
} from '../../shared/timeslots';

type Hunt = {
  id: number; draftId: string; draft: { qty: number; items: { article: string; qty: number }[]; createdAt: string | null };
  params: TsParams; budget: TsBudget; status: TsStatus; statusNote: string | null; createdBy: string; createdAt: number;
  rounds: number; avgRoundSec: number | null; firstRoundAt: number | null; lastRoundAt: number | null;
  opens: number; attempts: number; matrix: TsCell[] | null;
  result: { point: string; type: string; date: string; qty: number; supplyNumber: string | null; extraRub: number | null; note: string } | null;
  finishedAt: number | null;
};
type Supply = { id: number; status: number; statusLabel: string; created?: string; date?: string | null; fact?: string | null; wh: string; qty: number; items: { art: string; q: number; acc: number }[] };
type Live = {
  agent: { name: string; version: string; at: number; alive: boolean } | null;
  stopAll: { by: string; at: number } | null;
  draftsSyncedAt: number | null; open: number;
  drafts: TsDraft[]; hunts: Hunt[]; supplies: Supply[]; suppliesAgeMin: number | null; suppliesNote: string | null;
  defaults: { points: string[]; types: TsSupplyType[] };
};
type Ev = { id: number; huntId: number | null; ts: number; level: string; kind: string; text: string };

const MSK = { timeZone: 'Europe/Moscow' } as const;
const dt = (ms: number | string | null | undefined) => ms ? new Date(ms).toLocaleString('ru-RU', { ...MSK, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
const day = (s: string | null | undefined) => s ? new Date(s).toLocaleDateString('ru-RU', { ...MSK, day: '2-digit', month: '2-digit', year: '2-digit' }) : '—';
const rub = (n: number | null | undefined) => n == null ? '—' : `${Math.round(n).toLocaleString('ru-RU')} ₽`;
function ago(ms: number | null | undefined): string {
  if (!ms) return 'никогда';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s} с назад`;
  if (s < 3600) return `${Math.round(s / 60)} мин назад`;
  if (s < 86400) return `${Math.round(s / 3600)} ч назад`;
  return dt(ms);
}
const statusTone = (s: TsStatus) => s === 'active' || s === 'booking' ? 'good' : s === 'need_human' || s === 'failed' ? 'bad' : s === 'done' ? 'info' : 'warn';
const articlesOf = (items: { article: string; qty: number }[]) => items.map(i => `${i.article} — ${i.qty}`).join(', ');

export function Timeslots() {
  const [live, setLive] = useState<Live | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [cmdErr, setCmdErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [formFor, setFormFor] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { const r = await apiGet<Live & { ok: boolean }>('/api/timeslots'); setLive(r.data); setErr(null); }
    catch (e) { setErr(errText(e)); }
  }, []);
  useEffect(() => {
    void load();
    let t: ReturnType<typeof setTimeout>;
    const tick = () => { t = setTimeout(async () => { await load(); tick(); }, document.hidden ? 60_000 : 10_000); };
    tick();
    const vis = () => { if (!document.hidden) void load(); };
    document.addEventListener('visibilitychange', vis);
    return () => { clearTimeout(t); document.removeEventListener('visibilitychange', vis); };
  }, [load]);

  const post = async (url: string, body?: unknown) => {
    setBusy(true); setCmdErr(null);
    try { await apiPost(url, body); await load(); return true; }
    catch (e) { setCmdErr(errText(e)); return false; }
    finally { setBusy(false); }
  };

  if (!live) return <div className="card">{err ? `Не удалось загрузить «Таймслоты»: ${err}. Страница повторит попытку сама.` : 'Загружаю…'}</div>;

  const openHunts = live.hunts.filter(h => ['active', 'booking', 'need_human', 'paused'].includes(h.status));
  const closedHunts = live.hunts.filter(h => !openHunts.includes(h));
  const huntByDraft = new Map(openHunts.map(h => [h.draftId, h]));
  const caught = new Set(live.hunts.map(h => h.result?.supplyNumber).filter(Boolean) as string[]);

  return (
    <div className="ts">
      {err && <div className="ts-alert"><WarningIcon size={16} weight="fill" /> Связь с сервером прервалась ({err}), данные могут быть устаревшими.</div>}
      {cmdErr && <div className="ts-alert"><WarningIcon size={16} weight="fill" /> {cmdErr}</div>}

      <AgentBar live={live} busy={busy} onStopAll={on => post('/api/timeslots/stop-all', { on })} />

      <section className="card">
        <h2>Задания на ловлю {openHunts.length > 0 && <span className="muted ts-h-count">· {openHunts.length}</span>}</h2>
        {openHunts.length === 0 && <div className="muted">Сейчас агент ничего не ловит. Выберите черновик ниже и нажмите «Ловить слот».</div>}
        {openHunts.map(h => <HuntCard key={h.id} h={h} live={live} busy={busy} post={post} />)}
      </section>

      <section className="card">
        <h2>Черновики WB</h2>
        <div className="muted ts-sub">
          Агент читает их из кабинета WB раз в ~15 минут · последний раз {ago(live.draftsSyncedAt)}.
          Новый черновик, созданный менеджером в кабинете, появится здесь сам.
        </div>
        {live.drafts.length === 0 ? <div className="muted">Черновиков пока нет (или агент ещё их не прислал).</div> : (
          <div className="ts-scroll">
            <table className="ts-table">
              <thead><tr><th>Создан</th><th>Автор</th><th className="r">Штук</th><th>Состав</th><th /></tr></thead>
              <tbody>
                {live.drafts.map(d => {
                  const h = huntByDraft.get(d.id);
                  return (
                    <Fragment key={d.id}>
                      <tr>
                        <td>{day(d.createdAt)}</td>
                        <td className="muted">{d.author ?? '—'}</td>
                        <td className="r">{d.qty.toLocaleString('ru-RU')}</td>
                        <td className="ts-wrap">{d.items ? articlesOf(d.items) : <span className="muted">состав читается…</span>}</td>
                        <td className="r">
                          {h ? <span className={`chip ${statusTone(h.status)}`}>Задание №{h.id}: {TS_STATUS_LABEL[h.status]}</span>
                            : <button className="btn btn-primary btn-sm" disabled={!d.items || busy} onClick={() => setFormFor(formFor === d.id ? null : d.id)}>
                                <PlusIcon size={15} /> Ловить слот
                              </button>}
                        </td>
                      </tr>
                      {formFor === d.id && !h && (
                        <tr><td colSpan={5}><HuntForm draft={d} defaults={live.defaults} busy={busy}
                          onCancel={() => setFormFor(null)}
                          onSubmit={async params => { if (await post('/api/timeslots/hunts', { draftId: d.id, params })) setFormFor(null); }} /></td></tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        <h2>Поставки WB</h2>
        <div className="muted ts-sub">
          Из раздела «Остатки» (обновляется раз в ~3 ч{live.suppliesAgeMin != null ? `, снимок ${live.suppliesAgeMin} мин назад` : ''}): не принятые и принятые за 14 дней.
          Поставка, которую создал агент, появляется в итоге задания сразу.
          {live.suppliesNote && <> · {live.suppliesNote}</>}
        </div>
        {live.supplies.length > 0 && (
          <div className="ts-scroll">
            <table className="ts-table">
              <thead><tr><th>№</th><th>Создана</th><th>Отгрузка</th><th>Склад</th><th>Статус</th><th className="r">Штук</th><th>Состав</th></tr></thead>
              <tbody>
                {live.supplies.map(s => (
                  <tr key={s.id}>
                    <td>{s.id}{caught.has(String(s.id)) && <span className="chip good ts-ml">агент</span>}</td>
                    <td>{day(s.created)}</td>
                    <td>{day(s.date)}</td>
                    <td>{s.wh || '—'}</td>
                    <td>{s.statusLabel}</td>
                    <td className="r">{s.qty.toLocaleString('ru-RU')}</td>
                    <td className="ts-wrap muted">{s.items.map(i => `${i.art} — ${i.q}`).join(', ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {closedHunts.length > 0 && (
        <section className="card">
          <h2>Завершённые задания</h2>
          {closedHunts.slice(0, 15).map(h => <HuntCard key={h.id} h={h} live={live} busy={busy} post={post} compact />)}
        </section>
      )}
    </div>
  );
}

// ─── Агент ──────────────────────────────────────────────────────────────────
function AgentBar({ live, busy, onStopAll }: { live: Live; busy: boolean; onStopAll: (on: boolean) => void }) {
  const a = live.agent;
  return (
    <div className={`card ts-agent ${a?.alive ? '' : 'ts-agent--down'}`}>
      <div>
        <div className="ts-agent-title">
          <span className={`ts-dot ${a?.alive ? 'ts-dot--on' : 'ts-dot--off'}`} />
          {a?.alive ? 'Агент на связи' : a ? 'Нет связи с агентом' : 'Агент ещё ни разу не выходил на связь'}
        </div>
        <div className="muted">
          {a ? <>Mac · последний сигнал {ago(a.at)}</> : 'Ловец работает на Mac с агентами.'}
          {a && !a.alive && ' — проверьте, включён ли Mac и есть ли интернет.'}
        </div>
        {live.stopAll && <div className="ts-stopall">Вся ловля остановлена: {live.stopAll.by}, {dt(live.stopAll.at)}</div>}
      </div>
      <div>
        {live.stopAll
          ? <button className="btn btn-good" disabled={busy} onClick={() => onStopAll(false)}><PlayIcon size={16} /> Разрешить ловлю</button>
          : <button className="btn btn-bad" disabled={busy} onClick={() => onStopAll(true)}><StopIcon size={16} /> Остановить всю ловлю</button>}
      </div>
    </div>
  );
}

// ─── Задание ────────────────────────────────────────────────────────────────
function HuntCard({ h, live, busy, post, compact }: { h: Hunt; live: Live; busy: boolean; post: (u: string, b?: unknown) => Promise<boolean>; compact?: boolean }) {
  const [showLog, setShowLog] = useState(false);
  const open = ['active', 'booking', 'need_human', 'paused'].includes(h.status);
  const stale = open && h.status !== 'paused' && (!h.lastRoundAt || Date.now() - h.lastRoundAt > 5 * 60_000);
  const hours = h.firstRoundAt ? (Math.max(h.lastRoundAt ?? Date.now(), Date.now()) - h.firstRoundAt) / 3_600_000 : 0;
  const types = h.params.types;
  const cell = (p: string, t: string) => h.matrix?.find(c => c.point === p && c.type === t);
  return (
    <div className={`ts-hunt ${compact ? 'ts-hunt--compact' : ''}`}>
      <div className="ts-hunt-head">
        <div>
          <div className="ts-hunt-title">
            №{h.id} · черновик от {day(h.draft.createdAt)} · {h.draft.qty.toLocaleString('ru-RU')} шт
            <span className={`chip ${statusTone(h.status)} ts-ml`}>{TS_STATUS_LABEL[h.status]}</span>
            {h.params.mode === 'notify' && <span className="chip info ts-ml">только сообщить</span>}
          </div>
          <div className="muted ts-wrap">{articlesOf(h.draft.items)}</div>
          <div className="muted">
            {h.params.points.join(' → ')} · {types.join(', ')}
            {(h.params.dateFrom || h.params.dateTo) && <> · даты {h.params.dateFrom ? `с ${day(h.params.dateFrom)}` : ''} {h.params.dateTo ? `по ${day(h.params.dateTo)}` : ''}</>}
            {' · '}{h.params.marginPp ? <>платная приёмка до {rub(h.budget.maxExtraRub)} (−{h.params.marginPp} п.п. маржи)</> : 'только бесплатная приёмка'}
          </div>
          <div className="muted">поставил {h.createdBy}, {dt(h.createdAt)}</div>
          {h.statusNote && <div className={h.status === 'need_human' || h.status === 'failed' ? 'ts-bad' : 'muted'}>{h.statusNote}</div>}
        </div>
        {open && (
          <div className="ts-hunt-btns">
            {h.status === 'paused' || h.status === 'need_human'
              ? <button className="btn btn-good btn-sm" disabled={busy} onClick={() => post(`/api/timeslots/hunts/${h.id}/resume`)}><PlayIcon size={15} /> Продолжить</button>
              : <button className="btn btn-sm" disabled={busy} onClick={() => post(`/api/timeslots/hunts/${h.id}/pause`)}><PauseIcon size={15} /> Пауза</button>}
            <button className="btn btn-bad btn-sm" disabled={busy} onClick={() => { if (confirmCancel()) void post(`/api/timeslots/hunts/${h.id}/cancel`); }}><XIcon size={15} /> Отменить</button>
          </div>
        )}
      </div>

      {h.result && (
        <div className="ts-result">
          {h.params.mode === 'notify' ? 'Слот найден' : 'Поставка создана'}: <b>{h.result.point}</b>, {h.result.date}, {h.result.type}, {h.result.qty.toLocaleString('ru-RU')} шт
          {h.result.supplyNumber && <>, № <b>{h.result.supplyNumber}</b></>}
          {h.result.extraRub ? <> · доплата за приёмку {rub(h.result.extraRub)}</> : ' · приёмка бесплатная'}
        </div>
      )}

      {!compact && (
        <>
          <div className="ts-stats">
            <Stat label="Последняя проверка" value={h.lastRoundAt ? ago(h.lastRoundAt) : 'ещё не было'} bad={stale} />
            <Stat label="Проверка каждого склада" value={h.avgRoundSec ? `раз в ~${h.avgRoundSec} с` : '—'} />
            <Stat label="Кругов" value={h.rounds.toLocaleString('ru-RU')} hint={hours ? `за ${hours < 1 ? `${Math.round(hours * 60)} мин` : `${hours.toFixed(1)} ч`}` : undefined} />
            <Stat label="Слот открывался" value={`${h.opens} раз`} hint={h.attempts ? `попыток оформить: ${h.attempts}` : undefined} />
          </div>
          {stale && !live.agent?.alive && <div className="ts-bad">Агент не на связи — задание не проверяется.</div>}
          {h.matrix && (
            <div className="ts-scroll">
              <table className="ts-table ts-matrix">
                <thead><tr><th>Склад</th>{types.map(t => <th key={t}>{t}</th>)}</tr></thead>
                <tbody>
                  {h.params.points.map(p => (
                    <tr key={p}>
                      <td className="ts-nowrap">{p}</td>
                      {types.map(t => { const c = cell(p, t); return <td key={t} className={c?.open ? 'ts-open' : 'ts-closed'} title={c?.note || undefined}>{c ? (c.open ? 'открыт' : shortNote(c.note)) : '—'}</td>; })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {h.budget.missing?.length > 0 && h.params.marginPp > 0 && <div className="muted">Нет цены в расчёте «Цен»: {h.budget.missing.join(', ')} — для них доплата не заложена.</div>}
        </>
      )}
      <button className="btn btn-sm ts-log-btn" onClick={() => setShowLog(!showLog)}>{showLog ? 'Скрыть журнал' : 'Журнал'}</button>
      {showLog && <HuntLog id={h.id} />}
    </div>
  );
}
/** Причина WB — коротко (полный текст — в подсказке ячейки). */
function shortNote(note: string): string {
  const n = note.toLowerCase();
  if (!n) return 'закрыт';
  if (n.includes('нет в списке')) return 'нет на карте';
  if (n.includes('отсутствуют доступные даты')) return 'нет дат на 30 дней';
  if (n.includes('подходящих под баркоды')) return 'нет лимита / баркоды';
  if (n.includes('нет лимита')) return 'нет лимита';
  if (n.includes('загружен')) return 'пункт загружен';
  if (n.startsWith('баркоды')) return `не подходят ${note.replace(/^баркоды\s*/i, '')}`;
  return note.length > 40 ? note.slice(0, 38) + '…' : note;
}

const confirmCancel = () => window.confirm('Отменить задание? Агент перестанет ловить слот по этому черновику. Черновик в кабинете WB останется.');

function Stat({ label, value, hint, bad }: { label: string; value: string; hint?: string; bad?: boolean }) {
  return <div className="ts-stat"><div className="muted">{label}</div><div className={`ts-stat-v ${bad ? 'ts-bad' : ''}`}>{value}</div>{hint && <div className="muted">{hint}</div>}</div>;
}

function HuntLog({ id }: { id: number }) {
  const [ev, setEv] = useState<Ev[] | null>(null);
  const [e, setE] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const go = () => apiGet<{ events: Ev[] }>(`/api/timeslots/events?hunt=${id}`).then(r => { if (alive) setEv(r.data.events); }).catch(x => alive && setE(errText(x)));
    void go();
    const t = setInterval(go, 15_000);
    return () => { alive = false; clearInterval(t); };
  }, [id]);
  if (e) return <div className="ts-bad">Журнал не загрузился: {e}</div>;
  if (!ev) return <div className="muted">Загружаю журнал…</div>;
  if (!ev.length) return <div className="muted">Записей пока нет.</div>;
  return (
    <div className="ts-log">
      {ev.map(x => <div key={x.id} className={`ts-log-row ts-log--${x.level}`}><span className="muted">{dt(x.ts)}</span> {x.text}</div>)}
    </div>
  );
}

// ─── Форма задания ──────────────────────────────────────────────────────────
function HuntForm({ draft, defaults, busy, onSubmit, onCancel }: {
  draft: TsDraft; defaults: Live['defaults']; busy: boolean; onSubmit: (p: TsParams) => void; onCancel: () => void;
}) {
  const [points, setPoints] = useState<string[]>(defaults.points);
  const [extra, setExtra] = useState('');
  const [types, setTypes] = useState<TsSupplyType[]>([...TS_SUPPLY_TYPES]);
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [pp, setPp] = useState('0');
  const [mode, setMode] = useState<'book' | 'notify'>('book');
  const [budget, setBudget] = useState<TsBudget | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  const marginPp = useMemo(() => Math.max(0, Math.min(50, Number(pp.replace(',', '.')) || 0)), [pp]);
  useEffect(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      apiPost<{ budget: TsBudget }>('/api/timeslots/budget', { draftId: draft.id, marginPp }).then(r => setBudget(r.data.budget)).catch(() => setBudget(null));
    }, 400);
    return () => clearTimeout(timer.current);
  }, [draft.id, marginPp]);

  const move = (i: number, d: -1 | 1) => { const n = [...points]; const j = i + d; if (j < 0 || j >= n.length) return; [n[i], n[j]] = [n[j], n[i]]; setPoints(n); };
  const toggleType = (t: TsSupplyType) => setTypes(types.includes(t) ? types.filter(x => x !== t) : [...types, t]);
  const addPoint = () => { const v = extra.trim(); if (v && !points.includes(v)) setPoints([...points, v]); setExtra(''); };

  return (
    <div className="ts-form">
      <div className="ts-form-grid">
        <div>
          <div className="ts-form-label">Склады — по порядку приоритета</div>
          {points.map((p, i) => (
            <div key={p} className="ts-point">
              <span className="ts-point-n">{i + 1}</span><span className="ts-point-name">{p}</span>
              <button className="btn btn-sm" aria-label="выше" onClick={() => move(i, -1)} disabled={i === 0}><ArrowUpIcon size={14} /></button>
              <button className="btn btn-sm" aria-label="ниже" onClick={() => move(i, 1)} disabled={i === points.length - 1}><ArrowDownIcon size={14} /></button>
              <button className="btn btn-sm" aria-label="убрать" onClick={() => setPoints(points.filter(x => x !== p))}><XIcon size={14} /></button>
            </div>
          ))}
          <div className="ts-point-add">
            <input className="input" placeholder="Ещё склад — точно как на карте WB, например «СЦ Коледино»" value={extra} onChange={e => setExtra(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') addPoint(); }} />
            <button className="btn btn-sm" onClick={addPoint} disabled={!extra.trim()}>Добавить</button>
          </div>
        </div>
        <div>
          <div className="ts-form-label">Тип поставки</div>
          {TS_SUPPLY_TYPES.map(t => (
            <label key={t} className="ts-check"><input type="checkbox" checked={types.includes(t)} onChange={() => toggleType(t)} /> {t}</label>
          ))}
          <div className="ts-form-label">Дата отгрузки (необязательно)</div>
          <div className="ts-dates">
            <label>с <input className="input" type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} /></label>
            <label>по <input className="input" type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} /></label>
          </div>
          <div className="ts-form-label">Когда слот пойман</div>
          <label className="ts-check"><input type="radio" checked={mode === 'book'} onChange={() => setMode('book')} /> сразу создать поставку</label>
          <label className="ts-check"><input type="radio" checked={mode === 'notify'} onChange={() => setMode('notify')} /> только сообщить (поставку создаст менеджер)</label>
        </div>
      </div>

      <div className="ts-form-label">Платная приёмка</div>
      <div className="ts-budget">
        <label>Готовы отдать маржи не больше <input className="input ts-pp" inputMode="decimal" value={pp} onChange={e => setPp(e.target.value)} /> п.п.</label>
        {marginPp === 0
          ? <div className="muted">0 — агент берёт только даты с бесплатной приёмкой.</div>
          : budget && (
            <div>
              <div>Можно доплатить за приёмку до <b>{rub(budget.maxExtraRub)}</b> на поставку
                {draft.qty > 0 && <> (~{rub(budget.maxExtraRub / draft.qty)} за штуку)</>} · поставка по цене продажи ~{rub(budget.baseRub)}</div>
              {budget.perArticle.map(a => (
                <div key={a.article} className="muted">{a.article}: {a.qty} шт · маржа {a.marginPct == null ? 'не посчитана' : `${a.marginPct.toFixed(1)} % → не ниже ${a.marginFloorPct?.toFixed(1)} %`}</div>
              ))}
              {budget.missing.length > 0 && <div className="ts-bad">Нет цены в «Ценах»: {budget.missing.join(', ')} — для них доплата не заложена.</div>}
            </div>
          )}
        <div className="muted">Надбавки склада за логистику и хранение (например, 170 %) в лимит не входят — агент пишет их в журнал.</div>
      </div>

      <div className="ts-form-btns">
        <button className="btn btn-primary" disabled={busy || !points.length || !types.length}
          onClick={() => onSubmit({ points, types, dateFrom: dateFrom || null, dateTo: dateTo || null, marginPp, mode })}>
          Начать ловлю
        </button>
        <button className="btn" onClick={onCancel}>Отмена</button>
      </div>
    </div>
  );
}
