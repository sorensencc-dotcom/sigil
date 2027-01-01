import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const sql = fs.readFileSync(new URL('./057_board_wake_supersede.sql', import.meta.url), 'utf8');

test('057 lets a redelivered wake point at the wake that replaced it', () => {
  assert.match(sql, /ALTER TABLE board_wakes ADD COLUMN superseded_by TEXT REFERENCES board_wakes \(wake_id\);/);
  assert.doesNotMatch(sql, /DROP|DELETE/i);
});
