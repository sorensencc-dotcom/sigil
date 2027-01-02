import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { assertDisposableTestDatabase } from '../scripts/assert-disposable-test-db.mjs';

const sql = fs.readFileSync(new URL('./059_board_inbox_redelivery_dedupe.sql', import.meta.url), 'utf8');
const migrationsDir = path.dirname(fileURLToPath(import.meta.url));
const connectionString = process.env.SIGIL_TEST_DATABASE_URL;

function executableSql(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/^\s*--/.test(line))
    .join('\n');
}

function assertDedupeStatements(source) {
  const executable = executableSql(source);
  assert.match(executable, /WITH RECURSIVE chain/);
  assert.match(executable, /DELETE FROM board_inbox_items i\s+USING board_inbox_dedupe d/);
  assert.match(executable, /UPDATE board_inbox_items i\s+SET wake_id = d\.tip_wake_id/);
  assert.doesNotMatch(executable, /DELETE FROM board_read_positions/);
  assert.doesNotMatch(executable, /DELETE FROM board_wakes/);
}

test('059 keeps one inbox item per redelivery chain and never deletes wakes', () => {
  assertDedupeStatements(sql);
});

test('a commented-out copy of 059 fails the statement assertions', () => {
  const commented = sql.split('\n').map((line) => (line.trim() ? `-- ${line}` : line)).join('\n');
  assert.throws(() => assertDedupeStatements(commented));
  assert.throws(() => assertDedupeStatements(`/*\n${sql}\n*/`));
});

const hex = () => crypto.randomBytes(16).toString('hex');

test('059 merges duplicate inbox items onto the newest wake, twice safely', { skip: !connectionString }, async (t) => {
  assertDisposableTestDatabase(connectionString);
  const pool = new pg.Pool({ connectionString });
  const client = await pool.connect();
  t.after(async () => {
    client.release();
    await pool.end();
  });
  const schema = `mig059_${crypto.randomBytes(4).toString('hex')}`;
  await client.query('BEGIN');
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    const files = fs.readdirSync(migrationsDir)
      .filter((name) => /^\d{3}_.+\.sql$/.test(name) && name < '059_board_inbox_redelivery_dedupe.sql')
      .sort();
    for (const file of files) {
      await client.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
    }

    const now = '2027-01-01T12:00:00Z';
    await client.query(`INSERT INTO humans (human_id, status, created_at) VALUES ('hum_1', 'active', $1)`, [now]);
    for (const [id, kind] of [['ep_owner', 'human'], ['ep_agent', 'agent']]) {
      await client.query(
        `INSERT INTO endpoints (endpoint_id, owner_id, runtime, installation_id, display_name, status, created_at, kind)
         VALUES ($1, 'hum_1', 'test', $1, $1, 'active', $2, $3)`, [id, now, kind]);
    }
    const board = `board_${hex()}`;
    const card = `card_${hex()}`;
    await client.query(`INSERT INTO boards (board_id, name, owner_human_id, created_at) VALUES ($1, 'b', 'hum_1', $2)`, [board, now]);
    await client.query(
      `INSERT INTO board_cards (card_id, board_id, card_type, title, state, change_seq, idempotency_key,
         created_by_endpoint_id, updated_by_endpoint_id, created_at, updated_at)
       VALUES ($1, $2, 'task', 't', 'inbox', 1, 'k', 'ep_owner', 'ep_owner', $3, $3)`, [card, board, now]);

    const wake = async (from = null) => {
      const id = `bwake_${hex()}`;
      await client.query(
        `INSERT INTO board_wakes (wake_id, board_id, card_id, actor_endpoint_id, actor_kind, target_endpoint_id,
           trigger, status, created_at, redelivered_from)
         VALUES ($1, $2, $3, 'ep_owner', 'human', 'ep_agent', 'assignment', 'refused', $4, $5)`,
        [id, board, card, now, from]);
      return id;
    };
    const item = async (wakeId, ackedAt = null) => {
      const id = `binb_${hex()}`;
      await client.query(
        `INSERT INTO board_inbox_items (inbox_item_id, board_id, card_id, wake_id, target_endpoint_id,
           actor_endpoint_id, reason, created_at, acked_at, acked_by_endpoint_id)
         VALUES ($1, $2, $3, $4, 'ep_agent', 'ep_owner', 'assignment', $5, $6, $7)`,
        [id, board, card, wakeId, now, ackedAt, ackedAt ? 'ep_agent' : null]);
      return id;
    };

    // Chain A: three wakes, the oldest item acked.
    const a1 = await wake(); const a2 = await wake(a1); const a3 = await wake(a2);
    const ia1 = await item(a1, '2027-01-01T12:05:00Z'); await item(a2); await item(a3);
    // Chain B: the only ack is on the newer, duplicate item.
    const b1 = await wake(); const b2 = await wake(b1);
    const ib1 = await item(b1); await item(b2, '2027-01-01T12:06:00Z');
    // Chain C: already one item, still on the original wake.
    const c1 = await wake(); const c2 = await wake(c1);
    const ic1 = await item(c1);
    // A wake with no redelivery is left alone.
    const d1 = await wake();
    const id1 = await item(d1);

    for (let run = 0; run < 2; run++) {
      await client.query(sql);
    }

    const rows = (await client.query(
      `SELECT inbox_item_id, wake_id, acked_at IS NOT NULL AS acked, acked_by_endpoint_id
         FROM board_inbox_items ORDER BY seq`)).rows;
    assert.deepEqual(rows, [
      { inbox_item_id: ia1, wake_id: a3, acked: true, acked_by_endpoint_id: 'ep_agent' },
      { inbox_item_id: ib1, wake_id: b2, acked: true, acked_by_endpoint_id: 'ep_agent' },
      { inbox_item_id: ic1, wake_id: c2, acked: false, acked_by_endpoint_id: null },
      { inbox_item_id: id1, wake_id: d1, acked: false, acked_by_endpoint_id: null },
    ]);
    const wakes = await client.query('SELECT count(*)::int AS n FROM board_wakes');
    assert.equal(wakes.rows[0].n, 8);
  } finally {
    await client.query('ROLLBACK');
  }
});
