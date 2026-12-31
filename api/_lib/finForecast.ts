/**
 * Данные для прогноза по категориям во «Финансах» (31.12.2026). Расчёт — shared/finForecast.ts.
 * Новых запросов к WB и Ozon здесь нет, всё — из того, что сайт уже собирает:
 *   заказы ₽ и выручка по артикулу и месяцу — отчёт финансиста (листы ABC, plan.ts → plan_fin);
 *   категория товара                          — карточки WB и Ozon из API (РНП, rnp_item);
 *   динамика последних недель                 — заказы по дням из API (РНП);
 *   сезон рынка категории                     — «Закупки → Сезонность» (Вордстат за 2 года, агент сезонности);
 *   остатки, товар в пути, себестоимость       — «Закупки» (таблица «Склад», FBO площадок, трекер);
 *   займы и вклады                            — «Финансы → Кредиты / Инвесторы» и платёжный календарь.
 * plan_fin держит только год отчёта, поэтому месяцы по артикулам копируются в finance.sqlite (fc_art)
 * и не теряются, когда отчёт перейдёт на новый год.
 */
import { finDb, dealsCalc, loansCalc } from './finance';
import { groupOf, OTHER_GROUP } from '../../shared/finCategories';
import type { CapitalEvent, CatInput, CatMonth, CatStock, Mp } from '../../shared/finForecast';

/** Артикул для поиска категории: «-DUBL» — та же категория, что у основной карточки. */
const up = (v: unknown) => String(v ?? '').trim().toUpperCase().replace(/-DUBL$/, '');
/** Артикул для хранения: полный, иначе «X» и «X-DUBL» затёрли бы друг друга. */
const full = (v: unknown) => String(v ?? '').trim().toUpperCase();
const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);

let ready = false;
function db(): any {
  const d = finDb();
  if (!ready) {
    d.exec('CREATE TABLE IF NOT EXISTS fc_art (mp TEXT NOT NULL, month TEXT NOT NULL, article TEXT NOT NULL, rub REAL NOT NULL, rev REAL NOT NULL, PRIMARY KEY (mp, month, article))');
    ready = true;
  }
  return d;
}

/** Копия помесячных заказов по артикулам: свежий отчёт перезаписывает свои месяцы, прошлые годы остаются. */
async function articleMonths(failed: string[]): Promise<Array<{ mp: Mp; month: string; article: string; rub: number; rev: number }>> {
  const d = db();
  try {
    const { finArticleMonths } = await import('./plan');
    const r = finArticleMonths();
    if (r.error) failed.push('отчёт финансиста по артикулам: ' + r.error);
    if (r.rows.length) {
      const months = [...new Set(r.rows.map(x => `${x.mp}|${x.month}`))];
      const del = d.prepare('DELETE FROM fc_art WHERE mp = ? AND month = ?');
      const ins = d.prepare('INSERT OR REPLACE INTO fc_art (mp, month, article, rub, rev) VALUES (?, ?, ?, ?, ?)');
      d.exec('BEGIN');
      try {
        for (const k of months) { const [mp, m] = k.split('|'); del.run(mp, m); }
        for (const x of r.rows) ins.run(x.mp, x.month, full(x.article), x.rub, x.rev);
        d.exec('COMMIT');
      } catch (e) { d.exec('ROLLBACK'); throw e; }
    }
  } catch (e) { failed.push('заказы по артикулам не обновились: ' + (e as Error).message); }
  return (d.prepare('SELECT mp, month, article, rub, rev FROM fc_art').all() as any[])
    .map(r => ({ mp: r.mp as Mp, month: String(r.month), article: String(r.article), rub: Number(r.rub) || 0, rev: Number(r.rev) || 0 }));
}

/** Артикул → группа категорий. Если товар есть на WB, берём категорию WB (одна группа на обе площадки). */
async function categoryOfArticles(failed: string[]): Promise<{ of: (mp: Mp, article: string) => string; skuArt: Record<Mp, Map<string, string>> }> {
  const skuArt: Record<Mp, Map<string, string>> = { wb: new Map(), ozon: new Map() };
  try {
    const { rnpCategories, rnpItems } = await import('./rnp');
    const cats = { wb: rnpCategories('wb'), ozon: rnpCategories('ozon') };
    for (const mp of ['wb', 'ozon'] as const) for (const it of rnpItems(mp)) skuArt[mp].set(String(it.sku), up(it.article || it.sku));
    return {
      skuArt,
      of: (_mp, article) => {
        const a = up(article);
        const wb = cats.wb.get(a);
        if (wb) return groupOf('wb', wb);
        const oz = cats.ozon.get(a);
        return oz ? groupOf('ozon', oz) : OTHER_GROUP;
      },
    };
  } catch (e) {
    failed.push('категории товаров (РНП): ' + (e as Error).message);
    return { skuArt, of: () => OTHER_GROUP };
  }
}

/** Заказы ₽ по категориям за 4 последние недели и 4 до них (API, по дням) — динамика новых категорий. */
async function weeksByCat(today: string, of: (mp: Mp, a: string) => string, skuArt: Record<Mp, Map<string, string>>, failed: string[]): Promise<Map<string, { last4: number; prev4: number }>> {
  const out = new Map<string, { last4: number; prev4: number }>();
  try {
    const { rnpFactRows } = await import('./rnp');
    const to = addDays(today, -1), mid = addDays(today, -28), from = addDays(today, -56);
    const metric: Record<Mp, string> = { wb: 'wbf_order_sum', ozon: 'ordered_amount' };
    for (const mp of ['wb', 'ozon'] as const) {
      for (const r of rnpFactRows(mp, [metric[mp]], from, to)) {
        const cat = of(mp, skuArt[mp].get(String(r.sku)) ?? String(r.sku));
        const x = out.get(cat) ?? { last4: 0, prev4: 0 };
        if (r.date >= mid) x.last4 += Number(r.value) || 0; else x.prev4 += Number(r.value) || 0;
        out.set(cat, x);
      }
    }
  } catch (e) { failed.push('заказы по дням (РНП): ' + (e as Error).message); }
  return out;
}

export type ForecastInputs = {
  hist: CatMonth[]; cats: CatInput[];
  /** Себестоимость в заказах по товарам «Закупок» (null — не посчитать) и срок закупки в днях. */
  costShare: number | null; leadDays: number | null;
  failed: string[];
};

export async function forecastInputs(today: string): Promise<ForecastInputs> {
  const failed: string[] = [];
  const arts = await articleMonths(failed);
  const { of, skuArt } = await categoryOfArticles(failed);
  const histMap = new Map<string, CatMonth>();
  for (const a of arts) {
    const cat = of(a.mp, a.article);
    const k = `${cat}|${a.mp}|${a.month}`;
    const x = histMap.get(k) ?? { cat, mp: a.mp, ym: a.month, rub: 0, rev: 0 };
    x.rub += a.rub; x.rev += a.rev; histMap.set(k, x);
  }
  const hist = [...histMap.values()];

  // цена продажи за штуку по артикулу — из последнего месяца отчёта, где были заказы
  const unitPrice = new Map<string, number>();
  try {
    const { rnpFactRows } = await import('./rnp');
    const from = addDays(today, -30), to = addDays(today, -1);
    const sumBy = new Map<string, { rub: number; cnt: number }>();
    const met: Record<Mp, [string, string]> = { wb: ['wbf_order_sum', 'wbf_order_cnt'], ozon: ['ordered_amount', 'ordered_cnt'] };
    for (const mp of ['wb', 'ozon'] as const) {
      for (const r of rnpFactRows(mp, met[mp], from, to)) {
        const a = skuArt[mp].get(String(r.sku)); if (!a) continue;
        const x = sumBy.get(a) ?? { rub: 0, cnt: 0 };
        if (r.metric === met[mp][0]) x.rub += Number(r.value) || 0; else x.cnt += Number(r.value) || 0;
        sumBy.set(a, x);
      }
    }
    for (const [a, x] of sumBy) if (x.cnt > 0 && x.rub > 0) unitPrice.set(a, x.rub / x.cnt);
  } catch (e) { failed.push('цены продажи (РНП): ' + (e as Error).message); }

  // остатки и сезон — из «Закупок» (тот же расчёт, что видит закупщик)
  const stock = new Map<string, CatStock & { rate: number; costSold: number; rubSold: number }>();
  const season = new Map<string, { wb: number[]; ozon: number[] }>();
  let leadDays: number | null = null;
  try {
    const { getPurchase } = await import('./purchase');
    const p = await getPurchase();
    for (const f of p.failed) failed.push('«Закупки»: ' + f);
    leadDays = p.leadDefault || null;
    for (const s of p.seasonUsed) season.set(groupOf('wb', s.category), { wb: s.wb, ozon: s.ozon });
    for (const r of p.rows) {
      const arts = [r.key, ...r.articles].map(up);
      const cat = arts.map(a => of('wb', a)).find(c => c !== OTHER_GROUP) ?? OTHER_GROUP;
      const price = arts.map(a => unitPrice.get(a)).find(v => v && v > 0) ?? 0;
      const onHand = Math.max(0, r.stockFf + r.stockFbo), total = onHand + Math.max(0, r.transit);
      const rate = Math.max(0, r.rate.wb + r.rate.ozon);
      const x = stock.get(cat) ?? { retailRub: 0, onHandRub: 0, costRub: 0, daysOnHand: null, daysTotal: null, rate: 0, costSold: 0, rubSold: 0 };
      x.retailRub += total * price; x.onHandRub += onHand * price; x.costRub += total * (r.landedCost || 0);
      x.rate += rate * price;                                   // продажи ₽ в день
      if (price > 0 && r.landedCost > 0 && rate > 0) { x.costSold += rate * r.landedCost; x.rubSold += rate * price; }
      stock.set(cat, x);
    }
  } catch (e) { failed.push('остатки и сезон («Закупки»): ' + (e as Error).message); }

  const weeks = await weeksByCat(today, of, skuArt, failed);
  const catNames = [...new Set(hist.map(h => h.cat))];
  let costSold = 0, rubSold = 0;
  const cats: CatInput[] = catNames.map(cat => {
    const s = stock.get(cat);
    if (s) { costSold += s.costSold; rubSold += s.rubSold; }
    const st: CatStock | null = s && s.retailRub > 0 ? {
      retailRub: s.retailRub, onHandRub: s.onHandRub, costRub: s.costRub,
      daysOnHand: s.rate > 0 ? Math.round(s.onHandRub / s.rate) : null, daysTotal: s.rate > 0 ? Math.round(s.retailRub / s.rate) : null,
    } : null;
    return { cat, season: season.get(cat) ?? null, stock: st, weeks: weeks.get(cat) ?? null };
  });
  return { hist, cats, costShare: rubSold > 0 ? costSold / rubSold : null, leadDays, failed };
}

/**
 * Новые деньги: займы (по дате выдачи, полученная сумма) и вклады инвесторов (без продлений — это не новые деньги).
 * Прошлые — за последние `backMonths` месяцев: товар на них, скорее всего, ещё едет и в продажах не виден.
 */
export function capitalEvents(today: string, backMonths: number, extra: Array<{ date: string; kind: 'credit' | 'investor'; amount: number; label: string }>): { events: CapitalEvent[]; failed: string[] } {
  const failed: string[] = [];
  const from = addDays(today, -Math.round(backMonths * 30.5));
  const ev: CapitalEvent[] = [];
  const push = (date: string, kind: 'credit' | 'investor', amount: number, label: string) => {
    if (!(amount > 0) || date < from) return;
    if (ev.some(e => e.ym === date.slice(0, 7) && Math.abs(e.amount - amount) < 1 && e.kind === kind)) return;
    ev.push({ ym: date.slice(0, 7), amount, label, kind, past: date <= today });
  };
  try {
    for (const l of loansCalc() as any[]) {
      const amount = l.issued <= today ? Number(l.received) || 0 : Number(l.amount) || 0;
      push(String(l.issued), 'credit', amount, `${l.lender}${l.contract ? ` (${String(l.contract).slice(0, 40)})` : ''}`);
    }
  } catch (e) { failed.push('кредиты: ' + (e as Error).message); }
  try {
    for (const d of dealsCalc()) if (!d.fromId && d.status === 'Действует') push(d.start, 'investor', d.amount, `вклад: ${d.name}`);
  } catch (e) { failed.push('вклады инвесторов: ' + (e as Error).message); }
  for (const e of extra) push(e.date, e.kind, e.amount, e.label);
  return { events: ev.sort((a, b) => a.ym.localeCompare(b.ym)), failed };
}
