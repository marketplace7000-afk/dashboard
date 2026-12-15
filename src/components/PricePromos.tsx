/**
 * Столбец «Акции» и блок «Акции» в раскрытой строке раздела «Цены» (15.12.2026).
 *
 * Свёрнуто — скромно: «в акции · N» или «не в акции».
 * Раскрыто — все акции, куда товар можно добавить, от самого большого бустинга к
 * меньшему: порог цены для входа, что будет при плановой цене из поля «Цена продажи»
 * (останется / войдёт / выпадет), прибыль при цене входа и кнопка «Примерить» —
 * подставляет цену входа в плановую, и весь расчёт строки пересчитывается.
 * Правила площадок — shared/promos.ts; данные — сборщик api/_lib/promoCatalog.ts.
 */
import { Fragment, useState } from 'react';
import { boostAt, planPromos, promoLive, type Promo, type PromoCatalog, type PromoMp, type PromoPlanRow } from '../../shared/promos';
import { apiPost, errText } from '../api/http';
import { promosRes } from '../api/pricingResources';
import { fmt } from './usePricingPrefs';

const MP_NAME: Record<PromoMp, string> = { ozon: 'Ozon', wb: 'WB' };
const dm = (iso: string) => { const d = new Date(iso); return Number.isFinite(d.getTime()) ? d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', timeZone: 'Europe/Moscow' }) : '—'; };
const pct = (v: number | null | undefined) => v == null ? '—' : `${Math.round(v * 10) / 10}%`;

function side(data: PromoCatalog | null | undefined, mp: PromoMp) {
  return data ? data[mp] : null;
}

/** Акции, которые идут или скоро начнутся (закончившиеся не показываем). */
function livePromos(promos: Promo[]): Promo[] {
  return promos.filter(p => promoLive(p) !== 'over');
}

/** Свёрнутая ячейка: в скольких акциях товар сейчас. */
export function PromoCell({ mp, data, id, price }: { mp: PromoMp; data: PromoCatalog | null | undefined; id: string; price: number }) {
  const s = side(data, mp);
  if (!s || !s.fetchedAt) return <span className="muted" title="Акции ещё не собраны: сборщик ходит раз в 3 часа">…</span>;
  const promos = livePromos(s.promos).filter(p => promoLive(p) === 'now');
  const rows = planPromos(promos, s.items[id], price);
  const inNow = rows.filter(r => r.inNow);
  const canMore = rows.filter(r => !r.inNow && r.item?.entryPrice != null).length;
  const autoWb = mp === 'wb' ? promos.filter(p => !p.itemsKnown).length : 0;
  const hint = inNow.length
    ? `Сейчас в акциях: ${inNow.map(r => `${r.promo.title} (бустинг ${pct(r.item?.boostNow ?? r.boostMax)})`).join('; ')}. Раскройте строку — все акции и цены входа.`
    : `Товар сейчас не участвует ни в одной акции ${MP_NAME[mp]}${autoWb ? ` с известным списком товаров. Автоакций WB идёт ${autoWb} — по ним WB не отдаёт в API, какие товары участвуют` : ''}. Раскройте строку — куда можно войти и по какой цене.`;
  return (
    <div title={hint}>
      {inNow.length
        ? <b style={{ color: 'var(--good)' }}>в акции · {inNow.length}</b>
        : <span className="muted">не в акции</span>}
      {canMore > 0 && <div className="muted" style={{ fontSize: 'var(--sa-small, 15px)' }}>можно ещё {canMore}</div>}
    </div>
  );
}

function Status({ r }: { r: PromoPlanRow }) {
  if (r.fits == null) return <span className="muted">порог неизвестен</span>;
  if (r.fits && r.inNow) return <span style={{ color: 'var(--good)', fontWeight: 600 }}>✓ остаётся · {pct(r.boostPlan)}</span>;
  if (r.fits) return <span style={{ color: 'var(--good)', fontWeight: 600 }}>✓ войдёт · {pct(r.boostPlan)}</span>;
  if (r.inNow) return <span style={{ color: 'var(--bad)', fontWeight: 600 }}>✗ выпадет · дороже на {fmt(r.gap)}</span>;
  return <span className="muted">снизить на {fmt(r.gap)}</span>;
}

type Act = { promoId?: string; action: 'add' | 'price' | 'remove'; price: string; step: 'edit' | 'confirm' | 'sending' };

/** Отправить действие на сервер (после «Точно?»). */
async function sendAct(body: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  try {
    const { data } = await apiPost<{ ok: boolean; text: string }>('/api/promos/act', body);
    return data;
  } catch (e) {
    return { ok: false, text: `Не отправлено: ${errText(e)}` };
  }
}

/**
 * Блок в раскрытой строке.
 * price — плановая цена продавца (поле «Цена продажи», с ручной правкой);
 * profitAt — прибыль при другой цене тем же расчётом строки (null — нет себестоимости);
 * onTry — подставить цену в поле «Цена продажи».
 */
export function PromoPanel({ mp, data, id, article, price, cabinetPrice, edited, profitAt, onTry }: {
  mp: PromoMp; data: PromoCatalog | null | undefined; id: string; article: string; price: number; edited: boolean;
  /** Настоящая цена в кабинете (без примерки) — для вопроса «изменить с … на …». */
  cabinetPrice?: number;
  profitAt: (price: number) => { profit: number; margin: number } | null;
  onTry: (price: number) => void;
}) {
  const [msg, setMsg] = useState('');
  const [act, setAct] = useState<Act | null>(null);
  const [done, setDone] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async (a: Act) => {
    setAct({ ...a, step: 'sending' });
    const r = await sendAct({ mp, action: a.action, id, promoId: a.promoId, price: Number(a.price) || undefined, article });
    setDone(r); setAct(null);
    if (r.ok) void promosRes.refresh();
  };
  const s = side(data, mp);
  const refresh = async () => {
    try {
      const { data: r } = await apiPost<{ started: boolean; waitSec?: number }>('/api/promos/refresh');
      setMsg(r.started ? 'Сбор акций запущен — данные обновятся через 2–3 минуты' : `Обновляли недавно — можно через ${Math.ceil((r.waitSec ?? 60) / 60)} мин`);
      if (r.started) setTimeout(() => { void promosRes.refresh(); }, 150_000);
    } catch (e) {
      setMsg(`Не удалось запустить сбор: ${(e as Error).message}`);
    }
  };
  if (!s || !s.fetchedAt) {
    return <div className="muted" style={{ fontSize: 17 }}>Акции {MP_NAME[mp]} ещё не собраны — сборщик ходит раз в 3 часа.</div>;
  }
  const promos = livePromos(s.promos);
  const rows = planPromos(promos, s.items[id], price);
  const fitsN = rows.filter(r => r.fits).length;
  const bestPlan = Math.max(0, ...rows.filter(r => r.fits).map(r => r.boostPlan ?? 0));
  const dropN = rows.filter(r => r.inNow && r.fits === false).length;
  const autoWb = mp === 'wb' ? promos.filter(p => !p.itemsKnown) : [];
  const updated = new Date(s.fetchedAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' });

  return (
    <div className="pr-promos" onClick={(e) => e.stopPropagation()}>
      <div className="flex-between" style={{ gap: 12, flexWrap: 'wrap', marginBottom: 8 }}>
        <div className="card-title">Акции {MP_NAME[mp]}</div>
        <div className="muted" style={{ fontSize: 17 }}>
          {edited ? 'Плановая' : 'Текущая'} цена продавца <b>{fmt(Math.round(price))}</b>
          {rows.length > 0 && <> · войдёт в {fitsN} из {rows.length}{bestPlan > 0 ? `, бустинг до ${pct(bestPlan)}` : ''}</>}
          {dropN > 0 && <span style={{ color: 'var(--bad)' }}> · выпадет из {dropN}</span>}
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="muted" style={{ fontSize: 17, marginBottom: 8 }}>
          {mp === 'ozon' ? 'Ozon не предлагает этот товар ни в одну идущую акцию.' : 'Товара нет в обычных акциях WB (тех, где WB отдаёт список товаров).'}
        </div>
      ) : (
        <div className="tbl-scroll">
          <table className="mp-table pr-promos-table" style={{ fontSize: 17 }}>
            <thead>
              <tr>
                <th>Акция</th>
                <th className="right" title="Наибольший бустинг в поиске, который даёт акция. У «Эластичного бустинга» — шкала: чем ниже цена, тем выше">Бустинг</th>
                <th className="right" title="Цена продавца должна быть не выше этой, чтобы товар был в акции. Ozon — «максимальная цена для акции», WB — «цена для участия в акции»">Цена входа</th>
                <th title="Что будет с товаром при плановой цене из поля «Цена продажи»">При плановой цене</th>
                <th className="right" title="Чистая прибыль на 1 продажу, если поставить цену входа (тот же расчёт, что справа)">Прибыль при входе</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => {
                const it = r.item!;
                const live = promoLive(r.promo);
                const pf = it.entryPrice != null ? profitAt(it.entryPrice) : null;
                return (
                  <Fragment key={r.promo.id}>
                  <tr>
                    <td style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                      <div style={{ fontWeight: 600 }}>{r.promo.title}</div>
                      <div className="muted" style={{ fontSize: 'var(--sa-small, 15px)' }}>
                        {live === 'soon' ? `с ${dm(r.promo.start)}` : 'идёт'} · до {dm(r.promo.end)}
                        {r.inNow ? ' · участвует' : ''}
                      </div>
                    </td>
                    <td className="right" style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                      {r.promo.elastic && it.minBoost != null
                        ? <span title={`Бустинг ${pct(it.minBoost)} при цене ${fmt(it.elasticHigh)}, растёт до ${pct(it.maxBoost)} при цене ${fmt(it.elasticLow)} и ниже${it.boostNow != null && r.inNow ? `. Сейчас ${pct(it.boostNow)}` : ''}`}>{pct(it.minBoost)}–{pct(it.maxBoost)}</span>
                        : mp === 'wb' && r.promo.ranging?.length
                          ? <span title={`Бустинг WB зависит от доли участвующего ассортимента: ${r.promo.ranging.map(x => `от ${x.rate}% — ${x.boost}%`).join(', ')}. Сейчас участвует ${r.promo.participationPct ?? '—'}%`}>до {pct(r.boostMax)}</span>
                          : pct(r.boostMax)}
                    </td>
                    <td className="right" style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                      {it.entryPrice != null ? <>≤ {fmt(Math.round(it.entryPrice))}</> : '—'}
                      {r.promo.elastic && it.elasticLow ? <div className="muted" style={{ fontSize: 'var(--sa-small, 15px)' }} title="С этой цены и ниже — наибольший бустинг">макс. ≤ {fmt(Math.round(it.elasticLow))}</div> : null}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}><Status r={r} /></td>
                    <td className="right" style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                      {pf ? <span style={{ color: pf.profit >= 0 ? 'var(--good)' : 'var(--bad)' }}>{fmt(Math.round(pf.profit))} · {pf.margin.toFixed(0)}%</span> : <span className="muted">—</span>}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                        {it.entryPrice != null && Math.round(it.entryPrice) !== Math.round(price) && (
                          <button className="btn btn-sm" title="Подставить цену входа в поле «Цена продажи» и пересчитать прибыль и акции (в кабинете ничего не меняется)" onClick={() => onTry(Math.floor(it.entryPrice!))}>Примерить</button>
                        )}
                        {!r.inNow && it.entryPrice != null && (mp === 'ozon' || r.promo.itemsKnown) && (
                          <button className="btn btn-sm btn-primary" title={mp === 'ozon' ? 'Добавить товар в акцию по выбранной цене — в кабинете Ozon' : 'Добавить товар в акцию — WB поставит цену входа'}
                            onClick={() => { setDone(null); setAct({ promoId: r.promo.id, action: 'add', price: String(Math.floor(Math.min(price, it.entryPrice!))), step: mp === 'wb' ? 'confirm' : 'edit' }); }}>Добавить</button>
                        )}
                        {r.inNow && mp === 'ozon' && (
                          <>
                            <button className="btn btn-sm" title="Изменить цену товара в этой акции — в кабинете Ozon"
                              onClick={() => { setDone(null); setAct({ promoId: r.promo.id, action: 'price', price: String(Math.floor(Math.min(price, it.entryPrice ?? price))), step: 'edit' }); }}>Цена</button>
                            <button className="btn btn-sm" title="Убрать товар из этой акции — в кабинете Ozon"
                              onClick={() => { setDone(null); setAct({ promoId: r.promo.id, action: 'remove', price: '', step: 'confirm' }); }}>Убрать</button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                  {act && act.promoId === r.promo.id && (
                    <tr>
                      <td colSpan={6} style={{ background: 'var(--bg-2, #f4f4f5)' }}>
                        <ActForm mp={mp} act={act} setAct={setAct} run={run} article={article} promo={r.promo} entry={it.entryPrice} item={it} profitAt={profitAt} />
                      </td>
                    </tr>
                  )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {autoWb.length > 0 && (
        <div className="muted" style={{ fontSize: 17, marginTop: 8 }}>
          <b>Автоакции WB</b> — по ним WB не отдаёт в API, какие товары участвуют и с какой цены (это видно только в кабинете: «Цены и скидки» → столбец «Цена для участия в акции»):
          <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
            {autoWb.sort((a, b) => (b.boost ?? 0) - (a.boost ?? 0)).map(p => (
              <li key={p.id}>
                {p.title} · {promoLive(p) === 'soon' ? `с ${dm(p.start)}` : 'идёт'} до {dm(p.end)} · бустинг {p.ranging?.length ? p.ranging.map(x => `${x.boost}%`).join(' → ') : '—'}
                {p.participating != null ? ` · наших в акции ${p.participating} из ${p.participating + (p.potential ?? 0)}` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}

      {mp === 'wb' && (
        <div className="row" style={{ gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <span style={{ fontSize: 17 }}>Цена в кабинете WB (со скидкой продавца) — например, чтобы войти в автоакцию:</span>
          {act && !act.promoId
            ? <ActForm mp={mp} act={act} setAct={setAct} run={run} article={article} profitAt={profitAt} current={cabinetPrice || price} planAt={(p) => planPromos(promos, s.items[id], p)} />
            : <button className="btn btn-sm" onClick={() => { setDone(null); setAct({ action: 'price', price: String(Math.round(price)), step: 'edit' }); }}>Изменить цену на WB</button>}
        </div>
      )}

      {done && (
        <div style={{ marginTop: 8, fontSize: 17, fontWeight: 600, color: done.ok ? 'var(--good)' : 'var(--bad)' }}>{done.ok ? '✓ ' : '✗ '}{done.text}</div>
      )}

      <div className="row" style={{ gap: 10, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <span className="muted" style={{ fontSize: 'var(--sa-small, 15px)' }}>
          Акции обновлены {updated} (раз в 3 часа){s.failed.length ? ` · не прочитано: ${s.failed.join('; ')} — показаны прошлые данные` : ''}
        </span>
        <button className="btn btn-sm" onClick={refresh}>Обновить акции</button>
        {msg && <span className="muted" style={{ fontSize: 'var(--sa-small, 15px)' }}>{msg}</span>}
      </div>
    </div>
  );
}

/** Ввод цены → «ОК» → «Точно?» → отправка. */
function ActForm({ mp, act, setAct, run, article, promo, entry, item, profitAt, current, planAt }: {
  mp: PromoMp; act: Act; setAct: (a: Act | null) => void; run: (a: Act) => void; article: string;
  promo?: Promo; entry?: number | null; item?: import('../../shared/promos').PromoItem;
  profitAt: (price: number) => { profit: number; margin: number } | null; current?: number;
  /** Смена цены WB действует на все акции сразу — показать, из каких товар выпадет и куда войдёт. */
  planAt?: (price: number) => PromoPlanRow[];
}) {
  const p = Number(act.price);
  const valid = act.action === 'remove' || (mp === 'wb' && act.action === 'add') || (p > 0 && (entry == null || p <= entry));
  const pf = p > 0 ? profitAt(p) : null;
  const boost = promo && item && p > 0 ? boostAt(promo, item, p) : null;
  const where = promo ? `в акции «${promo.title}»` : 'на WB';
  const question = act.action === 'remove'
    ? `Точно убрать ${article} из акции «${promo?.title}»?`
    : mp === 'wb' && act.action === 'add'
      ? `Точно добавить ${article} в акцию «${promo?.title}»? WB сам поставит цену входа ${fmt(Math.round(entry ?? 0))}.`
      : act.action === 'add'
        ? `Точно добавить ${article} в акцию «${promo?.title}» по цене ${fmt(p)}?`
        : promo
          ? `Точно изменить цену ${article} ${where} на ${fmt(p)}?`
          : `Точно изменить цену ${article} на WB с ${fmt(Math.round(current ?? 0))} на ${fmt(p)}?`;
  const shownPf = mp === 'wb' && act.action === 'add' && entry ? profitAt(entry) : pf;
  const plan = planAt && p > 0 ? planAt(p) : [];
  const drops = plan.filter(r => r.inNow && r.fits === false).map(r => r.promo.title);
  const gains = plan.filter(r => !r.inNow && r.fits).map(r => r.promo.title);
  const steep = current != null && current > 0 && p > 0 && p < current * 0.5;
  return (
    <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center', padding: '6px 0', fontSize: 17 }}>
      {act.step === 'edit' && (
        <>
          <span>{act.action === 'add' ? 'Цена в акции' : 'Новая цена'}, ₽</span>
          <input className="input" type="number" value={act.price} autoFocus style={{ width: 140 }}
            onChange={(e) => setAct({ ...act, price: e.target.value })}
            onKeyDown={(e) => { if (e.key === 'Enter' && valid) setAct({ ...act, step: 'confirm' }); }} />
          {entry != null && p > entry && <span style={{ color: 'var(--bad)' }}>выше порога {fmt(Math.round(entry))} — в акцию не пройдёт</span>}
          {boost != null && <span className="muted">бустинг {pct(boost)}</span>}
          {pf && <span style={{ color: pf.profit >= 0 ? 'var(--good)' : 'var(--bad)' }}>прибыль {fmt(Math.round(pf.profit))} · {pf.margin.toFixed(0)}%</span>}
          <button className="btn btn-sm btn-primary" disabled={!valid} onClick={() => setAct({ ...act, step: 'confirm' })}>ОК</button>
          <button className="btn btn-sm" onClick={() => setAct(null)}>Отмена</button>
        </>
      )}
      {act.step === 'confirm' && (
        <>
          <b>{question}</b>
          {act.action !== 'remove' && shownPf && <span style={{ color: shownPf.profit >= 0 ? 'var(--good)' : 'var(--bad)' }}>Прибыль с продажи {fmt(Math.round(shownPf.profit))} ({shownPf.margin.toFixed(0)}%){shownPf.profit < 0 ? ' — в минус!' : ''}</span>}
          {drops.length > 0 && <span style={{ color: 'var(--bad)' }}>Выпадет из акций: {drops.join(', ')}.</span>}
          {gains.length > 0 && <span style={{ color: 'var(--good)' }}>Войдёт в: {gains.join(', ')}.</span>}
          {steep && <span style={{ color: 'var(--warn)' }}>Цена снижается больше чем вдвое — WB может отправить товар в «карантин цены».</span>}
          <span className="muted">Изменится сразу в кабинете {mp === 'ozon' ? 'Ozon' : 'WB'}.</span>
          <button className="btn btn-sm btn-primary" onClick={() => run(act)}>Да, {act.action === 'remove' ? 'убрать' : act.action === 'add' ? 'добавить' : 'изменить'}</button>
          <button className="btn btn-sm" onClick={() => setAct(null)}>Отмена</button>
        </>
      )}
      {act.step === 'sending' && <span className="muted">Отправляю в кабинет {mp === 'ozon' ? 'Ozon' : 'WB'}…</span>}
    </div>
  );
}
