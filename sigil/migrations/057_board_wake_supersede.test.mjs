import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

// Comments stripped, so a commented-out statement cannot pass.
const sql = fs.readFileSync(new URL('./057_board_wake_supersede.sql', import.meta.url), 'utf8')
  .split('\n').map((line) => line.replace(/--.*$/, '')).join('\n');

test('057 lets a redelivered wake point at the wake that replaced it', () => {
  assert.match(sql, /^ALTER TABLE board_wakes ADD COLUMN superseded_by TEXT REFERENCES board_wakes \(wake_id\);$/m);
  assert.doesNotMatch(sql, /DROP|DELETE/i);
});

test('057 indexes the owner wake list in its page order', () => {
  assert.match(sql, /^CREATE INDEX board_wakes_board_created_idx ON board_wakes \(board_id, created_at DESC, wake_id DESC\);$/m);
});
