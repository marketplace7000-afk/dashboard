/**
 * Раздел «Остатки» (13.12.2026): три вкладки по решению владельца —
 *   «Остатки» (Fbo.tsx), «Распределение» (Distribution.tsx), «Поставки и таймслоты» (Timeslots.tsx, раньше — свой пункт меню).
 * Две последние — по галочке «Поставки и таймслоты» в «Доступах» (ключ раздела 'timeslots'); сервер проверяет то же.
 * Ссылка сразу на вкладку: #fbo-dist, #fbo-slots.
 */
import { useState } from 'react';
import { Fbo } from './Fbo';
import { Distribution } from './Distribution';
import { Timeslots } from './Timeslots';

type Tab = 'stock' | 'dist' | 'slots';

export function Ostatki({ canSupply }: { canSupply: boolean }) {
  const [tab, setTab] = useState<Tab>(() => !canSupply || typeof location === 'undefined' ? 'stock'
    : location.hash.startsWith('#fbo-dist') ? 'dist' : location.hash.startsWith('#fbo-slots') ? 'slots' : 'stock');
  const t = canSupply ? tab : 'stock';
  return (
    <div className="ost">
      {canSupply && (
        <div className="fbo-seg ost-tabs" role="tablist" aria-label="Вкладки раздела">
          <button role="tab" aria-pressed={t === 'stock'} aria-selected={t === 'stock'} onClick={() => setTab('stock')}>Остатки</button>
          <button role="tab" aria-pressed={t === 'dist'} aria-selected={t === 'dist'} onClick={() => setTab('dist')}>Распределение</button>
          <button role="tab" aria-pressed={t === 'slots'} aria-selected={t === 'slots'} onClick={() => setTab('slots')}>Поставки и таймслоты</button>
        </div>
      )}
      {t === 'stock' && <Fbo />}
      {t === 'dist' && <Distribution />}
      {t === 'slots' && <Timeslots />}
    </div>
  );
}
