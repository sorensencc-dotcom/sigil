import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayMetrics } from '../metrics.mjs';
import { createRefusalLog } from './refusal-log.mjs';

const START = new Date('2030-01-02T03:04:05.000Z');

function setup(options = {}) {
  const rows = [];
  let now = START;
  const metrics = createRelayMetrics();
  const log = createRefusalLog({ repository: { recordAuditEvent: async (event) => { rows.push(event); } }, metrics, now: () => now, ...options });
  return { log, rows, metrics, at: (date) => { now = date; } };
}
const brief = (rows) => rows.map(({ subjectId, reason, payload }) => [subjectId, reason, payload.count]);

test('a flood becomes one row per visitor and reason, with a count', async () => {
  const { log, rows, at } = setup();
  for (let i = 0; i < 1_000; i += 1) log.rateLimited('ip:a', 'visitor');
  log.rateLimited('ip:b', 'oauth_start');
  log.flowCap('ip:a');
  log.signIn('ip:a', 'github', 'invite_required');
  log.signIn('ip:a', 'github', 'invite_expired');
  assert.equal(rows.length, 0);
  const later = new Date(START.getTime() + 60_000);
  at(later);
  await log.flush();
  assert.deepEqual(brief(rows), [
    ['ip:a', 'RATE_LIMITED', 1_000], ['ip:b', 'RATE_LIMITED', 1], ['ip:a', 'FLOW_CAP', 1], ['ip:a', 'invite_required', 1], ['ip:a', 'invite_expired', 1],
  ]);
  assert.deepEqual(rows[0], {
    eventType: 'public_listener.refused', subjectId: 'ip:a', outcome: 'rejected', reason: 'RATE_LIMITED',
    payload: { count: 1_000, since: START.toISOString() }, now: later,
  });
  // The next minute starts empty.
  await log.flush();
  assert.equal(rows.length, 5);
});

test('past the cap on rows, further visitors share one row per reason', async () => {
  const { log, rows } = setup({ maxKeys: 2 });
  for (let i = 0; i < 500; i += 1) log.rateLimited(`ip:${i}`, 'visitor');
  log.flowCap('ip:999');
  log.rateLimited('ip:0', 'visitor');
  await log.flush();
  assert.deepEqual(brief(rows), [['ip:0', 'RATE_LIMITED', 2], ['ip:1', 'RATE_LIMITED', 1], ['ip:other', 'RATE_LIMITED', 498], ['ip:other', 'FLOW_CAP', 1]]);
});

test('without visitor keys the rows say so', async () => {
  const { log, rows } = setup();
  log.rateLimited(null, 'oauth_start');
  await log.flush();
  assert.deepEqual(brief(rows), [['ip:unknown', 'RATE_LIMITED', 1]]);
});

test('only refusals are audited; every sign-in outcome and limit is a metric', async () => {
  const { log, rows, metrics } = setup();
  log.signIn('ip:a', 'google', 'login');
  log.signIn('ip:a', 'google', 'login');
  log.signIn('ip:a', 'passkey', 'denied');
  await log.flush();
  assert.equal(rows.length, 0);
  log.rateLimited('ip:a', 'visitor');
  assert.deepEqual(metrics.snapshot().counters, {
    'sigil_sign_in_total{method=google,outcome=login}': 2,
    'sigil_sign_in_total{method=passkey,outcome=denied}': 1,
    'sigil_public_rate_limited_total{limit=visitor}': 1,
  });
  await log.flush();
});

test('rows are written on their own once the window ends', async () => {
  const written = Promise.withResolvers();
  const { log } = setup({ windowMs: 20, repository: { recordAuditEvent: async (event) => written.resolve(event) } });
  log.rateLimited('ip:a', 'visitor');
  // The log's own timer does not keep the process alive, so this one must.
  const alive = setTimeout(() => written.reject(new Error('no row was written')), 5_000);
  assert.equal((await written.promise).payload.count, 1);
  clearTimeout(alive);
});

test('a failing database is logged and never thrown', async () => {
  const errors = [];
  const { log } = setup({ repository: { recordAuditEvent: async () => { throw new Error('down'); } }, logger: { error: (entry) => errors.push(entry) } });
  log.flowCap('ip:a');
  await log.flush();
  assert.deepEqual(errors, [{ event: 'public_listener.refusal_audit_failed', subject: 'ip:a', reason: 'FLOW_CAP', count: 1 }]);
});

test('close writes what is open, and gives up on a database that does not answer', async () => {
  const { log, rows } = setup();
  log.flowCap('ip:a');
  await log.close();
  assert.equal(rows.length, 1);
  const hung = setup({ repository: { recordAuditEvent: () => new Promise(() => {}) } });
  hung.log.flowCap('ip:a');
  await hung.log.close(20);
});
