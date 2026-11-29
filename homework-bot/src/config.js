import { randomBytes } from 'node:crypto';

const env = process.env;
export const DEMO = env.DEMO === '1';

function need(name) {
  const v = env[name];
  if (!v && !DEMO) throw new Error(`Не задана переменная окружения ${name} (см. .env.example)`);
  return v || '';
}

export const config = {
  demo: DEMO,
  botToken: need('BOT_TOKEN'),
  publicUrl: (need('PUBLIC_URL') || 'http://localhost:8080').replace(/\/+$/, ''),
  // В демо-режиме ключ случайный: данные всё равно вымышленные.
  secretKey: need('SECRET_KEY') || randomBytes(32).toString('hex'),
  port: Number(env.PORT || 8080),
  dbPath: env.DB_PATH || (DEMO ? ':memory:' : './data/bot.sqlite'),
  syncMinutes: Math.max(5, Number(env.SYNC_MINUTES || 10)), // как часто проверять дневник
  daysBack: 35, // сколько дней назад перечитывать, чтобы ловить задания задним числом
  fullSyncHours: 24, // как часто перечитывать весь учебный год с 1 сентября
  adminId: Number(env.ADMIN_ID) || null, // твой Telegram-ID: только ему отвечает /status
  digestHour: Math.min(22, Math.max(14, Number(env.DIGEST_HOUR || 18))), // час вечерней сводки по Киеву по умолчанию
  daysForward: 14,
  // ИИ-помощник: только для перечисленных Telegram-ID (по умолчанию — ADMIN_ID). Без ключа выключен.
  ai: {
    hasKey: !!env.ANTHROPIC_API_KEY,
    allowed: new Set((env.AI_ALLOWED_IDS || env.ADMIN_ID || '').split(/[\s,]+/).map(Number).filter(Boolean)),
    model: env.AI_MODEL || 'claude-haiku-5-5',
    effort: env.AI_EFFORT || 'xhigh', // решить / проверить
    effortDocs: env.AI_EFFORT_DOCS || 'low', // Word / презентация
    dailyLimit: Math.max(1, Number(env.AI_DAILY_LIMIT || 20)),
    monthlyBudget: Math.max(0.1, Number(env.AI_MONTHLY_BUDGET || 5)),
    lang: 'українською',
  },
};

if (!/^[0-9a-f]{64}$/i.test(config.secretKey)) {
  throw new Error('SECRET_KEY должен быть 64 hex-символа (openssl rand -hex 32)');
}
