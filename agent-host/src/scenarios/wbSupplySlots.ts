/**
 * Ловец тайм-слотов WB FBW (04.12.2026, задание владельца).
 *
 * Берёт готовый черновик поставки и ждёт, когда на одном из РАЗРЕШЁННЫХ пунктов
 * отгрузки появится доступная приёмка; как только появилась — проходит мастер
 * кабинета (пункт → дата → «Создать поставку») и останавливается.
 *
 * Как узнаём доступность: страница мастера сама спрашивает у кабинета
 * mapPickup/listPoints (JSON-RPC seller-supply.wildberries.ru) — у каждого пункта
 * есть barcodes {total, accepted} и errors[] («нет лимита», «нет дат на 30 дней»).
 * Мы только слушаем эти ответы (свой запрос не шлём). Пункт годится, если
 * errors пуст и accepted === total. Ответ бывает мимолётным (04.12 Чехов 1 был
 * «без ошибок», а карточка в кабинете уже показывала «нет лимита»), поэтому
 * решает то, что кабинет даёт сделать на следующих шагах.
 *
 * Чего агент НЕ делает никогда: не меняет товары и количество, не выбирает
 * пункт вне списка, не трогает другие черновики, не соглашается на платную
 * приёмку/незнакомые окна, не проходит капчу и не вводит пароли — стоп и сообщение.
 */
import type { Page, Response } from 'playwright-core';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export type SlotType = 'Короб' | 'Поштучная паллета' | 'Монопаллета';

export type SlotHuntParams = {
  /** ID черновика; пусто — первый (самый новый) в списке черновиков. */
  draft_id?: string;
  /** Ожидаемое общее количество товара в черновике. */
  expect_qty: number;
  /** Артикулы продавца, которые обязаны быть в черновике (и только они). */
  expect_articles: string[];
  /** Типы поставки, которые разрешены (в порядке проверки). */
  types: SlotType[];
  /** Разрешённые пункты отгрузки — точные названия из кабинета, в порядке приоритета. */
  points: string[];
  /** 'book' — создать поставку; 'dry' — дойти до последней кнопки, снять экран и остановиться. */
  mode: 'book' | 'dry';
  /** Пауза между проверками, с (минимум 45). */
  poll_sec: number;
  /** Сколько часов ловить, потом сдаться. */
  max_hours: number;
  /** Штук по артикулу (задание с сайта) — сверяются вместе с общим количеством. */
  expect_by_article?: Record<string, number>;
  /** Окно дат отгрузки YYYY-MM-DD (задание с сайта). */
  date_from?: string | null;
  date_to?: string | null;
  /** Сколько можно доплатить за приёмку на всю поставку, ₽ (0 — только бесплатная). */
  max_extra_rub?: number;
};

export const DEFAULT_SLOT_PARAMS: SlotHuntParams = {
  expect_qty: 1200,
  expect_articles: ['BOARD-JSK-X08', 'BOARD-JSK-X04'],
  types: ['Короб', 'Поштучная паллета', 'Монопаллета'],
  points: ['СЦ Подольск', 'СЦ Чехов 1', 'СЦ Чехов 2', 'СЦ Домодедово 2'],
  mode: 'dry',
  poll_sec: 25,
  max_hours: 72,
};

/** Куда агент сообщает о ходе работы (сервер дашборда или консоль). */
export type SlotReporter = {
  info(msg: string, data?: unknown): Promise<void>;
  warn(msg: string, data?: unknown): Promise<void>;
  /** true — пора остановиться (отменили из панели). */
  cancelled(): Promise<boolean>;
  /** Перед нажатием «Создать поставку»: false — задание поставили на паузу или отменили. */
  canCreate?(): Promise<boolean>;
};

export type SlotHuntResult =
  | { ok: true; created: boolean; point: string; type: SlotType; date: string; qty: number; supply_number: string | null; note: string; extra_rub?: number }
  | { ok: false; reason: string; stop_reason: 'error' | 'captcha' | 'login' | 'unknown_screen' | 'paid' | 'draft_mismatch' | 'timeout' | 'cancelled' | 'check_created' };

const BASE = 'https://seller.wildberries.ru/supplies-management';
const LOG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'logs', 'slots');

type Point = { id: number; name: string; type: string; barcodes?: { total: number; accepted: number }; errors?: string[] };

/**
 * tsx/esbuild оборачивает функции в __name(...) — внутри page.evaluate такой функции нет,
 * и любой скрипт со вложенной функцией падал «__name is not defined» (найдено 04.12 на поиске карточки).
 * Подкладываем пустышку на каждой странице вкладки.
 */
export async function prepPage(page: Page): Promise<void> {
  const shim = 'window.__name = window.__name || function (f) { return f; };';
  await page.addInitScript(shim).catch(() => {});
  await page.evaluate(shim).catch(() => {});
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Снимок экрана и текста страницы в logs/slots — чтобы разобрать любой непонятный шаг. */
/** Последний снимок страницы (путь без расширения) — служба отправляет его текст на сайт. */
export let lastSnapshot: string | null = null;

export async function snapshot(page: Page, tag: string): Promise<string> {
  mkdirSync(LOG_DIR, { recursive: true });
  const base = join(LOG_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-${tag}`);
  lastSnapshot = base;
  try { await page.screenshot({ path: `${base}.png`, fullPage: true }); } catch { /* экран не снят — текст всё равно пишем */ }
  try {
    const txt = await page.evaluate(() => document.body?.innerText ?? '');
    const html = await page.evaluate(() => document.querySelector('#app-content-id')?.outerHTML ?? document.body?.outerHTML ?? '');
    writeFileSync(`${base}.txt`, `${page.url()}\n\n${txt}`);
    writeFileSync(`${base}.html`, html.slice(0, 3_000_000));
  } catch { /* страница закрылась */ }
  return base;
}

export function looksLikeChallenge(url: string, text: string): boolean {
  const t = text.slice(0, 4000).toLowerCase();
  return /captcha|challenge/.test(url.toLowerCase()) || t.includes('вы не робот') || t.includes('доступ ограничен');
}
export const isLogin = (url: string) => url.includes('seller-auth.wildberries.ru') || url.includes('/login');

export async function bodyText(page: Page): Promise<string> {
  return page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
}

/** Клик по видимому элементу с точным текстом (последний подходящий — обычно верхний слой окна). */
async function clickText(page: Page, text: string, opts: { last?: boolean; timeout?: number } = {}): Promise<boolean> {
  const loc = page.getByText(text, { exact: true });
  const n = await loc.count();
  for (let i = 0; i < n; i++) {
    const el = opts.last ? loc.nth(n - 1 - i) : loc.nth(i);
    if (await el.isVisible().catch(() => false)) {
      await el.click({ timeout: opts.timeout ?? 10_000 });
      return true;
    }
  }
  return false;
}

async function clickButton(page: Page, name: RegExp): Promise<boolean> {
  const loc = page.getByRole('button', { name });
  const n = await loc.count();
  for (let i = n - 1; i >= 0; i--) {
    const el = loc.nth(i);
    if (await el.isVisible().catch(() => false) && await el.isEnabled().catch(() => false)) {
      await el.click({ timeout: 10_000 });
      return true;
    }
  }
  return false;
}

export type DraftItem = { barcode: string; qty: number; article: string; subject?: string };

/**
 * Состав черновика со страницы кабинета. Строка таблицы: баркод → количество → предмет → артикул продавца
 * → бренд → размер → цвет (видели 05.12). null — нет входа в кабинет.
 */
export async function readDraftItems(page: Page, draftId: string): Promise<DraftItem[] | null> {
  await page.goto(`${BASE}/drafts/draft-detail?draftNumber=${draftId}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  // Таблица грузится не сразу (после холодного старта Chrome — до минуты): ждём строку с баркодом.
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    if (isLogin(page.url())) return null;
    if (/\n\s*\d{12,14}\s*\n\s*\d+\s*\n/.test(await bodyText(page))) break;
  }
  if (isLogin(page.url())) return null;
  const lines = (await bodyText(page)).split('\n').map(norm).filter(Boolean);
  const items: DraftItem[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\d{12,14}$/.test(lines[i]) && /^\d+$/.test(lines[i + 1] ?? '')) {
      const article = lines[i + 3] ?? '';
      if (article && !/^\d{12,14}$/.test(article)) items.push({ barcode: lines[i], qty: Number(lines[i + 1]), subject: lines[i + 2], article });
    }
  }
  return items;
}

/** Проверка черновика по самому кабинету: количество, артикулы и (если задано) штук по артикулу. */
export async function checkDraft(page: Page, draftId: string, p: SlotHuntParams): Promise<string | null> {
  const items = await readDraftItems(page, draftId);
  if (items === null) return 'LOGIN';
  const total = items.reduce((a, i) => a + i.qty, 0);
  const by = new Map<string, number>();
  for (const i of items) by.set(i.article.toUpperCase(), (by.get(i.article.toUpperCase()) ?? 0) + i.qty);
  const seen = [...by.keys()];
  const want = p.expect_articles.map(a => a.toUpperCase());
  const missing = want.filter(a => !by.has(a));
  const extra = seen.filter(a => !want.includes(a));
  const qtyDiff = Object.entries(p.expect_by_article ?? {}).filter(([a, q]) => (by.get(a.toUpperCase()) ?? 0) !== q).map(([a, q]) => `${a}: ${by.get(a.toUpperCase()) ?? 0} шт вместо ${q}`);
  if (total !== p.expect_qty || missing.length || extra.length || qtyDiff.length) {
    return `черновик не совпадает: всего ${total} шт (ждали ${p.expect_qty}), артикулы ${seen.join(', ') || '—'}` +
      (missing.length ? `; нет ${missing.join(', ')}` : '') + (extra.length ? `; лишние ${extra.join(', ')}` : '') + (qtyDiff.length ? `; ${qtyDiff.join('; ')}` : '');
  }
  return null;
}

/** ID черновика: заданный или первый в списке «Черновики». */
async function resolveDraftId(page: Page, p: SlotHuntParams): Promise<string | null> {
  if (p.draft_id) return p.draft_id;
  let id: string | null = null;
  const onResp = async (r: Response) => {
    if (!r.url().includes('/draft/listDrafts')) return;
    try { const j: any = await r.json(); id = j?.result?.drafts?.[0]?.ID ?? null; } catch { /* не JSON */ }
  };
  page.on('response', onResp);
  await page.goto(`${BASE}/drafts`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  for (let i = 0; i < 20 && !id; i++) await sleep(500);
  page.off('response', onResp);
  return id;
}

/**
 * Одна проверка одного типа поставки: открыть мастер, выбрать тип, открыть карту,
 * собрать ответы listPoints/getPoints. Возвращает разрешённые пункты, которые
 * кабинет считает доступными (в порядке приоритета).
 */
export async function scanType(page: Page, draftId: string, type: SlotType, p: SlotHuntParams): Promise<{ open: Point[]; seen: Map<string, Point> }> {
  const seen = new Map<string, Point>();
  const onResp = async (r: Response) => {
    if (!/mapPickup\/(listPoints|getPoints)/.test(r.url())) return;
    try {
      const j: any = await r.json();
      for (const pt of j?.result?.points ?? []) seen.set(norm(pt.name), pt);
    } catch { /* ответ не JSON */ }
  };
  page.on('response', onResp);
  try {
    await page.goto(`${BASE}/new-supply/recommendations?draftID=${draftId}&fromDraftsList=true`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    // Ждём, пока на странице появится тип поставки, а не фиксированные 5 с.
    // Блок типов у WB иногда грузится долго или не грузится (05.12 вечер) — одна перезагрузка страницы.
    const typeEl = page.getByText(type, { exact: true }).first();
    if (!(await typeEl.waitFor({ timeout: 15_000 }).then(() => true).catch(() => false))) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
      await typeEl.waitFor({ timeout: 20_000 }).catch(() => {});
    }
    // Текст типа бывает уже на странице, но ещё не нажимается (страница дорисовывается) — вторая попытка через 3 с.
    if (!(await clickText(page, type)) && !(await sleep(3000).then(() => clickText(page, type)))) throw new Error(`не нашёл тип поставки «${type}»`);
    await sleep(700);
    if (!(await clickText(page, 'Выбрать на карте'))) throw new Error('не нашёл кнопку «Выбрать на карте»');
    // Как только любой разрешённый пункт открыт — сразу к оформлению, не дожидаясь остальных ответов.
    const isOpen = (pt?: Point) => !!pt && !(pt.errors?.length) && !!pt.barcodes && pt.barcodes.total > 0 && pt.barcodes.accepted === pt.barcodes.total;
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      if (p.points.some(n => isOpen(seen.get(n)))) break;
      if (p.points.every(n => seen.has(n)) && i > 8) break;
    }
  } finally {
    page.off('response', onResp);
  }
  const open = p.points
    .map(n => seen.get(n))
    .filter((pt): pt is Point => !!pt && !(pt.errors?.length) && !!pt.barcodes && pt.barcodes.total > 0 && pt.barcodes.accepted === pt.barcodes.total);
  return { open, seen };
}

/** Найти карточку пункта в списке слева от карты (список подгружается кусками при прокрутке). */
async function scrollListTo(page: Page, name: string): Promise<{ x: number; y: number } | null> {
  return page.evaluate(async (nm: string) => {
    const leafWith = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLElement>('*'))
      .find(x => x.childElementCount === 0 && x.innerText?.trim() === nm && x.offsetParent !== null);
    const pos = (el: HTMLElement) => { el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.x + Math.min(r.width / 2, 60), y: r.y + r.height / 2 }; };
    // Все прокручиваемые блоки, где лежат карточки пунктов (СЦ / ПФЦ / ППТ / ПВЗ).
    const lists = Array.from(document.querySelectorAll<HTMLElement>('*'))
      .filter(e => e.scrollHeight > e.clientHeight + 30 && e.clientHeight > 150
        && /auto|scroll/.test(getComputedStyle(e).overflowY)
        && /(^|\n)(СЦА?|ПФЦ|ППТ|ПВЗ) /.test(e.innerText || ''));
    for (const list of lists) {
      list.scrollTop = 0;
      await new Promise(r => setTimeout(r, 150));
      for (let i = 0; i < 200; i++) {
        const el = leafWith(list);
        if (el) { await new Promise(r => setTimeout(r, 200)); return pos(el); }
        const before = list.scrollTop;
        list.scrollTop += 350;
        await new Promise(r => setTimeout(r, 150));
        if (list.scrollTop === before) break; // конец списка
      }
    }
    const any = leafWith(document);
    return any ? pos(any) : null;
  }, name);
}

/**
 * Прокрутить список пунктов на карте до карточки с точным названием и нажать на неё.
 * Если с фильтром «Примут всю поставку» карточки нет — выключить фильтр и искать снова.
 */
/**
 * Фильтр «Пункты отгрузки» → только «СЦ». Без него для короба список забит сотнями ПВЗ и до
 * нужного СЦ не долистать (05.12 09:45 так упустили Чехов 1). Ставит галочку, только если она снята.
 */
async function onlyScFilter(page: Page): Promise<void> {
  try {
    const filter = page.locator('[data-testid="point-type-filter"]');
    if (!(await filter.count())) return;
    const label = page.getByText('Сортировочный центр', { exact: true });
    if (!(await label.isVisible().catch(() => false))) { await filter.click({ timeout: 3000 }); await label.waitFor({ timeout: 3000 }); }
    const checked = await label.evaluate((el: HTMLElement) => {
      let n: HTMLElement | null = el;
      for (let i = 0; i < 5 && n; i++, n = n.parentElement) {
        const cb = n.querySelector<HTMLInputElement>('input[type="checkbox"]');
        if (cb) return cb.checked;
      }
      return false;
    });
    if (!checked) { await label.click({ timeout: 3000 }); await sleep(1200); }
    await filter.click({ timeout: 3000 }).catch(() => {}); // закрыть выпадающий список
    await sleep(300);
  } catch (e) {
    console.warn('[slots] фильтр «только СЦ» не поставил:', (e as Error).message);
  }
}

export async function openPointCard(page: Page, name: string): Promise<boolean> {
  await onlyScFilter(page);
  for (let attempt = 0; attempt < 3; attempt++) {
    // Список мог ещё не подгрузиться — подождать, пока появятся карточки.
    for (let i = 0; i < 10; i++) {
      const ready = await page.evaluate(() => /(^|\n)(СЦА?|ПФЦ) .*\n/.test(document.body?.innerText ?? '')).catch(() => false);
      if (ready) break;
      await sleep(500);
    }
    const at = await scrollListTo(page, name);
    if (at) {
      await page.mouse.click(at.x, at.y);
      await sleep(1200);
      // Карточка открылась, если появилась кнопка «Выбрать» рядом с названием.
      const opened = await page.getByText('Выбрать', { exact: true }).count();
      if (opened) return true;
      if (await clickText(page, name).catch(() => false)) { await sleep(1000); return true; }
    }
    if (attempt === 0) {
      // Выключить «Примут всю поставку» (переключатель в левом верхнем углу карты).
      const sw = page.locator('[role="switch"], input[type="checkbox"]').first();
      const on = await sw.isChecked().catch(() => false);
      if (on) {
        await page.getByText('Примут всю поставку', { exact: true }).click().catch(() => sw.click({ force: true }).catch(() => {}));
        await sleep(3500);
      }
    } else {
      await sleep(1500);
    }
  }
  await snapshot(page, `card-not-found-${name.replace(/[^\wа-яё]+/gi, '_')}`);
  return false;
}

/** Окно с деньгами/предупреждением, которое агент сам не подтверждает. */
function paidOrWarning(text: string): string | null {
  const t = text.toLowerCase();
  if (/платн(ая|ой|ую) приёмк|платн(ая|ой|ую) приемк|стоимость приёмки|стоимость приемки|коэффициент приёмки ×|×\s?[2-9]/.test(t)) return 'кабинет показывает платную приёмку';
  return null;
}

/**
 * Шаг «Дата поставки»: выбрать первую доступную БЕСПЛАТНУЮ дату. Разметку
 * календаря 04.12 увидеть не удалось (свободных слотов не было) — поэтому
 * ищем по признакам и обязательно снимаем экран для разбора.
 */
const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

/** «18 декабря, пт» → 2026-12-18 (год — ближайший к сегодняшнему дню: календарь WB идёт через Новый год). */
export function parseCalDate(text: string, now = new Date()): string | null {
  const m = text.match(/(\d{1,2})\s+([а-яё]+)/i);
  const mi = m ? MONTHS.indexOf(m[2].toLowerCase()) : -1;
  if (!m || mi < 0) return null;
  let best: Date | null = null;
  for (const y of [now.getFullYear() - 1, now.getFullYear(), now.getFullYear() + 1]) {
    const d = new Date(Date.UTC(y, mi, Number(m[1])));
    if (!best || Math.abs(d.getTime() - now.getTime()) < Math.abs(best.getTime() - now.getTime())) best = d;
  }
  return best!.toISOString().slice(0, 10);
}

/**
 * Стоимость приёмки из ячейки календаря: «Обработка товаров Бесплатно Доставка 170% Хранение 170%» → 0;
 * «Обработка товаров ✽ 12 345 ₽ …» → 12345; коэффициент без суммы («×2») → NaN (сумма неизвестна — не берём).
 * Платную ячейку вживую ещё не видели (05.12) — разбор по подписи WB «✽ — предварительная стоимость обработки».
 */
export function acceptanceRub(cost: string): number {
  const seg = cost.split(/Доставка|Хранение/i)[0] ?? cost;
  if (/бесплатно/i.test(seg) || /[×x]\s?0(?![.,]\d)/i.test(seg)) return 0;
  const rubM = seg.match(/(\d[\d\s ]*)\s*₽/);
  if (rubM) return Number(rubM[1].replace(/[\s ]/g, ''));
  if (/[×x]\s?\d/i.test(seg)) return NaN;
  // Есть какие-то цифры без «₽» — сумму не понимаем, не берём. Пусто — бесплатная приёмка без подписи.
  return /\d/.test(seg.replace(/Обработка товаров/i, '')) ? NaN : 0;
}

async function pickDate(page: Page, p: SlotHuntParams): Promise<{ ok: true; date: string; extraRub: number } | { ok: false; why: string; paid?: boolean }> {
  // Разметка, увиденная 04.12 23:39: <td data-testid="calendar-cell-R-C" class="Calendar-cell… Calendar-cell--is-disabled…">
  //   [calendar-cell-date-R-C] «5 декабря, сб»  [calendar-cell-amount-cost-R-C] «Пока недоступно» | коэффициент.
  // Календарь рисуется не сразу — ждём ячейки до 8 с.
  await page.locator('td[data-testid^="calendar-cell-"]').first().waitFor({ timeout: 8000 }).catch(() => {});
  const cells = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('td[data-testid^="calendar-cell-"]'))
    .map(td => ({
      id: td.getAttribute('data-testid') || '',
      disabled: /is-disabled|disabled/i.test(td.className) || td.getAttribute('aria-disabled') === 'true',
      date: (td.querySelector('[data-testid^="calendar-cell-date-"]') as HTMLElement | null)?.innerText.trim() || '',
      cost: ((td.querySelector('[data-testid^="calendar-cell-amount"]') as HTMLElement | null)?.innerText || td.innerText).replace(/\s+/g, ' ').trim(),
    })));
  if (cells.length) {
    const avail = cells.filter(c => !c.disabled && c.date && !/недоступно/i.test(c.cost))
      .map(c => ({ ...c, iso: parseCalDate(c.date), rub: acceptanceRub(c.cost) }));
    if (!avail.length) { await snapshot(page, 'date-step'); return { ok: false, why: 'на шаге даты все даты «Пока недоступно» — слот ушёл раньше' }; }
    // Окно дат из задания.
    const inWindow = avail.filter(c => !c.iso || ((!p.date_from || c.iso >= p.date_from) && (!p.date_to || c.iso <= p.date_to)));
    if (!inWindow.length) {
      await snapshot(page, 'date-window');
      return { ok: false, why: `свободны только даты вне окна задания: ${avail.slice(0, 5).map(c => c.date).join('; ')}` };
    }
    // Приёмка: бесплатная или не дороже лимита задания (п.п. маржи → ₽ считает сайт).
    const limit = Math.max(0, p.max_extra_rub ?? 0);
    const fits = inWindow.filter(c => Number.isFinite(c.rub) && c.rub <= limit);
    if (!fits.length) {
      await snapshot(page, 'date-paid');
      return {
        ok: false, paid: true,
        why: `доступны только даты с платной приёмкой дороже лимита ${limit.toLocaleString('ru-RU')} ₽: ` +
          inWindow.slice(0, 5).map(c => `${c.date} — ${Number.isFinite(c.rub) ? `${c.rub.toLocaleString('ru-RU')} ₽` : c.cost}`).join('; '),
      };
    }
    // Самая ранняя подходящая дата; в один день — самая дешёвая.
    const best = [...fits].sort((a, b) => String(a.iso).localeCompare(String(b.iso)) || a.rub - b.rub)[0];
    // Нажатие на ячейку только показывает кнопку «Выбрать» внутри неё (05.12 09:46 на этом встали):
    // <button data-testid="calendar-cell-choose-date-R-C-button-secondary">Выбрать</button>.
    const rc = best.id.replace('calendar-cell-', '');
    const chooseBtn = page.locator(`[data-testid^="calendar-cell-choose-date-${rc}-button"]`).first();
    try {
      await page.locator(`td[data-testid="${best.id}"]`).hover({ timeout: 3000 }).catch(() => {});
      if (!(await chooseBtn.isVisible().catch(() => false))) await page.locator(`td[data-testid="${best.id}"]`).click({ timeout: 5000 });
      await chooseBtn.waitFor({ state: 'attached', timeout: 4000 });
      await chooseBtn.click({ timeout: 4000 }).catch(() => chooseBtn.click({ force: true, timeout: 3000 }));
    } catch {
      await snapshot(page, 'date-click');
      return { ok: false, why: `не смог нажать «Выбрать» у даты «${best.date}»` };
    }
    await sleep(1000);
    await snapshot(page, 'date-chosen'); // разметку следующих шагов ещё не видели — снимок для разбора
    return { ok: true, date: `${best.date} (${best.cost})`, extraRub: best.rub };
  }
  // Запасной путь — если WB поменял календарь.
  await snapshot(page, 'date-step');
  const r = await page.evaluate(() => {
    const isDisabled = (e: Element) => {
      const c = (e.getAttribute('class') || '').toLowerCase();
      return e.getAttribute('aria-disabled') === 'true' || (e as HTMLButtonElement).disabled
        || /disabled|inactive|unavailable|blocked|empty|other-month|outside/.test(c);
    };
    const cells = Array.from(document.querySelectorAll<HTMLElement>('[role="gridcell"], [class*="Calendar"] [class*="day" i], [class*="calendar"] [class*="day" i], [class*="Calendar"] button, [class*="calendar"] button, [class*="Date"] [class*="cell" i]'))
      .filter(e => e.offsetParent !== null && /\d/.test(e.innerText || '') && !isDisabled(e) && !e.closest('[aria-disabled="true"]'));
    const out = cells.map(e => ({ text: (e.innerText || '').replace(/\s+/g, ' ').trim(), cls: (e.getAttribute('class') || '').slice(0, 120) }));
    return out.slice(0, 40);
  });
  if (!r.length) return { ok: false, why: 'на шаге даты не нашёл ни одной доступной даты (или кабинет поменял календарь) — снимок в logs/slots' };
  // Бесплатные — те, где нет «×2…» / «₽»; если подписи «Бесплатно» есть — только они.
  const free = r.filter(c => /бесплатно/i.test(c.text) || !/×|x\d|₽/i.test(c.text));
  if (!free.length) return { ok: false, why: `доступны только платные даты: ${r.slice(0, 5).map(c => c.text).join('; ')}`, paid: true };
  const target = free[0];
  const loc = page.getByText(target.text, { exact: true }).first();
  try {
    await loc.click({ timeout: 10_000 });
  } catch {
    return { ok: false, why: `не смог нажать на дату «${target.text}»` };
  }
  await sleep(1500);
  return { ok: true, date: target.text, extraRub: 0 };
}

/** Финальная проверка перед «Создать поставку» — по тексту страницы. */
/**
 * Проверка перед «Создать поставку». С 06.12.2026 WB перенёс кнопку на шаг «Пропуска и ШК поставки»:
 * там нет ни состава, ни типа — только пункт и номер поставки. Состав черновика агент сверяет в начале
 * работы (checkDraft), поэтому здесь проверяем, что мастер идёт по НАШЕМУ черновику (draftID в адресе)
 * и в НАШ пункт (warehouseId в адресе и название на странице). Состав/тип — если страница их показывает.
 */
export function finalCheck(text: string, url: string, point: string, type: SlotType, p: SlotHuntParams, paidAllowed = false, pointId?: number): string | null {
  const t = norm(text);
  const problems: string[] = [];
  if (!t.includes(point)) problems.push(`на странице нет пункта «${point}»`);
  const draft = url.match(/[?&]draftID=([\w-]+)/i)?.[1] ?? null;
  if (p.draft_id && draft !== p.draft_id) problems.push(`мастер открыт не по нашему черновику (в адресе ${draft ?? 'нет черновика'})`);
  const wh = url.match(/[?&]warehouseId=(\d+)/i)?.[1] ?? null;
  if (pointId && wh && Number(wh) !== pointId) problems.push(`в адресе другой склад (${wh})`);
  // Шаг «Товары в поставке» / старый итог: если состав виден — он обязан совпасть.
  if (/Товары в поставке\s*\n.*\d{12,14}/s.test(text) || t.includes('Итого')) {
    const digits = t.replace(/[\s\u00a0\u202f]/g, '');
    if (!digits.includes(String(p.expect_qty))) problems.push(`на странице нет количества ${p.expect_qty}`);
    for (const a of p.expect_articles) if (!t.includes(a)) problems.push(`нет артикула ${a}`);
  }
  void type;
  const paid = paidAllowed ? null : paidOrWarning(text);
  if (paid) problems.push(paid);
  return problems.length ? problems.join('; ') : null;
}

/** Пройти мастер для найденного пункта. */
export async function book(page: Page, draftId: string, type: SlotType, point: string, p: SlotHuntParams, rep: SlotReporter, pointId?: number): Promise<SlotHuntResult | null> {
  // Карта уже открыта после scanType: найти карточку пункта, «Выбрать», «Подтвердить».
  if (!(await openPointCard(page, point))) { await rep.warn(`карточку «${point}» в списке не нашёл — попробую в следующий раз`); return null; }
  await sleep(400);
  const panel = await bodyText(page);
  if (/Нет складов хранения|нет лимита|Отсутствуют доступные даты|Пункт пока загружен/i.test(panel.slice(panel.lastIndexOf(point), panel.lastIndexOf(point) + 400))) {
    await rep.info(`«${point}»: кабинет уже пишет, что мест нет — слот ушёл`);
    return null;
  }
  if (!(await clickText(page, 'Выбрать', { last: true }))) { await rep.warn(`у «${point}» нет кнопки «Выбрать»`); await snapshot(page, 'no-select'); return null; }
  await page.getByRole('button', { name: /^Подтвердить$/ }).first().waitFor({ timeout: 5000 }).catch(() => {});
  if (!(await clickButton(page, /^Подтвердить$/))) { await rep.warn('кнопка «Подтвердить» не нажимается'); await snapshot(page, 'no-confirm'); return null; }
  // Шаг 3 «Проверьте товары и маршрут» — ждём, пока окно подтверждения закроется и пункт появится в маршруте.
  await page.getByRole('button', { name: /^Подтвердить$/ }).first().waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
  await sleep(500);
  const afterPick = await bodyText(page);
  if (!afterPick.includes(point)) { await snapshot(page, 'route-mismatch'); return { ok: false, reason: `после подтверждения в маршруте нет «${point}» — остановился`, stop_reason: 'unknown_screen' }; }
  if (!(await clickButton(page, /Дальше/))) { await snapshot(page, 'no-next'); await rep.warn('кнопка «Дальше» после выбора пункта не нажимается (возможно, слот ушёл)'); return null; }
  await page.waitForURL(/choose-date/, { timeout: 10_000 }).catch(() => {});

  // Шаг «Дата поставки».
  const d = await pickDate(page, p);
  if (!d.ok) {
    // Задание с сайта (есть лимит доплаты): платные даты дороже лимита — не стоп, а «ловим дальше».
    if (d.paid && p.max_extra_rub === undefined) return { ok: false, reason: d.why, stop_reason: 'paid' };
    await rep.warn(d.why);
    return null;
  }
  await rep.info(`выбрал дату: ${d.date}${d.extraRub ? ` · доплата за приёмку ${d.extraRub.toLocaleString('ru-RU')} ₽ (лимит ${(p.max_extra_rub ?? 0).toLocaleString('ru-RU')} ₽)` : ''}`);
  const paidAllowed = d.extraRub > 0;

  // Дальше — до страницы с «Создать поставку» (не больше 3 шагов).
  for (let i = 0; i < 4; i++) {
    const createBtn = page.getByRole('button', { name: /Создать поставку/ });
    if (await createBtn.count() && await createBtn.last().isVisible().catch(() => false)) break;
    const txt = await bodyText(page);
    const paid = paidAllowed ? null : paidOrWarning(txt);
    if (paid) { await snapshot(page, 'paid'); return { ok: false, reason: paid, stop_reason: 'paid' }; }
    if (!(await clickButton(page, /Дальше/))) break;
    // Ждём кнопку «Создать поставку» или следующий экран, а не фиксированные 3,5 с.
    await page.getByRole('button', { name: /Создать поставку/ }).last().waitFor({ timeout: 4000 }).catch(() => {});
  }
  const createBtn = page.getByRole('button', { name: /Создать поставку/ });
  if (!(await createBtn.count())) {
    const shot = await snapshot(page, 'no-create-button');
    return { ok: false, reason: `не дошёл до кнопки «Создать поставку» — незнакомый экран (снимок ${shot})`, stop_reason: 'unknown_screen' };
  }
  const finalText = await bodyText(page);
  const shot = await snapshot(page, 'before-create');
  const problem = finalCheck(finalText, page.url(), point, type, p, paidAllowed, pointId);
  if (problem) return { ok: false, reason: `финальная проверка не прошла: ${problem} (снимок ${shot})`, stop_reason: 'unknown_screen' };

  if (p.mode !== 'book') {
    return { ok: true, created: false, point, type, date: d.date, qty: p.expect_qty, supply_number: null, extra_rub: d.extraRub,
      note: `всё готово к «Создать поставку», кнопку не нажимал (снимок ${shot})` };
  }
  // Последняя проверка перед необратимым шагом: менеджер мог поставить паузу или отменить задание.
  if (rep.canCreate && !(await rep.canCreate())) {
    return { ok: false, reason: 'задание поставили на паузу или отменили — «Создать поставку» не нажимал', stop_reason: 'cancelled' };
  }
  if (!(await createBtn.last().isEnabled())) return { ok: false, reason: 'кнопка «Создать поставку» неактивна', stop_reason: 'unknown_screen' };
  const urlBefore = page.url();
  const numBefore = urlBefore.match(/[?&]supplyID=(\d{6,})/i)?.[1] ?? null;
  await createBtn.last().click({ timeout: 10_000 });
  // Ждём уход со страницы мастера (до 20 с). С 06.12 номер поставки виден ещё ДО нажатия,
  // поэтому «номер на странице» не доказывает, что поставка создана.
  await page.waitForURL(u => !/\/new-supply\//.test(String(u)), { timeout: 20_000 }).catch(() => {});
  await sleep(2000);
  const after = await bodyText(page);
  const done = await snapshot(page, 'after-create');
  const url = page.url();
  const num = url.match(/[?&]supplyID=(\d{6,})/i)?.[1] ?? numBefore ?? after.match(/(?:№|номер[^\d]{0,20})\s*(\d{6,})/i)?.[1] ?? null;
  const left = !/\/new-supply\//.test(url);
  const saysDone = /поставка создана|поставка запланирована|успешно создан/i.test(after);
  if (/ошибк|не удалось|попробуйте позже/i.test(after) && !saysDone) {
    return { ok: false, reason: `после «Создать поставку» кабинет показал ошибку — проверьте поставку${num ? ` № ${num}` : ''} в кабинете (снимок ${done})`, stop_reason: 'check_created' };
  }
  if (!left && !saysDone) {
    return { ok: false, reason: `нажал «Создать поставку», но кабинет не подтвердил создание — проверьте поставку${num ? ` № ${num}` : ''} в кабинете WB, ловля по заданию остановлена (снимок ${done})`, stop_reason: 'check_created' };
  }
  return { ok: true, created: true, point, type, date: d.date, qty: p.expect_qty, supply_number: num, extra_rub: d.extraRub, note: `снимок ${done}` };
}

/** Главный цикл ловца. Страница — вкладка Chrome агента с входом в кабинет WB. */
export async function huntWbSlots(page: Page, params: Partial<SlotHuntParams>, rep: SlotReporter): Promise<SlotHuntResult> {
  await prepPage(page);
  const p: SlotHuntParams = { ...DEFAULT_SLOT_PARAMS, ...params };
  p.poll_sec = Math.max(20, p.poll_sec); // круг ~40 с + пауза ~25 с ≈ проверка раз в минуту
  const deadline = Date.now() + p.max_hours * 3_600_000;

  const draftId = await resolveDraftId(page, p);
  if (isLogin(page.url())) return { ok: false, reason: 'нет входа в кабинет WB в Chrome агента — войдите по номеру телефона', stop_reason: 'login' };
  if (!draftId) return { ok: false, reason: 'не нашёл черновик в списке «Черновики»', stop_reason: 'draft_mismatch' };
  // После холодного старта Chrome таблица черновика грузится долго → «0 шт». Пустую таблицу перепроверяем.
  let bad = await checkDraft(page, draftId, p);
  for (let i = 0; i < 3 && bad && bad.includes('всего 0 шт'); i++) {
    await rep.warn('таблица черновика ещё не загрузилась — проверю снова через 20 с');
    await sleep(20_000);
    bad = await checkDraft(page, draftId, p);
  }
  if (bad === 'LOGIN') return { ok: false, reason: 'нет входа в кабинет WB', stop_reason: 'login' };
  if (bad) return { ok: false, reason: bad, stop_reason: 'draft_mismatch' };
  await rep.info(`черновик ${draftId} проверен: ${p.expect_qty} шт, ${p.expect_articles.join(' + ')}. Режим: ${p.mode === 'book' ? 'СОЗДАВАТЬ поставку' : 'пробный (без создания)'}. Пункты: ${p.points.join(' → ')}; типы: ${p.types.join(', ')}`);

  let round = 0;
  let badRounds = 0;
  while (Date.now() < deadline) {
    if (await rep.cancelled()) return { ok: false, reason: 'остановлено из панели', stop_reason: 'cancelled' };
    round++;
    let failedScans = 0;
    for (const type of p.types) {
      let scan: Awaited<ReturnType<typeof scanType>>;
      try {
        scan = await scanType(page, draftId, type, p);
      } catch (e) {
        const t = await bodyText(page);
        if (isLogin(page.url())) return { ok: false, reason: 'кабинет WB попросил войти заново', stop_reason: 'login' };
        if (looksLikeChallenge(page.url(), t)) return { ok: false, reason: 'WB показал проверку «не робот»', stop_reason: 'captcha' };
        await rep.warn(`проверка «${type}» не удалась: ${(e as Error).message}`);
        if (failedScans === 0) await snapshot(page, 'scan-fail');
        failedScans++;
        continue;
      }
      const status = p.points.map(n => {
        const pt = scan.seen.get(n);
        if (!pt) return `${n}: нет в списке`;
        return `${n}: ${pt.errors?.length ? pt.errors[0] : `открыт (баркоды ${pt.barcodes?.accepted}/${pt.barcodes?.total})`}`;
      }).join(' | ');
      await rep.info(`круг ${round}, ${type}: ${status}`);
      for (const pt of scan.open) {
        await rep.info(`«${pt.name}» (${type}) открыт — оформляю`);
        const res = await book(page, draftId, type, pt.name, p, rep);
        if (res) {
          if (res.ok && res.created) {
            // Сверка: черновик должен уйти из списка (поставка создана).
            await rep.info(`поставка создана: ${res.point}, ${res.date}, ${res.qty} шт, ${res.type}, № ${res.supply_number ?? 'не показан'}`);
          }
          return res;
        }
        // Слот ушёл — вернуться к карте этого типа и проверить следующий пункт.
        try { scan = await scanType(page, draftId, type, p); } catch { break; }
      }
    }
    // Кабинет не отдаёт страницу (05.12 16:47–16:57 блок «Тип поставки» не грузился) — не долбить:
    // пауза растёт 2 → 4 → 8 → 15 мин, после удачного круга — снова обычная.
    if (failedScans === p.types.length) badRounds++; else badRounds = 0;
    const backoff = badRounds ? Math.min(15, 2 ** badRounds) * 60_000 : 0;
    if (backoff) await rep.warn(`кабинет WB не отдаёт страницу ${badRounds}-й круг подряд — пауза ${backoff / 60_000} мин`);
    const wait = backoff || p.poll_sec * 1000 * (0.85 + Math.random() * 0.3);
    for (let w = 0; w < wait; w += 5000) {
      if (await rep.cancelled()) return { ok: false, reason: 'остановлено из панели', stop_reason: 'cancelled' };
      await sleep(Math.min(5000, wait - w));
    }
  }
  return { ok: false, reason: `за ${p.max_hours} ч свободного слота на разрешённых пунктах не появилось`, stop_reason: 'timeout' };
}
