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
    { type: 'shahed', eta_min: 8, probability: 'medium', heading_to_point: true },
    { type: 'shahed', eta_min: 6, probability: 'high', heading_to_point: true },
    { type: 'missile', eta_min: 2, probability: 'high', heading_to_point: false },
  ] });
  const f = forecast(n);
  assert.equal(f.threat.minutes, 6);
  assert.equal(f.threat.probability, 75);
  assert.equal(f.count, 2);
});

test('при тривозі прогнозу немає', () => {
  assert.deepEqual(forecast(normalize({ alarm: true, objects: [{ eta_min: 4, probability: 'high' }] })), { alarm: true });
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
