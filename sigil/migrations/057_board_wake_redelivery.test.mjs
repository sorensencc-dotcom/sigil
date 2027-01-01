import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { assertDisposableTestDatabase } from '../scripts/assert-disposable-test-db.mjs';

const sql = fs.readFileSync(new URL('./057_board_wake_redelivery.sql', import.meta.url), 'utf8');
const migrationsDir = path.dirname(fileURLToPath(import.meta.url));
const connectionString = process.env.SIGIL_TEST_DATABASE_URL;

// Line comments and block comments are not statements. Matching the raw file
// still passes when every statement is commented out.
function executableSql(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/^\s*--/.test(line))
    .join('\n');
}

function assertWakeRedeliverySchema(source) {
  const executable = executableSql(source);
  assert.match(executable, /ALTER TABLE board_wakes/);
  assert.match(executable, /ADD COLUMN redelivered_from TEXT NULL REFERENCES board_wakes \(wake_id\)/);
  assert.match(executable, /CREATE UNIQUE INDEX board_wakes_redelivered_from_idx\s+ON board_wakes \(redelivered_from\)\s+WHERE redelivered_from IS NOT NULL/);
  assert.match(executable, /CREATE INDEX board_wakes_board_created_idx\s+ON board_wakes \(board_id, created_at DESC, wake_id DESC\)/);
}

test('057 records which wake a redelivery replaces, once', () => {
  assertWakeRedeliverySchema(sql);
});

test('057 indexes the owner wake list by board, time, and wake id', () => {
  assertWakeRedeliverySchema(sql);
});

test('a commented-out copy of 057 fails the schema assertions', () => {
  const commented = sql.split('\n').map((line) => (line.trim() ? `-- ${line}` : line)).join('\n');
  assert.throws(() => assertWakeRedeliverySchema(commented));
  assert.throws(() => assertWakeRedeliverySchema(`/*\n${sql}\n*/`));
});

test('057 column, foreign key, and indexes exist after the migration runs', { skip: !connectionString }, async (t) => {
  assertDisposableTestDatabase(connectionString);
  const pool = new pg.Pool({ connectionString });
  const client = await pool.connect();
  t.after(async () => {
    client.release();
    await pool.end();
  });
  const schema = `mig057_${crypto.randomBytes(4).toString('hex')}`;
  await client.query('BEGIN');
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    const files = fs.readdirSync(migrationsDir)
      .filter((name) => /^\d{3}_.+\.sql$/.test(name) && name <= '057_board_wake_redelivery.sql')
      .sort();
    for (const file of files) {
      await client.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
    }
    const column = await client.query(
      `SELECT data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'board_wakes' AND column_name = 'redelivered_from'`,
      [schema]);
    assert.deepEqual(column.rows, [{ data_type: 'text', is_nullable: 'YES' }]);
    const fk = await client.query(
      `SELECT ccu.table_name, ccu.column_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON tc.constraint_schema = kcu.constraint_schema AND tc.constraint_name = kcu.constraint_name
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_schema = tc.constraint_schema AND ccu.constraint_name = tc.constraint_name
        WHERE tc.table_schema = $1 AND tc.table_name = 'board_wakes'
          AND tc.constraint_type = 'FOREIGN KEY' AND kcu.column_name = 'redelivered_from'`,
      [schema]);
    assert.deepEqual(fk.rows, [{ table_name: 'board_wakes', column_name: 'wake_id' }]);
    const indexes = await client.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'board_wakes'`,
      [schema]);
    const byName = Object.fromEntries(indexes.rows.map((row) => [row.indexname, row.indexdef]));
    assert.match(byName.board_wakes_redelivered_from_idx, /CREATE UNIQUE INDEX/i);
    assert.match(byName.board_wakes_redelivered_from_idx, /\(redelivered_from\)/);
    assert.match(byName.board_wakes_redelivered_from_idx, /redelivered_from IS NOT NULL/);
    assert.match(byName.board_wakes_board_created_idx, /\(board_id, created_at DESC, wake_id DESC\)/);
  } finally {
    await client.query('ROLLBACK');
  }
});
