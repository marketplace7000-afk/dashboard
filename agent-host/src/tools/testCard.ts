/**
 * Проверка поиска карточки пункта на карте (только открывает карточку, «Выбрать» НЕ нажимает).
 * npx tsx src/tools/testCard.ts "СЦ Чехов 1" [Короб|Поштучная паллета|Монопаллета]
 */
import { chromium } from 'playwright-core';
import { openPointCard, prepPage } from '../scenarios/wbSupplySlots';

const name = process.argv[2] || 'СЦ Чехов 1';
const type = process.argv[3] || 'Поштучная паллета';
const b = await chromium.connectOverCDP(`http://127.0.0.1:${Number(process.env.CHROME_DEBUG_PORT) || 9222}`);
const page = await b.contexts()[0].newPage();
await prepPage(page);
await page.goto('https://seller.wildberries.ru/supplies-management/new-supply/recommendations?draftID=f5da9f7c-af93-4315-b43d-bdb779309c24&fromDraftsList=true');
await page.waitForTimeout(5000);
await page.getByText(type, { exact: true }).first().click();
await page.waitForTimeout(1500);
await page.getByText('Выбрать на карте', { exact: true }).first().click();
await page.waitForTimeout(4000);
const t0 = Date.now();
const ok = await openPointCard(page, name);
const txt = await page.evaluate(() => document.body.innerText);
const i = txt.lastIndexOf(name);
console.log('opened:', ok, 'за', Math.round((Date.now() - t0) / 1000), 'с');
console.log('карточка:', txt.slice(i, i + 300).replace(/\n+/g, ' | '));
await page.screenshot({ path: 'logs/slots/test-card.png' });
await page.close();
process.exit(0);
