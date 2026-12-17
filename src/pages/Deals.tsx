/**
 * Раздел «Скидки» (17.12.2026, только владелец): агент ищет сильные скидки на товары с продажами
 * в выбранных категориях WB и Ozon и шлёт их в Telegram-группу «Скидки».
 *
 * Здесь: работает ли агент, на каких площадках и в каких категориях искать, пороги, последние находки.
 * Данные — GET /api/deals раз в 30 с; сохранение — POST /api/deals/config. Сервер — api/_lib/deals.ts.
 * Стили — src/deals.css (префикс .dl-).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { PlusIcon, TrashIcon, XIcon } from '@phosphor-icons/react';
import '../deals.css';
import { apiGet, apiPost, errText } from '../api/http';
import { parseProductRef, type DealsConfig, type DealCategory, type DealMp, type DealWatch } from '../../shared/deals';

type MpStatus = {
  items: number; hot: number; lastCheckedAt: number | null; hotOldestAt: number | null;
  list: { night: string; done: number; total: number; finishedAt: number | null; blockedUntil: number | null; limited: number };
  budgetLeftThisHour: number; selfPauseUntil: number | null;
};
type Status = { ok: boolean; idleWhy?: string; enabled: boolean; wb: MpStatus; ozon: MpStatus; alertsToday: number; sentToday: number; unsent: number; tokenSet: boolean };
type Task = { id: number; status: string; startedAt: number | null; finishedAt: number | null; mode: string; mp: DealMp; tier: string | null; summary: string | null; error: string | null; progress: string | null };
type Live = {
  status: Status; config: DealsConfig;
  recent: { id: number; mp: DealMp; sku: string; at: number; price: number; usual: number | null; pct: number; name: string | null; category: string | null; url: string; sent: boolean; error: string | null }[];
  watch?: { mp: DealMp; sku: string; name: string | null; photo: string | null; lastPrice: number | null; inStock: boolean | null; checkedAt: number | null; url: string }[];
  agent: { host: { name: string; lastSeenAt: number | null; paused: boolean; online: boolean } | null; tasks: Task[]; pauses: { marketplace: DealMp; reason: string }[] };
};

const MSK = { timeZone: 'Europe/Moscow' } as const;
const dt = (ms: number | null | undefined) => ms ? new Date(ms).toLocaleString('ru-RU', { ...MSK, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
const rub = (n: number | null | undefined) => n == null ? '—' : `${Math.round(n).toLocaleString('ru-RU')} ₽`;
const MP: Record<DealMp, string> = { wb: 'WB', ozon: 'Ozon' };
function ago(ms: number | null | undefined): string {
  if (!ms) return 'ещё не было';
  const m = Math.round((Date.now() - ms) / 60_000);
  return m < 1 ? 'только что' : m < 60 ? `${m} мин назад` : m < 1440 ? `${Math.round(m / 60)} ч назад` : dt(ms);
}

/** Работает ли агент — одной фразой и цветом. */
function verdict(l: Live): { tone: 'good' | 'warn' | 'bad'; text: string; note: string } {
  const h = l.agent.host;
  const run = l.agent.tasks.find(t => t.status === 'running' || t.status === 'claimed');
  if (!l.config.enabled) return { tone: 'warn', text: 'Выключен', note: 'Включите агента галочкой ниже.' };
  if (!h || !h.online) return { tone: 'bad', text: 'Mac с агентами не на связи', note: h?.lastSeenAt ? `Последний раз на связи ${ago(h.lastSeenAt)}.` : 'Хост ещё ни разу не выходил на связь.' };
  if (h.paused) return { tone: 'warn', text: 'Mac на паузе', note: 'Снимите паузу в разделе «Сборщики».' };
  const cap = l.agent.pauses.find(p => p.reason === 'captcha');
  if (cap) return { tone: 'bad', text: `${MP[cap.marketplace]}: нужна проверка «я не робот»`, note: 'Пройдите её в окне Chrome агента на Mac — агенты этой площадки стоят.' };
  if (run) return { tone: 'good', text: 'Работает сейчас', note: run.progress ?? `${MP[run.mp]}: ${run.mode === 'list' ? 'собирает список товаров с продажами' : 'проверяет цены'}` };
  const last = l.agent.tasks[0];
  if (last && last.finishedAt && Date.now() - last.finishedAt < 2 * 3_600_000) return { tone: 'good', text: 'Работает (ждёт своей очереди)', note: l.status.idleWhy ? `Сейчас пауза: ${l.status.idleWhy}.` : 'Агент работает, когда Mac свободен от других заданий.' };
  return { tone: 'warn', text: 'Пока не запускался', note: l.status.idleWhy ? `Причина: ${l.status.idleWhy}.` : 'Ждёт свободного времени Mac.' };
}

/** Компактное поле числа с подписью и единицей. empty — можно оставить пустым (null). */
function NumField({ label, unit, value, onChange, min, max, empty }: { label: string; unit: string; value: number | null; onChange: (v: number | null) => void; min?: number; max?: number; empty?: boolean }) {
  return (
    <label className="dl-nf">
      <span>{label}</span>
      <span className="dl-nf-in">
        <input type="number" inputMode="numeric" min={min} max={max} value={value ?? ''} placeholder={empty ? '—' : undefined}
          onChange={e => { const t = e.target.value; onChange(t === '' ? null : Number(t)); }} />
        <i>{unit}</i>
      </span>
    </label>
  );
}

/** Добавить конкретный товар: ссылка или артикул, цель по цене и/или скидке. */
function WatchAdd({ onAdd }: { onAdd: (w: DealWatch) => void }) {
  const [ref, setRef] = useState('');
  const [mp, setMp] = useState<DealMp>('wb');
  const [price, setPrice] = useState<number | null>(null);
  const [pct, setPct] = useState<number | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const bare = /^\s*\d+\s*$/.test(ref);
  const add = () => {
    const r = parseProductRef(ref, mp);
    if (!r) { setMsg('Не понял ссылку. Вставьте ссылку на карточку WB или Ozon или артикул (только цифры).'); return; }
    if (price == null && pct == null) { setMsg('Задайте цену «не выше» или скидку «от» — хотя бы одно.'); return; }
    onAdd({ mp: r.mp, sku: r.sku, title: '', targetPrice: price, minDiscountPct: pct });
    setRef(''); setPrice(null); setPct(null); setMsg('Добавлен — не забудьте «Сохранить».');
  };
  return (
    <div className="dl-wadd">
      <label className="dl-nf dl-wref"><span>Ссылка или артикул</span>
        <input value={ref} onChange={e => { setRef(e.target.value); setMsg(null); }} placeholder="https://www.wildberries.ru/catalog/…" onKeyDown={e => { if (e.key === 'Enter') add(); }} />
      </label>
      {bare && (
        <label className="dl-nf"><span>Площадка</span>
          <select value={mp} onChange={e => setMp(e.target.value as DealMp)}><option value="wb">WB</option><option value="ozon">Ozon</option></select>
        </label>
      )}
      <NumField label="Цена не выше" unit="₽" value={price} min={1} empty onChange={setPrice} />
      <NumField label="или скидка от" unit="%" value={pct} min={1} max={95} empty onChange={setPct} />
      <button className="btn" onClick={add}><PlusIcon size={16} /> Добавить</button>
      {msg && <div className="dl-wmsg muted">{msg}</div>}
    </div>
  );
}

export function Deals() {
  const [live, setLive] = useState<Live | null>(null);
  const [cfg, setCfg] = useState<DealsConfig | null>(null);
  const [dirty, setDirty] = useState(false);
  const [opts, setOpts] = useState<{ wb: string[]; ozon: string[]; errors: string[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await apiGet<Live & { ok: boolean }>('/api/deals');
      setLive(r.data); setErr(null);
      if (!dirty) setCfg(r.data.config);
    } catch (e) { setErr(errText(e)); }
  }, [dirty]);
  useEffect(() => { void load(); const t = setInterval(() => { if (!document.hidden) void load(); }, 30_000); return () => clearInterval(t); }, [load]);
  useEffect(() => { apiGet<{ wb: string[]; ozon: string[]; errors: string[] }>('/api/deals/options').then(r => setOpts(r.data)).catch(e => setOpts({ wb: [], ozon: [], errors: [errText(e)] })); }, []);

  const edit = (f: (c: DealsConfig) => DealsConfig) => { setCfg(c => c ? f(c) : c); setDirty(true); setSaved(null); };
  const editCat = (i: number, f: (c: DealCategory) => DealCategory) => edit(c => ({ ...c, categories: c.categories.map((x, j) => j === i ? f(x) : x) }));

  const save = async () => {
    if (!cfg) return;
    setSaving(true);
    try {
      const r = await apiPost<{ ok: boolean; config: DealsConfig }>('/api/deals/config', { config: cfg });
      setCfg(r.data.config); setDirty(false); setSaved('Сохранено. Если поменяли категории — агент соберёт новый список в ближайшее свободное время.');
      void load();
    } catch (e) { setErr(errText(e)); } finally { setSaving(false); }
  };

  const v = useMemo(() => live ? verdict(live) : null, [live]);
  if (!live || !cfg) return <div className="card muted">{err ? `Не загрузилось: ${err}` : 'Загружаю…'}</div>;
  const st = live.status;

  const mpBlock = (mp: DealMp) => {
    const s = st[mp];
    return (
      <div className="dl-mp" key={mp}>
        <div className="dl-mp-h">{MP[mp]} {cfg.mpEnabled[mp] ? '' : <span className="chip warn">выключен</span>}</div>
        <div>Товаров с продажами в слежке: <b>{s.items.toLocaleString('ru-RU')}</b>, из них в горячем списке <b>{s.hot.toLocaleString('ru-RU')}</b></div>
        <div>Цены проверены: {ago(s.lastCheckedAt)}{s.hot ? ` · горячий список целиком — ${ago(s.hotOldestAt)}` : ''}</div>
        <div>Список «кто продаётся»: {s.list.finishedAt ? `собран ${dt(s.list.finishedAt)}` : s.list.total ? `собирается — ${s.list.done} из ${s.list.total}` : 'ещё не собирали'}
          {s.list.blockedUntil && s.list.blockedUntil > Date.now() ? ` · пауза до ${dt(s.list.blockedUntil)} (площадка просила реже)` : ''}</div>
        {s.selfPauseUntil && s.selfPauseUntil > Date.now() ? <div className="dl-warn">Площадка просила реже — пауза до {dt(s.selfPauseUntil)}, другие агенты работают.</div> : null}
      </div>
    );
  };

  return (
    <div className="dl">
      {err && <div className="card dl-warn">Ошибка: {err}</div>}

      <div className="card">
        <div className="dl-state">
          <span className={`chip ${v!.tone}`}>{v!.text}</span>
          <span className="muted">{v!.note}</span>
        </div>
        <div className="dl-grid">{(['wb', 'ozon'] as DealMp[]).map(mpBlock)}</div>
        <div className="dl-line">Находок сегодня: <b>{st.alertsToday}</b>, отправлено в «Скидки»: <b>{st.sentToday}</b>
          {st.unsent ? <span className="dl-warn"> · ждут отправки: {st.unsent}</span> : null}
          {!st.tokenSet ? <span className="dl-warn"> · ключ бота не задан — сообщения не уходят</span> : null}</div>
        <div className="muted dl-line">Агент работает только когда Mac свободен от других агентов и заканчивает свой кусок до их расписания — поэтому новые агенты сдвигают его окна сами.</div>
      </div>

      <div className="card">
        <div className="dl-head">
          <h3 className="dl-h">Что искать</h3>
          <div className="dl-switches">
            <label className="dl-check"><input type="checkbox" checked={cfg.enabled} onChange={e => edit(c => ({ ...c, enabled: e.target.checked }))} /> Агент включён</label>
            <label className="dl-check"><input type="checkbox" checked={cfg.mpEnabled.wb} onChange={e => edit(c => ({ ...c, mpEnabled: { ...c.mpEnabled, wb: e.target.checked } }))} /> WB</label>
            <label className="dl-check"><input type="checkbox" checked={cfg.mpEnabled.ozon} onChange={e => edit(c => ({ ...c, mpEnabled: { ...c.mpEnabled, ozon: e.target.checked } }))} /> Ozon</label>
          </div>
        </div>

        <div className="dl-sub">Категории <span className="muted">— у каждой свои условия поиска</span></div>
        {opts?.errors.length ? <div className="dl-warn">{opts.errors.join('; ')}</div> : null}
        <datalist id="dl-wb">{(opts?.wb ?? []).map(p => <option key={p} value={p} />)}</datalist>
        <datalist id="dl-oz">{(opts?.ozon ?? []).map(p => <option key={p} value={p} />)}</datalist>
        <div className="dl-tiles">
          {cfg.categories.map((c, i) => (
            <div className="dl-tile" key={i}>
              <div className="dl-tile-h">
                <input className="dl-name" value={c.name} onChange={e => editCat(i, x => ({ ...x, name: e.target.value }))} placeholder="Название категории" />
                <button className="dl-icon" title="Убрать категорию" onClick={() => edit(cc => ({ ...cc, categories: cc.categories.filter((_, j) => j !== i) }))}><TrashIcon size={18} /></button>
              </div>
              <div className="dl-limits">
                <NumField label="Скидка от" unit="%" value={c.minDiscountPct} min={5} max={95} onChange={v => editCat(i, x => ({ ...x, minDiscountPct: v ?? 0 }))} />
                <NumField label="Продаж в нед. от" unit="шт" value={c.minSoldWeek} min={0} onChange={v => editCat(i, x => ({ ...x, minSoldWeek: v ?? 0 }))} />
                <NumField label="Цена от" unit="₽" value={c.minPrice} min={0} onChange={v => editCat(i, x => ({ ...x, minPrice: v ?? 0 }))} />
                <NumField label="Цена до" unit="₽" value={c.maxPrice} min={1} onChange={v => editCat(i, x => ({ ...x, maxPrice: v ?? 0 }))} />
              </div>
              <label className="dl-field">WB — раздел меню
                <input list="dl-wb" value={c.wbPath.join(' > ')} placeholder="пусто — на WB не искать"
                  onChange={e => editCat(i, x => ({ ...x, wbPath: e.target.value.split('>').map(s => s.trim()).filter(Boolean) }))} />
              </label>
              <div className="dl-field">Ozon — разделы каталога
                <div className="dl-chips">
                  {c.ozonBranches.map(b => (
                    <span className="chip dl-chip" key={b} title={b}>{b.replace(/^Строительство и ремонт > /, '')}
                      <button className="dl-x" title="Убрать" onClick={() => editCat(i, x => ({ ...x, ozonBranches: x.ozonBranches.filter(y => y !== b) }))}><XIcon size={14} /></button>
                    </span>
                  ))}
                </div>
                <input list="dl-oz" placeholder="+ добавить раздел Ozon" onKeyDown={e => {
                  const val = (e.target as HTMLInputElement).value.trim();
                  if (e.key === 'Enter' && val) { editCat(i, x => ({ ...x, ozonBranches: [...new Set([...x.ozonBranches, val])] })); (e.target as HTMLInputElement).value = ''; }
                }} onChange={e => {
                  const val = e.target.value.trim();
                  if (opts?.ozon.includes(val)) { editCat(i, x => ({ ...x, ozonBranches: [...new Set([...x.ozonBranches, val])] })); e.target.value = ''; }
                }} />
              </div>
            </div>
          ))}
          <button className="dl-tile dl-add" onClick={() => edit(c => ({ ...c, categories: [...c.categories, {
            name: 'Новая категория', wbPath: [], ozonBranches: [], minDiscountPct: c.minDiscountPct, minPrice: c.minPrice, maxPrice: c.maxPrice, minSoldWeek: c.minSoldWeek,
          }] }))}><PlusIcon size={28} /><span>Новая категория</span></button>
        </div>

        <div className="dl-sub">Конкретные товары <span className="muted">— сообщение придёт, когда цена дойдёт до вашей цели</span></div>
        <WatchAdd onAdd={w => edit(c => ({ ...c, watch: [...c.watch.filter(x => !(x.mp === w.mp && x.sku === w.sku)), w] }))} />
        {cfg.watch.length ? (
          <div className="dl-tiles">
            {cfg.watch.map((w, i) => {
              const s = live.watch?.find(x => x.mp === w.mp && x.sku === w.sku);
              const editW = (f: (x: DealWatch) => DealWatch) => edit(c => ({ ...c, watch: c.watch.map((x, j) => j === i ? f(x) : x) }));
              return (
                <div className="dl-tile" key={`${w.mp}:${w.sku}`}>
                  <div className="dl-tile-h">
                    <div className="dl-wname">
                      <a href={s?.url ?? '#'} target="_blank" rel="noreferrer">{s?.name || w.title || `Товар ${w.sku}`}</a>
                      <div className="muted">{MP[w.mp]} · арт. {w.sku}</div>
                    </div>
                    <button className="dl-icon" title="Не следить" onClick={() => edit(c => ({ ...c, watch: c.watch.filter((_, j) => j !== i) }))}><TrashIcon size={18} /></button>
                  </div>
                  <div className="dl-limits">
                    <NumField label="Цена не выше" unit="₽" value={w.targetPrice} min={1} empty onChange={v => editW(x => ({ ...x, targetPrice: v }))} />
                    <NumField label="или скидка от" unit="%" value={w.minDiscountPct} min={1} max={95} empty onChange={v => editW(x => ({ ...x, minDiscountPct: v }))} />
                  </div>
                  {w.targetPrice == null && w.minDiscountPct == null ? <div className="dl-warn">Задайте цену или скидку — иначе товар не сохранится.</div> : null}
                  <div className="dl-wstate">{!s?.checkedAt ? 'Цену ещё не проверяли' : <>Сейчас: <b>{s.inStock === false ? 'нет в наличии' : rub(s.lastPrice)}</b> · {ago(s.checkedAt)}</>}</div>
                </div>
              );
            })}
          </div>
        ) : <div className="muted dl-line">Пока нет. Вставьте ссылку на товар WB или Ozon — агент будет проверять его цену вместе с горячим списком.</div>}
      </div>

      {dirty && (
        <div className="dl-savebar">
          <span>Есть несохранённые изменения</span>
          <button className="btn btn-primary" disabled={saving} onClick={() => void save()}>{saving ? 'Сохраняю…' : 'Сохранить'}</button>
          <button className="btn" onClick={() => { setCfg(live.config); setDirty(false); }}>Отменить</button>
        </div>
      )}
      {saved && !dirty && <div className="card dl-saved">{saved}</div>}

      <div className="card">
        <h3 className="dl-h">Последние находки</h3>
        {!live.recent.length ? <div className="muted">Пока ни одной. Первые появятся после сбора списка и проверки цен.</div> : (
          <div className="dl-scroll">
            <table className="dl-table dl-finds">
              <thead><tr><th>Когда</th><th>Площадка</th><th>Товар</th><th>Было</th><th>Стало</th><th>Скидка</th><th>В Telegram</th></tr></thead>
              <tbody>{live.recent.map(a => (
                <tr key={a.id}>
                  <td>{dt(a.at)}</td><td>{MP[a.mp]}</td>
                  <td><a href={a.url} target="_blank" rel="noreferrer">{a.name || a.sku}</a>{a.category ? <div className="muted">{a.category}</div> : null}</td>
                  <td>{rub(a.usual)}</td><td><b>{rub(a.price)}</b></td><td>−{Math.round(a.pct)} %</td>
                  <td>{a.sent ? 'да' : <span className="dl-warn">{a.error ? 'ошибка' : 'в очереди'}</span>}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card">
        <h3 className="dl-h">Последние запуски агента</h3>
        {!live.agent.tasks.length ? <div className="muted">Ещё не запускался.</div> : (
          <div className="dl-scroll">
            <table className="dl-table dl-runs">
              <thead><tr><th>Когда</th><th>Что</th><th>Итог</th></tr></thead>
              <tbody>{live.agent.tasks.map(t => (
                <tr key={t.id}>
                  <td>{dt(t.startedAt ?? t.finishedAt)}</td>
                  <td>{MP[t.mp]}: {t.mode === 'list' ? 'список с продажами' : t.tier === 'hot' ? 'цены, горячий список' : 'цены, остальные'}</td>
                  <td>{t.status === 'running' || t.status === 'claimed' ? (t.progress ?? 'идёт') : t.status === 'failed' ? <span className="dl-warn">{t.error}</span> : (t.summary ?? t.status)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
