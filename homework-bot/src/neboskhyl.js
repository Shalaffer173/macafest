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
      typeKey: type.toLowerCase(),
      type: typeLabel(type),
      descending: o?.descending === true,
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
  if (!relevant.length) return { alarm: false, threat: null, count: threats.length, approaching: [] };
  return { alarm: false, threat: relevant[0], count: relevant.length, approaching: relevant };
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
 * Статистика и прогноз «начнётся ли тревога в ближайшие 10 минут».
 * Пишем обезличенные цифры: моменты начала/конца тревоги и раз в минуту — все цели (тип, км, уверенность, группа).
 * Обучение — частоты по ячейкам «тип × расстояние × уверенность» со сглаживанием к оценке Небосхила.
 */
export const HORIZON_MIN = 10; // за сколько минут вперёд прогноз
export const MIN_SAMPLES = 300; // и столько наблюдений-минут с целями, летящими к городу
const BINS = [10, 20, 35, 50]; // границы расстояний, км
export const distBin = (km) => { const i = BINS.findIndex((b) => km < b); return i < 0 ? `${BINS.at(-1)}+` : `${i ? BINS[i - 1] : 0}-${BINS[i]}`; };
const confWord = (p) => (p == null ? 'н/д' : p >= 70 ? 'висока' : p >= 40 ? 'середня' : 'низька');
const PRIOR_WEIGHT = 4; // «виртуальных» наблюдений с вероятностью Небосхила, пока своих данных мало
const MIN_CELL = 8;

export function createSkyLog(db, { now = () => Date.now() } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS sky_alarms (start INTEGER PRIMARY KEY, end INTEGER)`);
  db.exec(`CREATE TABLE IF NOT EXISTS sky_obs (
    at INTEGER NOT NULL, alarm INTEGER NOT NULL, type TEXT NOT NULL, count INTEGER NOT NULL,
    distance_km REAL, minutes REAL, confidence INTEGER, descending INTEGER NOT NULL, approaching INTEGER, group_size INTEGER NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS sky_obs_at ON sky_obs(at)');
  // Начала тревог из прежней таблицы 0.9.1 переносим, чтобы не потерять.
  const old = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sky_log'").get();
  if (old) db.exec('INSERT OR IGNORE INTO sky_alarms (start) SELECT at FROM sky_log WHERE alarm_started = 1');

  let prevAlarm = null, lastWrite = 0, model = null, modelAt = 0;
  const insert = db.prepare('INSERT INTO sky_obs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');

  function record({ at, alarm, threats }) {
    if (prevAlarm === false && alarm) db.prepare('INSERT OR IGNORE INTO sky_alarms (start) VALUES (?)').run(at);
    if (prevAlarm === true && !alarm) db.prepare('UPDATE sky_alarms SET end = ? WHERE end IS NULL').run(at);
    prevAlarm = alarm;
    const list = threats.filter((t) => t.distanceKm != null).slice(0, 40);
    if (!list.length || at - lastWrite < 60_000) return;
    lastWrite = at;
    const group = list.filter((t) => t.toPoint === true).reduce((n, t) => n + (t.count || 1), 0);
    for (const t of list) {
      insert.run(at, alarm ? 1 : 0, t.typeKey ?? t.type, t.count || 1, t.distanceKm, t.minutes ?? null, t.probability ?? null,
        t.descending ? 1 : 0, t.toPoint == null ? null : t.toPoint ? 1 : 0, group);
    }
  }

  const alarmsCount = () => db.prepare('SELECT COUNT(*) AS n FROM sky_alarms').get().n;

  /** Обучающие примеры: цель летит к городу, тревоги ещё нет; итог — началась ли тревога за HORIZON_MIN. */
  function samples() {
    const cutoff = now() - HORIZON_MIN * 60_000; // у свежих наблюдений итог ещё неизвестен
    return db.prepare(`SELECT o.type, o.distance_km AS km, o.confidence AS conf, o.group_size AS grp,
        EXISTS (SELECT 1 FROM sky_alarms a WHERE a.start > o.at AND a.start <= o.at + ?) AS y
      FROM sky_obs o WHERE o.alarm = 0 AND o.approaching = 1 AND o.at <= ?`).all(HORIZON_MIN * 60_000, cutoff);
  }

  const keys = (type, km, conf) => [`${type}|${distBin(km)}|${confWord(conf)}`, `${type}|${distBin(km)}`, type, '*'];

  function train() {
    const cells = new Map();
    const rows = samples();
    for (const r of rows) for (const k of keys(r.type, r.km, r.conf)) {
      const c = cells.get(k) ?? { n: 0, y: 0 };
      c.n += 1; c.y += r.y; cells.set(k, c);
    }
    model = { cells, n: rows.length };
    modelAt = now();
    return model;
  }

  const getModel = () => (!model || now() - modelAt > 10 * 60_000 ? train() : model);
  const trained = () => alarmsCount() >= MIN_ALARMS && getModel().n >= MIN_SAMPLES;

  /** Вероятность тревоги в ближайшие HORIZON_MIN минут для одной цели, 0–100. */
  function predictOne(t) {
    const m = getModel();
    const prior = (t.probability ?? 30) / 100;
    for (const k of keys(t.typeKey ?? t.type, t.distanceKm ?? 999, t.probability)) {
      const c = m.cells.get(k);
      if (c && c.n >= MIN_CELL) return { p: Math.round(((c.y + PRIOR_WEIGHT * prior) / (c.n + PRIOR_WEIGHT)) * 100), n: c.n, cell: k };
    }
    return { p: Math.round(prior * 100), n: 0, cell: 'Небосхил' };
  }

  /** Для всей картины берём самую опасную цель (оценки по целям не независимы — не перемножаем). */
  function predict(approaching) {
    if (!approaching?.length) return null;
    return approaching.map(predictOne).sort((a, b) => b.p - a.p)[0];
  }

  /** Для /nebostat. */
  function report() {
    const alarms = alarmsCount();
    const span = db.prepare('SELECT MIN(at) AS a, MAX(at) AS b, COUNT(DISTINCT at) AS minutes FROM sky_obs').get();
    const days = span.a ? (span.b - span.a) / 86400000 : 0;
    const m = train();
    const lines = [
      `Збирається ${days.toFixed(1)} дн. Початків тривоги: ${alarms} з ${MIN_ALARMS}. Хвилин з цілями: ${span.minutes}.`,
      `Прикладів для навчання (ціль летить до міста, тривоги ще немає): ${m.n} з ${MIN_SAMPLES}.`,
      trained() ? '✅ Прогноз навчений і показує власний відсоток.' : '🧠 Ще навчається: на картці — що летить і за скільки хвилин, без відсотка.',
    ];
    const rows = [...m.cells.entries()].filter(([k, c]) => k.split('|').length === 2 && c.n >= 3)
      .sort(([a], [b]) => a.localeCompare(b, 'uk', { numeric: true }))
      .map(([k, c]) => `${k.replace('|', ', ')} км: ${c.y}/${c.n} → ${Math.round((c.y / c.n) * 100)}%`);
    if (rows.length) lines.push('', `Чи почалась тривога за ${HORIZON_MIN} хв (тип, відстань):`, ...rows);
    return lines.join('\n');
  }

  return { record, alarmsCount, trained, predict, report, train };
}

/**
 * Сообщения в Telegram о шансе тревоги для тех, кто включил их командой /trivoga.
 * Только когда прогноз обучен и тревоги ещё нет. Без спама: не чаще раза в 15 минут,
 * раньше — только если шанс вырос на 15+ пунктов. После отбоя счётчик сбрасывается.
 */
export function createSkyNotifier({ db, log, send, eligible, minPct = 30, now = () => Date.now() }) {
  db.exec('CREATE TABLE IF NOT EXISTS sky_subs (tg_id INTEGER PRIMARY KEY, since TEXT NOT NULL)');
  let last = null; // { at, p }
  const subscribed = (tgId) => !!db.prepare('SELECT 1 FROM sky_subs WHERE tg_id = ?').get(tgId);

  function toggle(tgId) {
    if (subscribed(tgId)) { db.prepare('DELETE FROM sky_subs WHERE tg_id = ?').run(tgId); return false; }
    db.prepare('INSERT INTO sky_subs (tg_id, since) VALUES (?, ?)').run(tgId, new Date(now()).toISOString());
    return true;
  }

  function text(p, t, count) {
    const what = [t.count > 1 ? `${t.type} ×${t.count}` : t.type, t.distanceKm != null && `${Math.round(t.distanceKm)} км`,
      t.minutes != null && `≈${Math.max(1, Math.round(t.minutes))} хв`, t.direction && `біля: ${t.direction}`, count > 1 && `цілей: ${count}`].filter(Boolean).join(' · ');
    return [`🎲 Шанс тривоги в Дніпрі в найближчі ${HORIZON_MIN} хв: ${p}%`, what,
      `Джерело: ${SOURCE.name} — ${SOURCE.url}. Це прогноз за статистикою, не офіційне оповіщення: при тривозі — в укриття.`].join('\n');
  }

  /** Вызывается на каждое обновление картины (раз в ~15 с). Возвращает текст, если что-то отправили. */
  async function update(snapshot) {
    if (!snapshot) return null;
    if (snapshot.alarm) { last = null; return null; } // при тревоге прогнозы не шлём; после отбоя — с чистого листа
    if (!log.trained()) return null;
    const f = forecast(snapshot);
    if (!f.threat) return null;
    const p = log.predict(f.approaching)?.p;
    if (p == null || p < minPct) return null;
    if (last && now() - last.at < 15 * 60_000 && p < last.p + 15) return null;
    last = { at: now(), p };
    const msg = text(p, f.threat, f.count);
    const subs = db.prepare('SELECT tg_id FROM sky_subs').all().map((r) => r.tg_id).filter(eligible);
    for (const id of subs) await send(id, msg);
    return msg;
  }

  return { toggle, subscribed, update };
}
