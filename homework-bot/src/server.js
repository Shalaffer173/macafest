import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { Readable } from 'node:stream';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { openDb, backupDatabase } from './db.js';
import { encrypt, decrypt, verifyInitData, signToken, verifyToken } from './crypto.js';
import { syncUser, describeDiff } from './sync.js';
import { createBot } from './telegram.js';
import { createStats, syncMetrics } from './stats.js';
import { taskKind } from './kinds.js';
import { announceRelease } from './release.js';
import { calendarToken, checkCalendarToken, buildCalendar } from './calendar.js';
import { randomBytes } from 'node:crypto';
import { kyivNow, nextSchoolDay, scheduleText, digestText, nowText, bellsText, morningText } from './digest.js';
import * as eschool from './eschool.js';
import * as demo from './demo.js';
import { createAi } from './ai.js';
import { createSky, createSkyLog, createSkyNotifier, MIN_ALARMS, MIN_SAMPLES, HORIZON_MIN } from './neboskhyl.js';

// Необработанная ошибка в фоне не должна молча валить бота: пишем её в журнал и работаем дальше.
// Если упадёт совсем (uncaughtException), процесс завершится и npm run tunnel перезапустит его.
process.on('unhandledRejection', (e) => console.error('[crash] необработанная ошибка:', e?.stack ?? e));
process.on('uncaughtException', (e) => { console.error('[crash] бот упал:', e?.stack ?? e); process.exit(1); });

const provider = config.demo ? demo : eschool;
const db = openDb(config.dbPath);
const stats = createStats(db, config.secretKey);
const ai = createAi({ db, config: config.ai, demo: config.demo });
const skyLog = createSkyLog(db);
// Сообщения о шансе тревоги (/trivoga). bot объявлен ниже: notifier вызывается только после первого ответа API.
const skyNotify = createSkyNotifier({ db, log: skyLog, minPct: config.nebo.notifyMin,
  send: (id, text) => bot?.send(id, text),
  eligible: (id) => skyFor(id, db.prepare('SELECT school_name FROM users WHERE tg_id = ?').get(id)?.school_name) });
const onSky = (m) => { skyLog.record(m); skyNotify.update(m).catch((e) => console.error('[nebo] сообщения:', e.message)); };
const sky = config.nebo.key && !config.demo ? createSky({ ...config.nebo, regions: config.nebo.region, onUpdate: onSky, userAgent: `CharityES/${JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version}` }) : null;
sky?.start();
// Пока прогноз не обучен, карточку видит только владелец. NEBOSKHYL_PUBLIC=1 — показать ученикам своей школы.
const skyFor = (tgId, school) => sky && (tgId === config.adminId
  || (config.nebo.public && (!config.nebo.school || String(school ?? '').toLowerCase().includes(config.nebo.school))));
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const STARTED = Date.now();
const WEB = fileURLToPath(new URL('../web/', import.meta.url));
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

// «Стереть мои данные» убирает всё, включая запись о том, что человек писал боту.
const deleteUser = (tgId) => {
  db.prepare('DELETE FROM users WHERE tg_id = ?').run(tgId);
  db.prepare('DELETE FROM visitors WHERE tg_id = ?').run(tgId);
};
function noteVisitor(from) {
  if (!from?.id) return;
  stats.seen(from.id);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO visitors (tg_id, name, username, first_at, last_at, messages) VALUES (?, ?, ?, ?, ?, 1)
    ON CONFLICT(tg_id) DO UPDATE SET name = excluded.name, username = excluded.username, last_at = excluded.last_at, messages = messages + 1`)
    .run(from.id, [from.first_name, from.last_name].filter(Boolean).join(' ') || null, from.username ?? null, now, now);
}
// Время сводок (час по Киеву). Вечерняя по умолчанию включена в час из настроек сервера,
// утренняя по умолчанию выключена.
const EVENING = [14, 22], MORNING = [5, 11];
function notifyPrefs(tgId) {
  const u = db.prepare('SELECT digest, digest_hour, morning_hour FROM users WHERE tg_id = ?').get(tgId);
  return { digestHour: u?.digest ? u.digest_hour ?? config.digestHour : null, morningHour: u?.morning_hour ?? null };
}
/** Разбирает «19», «19:00», «off»/«вимк». Возвращает час, null (выключить) или undefined (не понял). */
function parseHour(arg, [lo, hi]) {
  const a = String(arg ?? '').trim().toLowerCase();
  if (['off', 'вимк', 'вимкнути', 'ні', '0'].includes(a)) return null;
  const m = /^(\d{1,2})(?::00)?$/.exec(a);
  const h = m ? Number(m[1]) : NaN;
  return h >= lo && h <= hi ? h : undefined;
}
function setDigest(tgId, hour) {
  db.prepare('UPDATE users SET digest = ?, digest_hour = COALESCE(?, digest_hour) WHERE tg_id = ?').run(hour == null ? 0 : 1, hour, tgId);
}
function setMorning(tgId, hour) {
  db.prepare('UPDATE users SET morning_hour = ? WHERE tg_id = ?').run(hour, tgId);
}

const loggedIn = (tgId) => !!db.prepare('SELECT 1 FROM users WHERE tg_id = ? AND session IS NOT NULL').get(tgId);
const needLogin = { text: 'Спершу увійди в щоденник: відкрий застосунок кнопкою нижче.', button: true };

// Команды бота в чате. Отвечают по данным из базы, к дневнику не обращаются.
const commands = {
  '/today': {
    description: 'расписание на сегодня',
    run: async (tgId) => {
      if (!loggedIn(tgId)) return needLogin;
      const today = kyivNow().date;
      return { text: scheduleText(db, tgId, today, today) };
    },
  },
  '/tomorrow': {
    description: 'расписание на следующий учебный день',
    run: async (tgId) => {
      if (!loggedIn(tgId)) return needLogin;
      const today = kyivNow().date;
      return { text: scheduleText(db, tgId, nextSchoolDay(db, tgId, today), today) };
    },
  },
  '/now': {
    description: 'какой урок сейчас и что дальше',
    run: async (tgId) => (loggedIn(tgId) ? { text: nowText(db, tgId, kyivNow()) } : needLogin),
  },
  '/bells': {
    description: 'расписание звонков',
    run: async (tgId) => (loggedIn(tgId) ? { text: bellsText(db, tgId, kyivNow().date) } : needLogin),
  },
  '/digest': {
    description: 'вечерняя сводка: /digest 19 или /digest off',
    run: async (tgId, args) => {
      if (!loggedIn(tgId)) return needLogin;
      let hour = parseHour(args, EVENING);
      if (!args) { // без аргумента — перемикач; при включении возвращаем прежний час
        const row = db.prepare('SELECT digest, digest_hour FROM users WHERE tg_id = ?').get(tgId);
        hour = row.digest ? null : row.digest_hour ?? config.digestHour;
      }
      if (hour === undefined) return { text: `Вкажи годину від ${EVENING[0]} до ${EVENING[1]}, наприклад /digest 19, або /digest off.` };
      setDigest(tgId, hour);
      return { text: hour == null
        ? 'Вечірнє зведення вимкнено. Увімкнути знову: /digest або /digest 19'
        : `Вечірнє зведення увімкнено: щодня о ${hour}:00 напишу, що задано на наступний навчальний день і ще не зроблено.` };
    },
  },
  '/morning': {
    description: 'утреннее напоминание: /morning 7 или /morning off',
    run: async (tgId, args) => {
      if (!loggedIn(tgId)) return needLogin;
      let hour = parseHour(args, MORNING);
      if (!args) hour = notifyPrefs(tgId).morningHour == null ? 7 : null;
      if (hour === undefined) return { text: `Вкажи годину від ${MORNING[0]} до ${MORNING[1]}, наприклад /morning 7, або /morning off.` };
      setMorning(tgId, hour);
      return { text: hour == null
        ? 'Ранкове нагадування вимкнено. Увімкнути: /morning 7'
        : `Ранкове нагадування увімкнено: щодня о ${hour}:00 напишу, що треба здати сьогодні й ще не зроблено.` };
    },
  },
  '/news': {
    description: 'сообщения о новых версиях бота: вкл/выкл',
    run: async (tgId) => {
      const row = db.prepare('SELECT news FROM users WHERE tg_id = ?').get(tgId);
      if (!row) return needLogin;
      const on = !row.news;
      db.prepare('UPDATE users SET news = ? WHERE tg_id = ?').run(on ? 1 : 0, tgId);
      return { text: on ? 'Буду присылать, что нового в обновлениях бота.' : 'Больше не буду присылать сообщения об обновлениях. Включить снова: /news' };
    },
  },
  '/delete': {
    description: 'стереть все мои данные',
    run: async (tgId) => {
      deleteUser(tgId);
      console.log(`[logout] ${tgId}: пользователь стёр свои данные командой`);
      stats.count('logouts');
      return { text: 'Готово: токен, завдання, розклад і оцінки стерто. Щоб почати знову, надішли /start.' };
    },
  },
};
// /status — только для владельца (ADMIN_ID в .env). В меню команд не показывается.
function ago(iso) {
  if (!iso) return 'ніколи';
  const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return min < 1 ? 'щойно' : min < 60 ? `${min} хв тому` : min < 1440 ? `${Math.floor(min / 60)} год тому` : `${Math.floor(min / 1440)} дн тому`;
}
function statusText() {
  const n = (sql, ...a) => db.prepare(sql).get(...a).n;
  const up = Math.round((Date.now() - STARTED) / 60000);
  const last = db.prepare('SELECT MAX(last_sync) AS t FROM users WHERE session IS NOT NULL').get().t;
  const errors = db.prepare("SELECT sync_error AS e, COUNT(*) AS n FROM users WHERE sync_error IS NOT NULL GROUP BY sync_error").all();
  const today = stats.day();
  let backup = 'немає';
  try {
    const files = readdirSync(join(dirname(config.dbPath), 'backups')).filter((f) => f.endsWith('.sqlite')).sort();
    if (files.length) backup = `${files.at(-1)} (усього ${files.length})`;
  } catch { /* папки ещё нет */ }
  return [
    `🛠 Стан бота v${VERSION}`,
    `Працює ${up >= 60 ? `${Math.floor(up / 60)} год ${up % 60} хв` : `${up} хв`}, адреса: ${config.publicUrl}`,
    `Користувачі: увійшли ${n('SELECT COUNT(*) AS n FROM users WHERE session IS NOT NULL')}, без сесії ${n('SELECT COUNT(*) AS n FROM users WHERE session IS NULL')}, писали боту ${n('SELECT COUNT(*) AS n FROM visitors')}`,
    `Останнє оновлення щоденника: ${ago(last)}, зараз оновлюється: ${running.size}`,
    errors.length ? `Помилки: ${errors.map((e) => `${e.e} — ${e.n}`).join('; ')}` : 'Помилок синхронізації немає',
    `Сьогодні: людей ${today.active_users ?? 0}, відкриттів ${today.app_opens ?? 0}, галочок ${today.tasks_ticked ?? 0}, повідомлень ${today.messages_sent ?? 0}`,
    `Резервна копія: ${backup}`,
  ].join('\n');
}
commands['/nebo'] = {
  run: async (tgId) => (config.adminId && tgId === config.adminId
    ? { text: sky ? sky.debug() : 'Небосхил вимкнено: немає NEBOSKHYL_API_KEY у .env' }
    : { text: 'Открой дневник кнопкой ниже или отправь /help.', button: true }),
};
commands['/trivoga'] = {
  // В меню команд — только когда прогноз открыт для класса (NEBOSKHYL_PUBLIC=1).
  description: config.nebo.public && config.nebo.key ? 'шанс тривоги в повідомленнях: увімкнути/вимкнути' : undefined,
  run: async (tgId) => {
    const school = db.prepare('SELECT school_name FROM users WHERE tg_id = ?').get(tgId)?.school_name;
    if (!skyFor(tgId, school)) return { text: 'Открой дневник кнопкой ниже или отправь /help.', button: true };
    const on = skyNotify.toggle(tgId);
    return { text: on
      ? `🎲 Увімкнено. Напишу, коли до Дніпра щось летить і шанс тривоги в найближчі ${HORIZON_MIN} хв — від ${config.nebo.notifyMin}%. Не частіше ніж раз на 15 хв.\nЦе прогноз за статистикою, не оповіщення: при тривозі — в укриття. Вимкнути: /trivoga`
      : '🔕 Вимкнено. Увімкнути знову: /trivoga' };
  },
};
commands['/nebostat'] = {
  run: async (tgId) => (config.adminId && tgId === config.adminId
    ? { text: skyLog.report() }
    : { text: 'Открой дневник кнопкой ниже или отправь /help.', button: true }),
};
commands['/status'] = {
  run: async (tgId) => (config.adminId && tgId === config.adminId
    ? { text: statusText() }
    : { text: 'Открой дневник кнопкой ниже или отправь /help.', button: true }),
};
// Сколько раз пользуются каждой командой — для статистики (без того, кто именно).
for (const [name, c] of Object.entries(commands)) {
  const run = c.run;
  c.run = (tgId, args) => { stats.count(`cmd${name.replace('/', '_')}`); return run(tgId, args); };
}

const bot = config.demo ? null : createBot(config.botToken, { publicUrl: config.publicUrl, commands, onMessage: noteVisitor });

// ---------- сессии ----------
const loadSession = (row) => (row?.session ? JSON.parse(decrypt(row.session, config.secretKey)) : null);
function saveSession(tgId, session) {
  db.prepare('UPDATE users SET session = ? WHERE tg_id = ?').run(encrypt(JSON.stringify(session), config.secretKey), tgId);
}

// Все обращения к дневнику от имени одного пользователя идут по очереди: синхронизация и сдача
// ответа пользуются одними токенами, и одновременное продление сессии могло бы их испортить.
const queues = new Map();
function inTurn(tgId, fn) {
  const run = (queues.get(tgId) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => {});
  queues.set(tgId, tail);
  tail.then(() => { if (queues.get(tgId) === tail) queues.delete(tgId); });
  return run;
}

function dropSession(tgId, message) {
  db.prepare('UPDATE users SET session = NULL, sync_error = ? WHERE tg_id = ?').run(message, tgId);
}

/** Выполняет fn(session) в очереди пользователя и сохраняет обновившиеся токены. */
function withSession(tgId, fn) {
  return inTurn(tgId, async () => {
    const session = loadSession(db.prepare('SELECT session FROM users WHERE tg_id = ?').get(tgId));
    if (!session) throw Object.assign(new Error('Потрібно увійти ще раз'), { status: 401 });
    try {
      const result = await fn(session);
      saveSession(tgId, session); // токены могли обновиться
      return result;
    } catch (e) {
      if (e.code === 'session_expired') {
        console.error(`[session] ${tgId}: сессия дневника потеряна, нужен повторный вход`);
        dropSession(tgId, e.message);
      } else {
        saveSession(tgId, session);
      }
      throw e;
    }
  });
}

const running = new Set(); // чтобы один пользователь не синхронизировался дважды одновременно
async function runSync(tgId, { notify }) {
  if (running.has(tgId)) return null;
  running.add(tgId);
  try {
    // Самая первая синхронизация идёт в два захода: сначала ближайшие недели, чтобы список
    // появился за несколько секунд, потом весь учебный год.
    const fresh = db.prepare('SELECT last_sync FROM users WHERE tg_id = ?').get(tgId);
    if (fresh && !fresh.last_sync) {
      await withSession(tgId, (session) => syncUser(db, provider, tgId, session, { ...config, quick: true }));
      console.log(`[sync] ${tgId}: первый быстрый проход готов, загружаю весь год`);
    }
    const result = await withSession(tgId, (session) => syncUser(db, provider, tgId, session, config));
    console.log(`[sync] ${tgId}: ${result.from}..${result.to}, заданий ${result.fetched}, с ответом ${result.answered}, новых ${result.diff.added.length}; уроков ${result.lessons}, оценок ${result.gradesTotal}, новых оценок ${result.grades.added.length}, изменений в расписании ${result.schedule.length}`);
    if (result.full && result.debug) {
      // Сводка без личных данных: помогает сверять число пропусков с официальным приложением.
      console.log(`[sync] ${tgId}: весь год с ${result.from}, уроков в ответе ${result.debug.appointments}, пропуски ${JSON.stringify(result.debug.missing)}`);
      console.log(`[sync] ${tgId}: без дати ${JSON.stringify(result.debug.undated)}, вкладення Homework: ${result.debug.embedHomework}`);
    }
    // Пропавшие задания: есть ли они в ответе дневника вообще (вдруг склеились с другими или сменили id).
    for (const t of result.diff.removed.slice(0, 20)) {
      const where = result.debug?.where?.get(String(t.task_id));
      console.log(`[sync] ${tgId}: пропало ${t.task_id} (${t.subject}, ${t.due}): в ответе ${where ? JSON.stringify(where) : 'нет'}`);
    }
    for (const [k, v] of Object.entries(syncMetrics(result))) stats.count(k, v);
    const text = notify && describeDiff(result);
    if (text && bot) { await bot.send(tgId, text, true); stats.count('messages_sent'); }
    return result;
  } catch (e) {
    if (e.status === 401) return null; // пользователь не вошёл — синхронизировать нечего
    if (e.code === 'session_expired') {
      if (notify && bot) await bot.send(tgId, '🔑 Сесія «Єдиної Школи» закінчилась. Відкрий список і увійди ще раз.', true);
    } else {
      db.prepare('UPDATE users SET sync_error = ? WHERE tg_id = ?').run(e.message, tgId);
    }
    throw e;
  } finally {
    running.delete(tgId);
  }
}

// Синхронизация идёт в фоне: она занимает до полуминуты, а запрос приложения
// должен ответить сразу. Приложение само опрашивает /api/state, пока syncing = true.
function startSync(tgId) {
  runSync(tgId, { notify: false }).catch((e) => console.error(`[sync] ${tgId}: ${e.message}`));
}

// ---------- HTTP ----------
function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req, limit = 10000) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > limit) throw Object.assign(new Error('Слишком большой запрос'), { status: 413 });
  }
  try { return raw ? JSON.parse(raw) : {}; } catch { throw Object.assign(new Error('Некорректный JSON'), { status: 400 }); }
}

// Как в «Єдиній Школі»: до 100 МБ на все файлы одного задания. Один файл больше этого точно не пройдёт.
const MAX_FILE = 100 * 1024 * 1024;
async function readUpload(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_FILE) throw Object.assign(new Error('Файл завеликий: можна до 100 МБ'), { status: 413 });
    chunks.push(chunk);
  }
  if (!size) throw Object.assign(new Error('Порожній файл'), { status: 400 });
  return Buffer.concat(chunks);
}

/** Имя файла из заголовка: без путей и управляющих символов. */
function fileName(req) {
  let name = '';
  try { name = decodeURIComponent(String(req.headers['x-file-name'] ?? '')); } catch { /* оставим пустым */ }
  name = name.replace(/[\\/\u0000-\u001f]/g, '_').trim().slice(0, 200);
  return name || 'file';
}

/** Ошибка дневника -> ответ приложению. */
function answerFailed(res, tgId, e) {
  console.error(`[answer] ${tgId}: ${e.code ?? e.status ?? 'error'} ${e.message}`);
  const status = e.status ?? { session_expired: 401, rejected: 409, forbidden: 403 }[e.code] ?? 502;
  const message = e.message;
  return send(res, status, { error: message });
}

function authUser(req) {
  if (config.demo) return { id: 1 };
  return verifyInitData(req.headers['x-telegram-init-data'], config.botToken);
}

// Вход идёт в фоне: он занимает несколько секунд, а запрос приложения должен ответить сразу
// (иначе тоннель обрывает его с ошибкой 502). tgId -> { pending: true } или { error }.
const logins = new Map();

function parseList(json) {
  try { const v = JSON.parse(json ?? '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; }
  catch { return []; }
}

/** Короткий ответ для опроса, пока идёт вход или синхронизация. */
function status(tgId) {
  const u = db.prepare('SELECT session IS NOT NULL AS logged, last_sync FROM users WHERE tg_id = ?').get(tgId);
  const login = logins.get(tgId);
  return { loggedIn: !!u?.logged, loggingIn: !!login?.pending, loginError: login?.error ?? null, syncing: running.has(tgId), lastSync: u?.last_sync ?? null };
}

/** Понедельник прошлой недели: расписание старше этого приложению не нужно. */
function scheduleFrom() {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7) - 7);
  return d.toISOString().slice(0, 10);
}

/** Карточка Небосхила: что летит + наш процент, когда прогноз обучен. Список целей наружу не отдаём. */
function skyState() {
  const { approaching, ...s } = sky.summary();
  const trained = skyLog.trained();
  const chance = trained && !s.alarm ? skyLog.predict(approaching) : null;
  return { ...s, chance: chance?.p ?? null, horizon: HORIZON_MIN, learning: trained ? null : { alarms: skyLog.alarmsCount(), need: MIN_ALARMS } };
}

function state(tgId) {
  const u = db.prepare('SELECT session, student_name, school_name, last_sync, sync_error, semester2_start, hidden_subjects FROM users WHERE tg_id = ?').get(tgId);
  if (!u?.session) {
    const login = logins.get(tgId);
    return { loggedIn: false, loggingIn: !!login?.pending, error: login?.error ?? u?.sync_error ?? null };
  }
  const tasks = db.prepare(`SELECT task_id AS id, subject, text, topic, due, assigned, files, done, backdated, changed, removed, archived, answered, undated, first_seen AS firstSeen, note
    FROM tasks WHERE tg_id = ? ORDER BY due, subject`).all(tgId)
    .map((t) => ({ ...t, done: !!t.done, backdated: !!t.backdated, changed: !!t.changed, removed: !!t.removed, archived: !!t.archived, answered: !!t.answered, undated: !!t.undated,
      kind: taskKind(t.text) })); // контрольна, самостійна, тест, лабораторна, практична или null
  const lessons = db.prepare(`SELECT lesson_id AS id, date, number, start, duration, subject, room, teacher, topic, status, reason
    FROM lessons WHERE tg_id = ? AND date >= ? ORDER BY date, number, start`).all(tgId, scheduleFrom());
  const grades = db.prepare(`SELECT grade_id AS id, subject, date, label, value, kind, type, topic, comment
    FROM grades WHERE tg_id = ? ORDER BY date DESC, grade_id DESC`).all(tgId);
  return {
    loggedIn: true, student: u.student_name, school: u.school_name, lastSync: u.last_sync, error: u.sync_error,
    syncing: running.has(tgId), tasks, lessons, grades,
    semester2Start: u.semester2_start ?? null, // с какой даты идёт второй семестр, если дневник это сообщил
    canAnswer: typeof provider.submitAnswer === 'function',
    sky: skyFor(tgId, u.school_name) ? skyState() : null, // шанс тривоги по даним Небосхилу
    ai: ai.allowed(tgId) && ai.available() ? ai.status(tgId) : null, // ИИ-помощник: только для разрешённых ID
    hiddenSubjects: parseList(u.hidden_subjects), // предметы, скрытые во вкладке «Домашка»
    ...notifyPrefs(tgId), // час вечерней сводки и утреннего напоминания (null — выключено)
  };
}

// Защита от подбора пароля: не больше 5 неверных паролей в час. Считаются только отказы
// самого дневника; сбои сети и удачные входы в счёт не идут.
const HOUR = 3600_000;
function loginBlocked(tgId) {
  db.prepare('DELETE FROM login_attempts WHERE at < ?').run(Date.now() - HOUR);
  return db.prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE tg_id = ?').get(tgId).n >= 5;
}
const noteBadPassword = (tgId) => db.prepare('INSERT INTO login_attempts (tg_id, at) VALUES (?, ?)').run(tgId, Date.now());
const clearAttempts = (tgId) => db.prepare('DELETE FROM login_attempts WHERE tg_id = ?').run(tgId);
db.exec('DELETE FROM login_attempts'); // счётчик прежней версии считал и сбои сети

async function handleApi(req, res, path) {
  const user = authUser(req);
  if (!user) return send(res, 401, { error: 'Відкрий застосунок через бота в Telegram' });
  const tgId = user.id;

  if (req.method === 'GET' && path === '/api/state') {
    const st = state(tgId);
    if (st.loggedIn) { stats.count('app_opens'); stats.seen(tgId); }
    return send(res, 200, st);
  }
  // Короткий ответ для опроса во время входа и синхронизации, чтобы не гонять весь список каждые 2 секунды.
  if (req.method === 'GET' && path === '/api/status') return send(res, 200, status(tgId));

  if (req.method === 'POST' && path === '/api/login') {
    const { username, password } = await readJson(req);
    if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
      return send(res, 400, { error: 'Введи логін і пароль' });
    }
    if (loginBlocked(tgId)) return send(res, 429, { error: 'Забагато невірних паролів. Спробуй за годину' });
    if (!logins.get(tgId)?.pending) {
      logins.set(tgId, { pending: true });
      const name = username.trim();
      // Пароль живёт только в этом замыкании, пока идёт вход; ни в базу, ни в журнал он не попадает.
      provider.login(name, password).then((session) => {
        db.prepare(`INSERT INTO users (tg_id, student_name, school_name, created_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(tg_id) DO UPDATE SET student_name = excluded.student_name, school_name = excluded.school_name, sync_error = NULL`)
          .run(tgId, session.studentName ?? null, session.schoolName ?? null, new Date().toISOString());
        saveSession(tgId, session);
        clearAttempts(tgId);
        logins.delete(tgId);
        console.log(`[login] ${tgId}: вход выполнен`);
        stats.count('logins');
        startSync(tgId);
      }).catch((e) => {
        console.error(`[login] ${tgId}: ${e.code ?? 'error'} ${e.message}`);
        if (e.code === 'bad_credentials') noteBadPassword(tgId);
        const known = e.code === 'bad_credentials' || e.code === 'not_student';
        logins.set(tgId, { error: known ? e.message : `Не вдалося увійти: ${e.message}` });
      });
    }
    return send(res, 200, state(tgId));
  }

  if (req.method === 'POST' && path === '/api/prefs') {
    // Частичное обновление: приходят только те настройки, которые поменялись.
    const body = await readJson(req);
    if (!loggedIn(tgId)) return send(res, 401, { error: 'Потрібно увійти' });
    if ('hiddenSubjects' in body) {
      const list = body.hiddenSubjects;
      if (!Array.isArray(list) || list.length > 100 || list.some((x) => typeof x !== 'string' || x.length > 200)) {
        return send(res, 400, { error: 'Некоректний список предметів' });
      }
      db.prepare('UPDATE users SET hidden_subjects = ? WHERE tg_id = ?').run(JSON.stringify([...new Set(list)]), tgId);
    }
    for (const [key, range, apply] of [['digestHour', EVENING, setDigest], ['morningHour', MORNING, setMorning]]) {
      if (!(key in body)) continue;
      const v = body[key];
      if (v !== null && !(Number.isInteger(v) && v >= range[0] && v <= range[1])) return send(res, 400, { error: 'Некоректний час' });
      apply(tgId, v);
    }
    return send(res, 200, { ok: true, ...notifyPrefs(tgId) });
  }


  if (req.method === 'POST' && path === '/api/sync') {
    startSync(tgId);
    return send(res, 200, state(tgId));
  }

  const nm = /^\/api\/tasks\/([^/]+)\/note$/.exec(path);
  if (req.method === 'POST' && nm) {
    const { note } = await readJson(req);
    if (note != null && (typeof note !== 'string' || note.length > 500)) return send(res, 400, { error: 'Нотатка до 500 символів' });
    const r = db.prepare('UPDATE tasks SET note = ? WHERE tg_id = ? AND task_id = ?').run(note?.trim() || null, tgId, decodeURIComponent(nm[1]));
    return r.changes ? send(res, 200, { ok: true }) : send(res, 404, { error: 'Завдання не знайдено' });
  }

  if (req.method === 'POST' && path === '/api/calendar') {
    // Личная ссылка на календарь; reset — выдать новую, старая перестанет работать.
    const { reset } = await readJson(req);
    const row = db.prepare('SELECT cal_salt FROM users WHERE tg_id = ? AND session IS NOT NULL').get(tgId);
    if (!row) return send(res, 401, { error: 'Потрібно увійти' });
    let salt = row.cal_salt;
    if (!salt || reset) {
      salt = randomBytes(12).toString('hex');
      db.prepare('UPDATE users SET cal_salt = ? WHERE tg_id = ?').run(salt, tgId);
    }
    return send(res, 200, { url: `${config.publicUrl}/cal/${calendarToken(config.secretKey, tgId, salt)}.ics` });
  }

  const m = /^\/api\/tasks\/([^/]+)\/done$/.exec(path);
  if (req.method === 'POST' && m) {
    const { done } = await readJson(req);
    const r = db.prepare('UPDATE tasks SET done = ?, done_at = ?, changed = 0, archived = 0 WHERE tg_id = ? AND task_id = ?')
      .run(done ? 1 : 0, done ? new Date().toISOString() : null, tgId, decodeURIComponent(m[1]));
    if (r.changes) {
      // «Вовремя» — отмечено не позже дня, к которому задание задано.
      const due = db.prepare('SELECT due FROM tasks WHERE tg_id = ? AND task_id = ?').get(tgId, decodeURIComponent(m[1]))?.due;
      if (done) { stats.count('tasks_ticked'); if (due && due >= kyivNow().date) stats.count('ticked_in_time'); }
      else stats.count('tasks_unticked');
      stats.seen(tgId);
    }
    return r.changes ? send(res, 200, { ok: true }) : send(res, 404, { error: 'Завдання не знайдено' });
  }

  // ----- ИИ-помощник: только для AI_ALLOWED_IDS -----
  const aim = /^\/api\/ai\/([^/]+)$/.exec(path);
  if (req.method === 'POST' && aim) {
    if (!ai.allowed(tgId)) return send(res, 404, { error: 'Not found' });
    const task = db.prepare('SELECT subject, text, topic FROM tasks WHERE tg_id = ? AND task_id = ?').get(tgId, decodeURIComponent(aim[1]));
    if (!task) return send(res, 404, { error: 'Завдання не знайдено' });
    const body = await readJson(req, 8_000_000);
    try {
      const out = await ai.run(tgId, { mode: body.mode, task, extra: body.extra, answer: body.answer, image: body.image ?? null });
      console.log(`[ai] ${tgId}: ${body.mode}, $${out.cost.toFixed(4)}`);
      return send(res, 200, out);
    } catch (e) {
      console.error(`[ai] ${tgId}: ${e.message}`);
      return send(res, e.status ?? 500, { error: e.message, ai: ai.status(tgId) });
    }
  }

  // ----- ответ на задание: читается и сохраняется прямо в дневнике -----
  const am = /^\/api\/tasks\/(\d+)\/(answer|files|files\/(\d+)\/(?:remove|link))$/.exec(path);
  if (am) {
    const [, taskId, action, fileId] = am;
    if (typeof provider.submitAnswer !== 'function') return send(res, 404, { error: 'Not found' });
    // Только свои задания: id берётся из списка пользователя, а не из запроса на слово.
    if (!db.prepare('SELECT 1 FROM tasks WHERE tg_id = ? AND task_id = ?').get(tgId, taskId)) {
      return send(res, 404, { error: 'Завдання не знайдено' });
    }
    try {
      if (req.method === 'GET' && action === 'answer') {
        return send(res, 200, await withSession(tgId, (s) => provider.getAnswer(s, taskId)));
      }
      if (req.method === 'POST' && action === 'answer') {
        const { text } = await readJson(req);
        if (text != null && typeof text !== 'string') return send(res, 400, { error: 'Некоректна відповідь' });
        const answer = await withSession(tgId, (s) => provider.submitAnswer(s, taskId, text ?? ''));
        db.prepare(`UPDATE tasks SET answered = 1, done = 1, done_at = ?, archived = 0, changed = 0, files = ?
          WHERE tg_id = ? AND task_id = ?`).run(new Date().toISOString(), answer.files.length, tgId, taskId);
        console.log(`[answer] ${tgId}: ответ на задание ${taskId} сохранён в дневнике (файлов: ${answer.files.length})`);
        stats.count('answers_sent');
        return send(res, 200, answer);
      }
      if (req.method === 'POST' && action === 'files') {
        const name = fileName(req);
        const type = String(req.headers['content-type'] ?? 'application/octet-stream');
        const file = new File([await readUpload(req)], name, { type });
        await withSession(tgId, (s) => provider.uploadAnswerFile(s, taskId, file, name));
        return send(res, 200, await withSession(tgId, (s) => provider.getAnswer(s, taskId)));
      }
      if (req.method === 'POST' && fileId && action.endsWith('/link')) {
        // Браузер не может передать подпись Telegram при скачивании, поэтому выдаём
        // отдельную ссылку на этот один файл, действующую пять минут.
        return send(res, 200, { url: `/f/${signToken({ u: tgId, t: taskId, f: fileId }, config.secretKey, 300)}` });
      }
      if (req.method === 'POST' && fileId) {
        await withSession(tgId, (s) => provider.removeAnswerFile(s, taskId, fileId));
        return send(res, 200, await withSession(tgId, (s) => provider.getAnswer(s, taskId)));
      }
    } catch (e) {
      return answerFailed(res, tgId, e);
    }
    return send(res, 405, { error: 'Method not allowed' });
  }

  if (req.method === 'POST' && path === '/api/logout') {
    deleteUser(tgId);
    console.log(`[logout] ${tgId}: пользователь стёр свои данные`);
    stats.count('logouts');
    return send(res, 200, { loggedIn: false });
  }
  return send(res, 404, { error: 'Not found' });
}

// Типы, которые безопасно показать прямо в браузере; всё остальное отдаётся на скачивание.
const INLINE = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf']);

/** Файл задания по подписанной ссылке /f/<токен>: читается из дневника и сразу передаётся дальше. */
async function handleFile(res, token) {
  const link = verifyToken(token, config.secretKey);
  if (!link || typeof provider.openFile !== 'function') {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Посилання недійсне або застаріло. Відкрий файл із застосунку ще раз.');
    return;
  }
  let file;
  try {
    if (!db.prepare('SELECT 1 FROM tasks WHERE tg_id = ? AND task_id = ?').get(link.u, String(link.t))) throw new Error('задание не найдено');
    file = await withSession(link.u, (s) => provider.openFile(s, link.t, link.f));
  } catch (e) {
    console.error(`[file] ${link.u}: ${e.code ?? 'error'} ${e.message}`);
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Не вдалося отримати файл зі щоденника.');
    return;
  }
  const mime = String(file.mime).split(';')[0].trim().toLowerCase();
  const headers = {
    'Content-Type': INLINE.has(mime) ? mime : 'application/octet-stream',
    'Content-Disposition': `${INLINE.has(mime) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': 'sandbox', // чужой файл не должен ничего исполнять на адресе бота
    'Cache-Control': 'private, no-store',
  };
  if (file.size) headers['Content-Length'] = file.size;
  res.writeHead(200, headers);
  Readable.fromWeb(file.body).on('error', () => res.destroy()).pipe(res);
}

/** Календарь по личной ссылке: уроки с прошлой недели и несделанная домашка. */
function handleCalendar(res, token) {
  const tgId = checkCalendarToken(token, config.secretKey, (id) => db.prepare('SELECT cal_salt FROM users WHERE tg_id = ?').get(id)?.cal_salt);
  if (!tgId) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Посилання недійсне'); return; }
  const since = new Date(Date.parse(`${kyivNow().date}T00:00:00Z`) - 14 * 86400000).toISOString().slice(0, 10);
  const hidden = new Set(parseList(db.prepare('SELECT hidden_subjects FROM users WHERE tg_id = ?').get(tgId)?.hidden_subjects));
  const lessons = db.prepare('SELECT lesson_id, date, number, start, duration, subject, room, teacher, topic, status FROM lessons WHERE tg_id = ? AND date >= ?').all(tgId, since);
  const tasks = db.prepare('SELECT task_id, subject, text, due, done, removed, archived, note FROM tasks WHERE tg_id = ? AND due >= ?').all(tgId, since)
    .filter((t) => !hidden.has(t.subject));
  res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'private, max-age=900' });
  res.end(buildCalendar({ lessons, tasks }));
}

async function handleStatic(res, path) {
  const rel = normalize(path === '/' ? 'index.html' : path.slice(1));
  if (rel.startsWith('..') || !MIME[extname(rel)]) { res.writeHead(404).end(); return; }
  try {
    const body = await readFile(join(WEB, rel));
    res.writeHead(200, { 'Content-Type': MIME[extname(rel)], 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch { res.writeHead(404).end(); }
}

createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  try {
    if (path.startsWith('/api/')) await handleApi(req, res, path);
    else if (req.method === 'GET' && path.startsWith('/f/')) await handleFile(res, path.slice(3));
    else if (req.method === 'GET' && /^\/cal\/[\w-]+\.ics$/.test(path)) handleCalendar(res, path.slice(5, -4));
    else if (req.method === 'GET') await handleStatic(res, path);
    else res.writeHead(405).end();
  } catch (e) {
    console.error('[http]', e.message);
    if (!res.headersSent) send(res, e.status ?? 500, { error: e.status ? e.message : 'Помилка сервера' });
  }
}).listen(config.port, () => {
  console.log(`Сервер: http://localhost:${config.port}${config.demo ? ' (демо-режим)' : ''}`);
});

// ---------- фоновые задачи ----------
async function syncAll() {
  const ids = db.prepare('SELECT tg_id FROM users WHERE session IS NOT NULL').all().map((r) => r.tg_id);
  for (const id of ids) {
    await runSync(id, { notify: true }).catch((e) => console.error(`[sync] ${id}: ${e.message}`));
    await new Promise((r) => setTimeout(r, 2000)); // пользователи по очереди, с паузой
  }
}
setInterval(() => { syncAll().catch((e) => console.error('[sync]', e.message)); }, config.syncMinutes * 60_000).unref?.();
// Вечерняя сводка и утреннее напоминание: каждые две минуты смотрим, кому пора, и пишем каждому
// не чаще раза в день. Если бот был выключен в нужный час, напишет, когда включится (но не позже 23:00 и 12:00).
async function sendDigests() {
  const now = kyivNow();
  const users = db.prepare(`SELECT tg_id, digest, digest_hour, digest_sent, morning_hour, morning_sent
    FROM users WHERE session IS NOT NULL`).all();
  for (const u of users) {
    const evening = u.digest_hour ?? config.digestHour;
    if (u.digest && now.minutes >= evening * 60 && now.minutes < 23 * 60 && (u.digest_sent ?? '') < now.date) {
      db.prepare('UPDATE users SET digest_sent = ? WHERE tg_id = ?').run(now.date, u.tg_id);
      const text = digestText(db, u.tg_id, now.date);
      if (text && bot) { await bot.send(u.tg_id, text, true); stats.count('messages_sent'); stats.count('digests_sent'); }
    }
    if (u.morning_hour != null && now.minutes >= u.morning_hour * 60 && now.minutes < 12 * 60 && (u.morning_sent ?? '') < now.date) {
      db.prepare('UPDATE users SET morning_sent = ? WHERE tg_id = ?').run(now.date, u.tg_id);
      const text = morningText(db, u.tg_id, now.date);
      if (text && bot) { await bot.send(u.tg_id, text, true); stats.count('messages_sent'); stats.count('mornings_sent'); }
    }
  }
}
setInterval(() => { sendDigests().catch((e) => console.error('[digest]', e.message)); }, 2 * 60_000).unref?.();

// Резервная копия базы раз в день (проверяем каждый час и через минуту после запуска).
function backup() {
  try {
    const yesterday = new Date(Date.parse(`${kyivNow().date}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    if (stats.closeDay(yesterday)) console.log(`[stats] итоги за ${yesterday} записаны`);
    const file = backupDatabase(db, config.dbPath, kyivNow().date);
    if (file) console.log(`[backup] копия базы: ${file}`);
  } catch (e) {
    console.error('[backup]', e.message);
  }
}
setTimeout(backup, 60_000).unref?.();
setInterval(backup, 60 * 60_000).unref?.();

// «Что нового»: через полминуты после запуска, когда бот уже на связи с Telegram.
if (bot) {
  setTimeout(async () => {
    try {
      const changelog = await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8').catch(() => '');
      const sent = await announceRelease({ db, version: VERSION, changelog, send: (id, text) => bot.send(id, text, true) });
      if (sent) { console.log(`[release] разослано «что нового» в ${VERSION}: ${sent}`); stats.count('messages_sent', sent); }
    } catch (e) { console.error('[release]', e.message); }
  }, Number(process.env.RELEASE_DELAY_MS ?? 30_000)).unref?.();
}

if (bot) bot.poll();
