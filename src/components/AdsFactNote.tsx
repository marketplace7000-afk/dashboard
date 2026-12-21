/**
 * Сверка рекламного расхода под сводкой «Цен» (21.12.2026): за какие даты считан
 * ДРР, сколько площадка потратила, сколько разнесено по товарам и сколько нет —
 * и почему. Без этой строки нераспределённый расход был невидим, а товары без
 * данных выглядели как «рекламы не было».
 */
import type { AdsFactInfo } from '../api/pricingResources';

const rub = (v: number) => `${Math.round(v).toLocaleString('ru-RU')} ₽`;
const day = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;

function Line({ label, f }: { label: string; f: AdsFactInfo | null | undefined }) {
  if (!f) return null;
  const head = `${label}, ${day(f.from)}–${day(f.to)}: `;
  if (!f.verified) {
    return <div style={{ color: 'var(--warn)' }}>{head}не сверено — {f.problems.join('; ')}. ДРР по товарам не считается.</div>;
  }
  return (
    <div>
      {head}расход {rub(f.official)}, по товарам {rub(f.allocated)}
      {f.unallocated >= 1 && <> · <span style={{ color: 'var(--warn)' }}>не распределено {rub(f.unallocated)}</span>: {f.unallocatedParts.map(p => `${p.reason} — ${rub(p.rub)}`).join('; ')}</>}
      {f.overAllocated >= 1 && <> · по товарам на {rub(f.overAllocated)} больше списаний (перерасход сверх дневного бюджета Ozon не списал)</>}
      {f.stale && <span style={{ color: 'var(--warn)' }}> · последнее сверенное окно; новое не сверено: {f.problems.join('; ')}</span>}
    </div>
  );
}

export function AdsFactNote({ d7, d30 }: { d7?: AdsFactInfo | null; d30?: AdsFactInfo | null }) {
  if (!d7 && !d30) return null;
  return (
    <div className="muted" style={{ fontSize: 'var(--sa-small)', display: 'grid', gap: 4, minWidth: 0, overflowWrap: 'anywhere' }}>
      <Line label="Реклама за 7 дн" f={d7} />
      <Line label="за 30 дн" f={d30} />
    </div>
  );
}
