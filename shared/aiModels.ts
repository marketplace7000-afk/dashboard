/**
 * Какая модель ИИ работает в каком разделе (21.10.2026, просьба владельца:
 * выбирать самому в «Настройках», без программиста).
 *
 * С 11.12.2026 (решение владельца) основной поставщик — GPT (OpenAI), Claude — запасной
 * путь, если GPT не ответил. Модель для раздела подбирается по задаче — дёшево, но
 * достаточно (правило для всех новых разделов, см. CLAUDE.md, раздел 7):
 *   GPT-6 Luna    $0.1/$0.5 — простое и массовое: классификация, короткие шаблонные фразы, да/нет
 *   GPT-6.1 Terra $1/$5     — тексты людям: ответы покупателям, сводки, переводы, чтение документов
 *   GPT-6.2 Sol   $2/$10    — цифры и деньги, многошаговый анализ, работа с инструментами, решения
 *   GPT-6.2 Astra $8/$40    — только по прямой просьбе владельца для редкого глубокого анализа
 *
 * Общий файл для сервера (api/_lib/aiModels.ts — подбор модели на каждый вызов)
 * и интерфейса (карточка «Модели ИИ» в «Настройках»). Новая модель или раздел
 * добавляются только здесь.
 */

export type AiArea =
  | 'reviews' | 'chats' | 'knowledge'
  | 'dashboard' | 'prices' | 'assistant'
  | 'ads' | 'competitors' | 'distribution' | 'other';

export type AiAreaInfo = {
  key: AiArea;
  label: string;
  /** Что именно делает ИИ в разделе — человеческим языком. */
  hint: string;
  /** ИИ в разделе сейчас не вызывается (считается правилами) — выбор на будущее. */
  idle?: boolean;
};

export const AI_AREAS: AiAreaInfo[] = [
  { key: 'reviews', label: 'Отзывы и вопросы', hint: 'Черновики ответов покупателям, банк ответов на отзывы без текста, профиль стиля магазина' },
  { key: 'chats', label: 'Чаты с покупателями', hint: 'Черновики ответов в чатах WB и Ozon и их сокращение под лимит площадки' },
  { key: 'knowledge', label: 'База знаний отзывов', hint: 'Чтение инструкций, PDF и фото с Яндекс.Диска, чтобы ответы опирались на факты о товаре' },
  { key: 'dashboard', label: 'Дашборд', hint: 'Инсайты дня: что изменилось и на что обратить внимание' },
  { key: 'prices', label: 'Цены', hint: 'Кнопка «Совет ИИ» на страницах цен WB и Ozon' },
  { key: 'assistant', label: 'ИИ-помощник', hint: 'Чат в правом нижнем углу кабинета' },
  { key: 'ads', label: 'Реклама', hint: 'Сейчас автопилот и советы по рекламе считаются правилами без ИИ — модель понадобится для будущих ИИ-функций', idle: true },
  { key: 'competitors', label: 'Конкуренты', hint: 'Сейчас советник по конкурентам работает на правилах без ИИ — модель понадобится для будущих ИИ-функций', idle: true },
  { key: 'distribution', label: 'Распределение и поставки', hint: 'Раз в день проверяет расчёт поставок на FBO и перемещений между складами и коротко объясняет менеджеру, что отправить' },
  { key: 'other', label: 'Всё остальное', hint: 'Редкие служебные вызовы, не попавшие в разделы выше' },
];

export type AiModelChoice = {
  id: string;
  /** Чья модель: Claude (Anthropic) или GPT (OpenAI, эксперимент с 11.12.2026). */
  provider: "claude" | "gpt";
  label: string;
  /** $ за 1 млн токенов: вход / выход (platform.claude.com, 10.2026). */
  priceIn: number;
  priceOut: number;
  note: string;
};

export const AI_MODEL_CHOICES: AiModelChoice[] = [
  { id: 'claude-haiku-5-5', provider: 'claude', label: 'Haiku 5.5', priceIn: 0.1, priceOut: 0.5, note: 'самая дешёвая и быстрая — для потока простых ответов' },
  { id: 'claude-sonnet-5-5', provider: 'claude', label: 'Sonnet 5.5', priceIn: 2, priceOut: 10, note: 'баланс цены и качества' },
  { id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', priceIn: 4, priceOut: 20, note: 'глубокие выводы и сложный анализ' },
  { id: 'claude-fable-5-1', provider: 'claude', label: 'Fable 5.1', priceIn: 10, priceOut: 50, note: 'самая сильная и самая дорогая — только для самого важного' },
  // GPT (OpenAI): developers.openai.com/api/docs/pricing, 11.12.2026. Если GPT не ответит — отвечает Claude.
  { id: 'gpt-6-luna', provider: 'gpt', label: 'GPT-6 Luna', priceIn: 0.1, priceOut: 0.5, note: 'самая дешёвая у OpenAI — по цене как Haiku' },
  { id: 'gpt-6.1-terra', provider: 'gpt', label: 'GPT-6.1 Terra', priceIn: 1, priceOut: 5, note: 'средняя у OpenAI — вдвое дешевле Sonnet' },
  { id: 'gpt-6.2-sol', provider: 'gpt', label: 'GPT-6.2 Sol', priceIn: 2, priceOut: 10, note: 'баланс у OpenAI — по цене как Sonnet' },
  { id: 'gpt-6.2-astra', provider: 'gpt', label: 'GPT-6.2 Astra', priceIn: 8, priceOut: 40, note: 'самая сильная у OpenAI — вдвое дороже Opus' },
];

/**
 * Модели Claude по разделам — запасной путь, если GPT не ответил, и кнопка «Вернуть Claude»
 * (если не запомнен выбор владельца до перехода). Выбор владельца 21.10.2026.
 */
export const CLAUDE_AI_MODELS: Record<AiArea, string> = {
  reviews: 'claude-haiku-5-5',
  chats: 'claude-haiku-5-5',
  knowledge: 'claude-haiku-5-5',
  dashboard: 'claude-opus-5-5',
  prices: 'claude-opus-5-5',
  assistant: 'claude-opus-5-5',
  ads: 'claude-opus-5-5',
  competitors: 'claude-opus-5-5',
  distribution: 'claude-sonnet-5-5',
  other: 'claude-opus-5-5',
};

/** Модель OpenAI (gpt-…)? Такие вызовы идут через мост OpenAI. */
export const isGptId = (id: string | undefined) => /^gpt-/i.test(String(id || ''));

/**
 * GPT по разделам (решение владельца 11.12.2026) — по правилу выше: ответы покупателям
 * и чтение документов — Terra (владелец сам поднимал их с Haiku до Sonnet, Luna слабее),
 * анализ цифр (где был Opus) — Sol, вдвое дешевле Opus.
 * Новый раздел обязан получить здесь модель по своей задаче.
 */
export const GPT_AI_MODELS: Record<AiArea, string> = {
  reviews: 'gpt-6.1-terra',
  chats: 'gpt-6.1-terra',
  knowledge: 'gpt-6.1-terra',
  dashboard: 'gpt-6.2-sol',
  prices: 'gpt-6.2-sol',
  assistant: 'gpt-6.2-sol',
  ads: 'gpt-6.2-sol',
  competitors: 'gpt-6.2-sol',
  // «Распределение» (13.12.2026): цифры и решения с последствиями (деньги на логистику) — Sol; один вызов в сутки.
  distribution: 'gpt-6.2-sol',
  other: 'gpt-6.2-sol',
};

/** По умолчанию (раздел без выбора владельца, в том числе любой новый) — GPT. */
export const DEFAULT_AI_MODELS: Record<AiArea, string> = GPT_AI_MODELS;

/** Оставить только известные разделы и модели — мусор из запроса в настройки не попадёт. */
export function cleanAiModels(raw: unknown): Partial<Record<AiArea, string>> {
  const out: Partial<Record<AiArea, string>> = {};
  if (!raw || typeof raw !== 'object') return out;
  const ids = new Set(AI_MODEL_CHOICES.map(c => c.id));
  for (const a of AI_AREAS) {
    const v = (raw as Record<string, unknown>)[a.key];
    if (typeof v === 'string' && ids.has(v)) out[a.key] = v;
  }
  return out;
}
