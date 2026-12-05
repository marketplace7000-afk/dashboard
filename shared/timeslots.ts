/**
 * Раздел «Таймслоты» (05.12.2026): задания на ловлю слотов поставки — общие типы сайта и агента.
 *
 * Поток: агент на Mac присылает черновики кабинета WB (ts-sync) → менеджер на сайте ставит
 * задание «ловить слот» по черновику → агент забирает задания (ts-poll), ловит и отчитывается
 * (ts-report) → поставка создана — задание закрыто, поставка видна в разделе.
 * Ozon — позже, по той же схеме (поле mp).
 */

export type TsMarketplace = 'wb' | 'ozon';
export type TsSupplyType = 'Короб' | 'Поштучная паллета' | 'Монопаллета';
export const TS_SUPPLY_TYPES: TsSupplyType[] = ['Короб', 'Поштучная паллета', 'Монопаллета'];

/** Состав черновика: баркод, количество, артикул продавца, предмет. */
export type TsDraftItem = { barcode: string; qty: number; article: string; subject?: string };

export type TsDraft = {
  mp: TsMarketplace;
  id: string;
  createdAt: string | null;
  updatedAt: string | null;
  author: string | null;
  qty: number;
  barcodes: number;
  /** null — состав ещё не прочитан агентом. */
  items: TsDraftItem[] | null;
  seenAt: number;
};

/**
 * Статусы задания:
 *  active      — ловит;
 *  paused      — на паузе (менеджер);
 *  booking     — слот пойман, агент оформляет;
 *  need_human  — стоп, нужен человек (капча, вход в WB, черновик изменился…); агент повторит через 30 мин;
 *  done        — поставка создана (или слот пойман в режиме «только сообщить»);
 *  cancelled   — отменено менеджером;
 *  failed      — не получилось (черновик пропал и т.п.).
 */
export type TsStatus = 'active' | 'paused' | 'booking' | 'need_human' | 'done' | 'cancelled' | 'failed';
export const TS_OPEN: TsStatus[] = ['active', 'booking', 'need_human'];

export type TsParams = {
  /** Пункты отгрузки по приоритету (точные названия с карты WB). */
  points: string[];
  types: TsSupplyType[];
  /** Окно дат отгрузки, YYYY-MM-DD (необязательно). */
  dateFrom?: string | null;
  dateTo?: string | null;
  /** Сколько процентных пунктов маржи готовы отдать за платную приёмку. 0 — только бесплатная. */
  marginPp: number;
  /** book — сразу создать поставку; notify — дойти до кнопки «Создать поставку» и сообщить. */
  mode: 'book' | 'notify';
};

/** Пересчёт «п.п. маржи → рубли» по составу черновика (считает сайт, агент получает готовый лимит). */
export type TsBudget = {
  marginPp: number;
  /** Сколько можно доплатить за приёмку на всю поставку, ₽. */
  maxExtraRub: number;
  /** Стоимость поставки по цене, от которой считается маржа, ₽. */
  baseRub: number;
  perArticle: { article: string; qty: number; price: number | null; marginPct: number | null; marginFloorPct: number | null }[];
  /** Артикулы без цены в расчёте «Цен» — для них лимит не посчитан. */
  missing: string[];
};

/**
 * Лимит доплаты: доля маржи считается от цены продажи, поэтому
 * «−X п.п.» = X % от выручки поставки. Артикулы без цены дают 0 ₽.
 */
export function tsBudget(items: TsDraftItem[], prices: Map<string, { price: number | null; marginPct: number | null }>, marginPp: number): TsBudget {
  const pp = Math.max(0, Math.min(50, Number(marginPp) || 0));
  const byArt = new Map<string, number>();
  for (const it of items) byArt.set(it.article.toUpperCase(), (byArt.get(it.article.toUpperCase()) ?? 0) + (Number(it.qty) || 0));
  let base = 0;
  const missing: string[] = [];
  const perArticle: TsBudget['perArticle'] = [];
  for (const [article, qty] of byArt) {
    const p = prices.get(article);
    const price = p?.price && p.price > 0 ? p.price : null;
    if (price === null) missing.push(article); else base += price * qty;
    const m = p?.marginPct ?? null;
    perArticle.push({ article, qty, price, marginPct: m, marginFloorPct: m === null ? null : Math.round((m - pp) * 10) / 10 });
  }
  return { marginPp: pp, maxExtraRub: Math.floor(base * pp / 100), baseRub: Math.round(base), perArticle, missing };
}

/** Что агент знает о задании (ответ ts-poll). */
export type TsAgentHunt = {
  id: number;
  mp: TsMarketplace;
  draftId: string;
  status: TsStatus;
  expect: { qty: number; articles: Record<string, number> };
  params: TsParams;
  maxExtraRub: number;
};

/** Клетка «пункт × тип» по последнему кругу. */
export type TsCell = { point: string; type: TsSupplyType; open: boolean; note: string };

/** Отчёт агента по заданию (ts-report). */
export type TsReport = {
  huntId: number;
  /** Круг закончен — обновить матрицу и счётчики. */
  round?: { cells: TsCell[]; ms: number };
  events?: { level: 'info' | 'warn' | 'error'; kind: string; text: string; data?: unknown }[];
  /** Смена статуса агентом: booking / need_human / done / failed / active (вернулся к ловле). */
  status?: TsStatus;
  statusNote?: string;
  result?: { point: string; type: string; date: string; qty: number; supplyNumber: string | null; extraRub: number | null; note: string };
};

/** Подпись статуса для экрана. */
export const TS_STATUS_LABEL: Record<TsStatus, string> = {
  active: 'Ловит', paused: 'На паузе', booking: 'Оформляет поставку', need_human: 'Нужен человек',
  done: 'Готово', cancelled: 'Отменено', failed: 'Не получилось',
};

/** Разрешённые СЦ по умолчанию (решение владельца 04.12.2026). */
export const TS_DEFAULT_POINTS = ['СЦ Подольск', 'СЦ Чехов 1', 'СЦ Чехов 2', 'СЦ Домодедово 2'];

/** Агент на связи, если отчитывался не позже 5 минут назад. */
export const TS_ALIVE_MS = 5 * 60_000;
