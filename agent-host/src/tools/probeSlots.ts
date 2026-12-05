/**
 * Разведка мастера поставки WB (только чтение): подключается к Chrome агента,
 * открывает первый черновик → «Продолжить создание поставки» → «Дальше» →
 * тип «Короб» → «Выбрать на карте», и пишет ответы seller-supply в
 * logs/probe-slots-*.json. Поставку НЕ создаёт, пункт отгрузки НЕ подтверждает.
 * Запуск: npx tsx src/tools/probeSlots.ts
 */
import { chromium } from 'playwright-core';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const port = Number(process.env.CHROME_DEBUG_PORT) || 9222;
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'logs');

const b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const ctx = b.contexts()[0];
const caught: any[] = [];
ctx.on('response', async rs => {
  const u = rs.url();
  if (!/seller-supply\.wildberries\.ru|supplies/i.test(u)) return;
  if (/\.(js|css|png|svg|woff2?|jpg|webp)(\?|$)/.test(u)) return;
  let body = '';
  try { body = (await rs.text()).slice(0, 200000); } catch { /* тело недоступно */ }
  const h = rs.request().headers();
  caught.push({ url: u, method: rs.request().method(), status: rs.status(), req: (rs.request().postData() ?? '').slice(0, 8000),
    reqHeaderNames: Object.keys(h), body });
});
const page = await ctx.newPage();
const step = async (name: string, fn: () => Promise<unknown>) => {
  try { await fn(); console.log('ok:', name); } catch (e) { console.log('FAIL:', name, (e as Error).message.split('\n')[0]); }
  await page.waitForTimeout(3500);
};
await step('wizard', () => page.goto('https://seller.wildberries.ru/supplies-management/new-supply/recommendations?draftID='+(process.argv[2]||'f5da9f7c-af93-4315-b43d-bdb779309c24')+'&fromDraftsList=true', { waitUntil: 'domcontentloaded' }));
await page.waitForTimeout(4000);
console.log('URL:', page.url());
await step('type box', () => page.getByText('Короб', { exact: true }).click());
await step('map', () => page.getByText('Выбрать на карте', { exact: true }).click());
await page.waitForTimeout(5000);
mkdirSync(OUT, { recursive: true });
const f = join(OUT, `probe-slots-${Date.now()}.json`);
writeFileSync(f, JSON.stringify(caught, null, 1));
console.log('caught', caught.length, '→', f);
for (const c of caught) console.log(c.method, c.status, c.url.slice(0, 140), 'req:', c.req.slice(0, 300));
process.exit(0);
