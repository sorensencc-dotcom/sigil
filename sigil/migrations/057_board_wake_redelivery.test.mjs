import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const sql = fs.readFileSync(new URL('./057_board_wake_redelivery.sql', import.meta.url), 'utf8');

test('057 records which wake a redelivery replaces, once', () => {
  assert.match(sql, /ALTER TABLE board_wakes/);
  assert.match(sql, /ADD COLUMN redelivered_from TEXT NULL REFERENCES board_wakes \(wake_id\)/);
  assert.match(sql, /CREATE UNIQUE INDEX board_wakes_redelivered_from_idx\s+ON board_wakes \(redelivered_from\)\s+WHERE redelivered_from IS NOT NULL/);
});

test('057 indexes the owner wake list by board, time, and wake id', () => {
  assert.match(sql, /CREATE INDEX board_wakes_board_created_idx\s+ON board_wakes \(board_id, created_at DESC, wake_id DESC\)/);
});
