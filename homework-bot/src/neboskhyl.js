// Небосхил (партнёрский API): цели, летящие к городу, и сколько минут до точки.
// Условия доступа: ключ только на сервере и только в заголовке X-Api-Key, не чаще раза в 10 с на область,
// данные только для этого школьного бота, в сообщениях — «Джерело: Небосхил» со ссылкой.
// Небосхил не официальный источник: при объявленной тревоге бот всегда пишет «йди в укриття», без прогнозов.

export const SOURCE = { name: 'Небосхил', url: 'https://neboskhyl.com' };
const API = 'https://api.neboskhyl.com/api/partner/now';
const PROB = { low: 25, medium: 50, high: 75, низька: 25, середня: 50, висока: 75 };

const pickNum = (o, keys) => { for (const k of keys) { const v = Number(o?.[k]); if (o?.[k] != null && Number.isFinite(v)) return v; } return null; };
const pickStr = (o, keys) => { for (const k of keys) if (typeof o?.[k] === 'string' && o[k]) return o[k]; return null; };

/** Вероятность в процентах: «high» → 75, 0.5 → 50, 75 → 75. */
export function probability(v) {
  if (v == null) return null;
  if (typeof v === 'string' && PROB[v.toLowerCase()] != null) return PROB[v.toLowerCase()];
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.round(n <= 1 ? n * 100 : n);
}

/**
 * Приводит ответ API к одному виду. Формат ответа в документации не описан, поэтому разбор терпимый
 * к названиям полей; настоящую структуру показывает команда /nebo, по ней разбор можно уточнить.
 */
export function normalize(raw) {
  const list = Array.isArray(raw) ? raw
    : [raw?.objects, raw?.targets, raw?.items, raw?.threats, raw?.data, raw?.data?.objects].find(Array.isArray) ?? [];
  const alarmRaw = raw?.alarm ?? raw?.alert ?? raw?.air_alert ?? raw?.region?.alarm ?? raw?.alarm_active ?? null;
  const alarm = typeof alarmRaw === 'object' && alarmRaw ? !!(alarmRaw.active ?? alarmRaw.status === 'active') : !!alarmRaw;
  const threats = list.map((o) => ({
    type: pickStr(o, ['type', 'kind', 'category', 'target_type']) ?? 'ціль',
    minutes: pickNum(o, ['eta_min', 'eta_minutes', 'minutes', 'eta', 'time_to_point', 'eta_to_point']),
    probability: probability(o?.probability ?? o?.chance ?? o?.likelihood ?? o?.confidence),
    toPoint: o?.heading_to_point ?? o?.to_point ?? o?.towards_point ?? o?.approaching ?? null,
    distanceKm: pickNum(o, ['distance_km', 'distance', 'dist_km']),
    direction: pickStr(o, ['direction', 'course', 'heading', 'target', 'destination']),
  }));
  return { alarm, threats };
}

/** Главное для класса: ближайшая цель, которая летит к точке (или ближе всех по времени). */
export function forecast({ alarm, threats }) {
  if (alarm) return { alarm: true };
  const relevant = threats
    .filter((t) => t.toPoint !== false && t.minutes != null && t.minutes <= 30)
    .sort((a, b) => (b.probability ?? 0) - (a.probability ?? 0) || a.minutes - b.minutes);
  if (!relevant.length) return { alarm: false, threat: null, count: threats.length };
  return { alarm: false, threat: relevant[0], count: relevant.length };
}

export function createNeboskhyl({ key, region = '04', lat, lon, radius, userAgent = 'CharityES/1.0', fetchImpl = fetch, intervalMs = 15_000 }) {
  let latest = null; // { at, raw, ...normalize }
  let lastError = null;
  let timer = null;
  let stopped = false;

  const url = () => {
    const u = new URL(API);
    u.searchParams.set('region', region);
    if (lat != null && lon != null) { u.searchParams.set('lat', lat); u.searchParams.set('lon', lon); if (radius) u.searchParams.set('radius', radius); }
    return u.href;
  };

  /** Один запрос. Возвращает, через сколько мс спрашивать снова (null — прекратить). */
  async function tick() {
    try {
      const res = await fetchImpl(url(), { headers: { 'X-Api-Key': key, 'User-Agent': userAgent, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        latest = { at: Date.now(), raw: body, ...normalize(body) };
        lastError = null;
        return intervalMs;
      }
      lastError = `${res.status} ${body.error ?? ''}`.trim();
      console.error(`[nebo] ${lastError}`);
      if (res.status === 401 || res.status === 403) return null; // ключ неверный или отозван — не долбим API
      if (res.status === 429) return Math.max(intervalMs, (Number(res.headers.get('retry-after')) || 30) * 1000);
      if (res.status === 400) return null; // неправильные region/lat/lon в .env
      return 60_000; // 5xx — их временная ошибка
    } catch (e) {
      lastError = e.message;
      return 60_000;
    }
  }

  async function loop() {
    if (stopped) return;
    const next = await tick();
    if (next == null) { console.error('[nebo] опрос остановлен: проверь NEBOSKHYL_API_KEY и NEBOSKHYL_REGION в .env'); return; }
    timer = setTimeout(loop, Math.max(10_000, next)); // правило Небосхила: не чаще раза в 10 с
    timer.unref?.();
  }

  /** Что показать в приложении. Данные старше 2 минут считаются устаревшими и не показываются. */
  function summary() {
    if (!latest || Date.now() - latest.at > 120_000) return { stale: true, error: lastError ? 'Дані Небосхилу зараз недоступні' : null, source: SOURCE };
    return { stale: false, updatedAt: new Date(latest.at).toISOString(), ...forecast(latest), source: SOURCE };
  }

  /** Для /nebo: структура ответа без значений-строк длиннее 40 символов. */
  function debug() {
    if (!latest) return `Ще немає відповіді. Помилка: ${lastError ?? 'немає'}`;
    const first = (Array.isArray(latest.raw) ? latest.raw : Object.values(latest.raw).find(Array.isArray))?.[0];
    return [
      `Відповідь ${Math.round((Date.now() - latest.at) / 1000)} с тому. Поля верхнього рівня: ${Array.isArray(latest.raw) ? '(масив)' : Object.keys(latest.raw).join(', ')}`,
      first ? `Перший об’єкт:\n${JSON.stringify(first, (k, v) => (typeof v === 'string' && v.length > 40 ? `${v.slice(0, 40)}…` : v), 1).slice(0, 1500)}` : 'Об’єктів зараз немає',
      `Розібрано: тривога=${latest.alarm}, цілей=${latest.threats.length}`,
      `Помилка: ${lastError ?? 'немає'}`,
    ].join('\n\n');
  }

  return { start: () => { stopped = false; loop(); }, stop: () => { stopped = true; clearTimeout(timer); }, tick, summary, debug };
}
