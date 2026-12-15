// Проверка правил акций для «Цен» (15.12.2026): кто войдёт в акцию при цене X и с каким бустингом.
// Цифры — из живых ответов Ozon v1/actions/products и WB calendar/nomenclatures того же дня.
import { boostAt, planPromos, boostFromText, type Promo, type PromoItem } from '../shared/promos';
import { busyWindow } from '../api/_lib/promoCatalog';
import { wbDiscountFor } from '../api/_lib/promoActions';

let ok = true;
const eq = (name: string, a: unknown, b: unknown) => { const pass = JSON.stringify(a) === JSON.stringify(b); ok &&= pass; console.log(`  ${pass ? '✓' : '✗'} ${name}: ${JSON.stringify(a)}${pass ? '' : ` ≠ ${JSON.stringify(b)}`}`); };

const elastic: Promo = { id: '1977747', mp: 'ozon', title: 'Эластичный бустинг', kind: 'ELASTIC_BOOSTING', start: '2025-03-19T21:00:44Z', end: '2027-12-31T20:59:59Z', boost: 55, itemsKnown: true, elastic: true };
// Товар 1265879672: цена 22 000, порог 22 750, шкала 15 % при 22 750 → 55 % при 20 312, Ozon отдал current_boost 27,3.
const eItem: PromoItem = { promoId: '1977747', inAction: true, entryPrice: 22750, actionPrice: 22000, boostNow: 27.3, elasticHigh: 22750, elasticLow: 20312, minBoost: 15, maxBoost: 55 };
eq('эластичный: бустинг по прямой совпал с Ozon', boostAt(elastic, eItem, 22000), 27.3);
eq('эластичный: на пороге — минимальный', boostAt(elastic, eItem, 22750), 15);
eq('эластичный: ниже нижней цены — максимальный', boostAt(elastic, eItem, 19000), 55);
eq('эластичный: дороже порога — не входит', boostAt(elastic, eItem, 22800), null);

const superB: Promo = { id: '4572523', mp: 'ozon', title: 'Новогодний супербустинг', kind: 'STOCK_DISCOUNT', start: '2026-12-09T21:00:00Z', end: '2027-01-12T20:59:59Z', boost: 65, itemsKnown: true };
const sItem: PromoItem = { promoId: '4572523', inAction: false, entryPrice: 20000 };
eq('обычная акция: цена на пороге — входит с бустингом акции', boostAt(superB, sItem, 20000), 65);

const rows = planPromos([elastic, superB], [eItem, sItem], 22000);
eq('порядок: сначала больший бустинг', rows.map(r => r.promo.id), ['4572523', '1977747']);
eq('супербустинг при 22 000: не войдёт, снизить на 2000', [rows[0].fits, rows[0].gap], [false, 2000]);
eq('эластичный при 22 000: останется', [rows[1].fits, rows[1].inNow], [true, true]);
const up = planPromos([elastic, superB], [eItem, sItem], 23000);
eq('поднять цену до 23 000 — выпадет из эластичного', [up[1].inNow, up[1].fits], [true, false]);

// WB, акция РЭП 15.12: price 8369, скидка 53 %, порог planPrice 2753.
const wbP: Promo = { id: '3309', mp: 'wb', title: 'Скидки на немаркированные товары РЭП', kind: 'regular', start: '2026-12-02T14:00:00Z', end: '2027-01-10T20:59:59Z', boost: 35, itemsKnown: true, ranging: [{ rate: 1, boost: 25 }, { rate: 60, boost: 35 }] };
const wbI: PromoItem = { promoId: '3309', inAction: false, entryPrice: 2753, planDiscount: 68 };
eq('WB: цена со скидкой 3933 — не входит', boostAt(wbP, wbI, 8369 * 0.47), null);
eq('WB: цена 2753 — входит', boostAt(wbP, wbI, 2753), 35);
eq('WB: порог неизвестен (автоакция) — fits null', planPromos([wbP], [{ ...wbI, entryPrice: null }], 2000)[0].fits, null);

eq('бустинг из описания Ozon', boostFromText('• дадим акционный бустинг в поиске и категории — <b>65%</b>;'), 65);
eq('бустинг из описания «Распродажа стока»', boostFromText('•    Акционный бустинг в поиске и категории — <b>15%</b>'), 15);
eq('нет бустинга в тексте', boostFromText('Скидка 3% от предельной цены'), null);

// Окна чужих запросов (время МСК → UTC: −3 ч).
const at = (hh: number, mm: number, ss = 0) => Date.UTC(2026, 11, 15, hh - 3, mm, ss);
eq('Baloo в :43:30 — ждём', busyWindow(at(9, 43, 30)), true);
eq('слот :44:10 — свободно', busyWindow(at(9, 44, 10)), false);
eq('заявки на скидку :50:50 — ждём', busyWindow(at(9, 50, 50)), true);
eq('сверка Baloo 10:16 — ждём', busyWindow(at(10, 16, 30)), true);
eq('Мэй :56 — ждём', busyWindow(at(9, 56, 10)), true);

// Смена цены WB: база 599 990, нужна 269 995 → скидка 55 % ровно; 139 491 при базе 154 990 → 10 % = 139 491.
eq('WB скидка: ровно 55 %', wbDiscountFor(599990, 269995.5), { discount: 55, result: 269995.5 });
eq('WB скидка: округление вверх — цена не выше нужной', wbDiscountFor(1000, 333), { discount: 67, result: 330 });
eq('WB: цена выше базовой — нельзя', wbDiscountFor(1000, 1200), null);

if (!ok) { console.error('check-promos: есть ошибки'); process.exit(1); }
console.log('check-promos: ok');
