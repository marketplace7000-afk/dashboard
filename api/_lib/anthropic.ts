/**
 * Серверный helper для Anthropic API.
 * Ключ — только в env (ANTHROPIC_API_KEY), никогда не попадает в браузер.
 *
 * Используется из api/route.ts (секция /api/ai/*).
 */

import { logAiUsage, calcCost } from './aiUsage';
import { modelFor, areaForAgent } from './aiModels';
import { DEFAULT_AI_MODELS, CLAUDE_AI_MODELS } from '../../shared/aiModels';
import { getSettings } from './settings';

// Anthropic гео-блокирует РФ-IP (403 "Request not allowed"). На московском
// сервере вызываем не напрямую, а через релей на не-РФ хосте (наш Vercel):
//   ANTHROPIC_PROXY_URL = https://<app>.vercel.app/api/anthropic-relay
//   RELAY_SECRET        = общий секрет (валидируется релеем)
// Если ANTHROPIC_PROXY_URL не задан — бьём в Anthropic напрямую (локалка/Vercel).
const ANTHROPIC_DIRECT_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_PROXY_URL = (process.env.ANTHROPIC_PROXY_URL || '').trim();
const ANTHROPIC_URL = ANTHROPIC_PROXY_URL || ANTHROPIC_DIRECT_URL;
// Модель по умолчанию — ANTHROPIC_DEFAULT_MODEL в .env сервера (ниже запасное значение).
//
// ⚠ Если в env лежит мусор типа "# claude-sonnet-4-6" (так Vercel записывает
// значения с # как часть значения, а не комментарий) — Anthropic вернёт 404
// "model: # claude-sonnet-4-6". Поэтому жёстко санитизируем: убираем '#' и пробелы.
function sanitizeModel(raw: string | undefined): string {
  if (!raw) return '';
  return raw.replace(/^#+\s*/, '').replace(/\s+/g, '').trim();
}
// Запасная модель для вызовов без раздела. Обычно модель выбирается по разделу —
// «Настройки» → «Модели ИИ» (api/_lib/aiModels.ts).
const DEFAULT_MODEL = sanitizeModel(process.env.ANTHROPIC_DEFAULT_MODEL) || 'claude-opus-5-5';
// Проверка ключа — самой дешёвой моделью: ей нужен один токен, качество не важно.
const PING_MODEL = sanitizeModel(process.env.ANTHROPIC_PING_MODEL) || 'claude-haiku-5-5';
/**
 * У поколения 5 размышления включены всегда и расходуют тот же max_tokens, что и ответ.
 * Короткий лимит (1100 у советов) обрезал бы JSON посреди строки. Платим только за
 * реально сгенерированное, поэтому запас лимита ничего не стоит.
 */
const GEN5_MIN_MAX_TOKENS = 8000;


/** Модели, которые ещё принимают temperature (поколение 4 и раньше). */
export function supportsTemperature(model: string): boolean {
  // Haiku 5.5 тоже отвечает 400 на нестандартную temperature.
  return !/claude-(sonnet|opus|haiku)-5|fable|mythos/i.test(model);
}

/** Модели с параметром effort (поколение 5; Haiku 4.5 его не принимает). */
export function supportsEffort(model: string): boolean {
  return /claude-(sonnet|opus|haiku)-5|fable|mythos/i.test(model);
}

/**
 * Запрос к Anthropic/релею с повтором при СЕТЕВОЙ ошибке (не при ответе 4xx/5xx).
 * 04.10.2026: с сервера Timeweb до IP Vercel часть соединений не устанавливается
 * (из 8 попыток curl 2 — таймаут соединения), Node отдаёт «fetch failed». Повтор
 * через 1,5 и 4 с делает вызов надёжным. Ответ модели может идти до минуты,
 * поэтому общий таймаут не ставим — только повторяем, если соединение не открылось.
 */
async function fetchRelay(url: string, init: RequestInit, attempts = 4): Promise<Response> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetch(url, init);
    } catch (e) {
      last = e;
      if (i < attempts - 1) await new Promise(r => setTimeout(r, [1500, 4000, 8000][i] ?? 8000));
    }
  }
  throw last;
}

export type ImageBlock = {
  type: 'image';
  source: { type: 'base64'; media_type: string; data: string }
        | { type: 'url'; url: string };
};
export type TextBlock = { type: 'text'; text: string; cache_control?: { type: 'ephemeral'; ttl?: '5m' | '1h' } };
export type ContentBlock = TextBlock | ImageBlock;

export type Message = {
  role: 'user' | 'assistant';
  content: string | ContentBlock[];
};

export type AnthropicOptions = {
  model?: string;
  system?: string | TextBlock[];
  messages: Message[];
  max_tokens?: number;
  temperature?: number;
  /**
   * Сколько модель «думает» перед ответом (output_config.effort). У поколения 5 размышления
   * включены по умолчанию (effort high) и оплачиваются как выходные токены, даже когда текст
   * размышлений не возвращается. Модели без поддержки (Haiku 4.5 и старше) — параметр не шлём.
   */
  effort?: 'low' | 'medium' | 'high';
  /** Метка агента для учёта трат (card-audit, insights, chat, и т.д.). */
  agent?: string;
};

export class AnthropicError extends Error {
  status: number;
  body: string;
  constructor(status: number, body: string) {
    super(`Anthropic ${status}: ${body.slice(0, 300)}`);
    this.status = status;
    this.body = body;
  }
}

// ─── GPT (OpenAI) — эксперимент 11.12.2026 ─────────────────────────────────
// Модель с именем gpt-… идёт не в Anthropic, а в OpenAI Responses API через мост
// на Vercel (OpenAI, как и Anthropic, не обслуживает РФ-адреса):
//   OPENAI_PROXY_URL    = https://avtovibe-support.vercel.app/api/openai
//   OPENAI_RELAY_SECRET = секрет моста (RELAY_SECRET бота поддержки)
// Ключ OpenAI лежит только в Vercel. Если GPT не ответил (ключа ещё нет, кончились
// деньги, сбой) — тот же запрос уходит в Claude модели раздела по умолчанию,
// чтобы черновики и советы не останавливались. В учёт пишется модель, которая
// реально ответила.

export const isGptModel = (m: string | undefined) => /^gpt-/i.test(String(m || ''));
const OPENAI_PROXY_URL = (process.env.OPENAI_PROXY_URL || '').trim();
const OPENAI_RELAY_SECRET = (process.env.OPENAI_RELAY_SECRET || '').trim();
let openAiWarnedAt = 0;
/** После отказа GPT (нет ключа, нет денег, мост лёг) 10 минут сразу идём в Claude, не тратя время на заведомо неудачный запрос. */
let gptDownUntil = 0;
const GPT_PAUSE_MS = 10 * 60_000;

function blocksText(c: string | ContentBlock[] | undefined): string {
  if (!c) return '';
  if (typeof c === 'string') return c;
  return c.map((b: any) => (b?.type === 'text' ? b.text : '')).filter(Boolean).join('\n\n');
}

/** Сообщение в формате Anthropic → элемент input OpenAI Responses. */
export function toOpenAiMessage(m: Message): any {
  if (m.role === 'assistant') return { role: 'assistant', content: blocksText(m.content) };
  if (typeof m.content === 'string') return { role: 'user', content: m.content };
  const parts = m.content.map((b: any) => {
    if (b?.type === 'text') return { type: 'input_text', text: b.text };
    if (b?.type === 'image') {
      const url = b.source?.type === 'url' ? b.source.url : `data:${b.source?.media_type};base64,${b.source?.data}`;
      return { type: 'input_image', image_url: url };
    }
    if (b?.type === 'document' && b.source?.type === 'base64') {
      return { type: 'input_file', filename: 'file.pdf', file_data: `data:${b.source.media_type};base64,${b.source.data}` };
    }
    return null;
  }).filter(Boolean);
  return { role: 'user', content: parts };
}

/**
 * Запрос в GPT. Ответ приводится к виду Anthropic (content[].text, usage.input_tokens
 * без кэша + cache_read_input_tokens, stop_reason), чтобы остальной код не знал разницы.
 * null — GPT недоступен, надо идти в Claude.
 */
async function callOpenAi(opts: AnthropicOptions, model: string): Promise<{ text: string; raw: any } | null> {
  if (!OPENAI_PROXY_URL || !OPENAI_RELAY_SECRET) {
    if (Date.now() - openAiWarnedAt > 3600_000) {
      openAiWarnedAt = Date.now();
      console.warn('[openai] мост не настроен (OPENAI_PROXY_URL / OPENAI_RELAY_SECRET) — отвечает Claude');
    }
    return null;
  }
  if (Date.now() < gptDownUntil) return null;
  const system = blocksText(opts.system as any);
  const body: any = {
    model,
    ...(system ? { instructions: system } : {}),
    input: opts.messages.map(toOpenAiMessage),
    // Размышления GPT тоже тратят этот лимит — даём тот же запас, что поколению 5 Claude.
    max_output_tokens: Math.max(opts.max_tokens ?? 1024, GEN5_MIN_MAX_TOKENS),
    ...(opts.effort ? { reasoning: { effort: opts.effort } } : {}),
    store: false,
  };
  const headers = { 'content-type': 'application/json', 'x-relay-secret': OPENAI_RELAY_SECRET };
  let r: Response;
  let text: string;
  try {
    r = await fetchRelay(OPENAI_PROXY_URL, { method: 'POST', headers, body: JSON.stringify(body) });
    text = await r.text();
    if (r.status === 400 && body.reasoning && /reasoning|effort/i.test(text)) {
      delete body.reasoning;
      r = await fetchRelay(OPENAI_PROXY_URL, { method: 'POST', headers, body: JSON.stringify(body) });
      text = await r.text();
    }
  } catch (e) {
    console.warn(`[openai] мост недоступен (${model}), отвечает Claude: ${(e as Error)?.message ?? e}`);
    gptDownUntil = Date.now() + GPT_PAUSE_MS;
    return null;
  }
  if (!r.ok) {
    console.warn(`[openai] ${r.status} (${model}), отвечает Claude: ${text.slice(0, 300)}`);
    // 400 — не принят именно этот запрос; остальное (ключ, деньги, лимит, сбой) — пауза на всех.
    if (r.status !== 400) gptDownUntil = Date.now() + GPT_PAUSE_MS;
    logAiUsage({
      agent: opts.agent || 'unknown', model,
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
      costUsd: 0, costRub: 0, errorStatus: r.status,
    });
    return null;
  }
  let json: any;
  try { json = JSON.parse(text); } catch { console.warn(`[openai] не JSON (${model}), отвечает Claude`); return null; }

  const out = (Array.isArray(json?.output) ? json.output : [])
    .filter((o: any) => o?.type === 'message')
    .flatMap((o: any) => (Array.isArray(o.content) ? o.content : []))
    .filter((c: any) => c?.type === 'output_text')
    .map((c: any) => String(c.text ?? ''))
    .join('\n')
    .trim();
  const u = json?.usage || {};
  const cached = u.input_tokens_details?.cached_tokens ?? 0;
  const usage = {
    input_tokens: Math.max(0, (u.input_tokens ?? 0) - cached),
    output_tokens: u.output_tokens ?? 0,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  };
  const stop_reason = json?.status === 'incomplete'
    ? (json?.incomplete_details?.reason === 'max_output_tokens' ? 'max_tokens' : 'incomplete')
    : 'end_turn';
  if (!out && stop_reason !== 'max_tokens') {
    console.warn(`[openai] пустой ответ (${model}, ${json?.status}), отвечает Claude`);
    return null;
  }
  const { costUsd, costRub } = calcCost(model, usage);
  logAiUsage({
    agent: opts.agent || 'unknown', model,
    inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
    cacheReadTokens: cached, cacheCreateTokens: 0,
    costUsd, costRub,
  });
  return { text: out, raw: { ...json, model, content: [{ type: 'text', text: out }], usage, stop_reason } };
}

export async function callAnthropic(opts: AnthropicOptions): Promise<{ text: string; raw: any }> {
  // Модель раздела по выбору владельца; явная модель в вызове — только у служебных случаев.
  const area = areaForAgent(opts.agent);
  let model = opts.model || modelFor(area) || DEFAULT_MODEL;
  if (isGptModel(model)) {
    const viaGpt = await callOpenAi(opts, model);
    if (viaGpt) return viaGpt;
    // Запасной путь — Claude: выбор владельца до переключения на GPT, иначе умолчание раздела.
    model = getSettings().aiModelsBeforeGpt?.[area] || CLAUDE_AI_MODELS[area] || DEFAULT_MODEL;
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new AnthropicError(503, 'ANTHROPIC_API_KEY not configured');
  const body = {
    model,
    max_tokens: supportsEffort(model) ? Math.max(opts.max_tokens ?? 1024, GEN5_MIN_MAX_TOKENS) : (opts.max_tokens ?? 1024),
    // У моделей поколения 5 (Sonnet/Opus 5.x, Fable, Mythos) параметр temperature
    // снят: Anthropic отвечает 400 «temperature is deprecated for this model».
    ...(supportsTemperature(model) ? { temperature: opts.temperature ?? 0.4 } : {}),
    ...(opts.system ? { system: opts.system } : {}),
    ...(opts.effort && supportsEffort(model) ? { output_config: { effort: opts.effort } } : {}),
    messages: opts.messages,
  };

  const modelUsed = body.model;
  // Через релей ключ не шлём (его подставит релей на стороне Vercel), вместо
  // него — общий секрет. Напрямую — обычный x-api-key.
  const headers: Record<string, string> = {
    'anthropic-version': '2023-06-01',
    'content-type': 'application/json',
  };
  if (ANTHROPIC_PROXY_URL) headers['x-relay-secret'] = (process.env.RELAY_SECRET || '').trim();
  else headers['x-api-key'] = apiKey;

  let r = await fetchRelay(ANTHROPIC_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });

  let text = await r.text();
  // Страховка: если модель не приняла effort или часовой кэш — повторяем без них,
  // чтобы экономия не обернулась остановкой черновиков.
  if (r.status === 400 && /output_config|effort|ttl|temperature/i.test(text)) {
    const plain: any = { ...body };
    delete plain.output_config;
    delete plain.temperature;
    const noTtl = (blocks: any) => Array.isArray(blocks)
      ? blocks.map((b: any) => b?.cache_control ? { ...b, cache_control: { type: 'ephemeral' } } : b) : blocks;
    plain.system = noTtl(plain.system);
    plain.messages = plain.messages.map((m: any) => ({ ...m, content: noTtl(m.content) }));
    console.warn(`[anthropic] 400 на effort/ttl (${modelUsed}), повтор без них: ${text.slice(0, 200)}`);
    r = await fetchRelay(ANTHROPIC_URL, { method: 'POST', headers, body: JSON.stringify(plain) });
    text = await r.text();
  }
  if (!r.ok) {
    // Логируем неудачный вызов с нулевыми токенами (для отслеживания ошибок).
    logAiUsage({
      agent: opts.agent || 'unknown',
      model: modelUsed,
      inputTokens: 0, outputTokens: 0,
      cacheReadTokens: 0, cacheCreateTokens: 0,
      costUsd: 0, costRub: 0,
      errorStatus: r.status,
    });
    throw new AnthropicError(r.status, text);
  }

  let json: any;
  try { json = JSON.parse(text); } catch { throw new AnthropicError(500, text); }

  const blocks = Array.isArray(json?.content) ? json.content : [];
  const out = blocks
    .filter((b: any) => b?.type === 'text')
    .map((b: any) => b.text as string)
    .join('\n')
    .trim();

  // Учёт трат
  const usage = json?.usage || {};
  const { costUsd, costRub } = calcCost(modelUsed, usage);
  logAiUsage({
    agent: opts.agent || 'unknown',
    model: modelUsed,
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheCreateTokens: usage.cache_creation_input_tokens ?? 0,
    costUsd, costRub,
  });

  return { text: out, raw: json };
}

// ─── Живая проверка ключа ───────────────────────────────────────────────────
// «Ключ задан в env» и «ключом можно пользоваться» — разные вещи, и клиента
// волнует вторая. Кончившиеся кредиты выглядят как 400 у каждого ИИ-блока, и без
// отдельной проверки это неотличимо от поломки платформы.
//
// Остатка кредитов у Anthropic по API нет вообще: есть отчёты о РАСХОДЕ
// (/v1/organizations/cost_report), они требуют отдельный admin-ключ и организацию,
// а для индивидуального аккаунта Admin API недоступен. Поэтому честный максимум —
// «ключ работает / кредиты кончились», а остаток смотрят в консоли Anthropic.

export type AiKeyState = 'ok' | 'no_credit' | 'invalid_key' | 'not_configured' | 'unreachable';
export type AiKeyStatus = {
  state: AiKeyState;
  /** Человеческая строка для кабинета: что именно не так и что делать. */
  detail: string;
  model: string;
  checkedAt: number;
};

const PING_TTL_MS = 10 * 60_000;
let lastPing: AiKeyStatus | null = null;
let pingInFlight: Promise<AiKeyStatus> | null = null;

function classify(status: number, body: string): { state: AiKeyState; detail: string } {
  const low = body.toLowerCase();
  // Формулировка Anthropic: «Your credit balance is too low to access the API».
  if (status === 400 && /credit balance|insufficient|too low/.test(low)) {
    return { state: 'no_credit', detail: 'Кредиты Anthropic закончились. Пополните баланс на console.anthropic.com — платформа подхватит сама.' };
  }
  if (status === 401 || status === 403) {
    return { state: 'invalid_key', detail: `Ключ Anthropic не принят (${status}). Нужен новый ключ в .env на сервере.` };
  }
  // Лимит запросов означает, что ключ рабочий: просто сейчас частим.
  if (status === 429) return { state: 'ok', detail: 'Ключ работает, сейчас упёрлись в лимит запросов.' };
  if (status >= 500) return { state: 'unreachable', detail: `Anthropic отвечает ${status}. Это на их стороне, ключ ни при чём.` };
  return { state: 'unreachable', detail: `Неожиданный ответ ${status}: ${body.slice(0, 120)}` };
}

/**
 * Проверить ключ самым дешёвым запросом: одна модель, один токен на выходе.
 * Результат держим 10 минут — статус меняется редко, а кабинет опрашивает часто.
 */
export async function pingAnthropic(force = false): Promise<AiKeyStatus> {
  if (!force && lastPing && Date.now() - lastPing.checkedAt < PING_TTL_MS) return lastPing;
  if (pingInFlight) return pingInFlight;

  pingInFlight = (async (): Promise<AiKeyStatus> => {
    const model = PING_MODEL;
    const apiKey = (process.env.ANTHROPIC_API_KEY || '').trim();
    if (!apiKey) {
      return { state: 'not_configured', detail: 'Ключ Anthropic не задан на сервере (ANTHROPIC_API_KEY).', model, checkedAt: Date.now() };
    }
    const headers: Record<string, string> = {
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    };
    if (ANTHROPIC_PROXY_URL) headers['x-relay-secret'] = (process.env.RELAY_SECRET || '').trim();
    else headers['x-api-key'] = apiKey;

    try {
      const r = await fetch(ANTHROPIC_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: '.' }] }),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await r.text();
      const res: AiKeyStatus = r.ok
        ? { state: 'ok', detail: 'Ключ работает, кредиты есть.', model, checkedAt: Date.now() }
        : { ...classify(r.status, text), model, checkedAt: Date.now() };
      lastPing = res;
      return res;
    } catch (e) {
      // Сюда попадаем, если недоступен сам релей на Vercel: с московского адреса
      // Anthropic отвечает 403 напрямую, поэтому вызовы идут через него.
      const res: AiKeyStatus = {
        state: 'unreachable',
        detail: `Не достучались до Anthropic: ${(e as Error)?.message ?? e}.` +
          (ANTHROPIC_PROXY_URL ? ' Вызовы идут через релей — проверьте, что он жив.' : ''),
        model, checkedAt: Date.now(),
      };
      lastPing = res;
      return res;
    } finally {
      pingInFlight = null;
    }
  })();
  return pingInFlight;
}

// ─── Живая проверка GPT (11.12.2026) ────────────────────────────────────────
// Когда разделы работают на GPT, «Расход на нейросеть» показывает состояние ключа
// OpenAI (он лежит в Vercel, проверяем через мост тем же дешёвым запросом).
let lastGptPing: AiKeyStatus | null = null;

function classifyGpt(status: number, body: string): { state: AiKeyState; detail: string } {
  const low = body.toLowerCase();
  if (/insufficient_quota|billing|credit_balance|exceeded your current quota/.test(low)) {
    return { state: 'no_credit', detail: 'Деньги на счёте OpenAI закончились. Пополните баланс на platform.openai.com → Billing (там же автопополнение).' };
  }
  if (status === 503 && /openai_key_missing/.test(low)) return { state: 'not_configured', detail: 'Ключ OpenAI не вставлен в мост на Vercel.' };
  if (status === 401 || status === 403) return { state: 'invalid_key', detail: `Ключ OpenAI не принят (${status}). Нужен новый ключ на странице ключей бота.` };
  if (status === 429) return { state: 'ok', detail: 'Ключ работает, сейчас упёрлись в лимит запросов.' };
  if (status >= 500) return { state: 'unreachable', detail: `OpenAI или мост отвечает ${status}. Это не ключ.` };
  return { state: 'unreachable', detail: `Неожиданный ответ ${status}: ${body.slice(0, 120)}` };
}

export async function pingGpt(force = false): Promise<AiKeyStatus> {
  if (!force && lastGptPing && Date.now() - lastGptPing.checkedAt < PING_TTL_MS) return lastGptPing;
  const model = 'gpt-6-luna';
  if (!OPENAI_PROXY_URL || !OPENAI_RELAY_SECRET) {
    return { state: 'not_configured', detail: 'Мост к GPT не настроен на сервере (OPENAI_PROXY_URL).', model, checkedAt: Date.now() };
  }
  try {
    const r = await fetch(OPENAI_PROXY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-secret': OPENAI_RELAY_SECRET },
      body: JSON.stringify({ model, input: '.', max_output_tokens: 16, store: false }),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await r.text();
    lastGptPing = r.ok
      ? { state: 'ok', detail: 'Ключ OpenAI работает, деньги есть.', model, checkedAt: Date.now() }
      : { ...classifyGpt(r.status, text), model, checkedAt: Date.now() };
  } catch (e) {
    lastGptPing = { state: 'unreachable', detail: `Не достучались до моста GPT: ${(e as Error)?.message ?? e}.`, model, checkedAt: Date.now() };
  }
  return lastGptPing;
}

/** Проверка того поставщика, на котором работает большинство разделов. */
export async function pingAi(force = false): Promise<AiKeyStatus & { provider: 'gpt' | 'claude' }> {
  const models = Object.values({ ...DEFAULT_AI_MODELS, ...(getSettings().aiModels ?? {}) });
  const gpt = models.filter(m => isGptModel(m)).length * 2 >= models.length;
  return gpt ? { ...(await pingGpt(force)), provider: 'gpt' } : { ...(await pingAnthropic(force)), provider: 'claude' };
}

/** Скачивает картинку и возвращает base64 + media_type. Нужно для vision-запросов. */
export async function fetchImageAsBase64(url: string): Promise<{ data: string; media_type: string } | null> {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 AutoVibe' } });
    if (!r.ok) return null;
    const ct = (r.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
    if (!ct.startsWith('image/')) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    // Anthropic ограничение: ≤5 МБ на картинку
    if (buf.length > 4.5 * 1024 * 1024) return null;
    return { data: buf.toString('base64'), media_type: ct };
  } catch { return null; }
}

/** Достаёт первый JSON-объект из текста ответа (Claude иногда оборачивает в ```json). */
export function extractJson<T = any>(text: string): T | null {
  if (!text) return null;
  const cleaned = text.replace(/```json\s*|\s*```/g, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end < 0 || end < start) return null;
  try { return JSON.parse(cleaned.slice(start, end + 1)) as T; } catch { return null; }
}
