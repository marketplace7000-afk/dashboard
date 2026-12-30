// Налог в марже «Цен» (30.12.2026): УСН 6 % + НДС 5 %, как в «Финансы → Налоги».
// НДС внутри цены покупателя: база × 5/105; УСН — с выручки без НДС.
import { calcOzonProfit, OZON_DEFAULTS, type OzonCalcInput } from '../src/utils/ozonProfit';
import { calcWbProfit, WB_DEFAULTS, type WbCalcInput } from '../src/utils/wbProfit';
import { usnOf, vatOf } from '../shared/finTax';

let ok = true;
const near = (name: string, a: number, b: number) => { const pass = Math.abs(a - b) < 0.01; ok &&= pass; console.log(`  ${pass ? '✓' : '✗'} ${name}: ${a.toFixed(2)}${pass ? '' : ` ≠ ${b.toFixed(2)}`}`); };

near('ставка УСН Ozon по умолчанию', OZON_DEFAULTS.usn, 6);
near('ставка НДС Ozon по умолчанию', OZON_DEFAULTS.nds, 5);
near('ставка УСН WB по умолчанию', WB_DEFAULTS.usn, 6);
near('ставка НДС WB по умолчанию', WB_DEFAULTS.nds, 5);

// Ozon: цена 1000, СПП 10 % → покупатель платит 900.
const oz: OzonCalcInput = { price: 1000, cost: 300, commission: 20, spp: 10, drr: 0, acquiring: 0, logistic: 0, storage: 0, returnBase: 0, returnRate: 0, usn: OZON_DEFAULTS.usn, nds: OZON_DEFAULTS.nds };
const o = calcOzonProfit(oz)!;
near('Ozon НДС = 900 × 5/105', o.breakdown.nds, 900 * 5 / 105);
near('Ozon УСН = (900 − НДС) × 6 %', o.breakdown.usn, (900 - 900 * 5 / 105) * 0.06);
near('Ozon налог как в «Финансах»', o.breakdown.nds + o.breakdown.usn, vatOf(900, 5) + usnOf(900, 5, 6));

// WB: цена 1000, СПП 30 % → покупатель платит 700.
const wbIn: WbCalcInput = { ...WB_DEFAULTS, retail: 1000, cost: 300, spp: 30, drr: 0, acquiring: 0, logistic: 0, storage: 0, returnBase: 0, buyout: 100 };
const w = calcWbProfit(wbIn)!;
near('WB НДС = 700 × 5/105', w.breakdown.nds, 700 * 5 / 105);
near('WB УСН = (700 − НДС) × 6 %', w.breakdown.usn, (700 - 700 * 5 / 105) * 0.06);
near('WB налог как в «Финансах»', w.breakdown.nds + w.breakdown.usn, vatOf(700, 5) + usnOf(700, 5, 6));

console.log(ok ? '\nНалог в марже: в порядке.' : '\nОШИБКА');
if (!ok) process.exit(1);
