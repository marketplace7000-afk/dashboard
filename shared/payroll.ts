/**
 * Раздел «Зарплата» (31.12.2026) — типы и чистый расчёт, общие для сервера, экрана и проверок.
 *
 * Суммы и проценты в коде не пишем: репозиторий открытый. Они хранятся в базе (pay_terms) и меняются в «Условиях».
 *   РОП       — оклад + % маржи после налога (WB + Ozon) × набранный KPI;
 *   менеджер  — оклад + KPI (план и маржа) + OKR, % маржи после налога своей площадки;
 *   дизайнер  — оклад + доплата за план слайдов + доплата за циклы обложки, «всё или ничего».
 * Каждый из двух показателей (план, маржа) весит 50 % KPI: высший уровень — 50 %, средний — 25 %, ниже — 0.
 * У РОПа план и маржа считаются по каждой площадке отдельно, каждая весит вдвое меньше: план — 25 % на высшем уровне
 * и 12,5 % на среднем (решение владельца 31.12.2026), маржа — 25 % только на высшем уровне (средний не считается).
 * Факт продаж — все заказы в рублях, включая товары вне плана; самовыкупы из заказов не вычитаются:
 * их учитывает финансист в своей марже (решение владельца 31.12.2026).
 */
import type { DesignerAuto } from './designerStats';
export type PayMp = 'wb' | 'ozon';
export const PAY_ROLES = ['rop', 'ozon', 'wb', 'designer'] as const;
export type PayRole = typeof PAY_ROLES[number];
export const PAY_ROLE_LABEL: Record<PayRole, string> = {
  rop: 'Руководитель отдела продаж', ozon: 'Менеджер Ozon', wb: 'Менеджер Wildberries', designer: 'Дизайнер',
};
export const MP_NAME: Record<PayMp, string> = { wb: 'Wildberries', ozon: 'Ozon' };

/** С этого месяца условия действуют; более ранние месяцы показываем как пример расчёта, согласовать их нельзя. */
export const PAY_FROM_MONTH = '2027-01';
/** Самый ранний месяц примера: раньше на сайте нет заказов из API за полный месяц. */
export const PAY_FIRST_MONTH = '2026-10';

export type ManagerTerms = { base: number; plan: number; margin: number; okrPct: number };
export type PayTerms = {
  rop: { base: number; marginPct: number };
  ozon: ManagerTerms;
  wb: ManagerTerms;
  designer: { base: number; slides: number; cycles: number; cyclesPlan: number };
  /** Средний уровень плана — от стольки процентов. */
  planMidFrom: number;
  /** Доля полного OKR, % — по набранному KPI менеджера. */
  okr: { k100: number; k75: number; k50: number; k25: number };
};
/** Пустые условия: форма полей и запасной вариант, пока условия не внесены. */
export const EMPTY_TERMS: PayTerms = {
  rop: { base: 0, marginPct: 0 },
  ozon: { base: 0, plan: 0, margin: 0, okrPct: 0 },
  wb: { base: 0, plan: 0, margin: 0, okrPct: 0 },
  designer: { base: 0, slides: 0, cycles: 0, cyclesPlan: 0 },
  planMidFrom: 90,
  okr: { k100: 100, k75: 75, k50: 50, k25: 0 },
};

/** Цифры площадки за месяц. null — данных нет. */
export type MpFacts = {
  planApproved: boolean;
  planRub: number | null; factRub: number | null;
  /** Маржа после налога и выручка из отчёта финансиста. */
  marginRub: number | null; revenue: number | null;
  /** Цели по марже из «Плана», %. */
  marginTarget: number | null; marginMid: number | null;
};
export type DesignerFacts = { slidesPlan: number | null; slidesFact: number | null; cyclesFact: number | null };
export type PayFacts = Record<PayMp, MpFacts>;

export type Level = 'full' | 'mid' | 'none';
export type PayLine = {
  key: string; label: string; goal: string; fact: string;
  level: Level | null;
  /** Набрано процентов KPI (план и маржа); null — строка не про KPI. */
  kpi: number | null;
  /** null — сумма уже вошла в другую строку (показатели РОПа). */
  amount: number | null;
  note: string;
};
export type PayCalc = { role: PayRole; lines: PayLine[]; kpi: number | null; total: number; missing: string[] };

const EPS = 1e-9;
const nf = (v: number, d = 0) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: d }).format(v);
const rubT = (v: number | null) => (v === null ? 'нет данных' : `${nf(Math.round(v))} ₽`);
const pctT = (v: number | null) => (v === null ? 'нет данных' : `${nf(v, 2)} %`);
const r0 = (v: number) => Math.round(v);

export const marginPct = (f: MpFacts): number | null =>
  f.marginRub !== null && f.revenue !== null && f.revenue > 0 ? (f.marginRub / f.revenue) * 100 : null;

export function planLevel(pct: number, midFrom: number): Level {
  return pct >= 100 - EPS ? 'full' : pct >= midFrom - EPS ? 'mid' : 'none';
}
export function marginLevel(pct: number, target: number, mid: number): Level {
  return pct >= target - EPS ? 'full' : pct >= mid - EPS ? 'mid' : 'none';
}
const KPI_OF: Record<Level, number> = { full: 50, mid: 25, none: 0 };

/** Доля полного OKR по набранному KPI (0, 25, 50, 75 или 100 %). */
export function okrShare(kpi: number, t: PayTerms['okr']): number {
  return (kpi >= 100 ? t.k100 : kpi >= 75 ? t.k75 : kpi >= 50 ? t.k50 : kpi >= 25 ? t.k25 : 0) / 100;
}

function planLine(plan: number | null, fact: number | null, t: PayTerms, label: string): { line: PayLine; level: Level | null } {
  const pct = plan !== null && plan > 0 && fact !== null ? (fact / plan) * 100 : null;
  const level = pct === null ? null : planLevel(pct, t.planMidFrom);
  let note = '';
  if (level && level !== 'full' && plan !== null && fact !== null) note = `до 100 % не хватает ${rubT(plan - fact)}`;
  return { level, line: { key: 'plan', label, goal: rubT(plan), fact: pct === null ? rubT(fact) : `${rubT(fact)} · ${nf(Math.floor(pct * 10 + EPS) / 10, 1)} %`, level, kpi: level ? KPI_OF[level] : null, amount: null, note } };
}

function marginLine(f: MpFacts, label: string, key: string): { line: PayLine; level: Level | null } {
  const pct = marginPct(f);
  const { marginTarget: tg, marginMid: md } = f;
  const level = pct === null || tg === null || md === null ? null : marginLevel(pct, tg, md);
  return { level, line: { key, label, goal: tg === null ? 'цель не задана' : `${pctT(tg)}, средняя от ${pctT(md)}`, fact: pctT(pct), level, kpi: level ? KPI_OF[level] : null, amount: null, note: '' } };
}

const base = (v: number): PayLine => ({ key: 'base', label: 'Оклад', goal: '', fact: '', level: null, kpi: null, amount: r0(v), note: '' });

/** Чего не хватает для точного расчёта площадки. */
export function mpMissing(mp: PayMp, f: MpFacts): string[] {
  const n = MP_NAME[mp], out: string[] = [];
  if (!(f.planRub !== null && f.planRub > 0)) out.push(`нет плана продаж ${n}`);
  else if (!f.planApproved) out.push(`план ${n} не утверждён`);
  if (f.factRub === null) out.push(`не прочитаны заказы ${n}`);
  if (f.marginTarget === null) out.push(`не задана цель по марже ${n}`);
  if (marginPct(f) === null) out.push(`у финансиста нет маржи ${n} за месяц`);
  return out;
}

function calcManager(role: PayMp, f: MpFacts, t: PayTerms): PayCalc {
  const m = t[role];
  const p = planLine(f.planRub, f.factRub, t, 'План продаж');
  const g = marginLine(f, 'Маржа после налога', 'margin');
  const share = (l: Level | null) => (l ? KPI_OF[l] / 50 : 0);
  p.line.amount = r0(m.plan * share(p.level));
  g.line.amount = r0(m.margin * share(g.level));
  const kpi = (p.line.kpi ?? 0) + (g.line.kpi ?? 0);
  const pct = m.okrPct * okrShare(kpi, t.okr);
  const okr: PayLine = {
    key: 'okr', label: `OKR от маржи ${MP_NAME[role]}`, goal: `до ${nf(m.okrPct, 2)} %`,
    fact: `KPI ${kpi} % → ${nf(pct, 2)} % от ${rubT(f.marginRub)}`, level: null, kpi: null,
    amount: r0(Math.max(0, f.marginRub ?? 0) * pct / 100), note: '',
  };
  return finish(role, [base(m.base), p.line, g.line, okr], kpi, mpMissing(role, f));
}

function calcRop(f: PayFacts, t: PayTerms): PayCalc {
  const sum = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
  const ps = (['ozon', 'wb'] as const).map(mp => {
    const { line, level } = planLine(f[mp].planRub, f[mp].factRub, t, `План продаж ${MP_NAME[mp]}`);
    // Перевыполнение одной площадки не закрывает недобор другой.
    return { ...line, key: `plan-${mp}`, kpi: level ? KPI_OF[level] / 2 : null };
  });
  const gs = (['ozon', 'wb'] as const).map(mp => {
    const g = marginLine(f[mp], `Маржа после налога ${MP_NAME[mp]}`, `margin-${mp}`);
    // Площадка даёт РОПу 25 % только на высшем уровне: высшая + средняя = 25 %, две средние = 0 (условия владельца и договор).
    g.line.kpi = g.level === null ? null : g.level === 'full' ? 25 : 0;
    return g.line;
  });
  const kpi = [...ps, ...gs].reduce((s, l) => s + (l.kpi ?? 0), 0);
  const margin = sum(f.wb.marginRub, f.ozon.marginRub);
  const bonus: PayLine = {
    key: 'kpi', label: 'KPI от маржи WB + Ozon', goal: `до ${nf(t.rop.marginPct, 2)} %`,
    fact: `KPI ${nf(kpi, 1)} % → ${nf(t.rop.marginPct * kpi / 100, 4)} % от ${rubT(margin)}`, level: null, kpi: null,
    amount: r0(Math.max(0, margin ?? 0) * t.rop.marginPct / 100 * kpi / 100), note: '',
  };
  return finish('rop', [base(t.rop.base), ...ps, ...gs, bonus], kpi, [...mpMissing('ozon', f.ozon), ...mpMissing('wb', f.wb)]);
}

function calcDesigner(d: DesignerFacts, t: PayTerms): PayCalc {
  const row = (key: string, label: string, plan: number | null, fact: number | null, pay: number): PayLine => {
    const ok = plan !== null && plan > 0 && fact !== null ? fact >= plan : null;
    return {
      key, label, goal: plan === null ? 'план не задан' : nf(plan), fact: fact === null ? 'не внесено' : nf(fact),
      level: ok === null ? null : ok ? 'full' : 'none', kpi: null, amount: ok ? r0(pay) : 0,
      note: ok === false ? `до плана не хватает ${nf(plan! - fact!)}` : '',
    };
  };
  const missing: string[] = [];
  if (!(d.slidesPlan !== null && d.slidesPlan > 0)) missing.push('не задан план слайдов дизайнера');
  if (d.slidesFact === null) missing.push('не внесены принятые слайды дизайнера');
  if (d.cyclesFact === null) missing.push('не внесены завершённые циклы обложек');
  return finish('designer', [
    base(t.designer.base),
    row('slides', 'Слайды', d.slidesPlan, d.slidesFact, t.designer.slides),
    row('cycles', 'Циклы обложек', t.designer.cyclesPlan, d.cyclesFact, t.designer.cycles),
  ], null, missing);
}

function finish(role: PayRole, lines: PayLine[], kpi: number | null, missing: string[]): PayCalc {
  return { role, lines, kpi, total: lines.reduce((s, l) => s + (l.amount ?? 0), 0), missing };
}

export function calcAll(f: PayFacts, d: DesignerFacts, t: PayTerms): PayCalc[] {
  return [calcRop(f, t), calcManager('ozon', f.ozon, t), calcManager('wb', f.wb, t), calcDesigner(d, t)];
}

// ─── Ответ сервера ──────────────────────────────────────────────────────────

export type PayAccess = 'owner' | 'rop' | 'self';
export type PayState = 'draft' | 'submitted' | 'approved';
export type PayAdj = { id: number; role: PayRole; amount: number; reason: string; by: string; at: number };
export type PayPerson = PayCalc & {
  name: string; adj: PayAdj[]; toPay: number;
  /** Сумма по сегодняшним данным, если она разошлась с отправленной или утверждённой. */
  liveToPay: number | null;
};
export type PayResponse = {
  ok: true; month: string; months: string[]; today: string;
  access: PayAccess; myRole: PayRole | null;
  state: PayState; trial: boolean; ended: boolean;
  submittedBy: string | null; submittedAt: number | null; approvedBy: string | null; approvedAt: number | null;
  /** Почему Дмитрий вернул расчёт. */
  comment: string;
  persons: PayPerson[]; total: number;
  designer: DesignerFacts | null;
  /** Наработка по сайту дизайнера (агент раз в сутки); null — данных нет или не видно этому человеку. */
  designerAuto: (DesignerAuto & { slidesPlan: number | null; cyclesPlan: number | null }) | null;
  /** По какое число финансист внёс месяц; null — неизвестно. */
  finDay: number | null; daysInMonth: number;
  warnings: string[];
  canEdit: boolean; canSubmit: boolean; canApprove: boolean;
};
export type PayTermsResponse = {
  ok: true; versions: { from: string; terms: PayTerms; by: string; at: number }[];
  accounts: { id: number; name: string }[]; bound: Partial<Record<PayRole, number>>;
};
