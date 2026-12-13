/**
 * Просмотр «Распределения» на живых данных без сайта (13.12.2026): берёт последний снимок «Остатков»
 * из кэша (площадки не трогает) и таблицу «Склад», печатает предложения.
 * Запуск на сервере в копии кода: CACHE_DIR=<копия .av-cache> npx tsx --env-file=.env scripts/dist-preview.ts
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectInputs } from '../api/_lib/distribution';
import { DEFAULT_DIST_SETTINGS, distribute, proposalTitle } from '../shared/distribution';

async function main() {
  const dir = process.env.CACHE_DIR || '.av-cache';
  const D = JSON.parse(readFileSync(join(dir, 'upstream-cache.json'), 'utf8'))['fbo-stocks:v1'].data;
  const failed: string[] = [];
  const inputs = await collectInputs(D, failed);
  const r = distribute(inputs, DEFAULT_DIST_SETTINGS, {});
  console.log('снимок', D.at, '· товаров в расчёте', inputs.length, '· можно FBO', r.items.filter(i => i.fbo).length);
  for (const f of failed) console.log('! ', f);
  for (const w of r.warnings) console.log('⚠ ', w);
  for (const p of r.proposals) {
    console.log(`\n${p.small ? '[копим] ' : ''}${proposalTitle(p)} — ${p.qty} шт, ${p.weightKg} кг, срочность ${p.minDays} дн${p.cost ? `, Magic Trans ≈ ${p.cost.rub} ₽` : ''}`);
    for (const l of p.lines.slice(0, 12)) console.log(`   ${l.art}: ${l.qty} (нужно ${l.need}, ${l.rate}/дн, хватит ${l.daysLeft} дн, ${l.weightKg ?? '?'} кг)`);
    if (p.lines.length > 12) console.log(`   … ещё ${p.lines.length - 12}`);
  }
  console.log('\nНе хватает:', r.shortages.length);
  for (const s of r.shortages.slice(0, 15)) console.log(`   ${s.art} → ${s.where}: ${s.missing} шт, хватит ${s.daysLeft} дн`);
  console.log('\nНет в «Ценах»:', inputs.filter(a => !a.active?.ozon && !a.active?.wb).map(a => a.art).join(', '));
  console.log('Только на одной площадке:', inputs.filter(a => a.active && a.active.ozon !== a.active.wb).map(a => `${a.art}(${a.active!.ozon ? 'Ozon' : 'WB'})`).join(', '));
  console.log('\nТолько FBS (со спросом):');
  for (const i of r.items.filter(i => !i.fbo && i.rate.ozon + i.rate.wb >= 0.3).slice(0, 20)) console.log(`   ${i.art}: ${i.why}`);
}
main().catch(e => { console.error(e); process.exit(1); });
