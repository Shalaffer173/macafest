// Небосхил (партнёрский API): цели, летящие к городу, и сколько минут до точки.
// Условия доступа: ключ только на сервере и только в заголовке X-Api-Key, не чаще раза в 10 с на область,
// данные только для этого школьного бота, в сообщениях — «Джерело: Небосхил» со ссылкой.
// Небосхил не официальный источник: при объявленной тревоге бот всегда пишет «йди в укриття», без прогнозов.

export const SOURCE = { name: 'Небосхил', url: 'https://neboskhyl.com' };
const API = 'https://api.neboskhyl.com/api/partner/now';
export const MIN_ALARMS = 20; // столько начал тревоги нужно, чтобы прогноз считался по своей статистике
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

const ON = new Set(['active', 'on', 'alert', 'alarm', 'air_raid', 'true', 'yes', '1', 'тривога', 'активна']);
const OFF = new Set(['inactive', 'off', 'none', 'clear', 'calm', 'false', 'no', '0', 'відбій', 'немає', '']);

/**
 * Идёт ли тревога. Формат поля alert в документации не описан, поэтому понимаем разные варианты:
 * true, "active", { active: true }, { status: "on" }, { point: {...}, city: {...} } и массивы районов.
 * Если в alert есть часть про нашу точку или город — смотрим только её.
 */
export function isAlarm(v) {
  if (v == null) return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v > 0;
  if (typeof v === 'string') { const t = v.trim().toLowerCase(); return ON.has(t) ? true : OFF.has(t) ? false : false; }
  if (Array.isArray(v)) return v.some(isAlarm);
  for (const k of ['point', 'atPoint', 'city', 'hromada', 'community']) if (v[k] != null) return isAlarm(v[k]);
  for (const k of ['active', 'isActive', 'is_active', 'on', 'enabled', 'alarm', 'alert']) if (typeof v[k] === 'boolean') return v[k];
  for (const k of ['status', 'state', 'type', 'value']) if (typeof v[k] === 'string') return isAlarm(v[k]);
  if (v.since || v.startedAt || v.started_at || v.start) return !(v.end || v.endedAt || v.ended_at);
  for (const k of ['districts', 'raions', 'areas', 'items', 'list']) if (Array.isArray(v[k])) return v[k].some(isAlarm);
  return false;
}

/**
 * Приводит ответ API к одному виду. Формат ответа в документации не описан, поэтому разбор терпимый
 * к названиям полей; настоящую структуру показывает команда /nebo, по ней разбор можно уточнить.
 */
// Типы целей Небосхила → подпись и типичная скорость (км/ч), если API не дал скорость сам.
const TYPES = {
  shahed: ['шахед', 170], drone: ['дрон', 170], uav: ['дрон', 170], gerbera: ['дрон-імітатор', 170],
  missile: ['крилата ракета', 800], cruise: ['крилата ракета', 800], ballistic: ['балістика', 3000],
  kab: ['КАБ', 400], guided_bomb: ['КАБ', 400], jet: ['літак', 700], aircraft: ['літак', 700], helicopter: ['гелікоптер', 200],
};
export const typeLabel = (t) => TYPES[String(t ?? '').toLowerCase()]?.[0] ?? (t || 'ціль');

/**
 * Приводит ответ API к одному виду. Формат Небосхила (30.11.2026):
 * objects[]: { type, count, position: { lat, lon, place, time }, course, motion, confidence: low|medium|high,
 *              toPoint: { distanceKm, approaching } }. Минут до точки API не даёт — считаем по скорости.
 */
export function normalize(raw) {
  const list = Array.isArray(raw) ? raw
    : [raw?.objects, raw?.targets, raw?.items, raw?.threats, raw?.data, raw?.data?.objects].find(Array.isArray) ?? [];
  const alarm = isAlarm(raw?.alert ?? raw?.alarm ?? null);
  const threats = list.map((o) => {
    const tp = o?.toPoint && typeof o.toPoint === 'object' ? o.toPoint : {};
    const type = pickStr(o, ['type', 'kind']) ?? 'unknown';
    const distanceKm = pickNum(tp, ['distanceKm', 'distance_km', 'distance']) ?? pickNum(o, ['distanceKm', 'distance_km']);
    const speed = pickNum(o?.motion ?? {}, ['speedKmh', 'speed_kmh', 'speed']) ?? TYPES[type.toLowerCase()]?.[1] ?? null;
    const given = pickNum(tp, ['etaMin', 'eta_min', 'etaMinutes', 'minutes']) ?? pickNum(o, ['etaMin', 'eta_min']);
    const minutes = given ?? (distanceKm != null && speed ? Math.round((distanceKm / speed) * 600) / 10 : null);
    const course = o?.course;
    return {
      id: o?.id ?? null,
      type: typeLabel(type),
      count: Number(o?.count) || 1,
      minutes,
      estimated: given == null && minutes != null, // минуты посчитаны ботом по типичной скорости
      probability: probability(o?.probability ?? o?.confidence),
      toPoint: typeof tp.approaching === 'boolean' ? tp.approaching : (typeof o?.toPoint === 'boolean' ? o.toPoint : null),
      distanceKm,
      direction: typeof course === 'string' ? course : (course?.to ?? course?.place ?? o?.position?.place ?? null),
    };
  });
  return { alarm, threats };
}

/** Главное для класса: ближайшая цель, которая летит к точке (или ближе всех по времени). */
export function forecast({ alarm, threats }) {
  if (alarm) return { alarm: true };
  const relevant = threats
    .filter((t) => t.toPoint === true && t.minutes != null && t.minutes <= 30)
    .sort((a, b) => (b.probability ?? 0) - (a.probability ?? 0) || a.minutes - b.minutes);
  if (!relevant.length) return { alarm: false, threat: null, count: threats.length };
  return { alarm: false, threat: relevant[0], count: relevant.length };
}

export function createNeboskhyl({ key, region = '04', lat, lon, radius, userAgent = 'CharityES/1.0', fetchImpl = fetch, intervalMs = 15_000, onUpdate }) {
  let latest = null; // { at, raw, ...normalize }
  let sample = null; // последняя увиденная цель — для /nebo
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
        // Первую реальную цель запоминаем для /nebo: по ней видно настоящие названия полей.
        const objs = Array.isArray(body?.objects) ? body.objects : [];
        if (objs.length) sample = { at: latest.at, object: objs[0], alert: body.alert, point: body.point };
        lastError = null;
        try { onUpdate?.(latest); } catch (e) { console.error('[nebo] статистика:', e.message); }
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
    // fresh=false — Небосхил сам говорит, что картина устарела: прогноз не показываем.
    if (!latest || Date.now() - latest.at > 120_000 || latest.raw?.fresh === false) return { stale: true, error: lastError ? 'Дані Небосхилу зараз недоступні' : null, source: SOURCE };
    return { stale: false, updatedAt: new Date(latest.at).toISOString(), ...forecast(latest), source: SOURCE };
  }

  /** Для /nebo: структура ответа без значений-строк длиннее 40 символов. */
  function debug() {
    if (!latest) return `Ще немає відповіді. Помилка: ${lastError ?? 'немає'}`;
    const first = (Array.isArray(latest.raw) ? latest.raw : Object.values(latest.raw).find(Array.isArray))?.[0];
    return [
      `Відповідь ${Math.round((Date.now() - latest.at) / 1000)} с тому. Поля верхнього рівня: ${Array.isArray(latest.raw) ? '(масив)' : Object.keys(latest.raw).join(', ')}`,
      first ? `Перший об’єкт:\n${JSON.stringify(first, (k, v) => (typeof v === 'string' && v.length > 40 ? `${v.slice(0, 40)}…` : v), 1).slice(0, 1500)}` : 'Об’єктів зараз немає',
      `alert: ${JSON.stringify(latest.raw?.alert)} · fresh: ${latest.raw?.fresh} · pictureAgeSec: ${latest.raw?.pictureAgeSec}`,
      sample ? `Остання побачена ціль (${new Date(sample.at).toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv' })}):\n${JSON.stringify(sample.object, null, 1).slice(0, 1500)}` : 'Цілей ще не було від запуску',
      `Розібрано: тривога=${latest.alarm}, цілей=${latest.threats.length}`,
      `Помилка: ${lastError ?? 'немає'}`,
    ].join('\n\n');
  }

  const snapshot = () => (latest && Date.now() - latest.at <= 120_000 && latest.raw?.fresh !== false ? latest : null);
  return { region, start: () => { stopped = false; loop(); }, stop: () => { stopped = true; clearTimeout(timer); }, tick, summary, debug, snapshot };
}

/**
 * Несколько областей сразу: цели к Днепру летят и через соседние (например, Запорожскую — 23).
 * Лимит Небосхила — на каждую область отдельно, поэтому у каждой свой опрос.
 * Тревога берётся из первой (своей) области, цели — из всех, без повторов по id.
 */
export function createSky({ regions, onUpdate, ...opts }) {
  const list = (Array.isArray(regions) ? regions : String(regions ?? '04').split(/[\s,]+/)).filter(Boolean);
  const merged = () => {
    const home = parts[0].snapshot();
    if (!home) return null;
    const seen = new Set(), threats = [];
    for (const p of parts) for (const t of p.snapshot()?.threats ?? []) {
      if (t.id != null && seen.has(t.id)) continue;
      if (t.id != null) seen.add(t.id);
      threats.push(t);
    }
    return { at: home.at, alarm: home.alarm, threats };
  };
  const parts = list.map((region, i) => createNeboskhyl({ ...opts, region,
    onUpdate: i === 0 ? () => { const m = merged(); if (m) onUpdate?.(m); } : undefined }));
  return {
    start: () => parts.forEach((p, i) => setTimeout(p.start, i * 3000).unref?.()), // не одновременно
    stop: () => parts.forEach((p) => p.stop()),
    summary: () => {
      const m = merged();
      return m ? { stale: false, updatedAt: new Date(m.at).toISOString(), ...forecast(m), source: SOURCE } : parts[0].summary();
    },
    debug: () => parts.map((p) => `━━ Область ${p.region} ━━\n${p.debug()}`).join('\n\n').slice(0, 3900),
  };
}

/**
 * Статистика для прогноза: когда начиналась тревога и где в этот момент были цели.
 * Хранятся только обезличенные цифры (время, тип, км, минуты), без пользователей.
 * Пока тревог мало, прогноз берётся у Небосхила, а статистика копится.
 */
export function createSkyLog(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS sky_log (
    at INTEGER NOT NULL, alarm INTEGER NOT NULL, targets INTEGER NOT NULL,
    type TEXT, minutes REAL, probability INTEGER, distance_km REAL, alarm_started INTEGER NOT NULL DEFAULT 0)`);
  db.exec('CREATE INDEX IF NOT EXISTS sky_log_at ON sky_log(at)');
  let prevAlarm = null, lastWrite = 0;

  /** Пишем при смене тревоги и раз в минуту, пока рядом есть цели. В тишине — ничего. */
  function record({ at, alarm, threats }) {
    const started = prevAlarm === false && alarm;
    const changed = prevAlarm !== null && prevAlarm !== alarm;
    prevAlarm = alarm;
    const near = threats.filter((t) => t.toPoint !== false && (t.minutes != null || t.distanceKm != null));
    if (!changed && (!near.length || at - lastWrite < 60_000)) return;
    lastWrite = at;
    const best = near.sort((a, b) => (a.minutes ?? a.distanceKm ?? 1e9) - (b.minutes ?? b.distanceKm ?? 1e9))[0];
    db.prepare('INSERT INTO sky_log VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(at, alarm ? 1 : 0, near.length,
      best?.type ?? null, best?.minutes ?? null, best?.probability ?? null, best?.distanceKm ?? null, started ? 1 : 0);
  }

  const alarmsCount = () => db.prepare('SELECT COUNT(*) AS n FROM sky_log WHERE alarm_started = 1').get().n;

  /** Для /nebostat: на каком расстоянии и за сколько минут обычно начиналась тревога. */
  function report() {
    const rows = db.prepare('SELECT type, minutes, distance_km AS km FROM sky_log WHERE alarm_started = 1').all();
    const days = db.prepare('SELECT (MAX(at) - MIN(at)) / 86400000.0 AS d FROM sky_log').get().d ?? 0;
    if (!rows.length) return `Статистика збирається ${days.toFixed(1)} дн. Початків тривоги ще не зафіксовано.`;
    const med = (xs) => { const s = xs.filter((x) => x != null).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
    const byType = Object.entries(Object.groupBy(rows, (r) => r.type ?? 'невідомо')).map(([type, rs]) => {
      const m = med(rs.map((r) => r.minutes)), km = med(rs.map((r) => r.km));
      return `${type}: ${rs.length} разів, медіана ${m != null ? `${m} хв` : '—'} / ${km != null ? `${km} км` : '—'}`;
    });
    return [`Зібрано за ${days.toFixed(1)} дн.: ${rows.length} початків тривоги.`, 'Де була найближча ціль у момент початку тривоги:', ...byType].join('\n');
  }

  return { record, alarmsCount, report };
}
