// ИИ-помощник по домашке (Claude API). Доступен только тем, кто указан в AI_ALLOWED_IDS (по умолчанию — владельцу).
// Режимы: solve — решить с объяснением, check — проверить ответ ученика, word — документ, slides — презентация.
// Каждый запрос отдельный, без истории чата: так дешевле и предсказуемее.
// SDK подгружается только при первом запросе: без `npm install` и ключа остальной бот работает.
import { buildDocx, buildPptx, fileBase } from './docs.js';

// Цены за 1 млн токенов (вход / выход), Claude API, ноябрь 2026. Для Haiku 5.5 — для запросов до 100K токенов.
export const PRICES = {
  'claude-haiku-5-5': [0.10, 0.50],
  'claude-sonnet-5-5': [2, 10],
  'claude-opus-5-5': [4, 20],
  'claude-fable-5-2': [8, 40],
};

/** Стоимость запроса в долларах. Неизвестная модель считается по цене Opus — с запасом. */
export function costOf(model, usage) {
  const [inp, out] = PRICES[model] ?? PRICES['claude-opus-5-5'];
  return ((usage?.input_tokens ?? 0) * inp + (usage?.output_tokens ?? 0) * out) / 1e6;
}

export const MODES = ['solve', 'check', 'word', 'slides'];
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const MAX_IMAGE = 5 * 1024 * 1024;

/** Текст запроса: само задание, что прислал ученик, и что от модели нужно в этом режиме. */
export function buildPrompt({ mode, task, extra, answer, lang = 'українською' }) {
  const system = [
    `Ти допомагаєш учню старших класів української школи з домашнім завданням. Відповідай ${lang}.`,
    'Пиши коротко і по суті, без вступів і без повторення умови.',
    'Якщо до завдання є фото — спирайся на нього: там може бути умова з підручника.',
    'Якщо даних не вистачає (наприклад, завдання посилається на підручник, якого немає на фото), прямо скажи, чого бракує, і не вигадуй.',
  ].join(' ');
  const head = [
    `Предмет: ${task.subject}`,
    task.topic && `Тема уроку: ${task.topic}`,
    `Завдання з щоденника: ${task.text || '(тексту немає — дивись фото або побажання учня)'}`,
    extra && `Побажання учня: ${extra}`,
  ].filter(Boolean).join('\n');
  const ask = {
    solve: 'Розв’яжи завдання. Спочатку дай готову відповідь, потім коротко поясни ключові кроки, щоб учень розумів, як її отримано.',
    check: `Перевір відповідь учня. Скажи, що правильно, що ні і як виправити. Якщо все правильно — так і скажи, не переписуй.\n\nВідповідь учня:\n${answer || '(учень ще нічого не написав)'}`,
    word: 'Підготуй матеріал для документа Word за цим завданням: назва, розділи з абзацами, за потреби списки й таблиця. '
      + 'Без порожніх розділів. Картинок не вставляй — якщо вони потрібні, у тексті розділу вкажи, яку картинку додати.',
    slides: 'Підготуй презентацію за цим завданням: назва, підзаголовок і 6–10 слайдів. На слайді — заголовок і 3–5 коротких пунктів, '
      + 'у нотатках — що сказати. Картинок не вставляй: місце під картинку на слайді вже є.',
  }[mode];
  return { system, text: `${head}\n\n${ask}` };
}

export function createAi({ db, config, demo = false }) {
  db.exec(`CREATE TABLE IF NOT EXISTS ai_usage (
    at TEXT NOT NULL, tg_id INTEGER NOT NULL, mode TEXT NOT NULL, model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cost REAL NOT NULL)`);
  const busy = new Set();
  let client = null;

  const allowed = (tgId) => config.allowed.has(tgId);
  const available = () => demo || config.hasKey;

  /** Сколько использовано: запросов сегодня у человека, расходы за месяц у всех. */
  function status(tgId) {
    const day = new Date().toISOString().slice(0, 10), month = day.slice(0, 7);
    const today = db.prepare('SELECT COUNT(*) AS n FROM ai_usage WHERE tg_id = ? AND substr(at, 1, 10) = ?').get(tgId, day).n;
    const spent = db.prepare('SELECT COALESCE(SUM(cost), 0) AS c FROM ai_usage WHERE substr(at, 1, 7) = ?').get(month).c;
    return { today, limit: config.dailyLimit, spent: Math.round(spent * 10000) / 10000, budget: config.monthlyBudget, model: config.model };
  }

  async function getClient() {
    if (!client) {
      const { default: Anthropic } = await import('@anthropic-ai/sdk');
      client = new Anthropic(); // ключ — из ANTHROPIC_API_KEY
    }
    return client;
  }

  const fail = (message, status = 400) => Object.assign(new Error(message), { status });

  /** Документ или презентация: структура через structured outputs, проверка схемой zod. */
  async function structured(api, schemaFor, base) {
    const { z } = await import('zod');
    const { zodOutputFormat } = await import('@anthropic-ai/sdk/helpers/zod');
    const schema = schemaFor(z);
    const res = await api.messages.parse({ ...base, output_config: { ...base.output_config, format: zodOutputFormat(schema) } });
    if (res.stop_reason === 'refusal') throw fail('Модель відмовилась виконувати це завдання', 422);
    if (!res.parsed_output) throw fail('Модель повернула відповідь не в тому форматі. Спробуй ще раз', 502);
    return { spec: res.parsed_output, usage: res.usage };
  }

  async function call(mode, prompt, image) {
    if (demo) return demoAnswer(mode);
    const api = await getClient();
    const content = [
      ...(image ? [{ type: 'image', source: { type: 'base64', media_type: image.media_type, data: image.data } }] : []),
      { type: 'text', text: prompt.text },
    ];
    const base = {
      model: config.model,
      max_tokens: 16000,
      system: prompt.system,
      messages: [{ role: 'user', content }],
      output_config: { effort: mode === 'word' || mode === 'slides' ? config.effortDocs : config.effort },
    };
    if (mode === 'word') {
      return structured(api, (z) => z.object({
        title: z.string(),
        sections: z.array(z.object({
          heading: z.string(),
          paragraphs: z.array(z.string()),
          bullets: z.array(z.string()),
          table: z.object({ headers: z.array(z.string()), rows: z.array(z.array(z.string())) }).nullable(),
        })),
      }), base);
    }
    if (mode === 'slides') {
      return structured(api, (z) => z.object({
        title: z.string(),
        subtitle: z.string(),
        slides: z.array(z.object({ title: z.string(), bullets: z.array(z.string()), notes: z.string() })),
      }), base);
    }
    const res = await api.messages.create(base);
    if (res.stop_reason === 'refusal') throw fail('Модель відмовилась виконувати це завдання', 422);
    let text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (res.stop_reason === 'max_tokens') text += '\n\n(Відповідь обрізано: вона вийшла задовгою.)';
    if (!text) throw fail('Модель нічого не відповіла. Спробуй ще раз', 502);
    return { text, usage: res.usage };
  }

  /**
   * Запрос к помощнику. Проверяет доступ и лимиты, считает стоимость.
   * Возвращает { text } или { file: { name, mime, base64 } } и { usage: status() }.
   */
  async function run(tgId, { mode, task, extra, answer, image }) {
    if (!allowed(tgId)) throw fail('Помічник недоступний', 403);
    if (!available()) throw fail('Помічник не налаштований: немає ключа ANTHROPIC_API_KEY', 503);
    if (!MODES.includes(mode)) throw fail('Невідомий режим');
    if (image) {
      if (!IMAGE_TYPES.has(image.media_type) || typeof image.data !== 'string') throw fail('Фото має бути JPEG, PNG, WebP або GIF');
      if (image.data.length * 0.75 > MAX_IMAGE) throw fail('Фото завелике: до 5 МБ');
    }
    const st = status(tgId);
    if (st.today >= config.dailyLimit) throw fail(`Ліміт на сьогодні вичерпано (${config.dailyLimit} запитів)`, 429);
    if (st.spent >= config.monthlyBudget) throw fail(`Місячний бюджет помічника вичерпано ($${config.monthlyBudget})`, 429);
    if (busy.has(tgId)) throw fail('Попередній запит ще виконується', 429);
    busy.add(tgId);
    try {
      const prompt = buildPrompt({ mode, task, extra: String(extra ?? '').slice(0, 1000), answer: String(answer ?? '').slice(0, 8000), lang: config.lang });
      let out;
      try {
        out = await call(mode, prompt, image);
      } catch (e) {
        if (e.status && !e.error) throw e; // наша ошибка с понятным текстом
        throw fail(apiMessage(e), 502);
      }
      const cost = demo ? 0 : costOf(config.model, out.usage);
      db.prepare('INSERT INTO ai_usage VALUES (?, ?, ?, ?, ?, ?, ?)').run(new Date().toISOString(), tgId, mode, demo ? 'demo' : config.model,
        out.usage?.input_tokens ?? 0, out.usage?.output_tokens ?? 0, cost);
      const base = fileBase(out.spec?.title, task.subject);
      if (mode === 'word') return { file: { name: `${base}.docx`, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', base64: (await buildDocx(out.spec)).toString('base64') }, cost, usage: status(tgId) };
      if (mode === 'slides') return { file: { name: `${base}.pptx`, mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', base64: (await buildPptx(out.spec)).toString('base64') }, cost, usage: status(tgId) };
      return { text: out.text, cost, usage: status(tgId) };
    } finally {
      busy.delete(tgId);
    }
  }

  return { allowed, available, status, run };
}

/** Понятный текст ошибки API без внутренних подробностей. */
function apiMessage(e) {
  const s = e?.status;
  if (s === 401) return 'Ключ API недійсний — перевір ANTHROPIC_API_KEY';
  if (s === 402 || s === 403) return 'На рахунку API закінчились гроші або немає доступу';
  if (s === 429) return 'Забагато запитів до API, спробуй за хвилину';
  if (s === 400) return 'API не прийняв запит (можливо, фото не підходить)';
  if (s >= 500) return 'Сервіс Claude тимчасово недоступний, спробуй пізніше';
  return 'Не вдалося зв’язатися з Claude API';
}

/** Заглушка для DEMO=1: бесплатно, чтобы проверить интерфейс. */
function demoAnswer(mode) {
  const usage = { input_tokens: 1800, output_tokens: 2500 };
  if (mode === 'word') return { spec: { title: 'Практична робота (демо)', sections: [{ heading: 'Мета', paragraphs: ['Демо-текст документа.'], bullets: ['пункт 1', 'пункт 2'], table: { headers: ['Стовпець', 'Значення'], rows: [['А', '1']] } }] }, usage };
  if (mode === 'slides') return { spec: { title: 'Презентація (демо)', subtitle: 'Демо', slides: [{ title: 'Слайд 1', bullets: ['теза 1', 'теза 2'], notes: 'що сказати' }] }, usage };
  if (mode === 'check') return { text: 'Демо-перевірка: відповідь загалом правильна, але в другому пункті не вистачає пояснення.', usage };
  return { text: 'Демо-розв’язок.\n\nВідповідь: 42.\n\nПояснення: це демо-режим без справжнього ШІ.', usage };
}
