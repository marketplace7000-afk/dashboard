/**
 * Сценарий payout_dates — «даты выплат из кабинетов» для раздела «Финансы» (28.12.2026, просьба владельца:
 * «агент проверяет, какие даты выплат проставлены в кабинете Ozon и WB, и ставит выплаты по ним»).
 *
 * Только чтение: открываем ОДНУ страницу кабинета и ловим ответ, который запрашивает сама страница.
 * Своих запросов не делаем, ничего не нажимаем (кабинет WB с запросами «не от страницы» не дружит, см. «Скидки»).
 *   • Ozon: /app/finances/balance → /api/site/seller-finance/drawers/payment: nearestPayment { date, amount, period }.
 *   • WB:   /payment-history/active → /ns/api/seller-balance/v1/payments: заявки { id, status processing|approved,
 *           createDT (дата заявки), updateDT (для approved — дата оплаты банком), totalAmount, currency }.
 *           Этот ответ есть только у российского кабинета (ИП); у кабинета WB Китай страница зовёт другой адрес —
 *           значит, в профиле агента выбран не тот продавец: стоп с понятной причиной, сами не переключаем.
 * Капча / нет входа — стоп с паузой площадки (общее правило агентов).
 */
import type { Page, Response } from 'playwright-core';
import { SCENARIO_STAGES, type AgentSettings, type AgentTask } from '../../../shared/agents';
import * as api from '../api';
import { newPage, sleep, randBetween, looksLikeChallenge } from '../chrome';

const STAGES = SCENARIO_STAGES.payout_dates;
const stage = (i: number, message: string) => ({ stage: STAGES[i].stage, stage_index: i + 1, stages_total: STAGES.length, message });

const SRC = {
  ozon: { url: 'https://seller.ozon.ru/app/finances/balance', want: /\/api\/site\/seller-finance\/drawers\/payment/, home: /^https:\/\/seller\.ozon\.ru\/app\//, name: 'Ozon' },
  wb: { url: 'https://seller.wildberries.ru/payment-history/active', want: /\/ns\/api\/seller-balance\/v1\/payments/, home: /^https:\/\/seller\.wildberries\.ru\//, name: 'WB' },
} as const;
const WB_CHINA = /\/sup-balance\/api\/v1\/payout-history/;

export async function runPayoutDates(task: AgentTask, settings: AgentSettings): Promise<void> {
  const mp = task.params.marketplace === 'wb' ? 'wb' : 'ozon';
  const src = SRC[mp];
  const page: Page = await newPage();
  let got: unknown = null; let china = false;
  const onResp = (r: Response) => {
    const u = r.url();
    if (mp === 'wb' && WB_CHINA.test(u)) china = true;
    if (!src.want.test(u) || r.status() !== 200) return;
    void r.json().then(j => { got = j; }).catch(() => { /* не JSON — ждём следующего */ });
  };
  page.on('response', onResp);
  try {
    await api.progress(task.id, stage(0, `Открываю кабинет ${src.name}`), true);
    await sleep(randBetween(settings.page_pause_ms));
    await page.goto(src.url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    for (let i = 0; i < 60 && !got; i++) await sleep(1000);   // ответ приходит за 2–6 с
    if (!got && !china) {   // не пришёл за минуту — одна перезагрузка, не больше (правило диспетчера API)
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(e => api.log(task.id, 'warn', `перезагрузка не удалась: ${(e as Error).message.slice(0, 120)}`));
      for (let i = 0; i < 40 && !got; i++) await sleep(1000);
    }
    const url = page.url();
    const text = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 4000)).catch(() => '');
    if (looksLikeChallenge(url, text)) {
      await api.fail(task.id, { error: `${src.name} показал проверку «не робот» — стоп`, retryable: false, pause: { marketplace: mp, reason: 'captcha' } });
      return;
    }
    if (!src.home.test(url)) {
      await api.fail(task.id, { error: `Нет входа в кабинет ${src.name} в профиле агента (открылось ${url.slice(0, 80)}). Войдите один раз в окне Chrome агента.`, retryable: false, pause: { marketplace: mp, reason: 'login_required' } });
      return;
    }
    if (!got) {
      const why = china ? 'в кабинете WB агента выбран продавец «WB Китай» — нужно переключить на ИП Алешко (вверху справа)'
        : `страница ${src.name} не отдала данные о выплатах (ждал минуту и перезагрузил)`;
      await api.fail(task.id, { error: why, retryable: false });   // повтор — в следующей ячейке расписания
      return;
    }
    await api.progress(task.id, stage(1, 'Отправляю даты выплат'), true);
    const r = await api.payoutDatesIngest({ marketplace: mp, data: got });
    if (!r) { await api.fail(task.id, { error: 'дашборд не принял даты выплат', retryable: true }); return; }
    await api.complete(task.id, r.summary);
  } finally {
    page.off('response', onResp);
    await page.close().catch(() => {});
  }
}
