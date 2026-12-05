/**
 * Раздел «Таймслоты» (05.12.2026): менеджер ставит агенту задание поймать слот поставки по
 * черновику кабинета WB, видит, идёт ли ловля и как часто открываются склады, и может
 * остановить её в любой момент. Поставки WB — из снимка «Остатков».
 *
 * Данные — GET /api/timeslots раз в 10 с, пока вкладка видима (скрыта — раз в 60 с).
 * Сервер — api/_lib/timeslots.ts, агент — agent-host/src/tools/slotsService.ts (Mac).
 * Стили — src/timeslots.css (префикс .ts-).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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

const chip = (s: TsStatus, text?: string) => <span className={`chip ${statusTone(s)} ts-chip`}><span className="ts-chip-dot" />{text ?? TS_STATUS_LABEL[s]}</span>;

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

  if (!live) return <div className="sa ts"><div className="card">{err ? `Не удалось загрузить «Таймслоты»: ${err}. Страница повторит попытку сама.` : 'Загружаю…'}</div></div>;

  const openHunts = live.hunts.filter(h => ['active', 'booking', 'need_human', 'paused'].includes(h.status));
  const closedHunts = live.hunts.filter(h => !openHunts.includes(h));
  const huntByDraft = new Map(openHunts.map(h => [h.draftId, h]));
  const formDraft = formFor && !huntByDraft.has(formFor) ? live.drafts.find(d => d.id === formFor) ?? null : null;
  const caught = new Set(live.hunts.map(h => h.result?.supplyNumber).filter(Boolean) as string[]);

  return (
    <div className="sa ts">
      {err && <div className="ts-alert"><WarningIcon size={18} weight="fill" /> Связь с сервером прервалась ({err}), данные могут быть устаревшими.</div>}
      {cmdErr && <div className="ts-alert"><WarningIcon size={18} weight="fill" /> {cmdErr}</div>}

      <AgentBar live={live} busy={busy} onStopAll={on => post('/api/timeslots/stop-all', { on })} />

      <section className="card">
        <h2>Задания на ловлю {openHunts.length > 0 && <span className="ts-h-count">{openHunts.length} в работе</span>}</h2>
        {openHunts.length === 0 && <div className="ts-empty">Сейчас агент ничего не ловит. Выберите черновик ниже и нажмите «Ловить слот».</div>}
        {openHunts.map(h => <HuntCard key={h.id} h={h} live={live} busy={busy} post={post} />)}
      </section>

      <section className="card">
        <h2>Черновики WB <span className="ts-h-count">на что можно ловить слот</span></h2>
        <div className="ts-sub">
          Черновик — товары и количество, которые менеджер собрал в кабинете WB, пока без склада и даты.
          Агент читает черновики раз в ~15 минут (последний раз {ago(live.draftsSyncedAt)}); новый появится здесь сам.
        </div>
        {live.drafts.length === 0 ? <div className="ts-empty">Черновиков пока нет (или агент ещё их не прислал).</div> : (
          <div className="ts-scroll">
            <table className="ts-table">
              <thead><tr><th>Создан</th><th className="num">Штук</th><th>Товары</th><th className="act">Ловля слота</th></tr></thead>
              <tbody>
                {live.drafts.map(d => {
                  const h = huntByDraft.get(d.id);
                  return (
                      <tr key={d.id} className={formFor === d.id ? 'ts-row-on' : undefined}>
                        <td className="nowrap" title={d.author ? `создал ${d.author}` : undefined}>{day(d.createdAt)}</td>
                        <td className="num">{d.qty.toLocaleString('ru-RU')}</td>
                        <td>{d.items ? <Items items={d.items} /> : <span className="muted">состав читается…</span>}</td>
                        <td className="act">
                          {h ? chip(h.status, `${TS_STATUS_LABEL[h.status]} · задание №${h.id}`)
                            : <button className={`btn ${formFor === d.id ? '' : 'btn-primary'}`} disabled={!d.items || busy} onClick={() => setFormFor(formFor === d.id ? null : d.id)}>
                                {formFor === d.id ? <><XIcon size={16} /> Закрыть</> : <><PlusIcon size={16} /> Ловить слот</>}
                              </button>}
                        </td>
                      </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {formDraft && (
          <HuntForm key={formDraft.id} draft={formDraft} defaults={live.defaults} busy={busy}
            onCancel={() => setFormFor(null)}
            onSubmit={async params => { if (await post('/api/timeslots/hunts', { draftId: formDraft.id, params })) setFormFor(null); }} />
        )}
      </section>

      <section className="card">
        <h2>Поставки WB <span className="ts-h-count">уже записаны на склад</span></h2>
        <div className="ts-sub">
          Поставка появляется, когда для черновика выбрали склад и дату — вручную или агентом. Здесь: ещё не принятые и принятые за 14 дней.
          Список из раздела «Остатки», обновляется раз в ~3 ч{live.suppliesAgeMin != null ? ` (снимок ${live.suppliesAgeMin} мин назад)` : ''}; поставка от агента сразу видна в итоге задания.
          {live.suppliesNote && <> {live.suppliesNote}</>}
        </div>
        {live.supplies.length === 0 ? <div className="ts-empty">Поставок нет.</div> : (
          <div className="ts-scroll">
            <table className="ts-table">
              <thead><tr><th>Номер</th><th>Склад</th><th>Отгрузка</th><th>Статус</th><th className="num">Штук</th><th>Товары</th></tr></thead>
              <tbody>
                {live.supplies.map(s => (
                  <tr key={s.id}>
                    <td className="nowrap">{s.id}{caught.has(String(s.id)) && <> <span className="chip good ts-chip">агент</span></>}<div className="muted">создана {day(s.created)}</div></td>
                    <td>{s.wh || '—'}</td>
                    <td className="nowrap">{day(s.date)}</td>
                    <td className="nowrap">{s.statusLabel}</td>
                    <td className="num">{s.qty.toLocaleString('ru-RU')}</td>
                    <td><Items items={s.items.map(i => ({ article: i.art, qty: i.q }))} /></td>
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

function Items({ items }: { items: { article: string; qty: number }[] }) {
  return <div className="ts-items">{items.map((i, k) => <div key={k} className="ts-item"><span>{i.article}</span><span>{i.qty.toLocaleString('ru-RU')} шт</span></div>)}</div>;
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
        <div className="ts-agent-sub">
          {a ? <>Работает на Mac · последний сигнал {ago(a.at)}</> : 'Ловец работает на Mac с агентами.'}
          {a && !a.alive && ' — проверьте, включён ли Mac и есть ли интернет.'}
        </div>
        {live.stopAll && <div className="ts-stopall">Вся ловля остановлена: {live.stopAll.by}, {dt(live.stopAll.at)}</div>}
      </div>
      {live.stopAll
        ? <button className="btn btn-primary" disabled={busy} onClick={() => onStopAll(false)}><PlayIcon size={18} /> Разрешить ловлю</button>
        : <button className="btn btn-stop" disabled={busy} onClick={() => onStopAll(true)}><StopIcon size={18} /> Остановить всю ловлю</button>}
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
  const dates = h.params.dateFrom || h.params.dateTo
    ? `${h.params.dateFrom ? `с ${day(h.params.dateFrom)} ` : ''}${h.params.dateTo ? `по ${day(h.params.dateTo)}` : ''}`
    : 'любые';
  return (
    <div className="ts-hunt">
      <div className="ts-hunt-head">
        <div className="ts-hunt-title">
          <span>Задание №{h.id} · {h.draft.qty.toLocaleString('ru-RU')} шт</span>
          {chip(h.status)}
          {h.params.mode === 'notify' && <span className="chip info ts-chip">только сообщить</span>}
        </div>
        {open && (
          <div className="ts-hunt-btns">
            {h.status === 'paused' || h.status === 'need_human'
              ? <button className="btn btn-primary" disabled={busy} onClick={() => post(`/api/timeslots/hunts/${h.id}/resume`)}><PlayIcon size={18} /> Продолжить</button>
              : <button className="btn" disabled={busy} onClick={() => post(`/api/timeslots/hunts/${h.id}/pause`)}><PauseIcon size={18} /> Пауза</button>}
            <button className="btn btn-stop" disabled={busy} onClick={() => { if (confirmCancel()) void post(`/api/timeslots/hunts/${h.id}/cancel`); }}><XIcon size={18} /> Отменить</button>
          </div>
        )}
      </div>

      {h.statusNote && <div className={`ts-note ${h.status === 'need_human' || h.status === 'failed' ? 'ts-note--bad' : ''}`}>{h.statusNote}</div>}
      {h.result && (
        <div className="ts-result">
          {h.params.mode === 'notify' ? 'Слот найден' : 'Поставка создана'}: <b>{h.result.point}</b>, {h.result.date}, {h.result.type}, {h.result.qty.toLocaleString('ru-RU')} шт
          {h.result.supplyNumber && <>, № <b>{h.result.supplyNumber}</b></>}
          {h.result.extraRub ? <> · доплата за приёмку {rub(h.result.extraRub)}</> : ' · приёмка бесплатная'}
        </div>
      )}

      <dl className="ts-facts">
        <dt>Черновик</dt><dd>от {day(h.draft.createdAt)} · {articlesOf(h.draft.items)}</dd>
        {!compact && <><dt>Склады по порядку</dt><dd>{h.params.points.join(' → ')}</dd>
          <dt>Тип поставки</dt><dd>{types.join(', ')}</dd>
          <dt>Даты отгрузки</dt><dd>{dates}</dd>
          <dt>Платная приёмка</dt><dd>{h.params.marginPp ? <>до {rub(h.budget.maxExtraRub)} (−{h.params.marginPp} п.п. маржи)</> : 'не брать, только бесплатная'}</dd></>}
        <dt>Поставил</dt><dd>{h.createdBy}, {dt(h.createdAt)}</dd>
      </dl>

      {!compact && (
        <>
          <div className="ts-kpis">
            <Kpi label="Последняя проверка" value={h.lastRoundAt ? ago(h.lastRoundAt) : 'ещё не было'} bad={stale} />
            <Kpi label="Склады проверяются" value={h.avgRoundSec ? `раз в ${h.avgRoundSec} с` : '—'} />
            <Kpi label="Проверок" value={h.rounds.toLocaleString('ru-RU')} hint={hours ? `за ${hours < 1 ? `${Math.round(hours * 60)} мин` : `${hours.toFixed(1)} ч`}` : undefined} />
            <Kpi label="Слот открывался" value={`${h.opens} раз`} hint={h.attempts ? `попыток оформить: ${h.attempts}` : 'пока ни разу'} />
          </div>
          {stale && !live.agent?.alive && <div className="ts-note ts-note--bad">Агент не на связи — задание сейчас не проверяется.</div>}
          {h.matrix && (
            <div className="ts-scroll">
              <table className="ts-table ts-matrix">
                <thead><tr><th>Склад</th>{types.map(t => <th key={t}>{t}</th>)}</tr></thead>
                <tbody>
                  {h.params.points.map(p => (
                    <tr key={p}>
                      <td>{p}</td>
                      {types.map(t => {
                        const c = cell(p, t);
                        return <td key={t}><span className={`ts-cell ${c?.open ? 'ts-cell--open' : 'ts-cell--closed'}`} title={c?.note || undefined}>{c ? (c.open ? 'Открыт' : shortNote(c.note)) : '—'}</span></td>;
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {h.budget.missing?.length > 0 && h.params.marginPp > 0 && <div className="ts-note">Нет цены в расчёте «Цен»: {h.budget.missing.join(', ')} — для них доплата не заложена.</div>}
        </>
      )}
      <div className="ts-hunt-foot">
        <button className="btn" onClick={() => setShowLog(!showLog)}>{showLog ? 'Скрыть журнал' : 'Журнал агента'}</button>
      </div>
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
  if (n.includes('подходящих под баркоды')) return 'нет лимита';
  if (n.includes('нет лимита')) return 'нет лимита';
  if (n.includes('загружен')) return 'пункт загружен';
  if (n.startsWith('баркоды')) return `не подходят ${note.replace(/^баркоды\s*/i, '')}`;
  return note.length > 24 ? note.slice(0, 22) + '…' : note;
}

const confirmCancel = () => window.confirm('Отменить задание? Агент перестанет ловить слот по этому черновику. Черновик в кабинете WB останется.');

function Kpi({ label, value, hint, bad }: { label: string; value: string; hint?: string; bad?: boolean }) {
  return <div className={`ts-kpi ${bad ? 'bad' : ''}`}><span className="ts-kpi-label">{label}</span><b>{value}</b>{hint && <span className="ts-kpi-hint">{hint}</span>}</div>;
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
  if (e) return <div className="ts-note ts-note--bad">Журнал не загрузился: {e}</div>;
  if (!ev) return <div className="ts-empty">Загружаю журнал…</div>;
  if (!ev.length) return <div className="ts-empty">Записей пока нет.</div>;
  return (
    <div className="ts-log">
      {ev.map(x => <div key={x.id} className={`ts-log-row ts-log--${x.level}`}><span>{dt(x.ts)}</span><span>{x.text}</span></div>)}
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
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, []);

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
    <div className="ts-form" ref={box}>
      <div className="ts-form-title">Новое задание · черновик от {day(draft.createdAt)}, {draft.qty.toLocaleString('ru-RU')} шт</div>
      <div className="ts-form-grid">
        <div className="ts-field">
          <span className="ts-field-label">Склады — по порядку приоритета</span>
          {points.map((p, i) => (
            <div key={p} className="ts-point">
              <span className="ts-point-n">{i + 1}</span>
              <span className="ts-point-name">{p}</span>
              <span className="ts-point-btns">
                <button className="btn" aria-label="выше" title="выше" onClick={() => move(i, -1)} disabled={i === 0}><ArrowUpIcon size={16} /></button>
                <button className="btn" aria-label="ниже" title="ниже" onClick={() => move(i, 1)} disabled={i === points.length - 1}><ArrowDownIcon size={16} /></button>
                <button className="btn" aria-label="убрать" title="убрать" onClick={() => setPoints(points.filter(x => x !== p))}><XIcon size={16} /></button>
              </span>
            </div>
          ))}
          <div className="ts-point-add">
            <input className="input" placeholder="Ещё склад, как на карте WB" value={extra} onChange={e => setExtra(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') addPoint(); }} />
            <button className="btn" onClick={addPoint} disabled={!extra.trim()}>Добавить</button>
          </div>
        </div>
        <div className="ts-field">
          <span className="ts-field-label">Тип поставки</span>
          {TS_SUPPLY_TYPES.map(t => (
            <label key={t} className="ts-check"><input type="checkbox" checked={types.includes(t)} onChange={() => toggleType(t)} /> {t}</label>
          ))}
        </div>
        <div className="ts-field">
          <span className="ts-field-label">Дата отгрузки</span>
          <div className="ts-dates">
            <span>с</span><input className="input" type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} />
            <span>по</span><input className="input" type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} />
          </div>
          <span className="ts-field-hint">Пусто — любая ближайшая дата.</span>
          <span className="ts-field-label">Когда слот пойман</span>
          <label className="ts-check"><input type="radio" checked={mode === 'book'} onChange={() => setMode('book')} /> Сразу создать поставку</label>
          <label className="ts-check"><input type="radio" checked={mode === 'notify'} onChange={() => setMode('notify')} /> Только сообщить</label>
        </div>
      </div>

      <div className="ts-budget">
        <div className="ts-field">
          <span className="ts-field-label">Платная приёмка</span>
          <span>Готовы отдать маржи не больше</span>
          <div className="ts-pp-row"><input className="input ts-pp" inputMode="decimal" value={pp} onChange={e => setPp(e.target.value)} /> <span>п.п.</span></div>
          <span className="ts-field-hint">Надбавки склада за логистику и хранение (например, 170 %) сюда не входят.</span>
        </div>
        <div className="ts-budget-box">
          {marginPp === 0
            ? <><span className="ts-budget-sum">Только бесплатная приёмка</span><span className="muted">Агент берёт даты, где приёмка бесплатна. Поставьте, например, 2 — увидите, сколько это в рублях.</span></>
            : !budget ? <span className="muted">Считаю…</span> : (
              <>
                <span className="ts-budget-sum">До {rub(budget.maxExtraRub)} за приёмку</span>
                <span className="muted">{draft.qty > 0 && <>~{rub(budget.maxExtraRub / draft.qty)} за штуку · </>}поставка по цене продажи ~{rub(budget.baseRub)}</span>
                {budget.perArticle.map(a => (
                  <span key={a.article}>{a.article}: маржа {a.marginPct == null ? 'не посчитана' : `${a.marginPct.toFixed(1)} % → не ниже ${a.marginFloorPct?.toFixed(1)} %`}</span>
                ))}
                {budget.missing.length > 0 && <span className="ts-bad">Нет цены в «Ценах»: {budget.missing.join(', ')} — для них доплата не заложена.</span>}
              </>
            )}
        </div>
      </div>

      <div className="ts-form-btns">
        <button className="btn btn-primary" disabled={busy || !points.length || !types.length}
          onClick={() => onSubmit({ points, types, dateFrom: dateFrom || null, dateTo: dateTo || null, marginPp, mode })}>
          <PlayIcon size={18} /> Начать ловлю
        </button>
        <button className="btn" onClick={onCancel}>Отмена</button>
      </div>
    </div>
  );
}
