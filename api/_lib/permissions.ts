/**
 * Права разделов на сервере.
 *
 * Галочки разделов в «Доступах» раньше только прятали пункты меню: сервер
 * различал «весь кабинет» и «только Склад», поэтому менеджер с одними
 * «Отзывами» мог напрямую вызвать /api/ads2/action и поменять ставки, или
 * через прокси Ozon — цены (прожарка 20.10.2026).
 *
 * Правило: владелец может всё. Остальным
 *   - ИЗМЕНЕНИЯ (POST/PUT/PATCH/DELETE) — только в разделах, которые им открыты;
 *   - чтение — открыто по-прежнему, кроме разделов с личными данными покупателей
 *     (отзывы, чаты) и пульта агентов: их видно только с нужной галочкой;
 *   - запись в кабинеты площадок через прокси /wb, /ozon, /ozon-perf — только
 *     владельцу: интерфейс сотрудников такие запросы не шлёт вовсе.
 * Чтения у площадок Ozon часто идут методом POST (v1/analytics/data и т.п.),
 * поэтому в прокси POST считаем записью по словам в пути; PUT/PATCH/DELETE — всегда.
 */
import type { AuthUser, Section } from './sklad/users';

export type Denied = { reason: string };

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Путь прокси, который меняет что-то в кабинете площадки. */
const PROXY_WRITE = /(^|\/)(import|upload|update|set|delete|remove|archive|unarchive|activate|deactivate|start|pause|stop|answer|send|create|edit|budget|bids?|cpm|save|apply|cancel)(\/|$|[-_?])/i;

/** Какие разделы дают право на изменения в секции API. null — запись свободна всем, кто вошёл. */
function writeSections(section: string, sub: string): Section[] | null | 'owner' {
  switch (section) {
    case 'ads2':
      if (sub === 'competitors') return ['competitors', 'ads'];
      if (sub === 'signals') return ['rnp', 'prices', 'ads'];
      return ['ads'];
    case 'ads-advisor':
      return ['ads'];
    case 'repricer': case 'discounts': case 'promos':
      return ['prices'];
    case 'costs': case 'settings':
      return ['settings'];
    case 'rnp':
      return ['rnp'];
    case 'fbo':
      // «Распределение и поставки» (13.12.2026) — создаёт поставки: по галочке «Поставки и таймслоты».
      if (sub === 'dist') return ['timeslots'];
      return ['fbo'];
    case 'plan':
      return ['plan'];
    case 'agents':
      return ['collectors'];
    case 'timeslots':
      return ['timeslots'];
    case 'reviews': case 'wb-answer':
      return ['reviews', 'chats'];
    case 'wb': case 'ozon': case 'ozon-perf':
      return 'owner';
    default:
      return null;     // ui-state, ai-чат и прочее общее
  }
}

/** Какие разделы нужны, чтобы читать секцию. null — читать может любой, кто вошёл. */
function readSections(section: string, sub = ''): Section[] | null {
  switch (section) {
    // «Распределение и поставки» (13.12.2026) — та же галочка, что «Таймслоты».
    case 'fbo': return sub === 'dist' ? ['timeslots'] : null;
    case 'reviews': return ['reviews', 'chats', 'collectors'];
    case 'agents': return ['collectors'];
    // «Таймслоты» (05.12.2026): задания на ловлю слотов — видны только с галочкой.
    case 'timeslots': return ['timeslots'];
    default: return null;
  }
}

/**
 * Можно ли этому пользователю сделать запрос. `rest` — путь после секции
 * (для прокси — путь у площадки). Возвращает причину отказа или null.
 */
export function checkSectionAccess(user: AuthUser, section: string, rest: string[], method: string): Denied | null {
  if (user.role === 'owner') return null;
  const has = (list: Section[]) => list.some(s => user.sections.includes(s));
  const m = method.toUpperCase();

  // «Ведение карточек» — только владелец: и чтение, и запись. Галочки в «Доступах» для раздела нет.
  if (section === 'cards') return { reason: 'Доступно только владельцу' };
  // «Финансы» (19.11.2026) — деньги, долги, инвесторы. С 29.12.2026 владелец открывает раздел
  // галочкой «Финансы» в «Доступах»: с ней — чтение и запись, без неё — ничего.
  if (section === 'finance') return has(['finance']) ? null : { reason: 'Нет доступа к этому разделу — попросите владельца открыть его в «Доступах»' };
  // «Закупки» (19.11.2026) — суммы закупок и деньги: только владелец (решение владельца — пока только админский вход).
  if (section === 'purchase') return { reason: 'Доступно только владельцу' };
  // «Скидки» (17.12.2026) — агент поиска скидок для закупки: только владелец, и чтение, и запись.
  if (section === 'deals') return { reason: 'Доступно только владельцу' };

  // «Зарплата» (31.12.2026): доступ не по галочке, а по привязке учётки к роли — проверяет api/_lib/payroll.ts
  // (РОП видит всех, остальные только себя, без привязки — отказ).
  if (section === 'payroll') return null;

  if (section === 'wb' || section === 'ozon' || section === 'ozon-perf') {
    // У WB первый сегмент — scope (prices, promotion…), сам путь дальше.
    const path = (section === 'wb' ? rest.slice(1) : rest).join('/');
    if (m === 'PUT' || m === 'PATCH' || m === 'DELETE' || (m === 'POST' && PROXY_WRITE.test(path))) {
      return { reason: 'Изменения в кабинете площадки доступны только владельцу' };
    }
    return null;
  }

  if (WRITE_METHODS.has(m)) {
    const need = writeSections(section, rest[0] ?? '');
    if (need === 'owner') return { reason: 'Доступно только владельцу' };
    if (need && !has(need)) return { reason: 'Нет доступа к этому разделу — попросите владельца открыть его в «Доступах»' };
    return null;
  }

  const need = readSections(section, rest[0] ?? '');
  if (need && !has(need)) return { reason: 'Нет доступа к этому разделу — попросите владельца открыть его в «Доступах»' };
  return null;
}
