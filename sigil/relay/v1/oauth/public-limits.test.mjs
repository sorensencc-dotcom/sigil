import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequestLimiter } from './public-limits.mjs';

const LIMITS = { open: { perVisitor: 2, total: 5 }, session: { perVisitor: 3, total: 100 }, unauthenticated: { perVisitor: 2, total: 3 } };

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

test('the shared session count is charged only by admitSession', () => {
  const limiter = createRequestLimiter({ ...LIMITS, session: { perVisitor: 10, total: 2 } }, { now: () => 0 });
  for (let i = 0; i < 5; i += 1) assert.equal(limiter.refuse('session', `ip:anon${i}`), null);
  assert.equal(limiter.admitSession(), null);
  assert.equal(limiter.admitSession(), null);
  assert.equal(limiter.admitSession(), 'listener');
});

test('failed lookups are bounded, and a full failure count spares visitors who have not failed', () => {
  const limiter = createRequestLimiter(LIMITS, { now: () => 0 });
  const fail = (visitor) => limiter.startLookup(visitor).settle(false);
  fail('ip:a'); fail('ip:a');
  assert.equal(limiter.startLookup('ip:a').refusedBy, 'visitor');
  fail('ip:b');
  assert.equal(limiter.startLookup('ip:b').refusedBy, 'listener');
  const fresh = limiter.startLookup('ip:c');
  assert.equal(fresh.refusedBy, null);
  fresh.settle(true);
  assert.equal(limiter.startLookup('ip:c').refusedBy, null);
});

test('lookups still running count against the visitor, and a lookup that errors counts nothing', () => {
  const limiter = createRequestLimiter(LIMITS, { now: () => 0 });
  const running = [limiter.startLookup('ip:a'), limiter.startLookup('ip:a')];
  assert.equal(limiter.startLookup('ip:a').refusedBy, 'visitor');
  for (const lookup of running) lookup.settle(null);
  assert.equal(limiter.startLookup('ip:a').refusedBy, null);
});

test('past the visitor cap only visitors already counted get in', () => {
  const limiter = createRequestLimiter(LIMITS, { now: () => 0, maxVisitors: 1 });
  assert.equal(limiter.refuse('session', 'ip:a'), null);
  assert.equal(limiter.refuse('session', 'ip:b'), 'listener');
  assert.equal(limiter.refuse('session', 'ip:a'), null);
});
