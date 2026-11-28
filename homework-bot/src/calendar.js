// Календарь в формате iCalendar (.ics): уроки и несделанная домашка.
// Подписка по личной ссылке /cal/<id>-<подпись>.ics: календарь сам обновляется (примерно раз в час —
// это решает приложение календаря, не бот). Подпись зависит от соли пользователя, так что ссылку можно сбросить.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { taskKind, KINDS, IMPORTANT } from './kinds.js';

export function calendarToken(secretKey, tgId, salt) {
  const mac = createHmac('sha256', Buffer.from(secretKey, 'hex')).update(`cal|${tgId}|${salt}`).digest('hex').slice(0, 32);
  return `${tgId}-${mac}`;
}

/** Проверяет ссылку: возвращает tgId или null. getSalt(tgId) даёт текущую соль пользователя. */
export function checkCalendarToken(token, secretKey, getSalt) {
  const m = /^(\d+)-([0-9a-f]{32})$/.exec(String(token ?? ''));
  if (!m) return null;
  const tgId = Number(m[1]);
  const salt = getSalt(tgId);
  if (!salt) return null;
  const expected = Buffer.from(calendarToken(secretKey, tgId, salt).split('-')[1]);
  const given = Buffer.from(m[2]);
  return given.length === expected.length && timingSafeEqual(given, expected) ? tgId : null;
}

const esc = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/[,;]/g, (c) => `\\${c}`);
const ymd = (iso) => iso.replace(/-/g, '');
function nextDay(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
function localTime(date, hhmm, plusMin = 0) {
  const t = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5)) + plusMin;
  const hh = String(Math.floor(t / 60) % 24).padStart(2, '0'), mm = String(t % 60).padStart(2, '0');
  return `${ymd(date)}T${hh}${mm}00`;
}

/** Перенос длинных строк по стандарту: не длиннее 75 байт, кириллицу не разрываем. */
function fold(line) {
  const out = [];
  let cur = '', bytes = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > (out.length ? 74 : 75)) { out.push(cur); cur = ''; bytes = 0; }
    cur += ch; bytes += b;
  }
  out.push(cur);
  return out.join('\r\n ');
}

const KYIV = [
  'BEGIN:VTIMEZONE', 'TZID:Europe/Kyiv',
  'BEGIN:STANDARD', 'DTSTART:19701025T040000', 'TZOFFSETFROM:+0300', 'TZOFFSETTO:+0200', 'TZNAME:EET', 'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU', 'END:STANDARD',
  'BEGIN:DAYLIGHT', 'DTSTART:19700329T030000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0300', 'TZNAME:EEST', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU', 'END:DAYLIGHT',
  'END:VTIMEZONE',
];

/** Собирает календарь. lessons и tasks — строки из базы. */
export function buildCalendar({ lessons, tasks, now = new Date() }) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//homework-bot//UK', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'X-WR-CALNAME:Щоденник', 'X-WR-TIMEZONE:Europe/Kyiv', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H', ...KYIV];
  for (const l of lessons) {
    if (!l.start || l.status === 'canceled' || l.status === 'replaced') continue;
    lines.push('BEGIN:VEVENT', `UID:lesson-${l.lesson_id}@homework-bot`, `DTSTAMP:${stamp}`,
      `DTSTART;TZID=Europe/Kyiv:${localTime(l.date, l.start)}`, `DTEND;TZID=Europe/Kyiv:${localTime(l.date, l.start, l.duration || 45)}`,
      `SUMMARY:${esc(`${l.number ? `${l.number}. ` : ''}${l.subject}${l.status === 'replacement' ? ' (заміна)' : ''}`)}`);
    if (l.room) lines.push(`LOCATION:${esc(/^\d/.test(l.room) ? `каб. ${l.room}` : l.room)}`);
    const about = [l.teacher, l.topic].filter(Boolean).join('\n');
    if (about) lines.push(`DESCRIPTION:${esc(about)}`);
    lines.push('END:VEVENT');
  }
  for (const t of tasks) {
    if (t.done || t.removed || t.archived) continue;
    const kind = taskKind(t.text);
    const title = IMPORTANT.has(kind) ? `⚠️ ${KINDS[kind]}: ${t.subject}` : `ДЗ: ${t.subject}`;
    lines.push('BEGIN:VEVENT', `UID:task-${t.task_id}@homework-bot`, `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${ymd(t.due)}`, `DTEND;VALUE=DATE:${ymd(nextDay(t.due))}`, `SUMMARY:${esc(title)}`,
      `DESCRIPTION:${esc([t.text || 'Без тексту завдання', t.note && `Нотатка: ${t.note}`].filter(Boolean).join('\n'))}`,
      'TRANSP:TRANSPARENT', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}
