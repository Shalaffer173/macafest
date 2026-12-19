import test from 'node:test';
import assert from 'node:assert/strict';
import { createNeboskhyl, normalize, forecast, probability } from '../src/neboskhyl.js';

const reply = (status, body, headers = {}) => async (url, opts) => {
  reply.last = { url, opts };
  return new Response(JSON.stringify(body), { status, headers });
};

test('вероятность из слов и чисел', () => {
  assert.equal(probability('high'), 75);
  assert.equal(probability('Середня'), 50);
  assert.equal(probability(0.25), 25);
  assert.equal(probability(75), 75);
  assert.equal(probability(undefined), null);
});

test('ключ только в заголовке, region обязателен', async () => {
  const nebo = createNeboskhyl({ key: 'SECRET', region: '04', lat: 48.46, lon: 35.04, radius: 5, fetchImpl: reply(200, { objects: [] }) });
  await nebo.tick();
  assert.equal(reply.last.opts.headers['X-Api-Key'], 'SECRET');
  assert.ok(!reply.last.url.includes('SECRET'));
  assert.match(reply.last.url, /region=04/);
  assert.match(reply.last.url, /lat=48\.46&lon=35\.04&radius=5/);
});

test('прогноз: самая вероятная цель, летящая к точке', () => {
  const n = normalize({ objects: [
    { type: 'shahed', confidence: 'medium', toPoint: { distanceKm: 22.7, approaching: true } },
    { type: 'shahed', confidence: 'high', toPoint: { distanceKm: 17, approaching: true } },
    { type: 'missile', confidence: 'high', toPoint: { distanceKm: 20, approaching: false } },
    { type: 'jet', confidence: 'low', toPoint: { distanceKm: 88.5, approaching: false } },
  ] });
  const f = forecast(n);
  assert.equal(f.threat.minutes, 6); // 17 км / 170 км/ч
  assert.equal(f.threat.estimated, true);
  assert.equal(f.threat.type, 'шахед');
  assert.equal(f.threat.probability, 75);
  assert.equal(f.count, 2);
});

test('при тривозі прогнозу немає', () => {
  assert.deepEqual(forecast(normalize({ alarm: true, alert: { on: true, unit: 'Дніпровський р-н' }, objects: [{ type: 'shahed', toPoint: { distanceKm: 5, approaching: true } }] })), { alarm: true });
});

test('ошибки: 401 останавливает опрос, 429 ждёт Retry-After', async () => {
  assert.equal(await createNeboskhyl({ key: 'x', fetchImpl: reply(401, { error: 'invalid_key' }) }).tick(), null);
  assert.equal(await createNeboskhyl({ key: 'x', fetchImpl: reply(429, { error: 'rate_limited' }, { 'Retry-After': '40' }) }).tick(), 40_000);
  const nebo = createNeboskhyl({ key: 'x', fetchImpl: reply(503, { error: 'unavailable' }) });
  assert.equal(await nebo.tick(), 60_000);
  assert.equal(nebo.summary().stale, true);
});

test('статистика и прогноз: тревога после шахеда в 15 км', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { createSkyLog, MIN_SAMPLES, MIN_ALARMS } = await import('../src/neboskhyl.js');
  let clock = 0;
  const log = createSkyLog(new DatabaseSync(':memory:'), { now: () => clock });
  const shahed = (km, conf = 75) => ({ id: 's', typeKey: 'shahed', type: 'шахед', count: 1, distanceKm: km, minutes: km / 170 * 60, probability: conf, toPoint: true });
  const MIN = 60_000;
  // 30 атак: шахед в 15 км → через 5 минут тревога; шахед в 45 км → тревоги нет (повернул)
  for (let i = 0; i < 30; i++) {
    const base = i * 1000 * MIN;
    log.record({ at: base, alarm: false, threats: [] });
    for (let k = 0; k < 6; k++) log.record({ at: base + (1 + k) * MIN, alarm: false, threats: [shahed(45, 25)] });
    for (let k = 0; k < 5; k++) log.record({ at: base + (100 + k) * MIN, alarm: false, threats: [shahed(15)] });
    log.record({ at: base + 105 * MIN, alarm: true, threats: [shahed(5)] });
    log.record({ at: base + 200 * MIN, alarm: false, threats: [] });
  }
  clock = 40_000 * MIN;
  assert.equal(log.alarmsCount(), 30);
  assert.ok(30 >= MIN_ALARMS);
  const near = log.predict([shahed(15)]), far = log.predict([shahed(45, 25)]);
  assert.ok(near.p >= 90, `близко: ${near.p}`);
  assert.ok(far.p <= 10, `далеко: ${far.p}`);
  assert.match(log.report(), /shahed, 10-20 км: 150\/150 → 100%/);
  assert.equal(log.trained(), 30 * 11 >= MIN_SAMPLES);
});

test('мало данных — берётся оценка Небосхила', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { createSkyLog } = await import('../src/neboskhyl.js');
  const log = createSkyLog(new DatabaseSync(':memory:'));
  assert.equal(log.trained(), false);
  assert.deepEqual(log.predict([{ typeKey: 'shahed', distanceKm: 15, probability: 50 }]), { p: 50, n: 0, cell: 'Небосхил' });
});

test('тривога в разных форматах поля alert', async () => {
  const { isAlarm } = await import('../src/neboskhyl.js');
  for (const v of [true, 'active', 'ON', { active: true }, { status: 'alert' }, { point: { active: true }, region: false }, { since: '2026-11-30T10:00:00Z' }, [{ active: false }, { active: true }]]) assert.equal(isAlarm(v), true, JSON.stringify(v));
  for (const v of [false, null, 'off', { active: false }, { status: 'clear' }, { point: { active: false } }, []]) assert.equal(isAlarm(v), false, JSON.stringify(v));
});

test('реальный ответ Небосхила: самолёт далеко и не к нам — прогноза нет', () => {
  const raw = { region: '04', fresh: true, alert: { on: false }, objects: [{ id: '1E', number: 733, type: 'jet', count: 1,
    position: { lat: 49.085, lon: 35.768, place: 'Огіївка' }, course: null, motion: null, confidence: 'low', toPoint: { distanceKm: 88.5, approaching: false } }] };
  const n = normalize(raw);
  assert.equal(n.threats[0].type, 'літак');
  assert.equal(n.threats[0].probability, 25);
  assert.equal(n.threats[0].direction, 'Огіївка');
  assert.equal(forecast(n).threat, null);
});

test('несколько областей: тревога из своей, цели из всех без повторов', async () => {
  const { createSky } = await import('../src/neboskhyl.js');
  const bodies = {
    '04': { fresh: true, alert: { on: false }, objects: [{ id: 'a', type: 'shahed', confidence: 'high', toPoint: { distanceKm: 40, approaching: true } }] },
    '23': { fresh: true, alert: { on: true }, objects: [{ id: 'a', type: 'shahed', confidence: 'high', toPoint: { distanceKm: 40, approaching: true } },
      { id: 'b', type: 'shahed', confidence: 'medium', toPoint: { distanceKm: 17, approaching: true } }] },
  };
  const fetchImpl = async (url) => new Response(JSON.stringify(bodies[new URL(url).searchParams.get('region')]), { status: 200 });
  const updates = [];
  const sky = createSky({ key: 'x', regions: '04,23', fetchImpl, onUpdate: (m) => updates.push(m) });
  // опрашиваем вручную через внутренние tick — эмулируем: сначала соседняя, потом своя
  const { createNeboskhyl } = await import('../src/neboskhyl.js');
  assert.ok(createNeboskhyl);
  sky.start();
  await new Promise((r) => setTimeout(r, 3300));
  sky.stop();
  const s = sky.summary();
  assert.equal(s.alarm, false); // тревога в Запорожской не значит тревогу у нас
  assert.equal(s.count, 2); // a не задвоилась, b пришла из соседней области
  assert.equal(s.threat.distanceKm, 40); // high важнее medium
  assert.ok(updates.length >= 1);
});

test('сообщения /trivoga: порог, антиспам, тишина при тревоге', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { createSkyNotifier } = await import('../src/neboskhyl.js');
  let clock = 0, p = 40;
  const sent = [];
  const log = { trained: () => true, predict: () => ({ p }) };
  const n = createSkyNotifier({ db: new DatabaseSync(':memory:'), log, minPct: 30, now: () => clock,
    send: async (id, t) => sent.push([id, t]), eligible: (id) => id !== 3 });
  assert.equal(n.toggle(1), true);
  n.toggle(3); // не из школы — не получит
  const shahed = { alarm: false, threats: [{ typeKey: 'shahed', type: 'шахед', count: 1, distanceKm: 25, minutes: 9, probability: 75, toPoint: true }] };
  assert.match(await n.update(shahed), /Шанс тривоги в Дніпрі в найближчі 10 хв: 40%\nшахед · 25 км · ≈9 хв/);
  assert.deepEqual(sent.map(([id]) => id), [1]);
  clock += 5 * 60_000;
  assert.equal(await n.update(shahed), null); // 5 минут, шанс тот же — молчим
  p = 60;
  assert.ok(await n.update(shahed)); // вырос на 20 пунктов — пишем
  assert.equal(await n.update({ ...shahed, alarm: true }), null); // тревога — молчим
  clock += 60_000;
  assert.ok(await n.update(shahed)); // после отбоя — заново
  p = 20; clock += 60 * 60_000;
  assert.equal(await n.update(shahed), null); // ниже порога
  assert.equal(n.toggle(1), false);
  p = 90; clock += 60 * 60_000;
  await n.update(shahed);
  assert.equal(sent.length, 3); // отписался — больше не получает
});
