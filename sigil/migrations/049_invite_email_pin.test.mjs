import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const sql = fs.readFileSync(new URL('./049_invite_email_pin.sql', import.meta.url), 'utf8');

test('049 adds a nullable target_email to room_invites', () => {
  assert.match(sql, /ALTER TABLE room_invites ADD COLUMN target_email TEXT;/);
});

test('049 replaces the target check: untargeted means all null, targeted means exactly one of subject and email', () => {
  assert.match(sql, /DROP CONSTRAINT room_invites_target_all_or_none_check;/);
  const check = /ADD CONSTRAINT room_invites_target_all_or_none_check CHECK \(([\s\S]*?)\);\s*$/.exec(sql)?.[1] ?? '';
  assert.match(check, /target_subject IS NULL AND target_email IS NULL\)/);
  assert.match(check, /\(\(target_subject IS NULL\) <> \(target_email IS NULL\)\)/);
});
