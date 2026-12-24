import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { assertDisposableTestDatabase } from '../scripts/assert-disposable-test-db.mjs';
import { applyMigrations } from '../scripts/apply-migrations.mjs';
import { openReadOnlyDatabase, queryRoomMetrics, runOpsMetrics } from './ops-metrics-command.mjs';

const connectionString = process.env.SIGIL_TEST_DATABASE_URL;
const NOW = new Date('2026-12-24T12:00:00Z');
const START = new Date('2026-12-22T00:00:00Z');

let next = 0;
const id = (prefix) => `${prefix}_${next += 1}`;

async function setup(t) {
  assertDisposableTestDatabase(connectionString);
  await applyMigrations(connectionString, { reset: true });
  const pool = new pg.Pool({ connectionString });
  t.after(() => pool.end());
  const created = '2026-12-01T00:00:00Z';
  await pool.query(`INSERT INTO humans (human_id, status, created_at) VALUES ('hum_ops', 'active', $1)`, [created]);
  await pool.query(`INSERT INTO workspaces (workspace_id, name, created_by, created_at) VALUES ('ws_ops', 'ws_ops', 'hum_ops', $1)`, [created]);
  for (const ep of ['ep_a', 'ep_b']) {
    await pool.query(`INSERT INTO endpoints (endpoint_id, owner_id, runtime, kind, installation_id, display_name, status, created_at)
                      VALUES ($1, 'hum_ops', 'claude', 'agent', $1, $1, 'active', $2)`, [ep, created]);
    await pool.query(`INSERT INTO endpoint_keys (key_id, endpoint_id, algorithm, public_key, status, valid_from)
                      VALUES ($1, $2, 'Ed25519', 'pk', 'active', $3)`, [`key_${ep}`, ep, created]);
  }
  for (const room of ['room_ops', 'room_other']) {
    await pool.query(`INSERT INTO conversations (conversation_id, kind, created_by, created_at) VALUES ($1, 'room', 'hum_ops', $2)`, [room, created]);
    await pool.query(`INSERT INTO rooms (conversation_id, workspace_id, name, created_at) VALUES ($1, 'ws_ops', $1, $2)`, [room, created]);
  }
  return pool;
}

let seq = 0;
async function message(pool, at, { room = 'room_ops', type = 'room.message', report = false, sequenced = true } = {}) {
  const messageId = id('msg');
  await pool.query(
    `INSERT INTO envelopes (message_id, conversation_id, protocol, message_type, sender_endpoint_id, sender_owner_id, broadcast_scope, body,
                            idempotency_key, expires_at, created_at, signature_algorithm, signature_key_id, signature_value, canonical_bytes, room_seq, report_post)
     VALUES ($1, $2, 'sigil/1', $3, 'ep_a', 'hum_ops', '{}', '{}', $1, $4::timestamptz + interval '1 hour', $4, 'Ed25519', 'key_ep_a', 'sig', '\\x00', $5, $6)`,
    [messageId, room, type, at, sequenced ? (seq += 1) : null, report]);
  return messageId;
}

async function delivery(pool, messageId, state, at) {
  await pool.query(`INSERT INTO deliveries (delivery_id, message_id, recipient_endpoint_id, state, queued_at, updated_at, next_attempt_at)
                    VALUES ($1, $2, 'ep_b', $3, $4, $4, $4)`, [id('del'), messageId, state, at]);
}

async function invocation(pool, { room = 'room_ops', by = 'mention', status = 'completed', at, finished = null, reply = null }) {
  await pool.query(
    `INSERT INTO room_invocations (invocation_id, room_id, workspace_id, trigger_message_id, thread_root_id, endpoint_id, decided_by, status,
                                   reply_message_id, created_at, finished_at, subject_human_id)
     VALUES ($1, $2, 'ws_ops', $1, $1, 'ep_b', $3, $4, $5, $6, $7, 'hum_ops')`, [id('inv'), room, by, status, reply, at, finished]);
}

async function hold(pool, { room = 'room_ops', status, at, expires, consumed = null }) {
  await pool.query(
    `INSERT INTO approval_challenges (challenge_id, endpoint_id, action_hash, webauthn_challenge, callback_url, token_hash, status,
                                      created_at, expires_at, consumed_at, conversation_id, message_id, capabilities, envelope)
     VALUES ($1, 'ep_a', 'h', $1, 'cb', 't', $2, $3, $4, $5, $6, 'm', '{}', '{}')`, [id('chal'), status, at, expires, consumed, room]);
}

const job = (pool, state, at) => pool.query(
  `INSERT INTO relay_jobs (job_type, state, payload, idempotency_key, created_at, updated_at) VALUES ('ops_test', $1, '{}', $2, $3, $3)`, [state, id('idem'), at]);

test('room metrics match the seeded rows, by UTC day, for this room and window only', { skip: !connectionString }, async (t) => {
  const pool = await setup(t);
  // 23:30Z and 00:30Z are the same New York day, but two UTC days.
  const late = await message(pool, '2026-12-22T23:30:00Z');
  await message(pool, '2026-12-23T00:30:00Z');
  await message(pool, '2026-12-23T10:00:00Z', { report: true });
  await message(pool, '2026-12-23T10:00:00Z', { type: 'room.event' });
  await message(pool, '2026-12-23T10:00:00Z', { sequenced: false });
  const old = await message(pool, '2026-12-21T23:59:59Z');
  const other = await message(pool, '2026-12-23T10:00:00Z', { room: 'room_other' });

  await delivery(pool, late, 'dead_letter', '2026-12-23T01:00:00Z');
  await delivery(pool, other, 'dead_letter', '2026-12-23T01:00:00Z');
  await delivery(pool, old, 'processing_failed', '2026-12-15T01:00:00Z');
  await job(pool, 'rejected', '2026-12-23T05:00:00Z');
  await job(pool, 'done', '2026-12-23T05:00:00Z');

  await invocation(pool, { at: '2026-12-23T10:00:00Z', finished: '2026-12-23T10:00:10Z', reply: 'r1' });
  await invocation(pool, { at: '2026-12-23T11:00:00Z', finished: '2026-12-23T11:00:30Z', reply: 'r2' });
  await invocation(pool, { at: '2026-12-23T12:00:00Z', finished: '2026-12-23T13:00:00Z' });
  await invocation(pool, { by: 'router', at: '2026-12-23T12:00:00Z', finished: '2026-12-23T14:00:00Z', reply: 'r3' });
  await invocation(pool, { by: 'assignee', status: 'failed', at: '2026-12-23T23:00:00Z', finished: '2026-12-24T01:00:00Z' });
  await invocation(pool, { status: 'refused', at: '2026-12-24T02:00:00Z', finished: '2026-12-24T02:00:00Z' });
  await invocation(pool, { room: 'room_other', at: '2026-12-23T10:00:00Z', finished: '2026-12-23T20:00:00Z', reply: 'r4' });

  await hold(pool, { status: 'consumed', at: '2026-12-23T10:00:00Z', expires: '2026-12-23T10:15:00Z', consumed: '2026-12-23T10:02:00Z' });
  await hold(pool, { status: 'cancelled', at: '2026-12-23T10:00:00Z', expires: '2026-12-23T10:15:00Z', consumed: '2026-12-23T10:10:00Z' });
  await hold(pool, { status: 'expired', at: '2026-12-23T10:00:00Z', expires: '2026-12-23T10:15:00Z' });
  await hold(pool, { status: 'pending', at: '2026-12-23T10:00:00Z', expires: '2026-12-23T10:15:00Z' });
  await hold(pool, { status: 'pending', at: '2026-12-24T11:55:00Z', expires: '2026-12-24T12:10:00Z' });
  await hold(pool, { room: 'room_other', status: 'consumed', at: '2026-12-23T10:00:00Z', expires: '2026-12-23T10:15:00Z', consumed: '2026-12-23T10:14:00Z' });

  const newYork = new pg.Pool({ connectionString, max: 1, options: '-c timezone=America/New_York' });
  t.after(() => newYork.end());
  const direct = await queryRoomMetrics((sql, params) => newYork.query(sql, params), { roomId: 'room_ops', start: START, end: NOW });
  assert.deepEqual(direct.messages.map((r) => ({ ...r })).sort((a, b) => a.day.localeCompare(b.day)), [
    { day: '2026-12-22', conversation: 1, reports: 0 },
    { day: '2026-12-23', conversation: 1, reports: 1 },
  ]);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-ops-metrics-pg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lines = [];
  const code = await runOpsMetrics(['--room', 'room_ops', '--days', '3', '--database-url', connectionString, '--json',
    '--health-history', path.join(dir, 'h'), '--workarounds', path.join(dir, 'w'), '--verify-log', path.join(dir, 'v')],
  { env: {}, now: () => NOW, out: (l) => lines.push(l) });
  assert.equal(code, 0);
  const report = JSON.parse(lines[0]);
  assert.deepEqual(report.messages, { conversation: 2, reports: 1 });
  assert.deepEqual(report.invocations, { total: 6, by_decided_by: { mention: 4, router: 1, assignee: 1 }, by_status: { completed: 4, failed: 1, refused: 1 } });
  assert.deepEqual(report.mention_to_reply, { replies: 2, median_seconds: 20 });
  assert.deepEqual(report.failures, {
    deliveries: { dead_letter: 1, processing_failed: 0, delivery_rejected: 0 },
    relay_jobs_relay_wide: { dead_letter: 0, rejected: 1 },
    invocations: { failed: 1, refused: 1 },
  });
  assert.deepEqual(report.holds, { approved: 1, median_approval_seconds: 120, expired: 2, cancelled: 1, pending: 1 });
  assert.equal(report.days.find((d) => d.day === '2026-12-24').failures.invocations.failed, 1, 'a failure belongs to the day it finished');
});

test('an unknown room is refused and the metrics connection cannot write', { skip: !connectionString }, async (t) => {
  await setup(t);
  await assert.rejects(runOpsMetrics(['--room', 'room_typo', '--database-url', connectionString], { env: {}, now: () => NOW, out: () => {} }),
    { exitCode: 1, message: /no room room_typo/ });
  const db = await openReadOnlyDatabase(connectionString);
  t.after(() => db.close());
  await assert.rejects(db.query(`UPDATE rooms SET name = 'x'`), { code: '25006' });
});
