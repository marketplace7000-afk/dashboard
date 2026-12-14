/**
 * «Закупки» (19.11.2026) — что, сколько и когда заказать в Китае. Только владелец:
 * сервер закрывает /api/purchase всем остальным. Расчёт — shared/purchase.ts, данные — api/_lib/purchase.ts;
 * экран только показывает и сохраняет настройки и отметки «больше не закупаем».
 */
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowClockwiseIcon, CaretDownIcon, CaretUpIcon, GearIcon, MagnifyingGlassIcon } from '@phosphor-icons/react';
import '../purchase.css';
import { PurchaseSeason } from './PurchaseSeason';
import { apiGet, apiPost, errText } from '../api/http';
import type { PurchaseRow, PurchaseSettings, MoneyCheck, PurchaseTotals, Signal, TransitLot } from '../../shared/purchase';

type Resp = {
  ok: true; today: string; builtAt: string; settings: PurchaseSettings;
  rates: { usd: number; cny: number; source: 'owner' | 'cbr' | 'none'; date: string };
  leadDefault: number; leadSamples: number; rows: PurchaseRow[]; totals: PurchaseTotals; lots: TransitLot[]; failed: string[]; notes: string[]; money: MoneyCheck | null; minBalance: number;
  seasonUsed?: { category: string; wb: number[]; ozon: number[]; trendFrom: string; products: number }[];
};
type Filter = 'order' | 'all' | 'ok' | 'turn' | 'skip';
/** Много денег в товаре (≥ порога из настроек) — вкладка «Увеличить оборачиваемость». Архив тоже: его как раз надо распродать. */
const heavy = (r: PurchaseRow, min: number) => r.stockMoney >= min;

/** Почему товар в архиве или почему нет, хотя «План» говорит иное. */
const skipNote = (r: PurchaseRow) =>
  r.skipBy === 'plan' ? (r.planStatus === 'Архив' ? 'архив «Плана»' : '«Вывод» в «Плане»')
  : r.skipBy === 'hand' && r.skip ? 'отмечено здесь'
  : r.skipBy === 'hand' ? 'закупаем, хоть в «Плане» «' + r.planStatus + '»'
  : '';

const nf0 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const rub = (v: number) => (v ? `${nf0.format(v)} ₽` : '–');
const mln = (v: number) => `${(v / 1e6).toLocaleString('ru-RU', { maximumFractionDigits: 1, minimumFractionDigits: 1 })} млн ₽`;
const ddmm = (d: string) => (d ? `${d.slice(8, 10)}.${d.slice(5, 7)}` : '–');
const MONTHS = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const SIGNAL: Record<Signal, { label: string; cls: string }> = {
  late: { label: 'Пора заказывать', cls: 'late' },
  soon: { label: 'На этой неделе', cls: 'soon' },
  ok: { label: 'Запас есть', cls: 'ok' },
  none: { label: 'Нет продаж', cls: 'none' },
  skip: { label: 'В архиве', cls: 'skip' },
};

function whenText(r: PurchaseRow): string {
  if (r.signal === 'none' || r.daysToOrder === null) return '–';
  if (r.daysTotal === 0) return 'товара нет — заказать сейчас';
  if (r.daysToOrder < 0) return `опоздали на ${-r.daysToOrder} дн.`;
  if (r.daysToOrder === 0) return 'сегодня';
  return `до ${ddmm(r.orderBy)} · через ${r.daysToOrder} дн.`;
}

type Sheet = 'buy' | 'season';

/** Листы раздела: «Что заказать» и «Сезонность» (21.11.2026). */
export function Purchase() {
  const [sheet, setSheet] = useState<Sheet>(() => { try { return (localStorage.getItem('pur.sheet') as Sheet) || 'buy'; } catch { return 'buy'; } });
  const pick = (s: Sheet) => { setSheet(s); try { localStorage.setItem('pur.sheet', s); } catch { /* лист просто не запомнится */ } };
  return (
    <div className="sa pur">
      <div className="pur-sheets sa-seg">
        <button className={sheet === 'buy' ? 'on' : ''} onClick={() => pick('buy')}>Что заказать</button>
        <button className={sheet === 'season' ? 'on' : ''} onClick={() => pick('season')}>Сезонность</button>
      </div>
      {sheet === 'buy' ? <PurchaseBuy /> : <PurchaseSeason />}
    </div>
  );
}

function PurchaseBuy() {
  const [data, setData] = useState<Resp | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<Filter>(() => { try { return (localStorage.getItem('pur.filter') as Filter) || 'order'; } catch { return 'order'; } });
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);

  const load = useCallback(async (fresh = false) => {
    setBusy(true);
    try { const r = await apiGet<Resp>(`/api/purchase${fresh ? '?fresh=1' : ''}`); setData(r.data); setErr(''); }
    catch (e) { setErr(errText(e)); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const setF = (f: Filter) => { setFilter(f); try { localStorage.setItem('pur.filter', f); } catch { /* фильтр просто не запомнится */ } };

  const toggleSkip = async (key: string, skip: boolean) => {
    try { await apiPost('/api/purchase/skip', { key, skip }); await load(true); } catch (e) { setErr(errText(e)); }
  };

  const rows = useMemo(() => {
    const all = data?.rows ?? [];
    const s = q.trim().toLowerCase();
    return all.filter(r => {
      if (s && !`${r.name} ${r.articles.join(' ')}`.toLowerCase().includes(s)) return false;
      if (filter === 'order') return r.signal === 'late' || r.signal === 'soon';
      if (filter === 'ok') return r.signal === 'ok';
      if (filter === 'skip') return r.signal === 'skip';
      if (filter === 'turn') return heavy(r, data?.settings.turnMin ?? 100_000);
      return r.signal !== 'skip';   // «Все» — без архива
    }).sort((a, b) => (filter === 'order' ? (a.daysToOrder ?? 1e9) - (b.daysToOrder ?? 1e9)   // «К заказу» — сначала самое срочное
      : filter === 'turn' ? b.stockMoney - a.stockMoney : 0));                                     // «Оборачиваемость» — где больше денег
  }, [data, filter, q]);

  if (!data) {
    return <div className="card">{err ? <span className="bad">Не загрузилось: {err}</span> : 'Считаю закупки…'}</div>;
  }
  const t = data.totals;
  const counts = { order: t.late + t.soon, all: data.rows.filter(r => r.signal !== 'skip').length, ok: t.ok, skip: data.rows.filter(r => r.signal === 'skip').length, turn: data.rows.filter(r => heavy(r, data.settings.turnMin ?? 100_000)).length };

  return (
    <>
      {(data.failed.length > 0 || err) && (
        <div className="card pur-fail">
          {err && <div>Не выполнено: {err}</div>}
          {data.failed.map(f => <div key={f}>Не прочитано: {f}. Остальные цифры посчитаны без этого.</div>)}
        </div>
      )}

      <div className="card pur-kpis">
        <div className="card pur-kpi late"><div className="card-title">Пора заказывать</div><b>{t.late}</b><span>{mln(t.sumLate)}</span></div>
        <div className="card pur-kpi soon"><div className="card-title">Заказать на этой неделе</div><b>{t.soon}</b><span>{mln(t.sumSoon)}</span></div>
        <div className="card pur-kpi"><div className="card-title">Закупки на 30 дней вперёд</div><b>{mln(t.sum30)}</b><span>фабрика + логистика</span></div>
        <div className="card pur-kpi"><div className="card-title">Запас есть</div><b>{t.ok}</b><span>товаров</span></div>
      </div>

      {data.money && <MoneyCard m={data.money} min={data.minBalance} rows={data.rows} />}

      <div className="pur-bar">
        <div className="sa-seg">
          {([['order', 'К заказу'], ['all', 'Все'], ['ok', 'Запас есть'], ['turn', 'Увеличить оборачиваемость'], ['skip', 'Архив']] as Array<[Filter, string]>).map(([k, l]) => (
            <button key={k} className={filter === k ? 'on' : ''} onClick={() => setF(k)}>{l} <span className="muted">{counts[k]}</span></button>
          ))}
        </div>
        <label className="pur-search"><MagnifyingGlassIcon size={18} /><input className="input" placeholder="Товар или артикул" value={q} onChange={e => setQ(e.target.value)} /></label>
        <span className="pur-spacer" />
        <span className="muted pur-meta">
          $ {nf1.format(data.rates.usd)} ₽ · ¥ {nf1.format(data.rates.cny)} ₽ {data.rates.source === 'cbr' ? `(ЦБ ${ddmm(data.rates.date)})` : data.rates.source === 'owner' ? `(ваш, ${ddmm(data.rates.date)})` : '(курса нет)'}
          {' · '}срок {data.leadDefault} дн.
        </span>
        <button className="btn" onClick={() => setShowSettings(v => !v)}><GearIcon size={18} /> Настройки</button>
        <button className="btn" disabled={busy} onClick={() => void load(true)}><ArrowClockwiseIcon size={18} /> {busy ? 'Считаю…' : 'Пересчитать'}</button>
      </div>

      {filter === 'turn' && (
        <div className="pur-box pur-turn-hint">
          Товары, в которых на складах лежит от {rub(data.settings.turnMin ?? 100_000)} по себестоимости — сначала где денег больше всего.
          Эти деньги нужно обернуть: реклама, акции и скидки, перенос остатков туда, где продаётся. «Продастся за» — при нынешних продажах.
        </div>
      )}

      {showSettings && <SettingsPanel data={data} onSaved={() => { setShowSettings(false); void load(true); }} />}

      <div className="card pur-table-card">
        <div className="pur-scroll">
          <table className="pur-table pur-list">
            <thead>
              <tr>
                <th>Товар</th>
                <th className="num">Продаж в день</th>
                <th className="num">Есть сейчас</th>
                <th className="num">Едет из Китая</th>
                <th className="num">Хватит, дней</th>
                <th>Когда заказать</th>
                <th className="num">{filter === 'turn' ? 'Денег в товаре' : 'Сколько и сумма'}</th>
                <th>В архив</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => {
                const isOpen = open === r.key;
                const sig = SIGNAL[r.signal];
                const etas = r.lots.map(l => l.eta).filter(Boolean).sort();
                return (
                  <Fragment key={r.key}>
                    <tr className={`pur-row ${sig.cls} ${isOpen ? 'open' : ''}`} onClick={() => setOpen(isOpen ? null : r.key)}>
                      <td className="pur-name"><div className="pur-name-in">
                        <span className="pur-caret">{isOpen ? <CaretUpIcon size={16} /> : <CaretDownIcon size={16} />}</span>
                        <div>
                          <div>{r.name}</div>
                          <div className="muted pur-art">{r.articles.join(' · ')}{r.planStatus && r.planStatus !== 'Рабочий' && <span className={`chip pur-st ${r.planStatus === 'Новинка' ? 'new' : 'out'}`}>{r.planStatus}</span>}{filter !== 'turn' && heavy(r, data.settings.turnMin ?? 100_000) && <span className="chip pur-st heavy" title="Много денег в товаре — см. «Увеличить оборачиваемость»">{mln(r.stockMoney)} в товаре</span>}</div>
                        </div>
                      </div></td>
                      <td className="num">{r.ratePerDay ? nf1.format(r.ratePerDay) : '–'}{r.rateBasis === 'plan' && <div className="muted pur-sub">по плану</div>}</td>
                      <td className="num">{nf0.format(r.stockFf + r.stockFbo)}<div className="muted pur-sub">FBS {nf0.format(r.stockFf)} · FBO {nf0.format(r.stockFbo)}</div>{r.returning && <div className="muted pur-sub" title="Возвраты покупателей, которые сейчас едут обратно (на склады площадок или к нам). Уже входят в остаток, кроме 3 % на брак.">в т.ч. возвраты в пути {nf0.format(r.returning.wb + r.returning.ozon + r.returning.toUs)}</div>}</td>
                      <td className="num">{r.transit ? nf0.format(r.transit) : '–'}{etas.length > 0 && <div className="muted pur-sub">≈ {ddmm(etas[0])}</div>}</td>
                      <td className="num">{r.daysOnHand ?? '–'}{r.transit > 0 && r.daysTotal !== null && <div className="muted pur-sub">с едущим {r.daysTotal}</div>}</td>
                      <td><span className={`pur-sig ${sig.cls}`}>{sig.label}</span><div className="pur-sub">{whenText(r)}</div>{r.gap && <div className="pur-sub bad">не будет с {ddmm(r.gap.from)} до {ddmm(r.gap.to)}</div>}</td>
                      {filter === 'turn' ? (
                        <td className="num"><b className={r.daysOnHand != null && r.daysOnHand > 60 ? 'bad' : ''}>{rub(r.stockMoney)}</b>
                          <div className="pur-sub">{r.daysOnHand == null ? 'продаж нет' : `продастся за ${r.daysOnHand >= 999 ? '999+' : r.daysOnHand} дн.`}</div>
                          {r.transitMoney > 0 && <div className="muted pur-sub">+ {rub(r.transitMoney)} в пути</div>}</td>
                      ) : <td className="num">{r.qty ? `${nf0.format(r.qty)} шт.` : '–'}{r.qty > 0 && <div className="pur-sub">{rub(r.sumFactory + r.sumLogistics)}</div>}{r.boxQty > 1 && r.qty > 0 && <div className="muted pur-sub">коробка {r.boxQty}</div>}</td>}
                      <td onClick={e => e.stopPropagation()}>
                        <label className="pur-skip" title="Архив: не предлагать к заказу, не считать в деньгах и в утренней сводке"><input type="checkbox" checked={r.skip} onChange={e => void toggleSkip(r.key, e.target.checked)} /> </label>
                        {skipNote(r) && <div className="muted pur-sub">{skipNote(r)}</div>}
                      </td>
                    </tr>
                    {isOpen && (
                      <tr className="pur-detail"><td colSpan={8}><RowDetail r={r} /></td></tr>
                    )}
                  </Fragment>
                );
              })}
              {!rows.length && <tr><td colSpan={8} className="muted pur-empty">Под фильтр ничего не попало.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      <LotsCard lots={data.lots} />

      <div className="muted pur-foot">
        Продажи — факт за 7 и 30 дней (WB и Ozon; WB Global закрыт и не считается), дни без остатка не считаются. Возвраты покупателей, которые едут обратно, входят в остаток (кроме 3 % на брак). FBS годится любой площадке,
        FBO продаётся только на своей. Партии должно хватать на {data.settings.coverDays} дн. после прихода + {data.settings.safetyDays} дн. запаса.
        Срок «оплата → ФФ» — по трекеру закупщика ({data.leadSamples} доставок), у товара свой, если доставок ≥ 2.
        Посчитано {new Date(data.builtAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}.
        {data.notes.map(n => <div key={n}>{n}</div>)}
      </div>
    </>
  );
}

/** Раскрытый товар (21.11 вечер, как в «Финансах»): серая панель, белые блоки — продажи, деньги, партии, пояснения. */
function RowDetail({ r }: { r: PurchaseRow }) {
  const mp = (label: string, rate: number, fbo: number | null, days: number | null) => (
    <div className="pur-box-row"><span><b>{label}</b></span><span>{nf1.format(rate)} в день{fbo !== null && <> · FBO {nf0.format(fbo)}{days !== null && ` · хватит на ${days} дн.`}</>}</span></div>
  );
  return (
    <div className="pur-panel pur-det">
      <div className="pur-box">
        <div className="pur-box-h">Продажи</div>
        {mp('WB', r.rate.wb, r.fbo.wb, r.fboDays.wb)}
        {mp('Ozon', r.rate.ozon, r.fbo.ozon, r.fboDays.ozon)}
        <div className="pur-box-row"><span className="muted">Продано за 7 / 30 дней</span><span>{nf0.format(r.sold7)} / {nf0.format(r.sold30)} шт.</span></div>
        <div className="pur-box-row"><span className="muted">В наличии</span><span>{r.inStockDays} дн. из 30</span></div>
        <div className="pur-box-row"><span className="muted">Денег в товаре (по себестоимости)</span><span>{rub(r.stockMoney)}{r.transitMoney > 0 ? ` + ${rub(r.transitMoney)} в пути` : ''}</span></div>
      </div>
      <div className="pur-box">
        <div className="pur-box-h">Заказ и деньги</div>
        <div className="pur-box-big">{r.qty > 0 ? <><b>{nf0.format(r.qty)} шт.</b><span className="muted">на {rub(r.sumFactory + r.sumLogistics)}</span></> : <span className="muted">заказывать не нужно</span>}</div>
        <div className="pur-box-row"><span className="muted">Фабрике / логистика</span><span>{rub(r.sumFactory)} / {rub(r.sumLogistics)}</span></div>
        <div className="pur-box-row"><span className="muted">Цена фабрики · себестоимость</span><span>{rub(r.factoryPrice)} · {rub(r.landedCost)}</span></div>
        <div className="pur-box-row"><span className="muted">Вес · срок доставки</span><span>{r.weightG ? `${nf0.format(r.weightG)} г` : '–'} · {r.lead} дн.{r.leadSamples >= 2 ? ` (свой, ${r.leadSamples} доставки)` : ' (общий)'}</span></div>
      </div>
      {r.lots.length > 0 && (
        <div className="pur-box pur-det-wide">
          <div className="pur-box-h">Партии в пути и в календаре</div>
          {r.lots.map(l => <div key={l.order + l.article} className="pur-box-row"><span>{l.order}: <b>{nf0.format(l.qty)} шт.</b> · {l.stage.toLowerCase()}</span><span>{l.eta ? `придёт ≈ ${ddmm(l.eta)}` : ''}{l.issues.length > 0 && <span className="warn"> — {l.issues.join('; ')}</span>}</span></div>)}
        </div>
      )}
      {r.notes.length > 0 && (
        <div className="pur-box pur-det-wide">
          <div className="pur-box-h">Почему так</div>
          <ul className="pur-notes">{r.notes.map(n => <li key={n}>{n}</li>)}</ul>
        </div>
      )}
      {r.qty > 0 && !r.skip && <div className="pur-plan-pay pur-det-wide"><button className="btn btn-primary" onClick={() => { location.hash = planPayLink(r); }}>Запланировать оплату в «Финансах»</button> <span className="muted">откроется новая закупка с этим товаром и {nf0.format(r.qty)} шт.; сумму и дату впишете сами</span></div>}
    </div>
  );
}

/** Ссылка на новую закупку в «Финансах»: товар и штуки подставлены, дата — «заказать до» (не раньше сегодня). */
function planPayLink(r: PurchaseRow): string {
  const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
  const date = r.orderBy && r.orderBy > today ? r.orderBy : today;
  const q = new URLSearchParams({ new: 'purchase', article: r.key, qty: String(r.qty), name: r.name, date });
  return '#finance?' + q.toString();
}

function LotsCard({ lots }: { lots: TransitLot[] }) {
  if (!lots.length) return null;
  const sorted = [...lots].sort((a, b) => (a.eta || '9') .localeCompare(b.eta || '9'));
  return (
    <div className="card pur-table-card pur-lots-card">
      <h2>Едет из Китая</h2>
      <div className="pur-scroll">
        <table className="pur-table pur-lots pur-list">
          <thead><tr><th>Заказ</th><th>Товар</th><th className="num">Штук</th><th>Этап</th><th>Придёт на ФФ</th><th>Что не так</th></tr></thead>
          <tbody>
            {sorted.map(l => (
              <tr key={l.order + l.article}>
                <td>{l.order}</td><td>{l.article}</td><td className="num">{nf0.format(l.qty)}</td><td>{l.stage}</td>
                <td>{l.eta ? ddmm(l.eta) : '–'}</td><td className={l.issues.length ? 'warn' : 'muted'}>{l.issues.join('; ') || '–'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function SettingsPanel({ data, onSaved }: { data: Resp; onSaved: () => void }) {
  const s = data.settings;
  const [f, setF] = useState(() => ({
    coverDays: String(s.coverDays), safetyDays: String(s.safetyDays), leadDays: String(s.leadDays), minOrderDays: String(s.minOrderDays),
    usdPerKg: String(s.usdPerKg), usd: s.usd ? String(s.usd) : '', cny: s.cny ? String(s.cny) : '',
    season: s.season.map(String), turnMin: String(s.turnMin ?? 100_000),
  }));
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const field = (k: keyof typeof f, label: string, hint: string) => (
    <label className="pur-field"><span>{label}</span>
      <input className="input" inputMode="decimal" value={f[k] as string} onChange={e => setF({ ...f, [k]: e.target.value })} />
      <span className="muted pur-sub">{hint}</span>
    </label>
  );
  const save = async () => {
    setBusy(true);
    try {
      await apiPost('/api/purchase/settings', { ...f, usd: f.usd || 0, cny: f.cny || 0, season: f.season });
      onSaved();
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="card pur-settings">
      <h2>Настройки расчёта</h2>
      <div className="pur-fields">
        {field('coverDays', 'Партии хватает на, дней', 'после прихода на ФФ')}
        {field('safetyDays', 'Страховой запас, дней', 'остаток к приходу партии')}
        {field('leadDays', 'Срок доставки, дней', `0 — по трекеру (сейчас ${data.leadDefault})`)}
        {field('minOrderDays', 'Самый маленький заказ, дней продаж', 'чтобы не заказывать по 5–10 шт.')}
        {field('usdPerKg', 'Логистика, $ за кг', 'Китай → Москва')}
        {field('usd', 'Курс доллара, ₽', `пусто — курс ЦБ (${nf1.format(data.rates.usd)})`)}
        {field('cny', 'Курс юаня, ₽', `пусто — курс ЦБ (${nf1.format(data.rates.cny)})`)}
        {field('turnMin', 'Увеличить оборачиваемость от, ₽', 'денег в товаре на складах')}
      </div>
      <h3 className="pur-h3">Сезонность, которая идёт в расчёт</h3>
      <div className="muted pur-sub">
        По категориям, с листа «Сезонность»: WB и Ozon отдельно, в расчёт товара — по его продажам на каждой площадке. Берём только то, что
        повторилось два года подряд по Вордстату. Резкий рост последнего года (новый тренд, как у станций летом 2026) не берём — неизвестно, повторится ли.
      </div>
      {data.seasonUsed?.length ? (
        <div className="pur-scroll">
          <table className="pur-table pur-sea pur-sea-mini pur-season-used">
            <thead><tr><th>Категория</th>{MONTHS.map(m => <th key={m} className="num">{m}</th>)}</tr></thead>
            <tbody>
              {data.seasonUsed.map(c => {
                const k = c.wb.map((x, i) => (x + c.ozon[i]) / 2);
                return (
                  <tr key={c.category}>
                    <td>{c.category}<div className="muted pur-sub">{c.products} тов.{c.trendFrom ? ` · новый тренд с ${c.trendFrom.slice(5, 7)}.${c.trendFrom.slice(0, 4)} не взят` : ''}</div></td>
                    {k.map((x, i) => <td key={i} className={`num pur-sea-cell ${x > 1.005 ? 'pur-sea-up' : x < 0.995 ? 'pur-sea-down' : 'muted'}`}>{Math.abs(x - 1) < 0.005 ? '·' : `${x > 1 ? '+' : '−'}${Math.round(Math.abs(x - 1) * 100)}`}</td>)}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : <div className="muted">Пока нет: для сезонности нужен Вордстат за два года.</div>}
      <h3 className="pur-h3">Запасная сезонность (1 — как сейчас)</h3>
      <div className="muted pur-sub">Только для товаров вне категорий выше: сначала их продажи WB год назад, нет их — эти цифры.</div>
      <div className="pur-season">
        {MONTHS.map((m, i) => (
          <label key={m} className="pur-field small"><span>{m}</span>
            <input className="input" inputMode="decimal" value={f.season[i]} onChange={e => { const season = [...f.season]; season[i] = e.target.value; setF({ ...f, season }); }} />
          </label>
        ))}
      </div>
      {err && <div className="bad">{err}</div>}
      <div className="pur-bar"><button className="btn btn-primary" disabled={busy} onClick={() => void save()}>{busy ? 'Сохраняю…' : 'Сохранить и пересчитать'}</button></div>
    </div>
  );
}

/** Хватит ли денег: прогноз «Финансов» минус рекомендованные закупки (шаг 2, 19.11.2026). */
function MoneyCard({ m, min, rows }: { m: MoneyCheck; min: number; rows: PurchaseRow[] }) {
  const byKey = new Map(rows.map(r => [r.key, r]));
  const name = (k: string) => byKey.get(k)?.name ?? k;
  const sumOf = (keys: string[]) => keys.reduce((s, k) => { const r = byKey.get(k); return s + (r ? r.sumFactory + r.sumLogistics : 0); }, 0);
  const gapBefore = m.minBefore && m.minBefore.end < min;
  return (
    <div className={`card pur-money ${m.shortfall > 0 ? 'short' : 'fine'}`}>
      <h2>Хватит ли денег на закупки</h2>
      <div className="pur-money-grid">
        <div className="pur-box">
          <span className="muted">Рекомендации до {ddmm(m.horizon)} (60 дней)</span>
          <b>{mln(m.total)}</b>
        </div>
        <div className="pur-box">
          <span className="muted">Самый низкий остаток без них</span>
          <b className={gapBefore ? 'bad' : ''}>{m.minBefore ? mln(m.minBefore.end) : '–'}</b>
          <span className="muted">{m.minBefore ? ddmm(m.minBefore.date) : ''}</span>
        </div>
        <div className={`pur-box ${m.shortfall > 0 ? 'pur-box-bad' : ''}`}>
          <span className="muted">Самый низкий остаток с ними</span>
          <b className={m.shortfall > 0 ? 'bad' : ''}>{m.minAfter ? mln(m.minAfter.end) : '–'}</b>
          <span className="muted">{m.minAfter ? ddmm(m.minAfter.date) : ''}</span>
        </div>
      </div>
      {gapBefore && <div className="pur-box pur-box-warn">Разрыв в «Финансах» есть и без новых закупок — его закрывать в первую очередь.</div>}
      {m.shortfall > 0 ? (
        <>
          <div className="pur-money-grid two">
            <div className="pur-box pur-box-bad">
              <span className="muted">Не хватает (с запасом {mln(min)})</span>
              <b className="bad">{mln(m.shortfall)}</b>
              <span>с {ddmm(m.firstShort ?? '')}{m.backOn ? ` · сам закроется к ${ddmm(m.backOn)}` : ' · за 60 дней сам не закрывается'}</span>
            </div>
            <div className="pur-box">
              <span className="muted">Найти деньги до</span>
              <b>{ddmm(m.askBy ?? '')}</b>
              <span>инвестор под 25 % годовых на этот срок ≈ {rub(m.investCost)}</span>
            </div>
          </div>
          <div className="pur-money-grid two">
            <div className="pur-box">
              <div className="pur-box-h">Можно оплатить сейчас{m.affordable.length > 0 && <span className="muted"> · {mln(sumOf(m.affordable))}</span>}</div>
              {m.affordable.length ? <ul className="pur-money-list">{m.affordable.map(k => <li key={k}>{name(k)}</li>)}</ul> : <span className="muted">ничего — денег нет уже без закупок</span>}
            </div>
            <div className="pur-box">
              <div className="pur-box-h">Отложить или разбить{m.postpone.length > 0 && <span className="muted"> · {mln(sumOf(m.postpone))}</span>}</div>
              {m.postpone.length ? <>
                <ul className="pur-money-list">{m.postpone.slice(0, 6).map(k => <li key={k}>{name(k)}</li>)}</ul>
                {m.postpone.length > 6 && <span className="muted">и ещё {m.postpone.length - 6} тов.</span>}
                <span className="muted">Сначала заказать половину партии или привлечь деньги.</span>
              </> : <span className="muted">нет</span>}
            </div>
          </div>
        </>
      ) : (
        <div className="pur-box pur-money-text">Денег хватает: остаток не опускается ниже {mln(min)}.</div>
      )}
      <div className="muted pur-sub">Оплата фабрике — 100 % в день заказа, логистика — к приходу в Москву. Прогноз остатка — из «Финансов»; в календарь отсюда ничего не пишется.</div>
    </div>
  );
}
