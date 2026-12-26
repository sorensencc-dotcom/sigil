import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequestLimiter } from './public-limits.mjs';

const LIMITS = { open: { perVisitor: 2, total: 5 }, session: { perVisitor: 3, total: 100 } };

test('a visitor over their own limit uses up nothing that others share', () => {
  const limiter = createRequestLimiter(LIMITS, { now: () => 0 });
  const answers = Array.from({ length: 50 }, () => limiter.refuse('open', 'ip:a'));
  assert.deepEqual(answers.slice(0, 3), [null, null, 'visitor']);
  assert.ok(answers.slice(2).every((answer) => answer === 'visitor'));
  // Three of the five shared places are left.
  assert.deepEqual(['ip:b', 'ip:b', 'ip:c', 'ip:d'].map((visitor) => limiter.refuse('open', visitor)), [null, null, null, 'listener']);
});

test('sign-in traffic and signed-in traffic are counted apart', () => {
  const limiter = createRequestLimiter(LIMITS, { now: () => 0 });
  for (const visitor of ['ip:a', 'ip:b', 'ip:c', 'ip:d', 'ip:e', 'ip:f']) limiter.refuse('open', visitor);
  assert.equal(limiter.refuse('open', 'ip:g'), 'listener');
  assert.equal(limiter.refuse('session', 'ip:g'), null);
  assert.equal(limiter.refuse('session', 'ip:a'), null);
});

test('every count starts again with the next minute', () => {
  let now = 59_999;
  const limiter = createRequestLimiter(LIMITS, { now: () => now });
  for (let i = 0; i < 3; i += 1) limiter.refuse('open', 'ip:a');
  assert.equal(limiter.refuse('open', 'ip:a'), 'visitor');
  now = 60_000;
  assert.equal(limiter.refuse('open', 'ip:a'), null);
  assert.equal(limiter.size(), 1);
});

test('the map holds no more visitors than the shared limit admits', () => {
  const limiter = createRequestLimiter(LIMITS, { now: () => 0 });
  for (let i = 0; i < 10_000; i += 1) limiter.refuse('open', `ip:${i}`);
  assert.equal(limiter.size(), LIMITS.open.total);
});
