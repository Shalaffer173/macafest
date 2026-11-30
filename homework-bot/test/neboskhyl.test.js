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

test('статистика: фиксирует начало тревоги и где была цель', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { createSkyLog } = await import('../src/neboskhyl.js');
  const log = createSkyLog(new DatabaseSync(':memory:'));
  const t = (minutes, km) => ({ type: 'shahed', minutes, distanceKm: km, probability: 75, toPoint: true });
  log.record({ at: 0, alarm: false, threats: [] });
  log.record({ at: 60_000, alarm: false, threats: [t(10, 30)] });
  log.record({ at: 120_000, alarm: true, threats: [t(6, 18)] });
  assert.equal(log.alarmsCount(), 1);
  assert.match(log.report(), /shahed: 1 разів, медіана 6 хв \/ 18 км/);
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
