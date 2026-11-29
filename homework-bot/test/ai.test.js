import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createAi, buildPrompt, costOf } from '../src/ai.js';

const cfg = (over = {}) => ({ hasKey: false, allowed: new Set([1]), model: 'claude-haiku-5-5', effort: 'xhigh', effortDocs: 'low', dailyLimit: 2, monthlyBudget: 5, lang: 'українською', ...over });
const task = { subject: 'Алгебра', text: '№ 245', topic: null };

test('помощник доступен только разрешённым ID', async () => {
  const ai = createAi({ db: new DatabaseSync(':memory:'), config: cfg(), demo: true });
  assert.equal(ai.allowed(2), false);
  await assert.rejects(ai.run(2, { mode: 'solve', task }), { status: 403 });
});

test('без ключа помощник выключен', async () => {
  const ai = createAi({ db: new DatabaseSync(':memory:'), config: cfg() });
  assert.equal(ai.available(), false);
  await assert.rejects(ai.run(1, { mode: 'solve', task }), { status: 503 });
});

test('дневной лимит и файлы Word/презентации', async () => {
  const ai = createAi({ db: new DatabaseSync(':memory:'), config: cfg(), demo: true });
  const r = await ai.run(1, { mode: 'solve', task });
  assert.match(r.text, /Демо/);
  const w = await ai.run(1, { mode: 'word', task });
  assert.match(w.file.name, /\.docx$/);
  assert.equal(Buffer.from(w.file.base64, 'base64').subarray(0, 2).toString(), 'PK');
  await assert.rejects(ai.run(1, { mode: 'slides', task }), { status: 429 });
});

test('плохой режим и фото отклоняются', async () => {
  const ai = createAi({ db: new DatabaseSync(':memory:'), config: cfg({ dailyLimit: 9 }), demo: true });
  await assert.rejects(ai.run(1, { mode: 'hack', task }), { status: 400 });
  await assert.rejects(ai.run(1, { mode: 'solve', task, image: { media_type: 'text/html', data: 'x' } }), { status: 400 });
});

test('промпт и стоимость', () => {
  const p = buildPrompt({ mode: 'check', task, answer: 'x = 2' });
  assert.match(p.text, /x = 2/);
  assert.match(p.text, /Алгебра/);
  assert.equal(costOf('claude-haiku-5-5', { input_tokens: 1e6, output_tokens: 1e6 }), 0.6);
});
