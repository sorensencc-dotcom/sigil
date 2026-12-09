import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const sql = fs.readFileSync(new URL('./046_task_result_lookup_index.sql', import.meta.url), 'utf8');

test('046 indexes accepted, room-sequenced task.result envelopes by room and task id', () => {
  assert.match(sql, /CREATE INDEX IF NOT EXISTS envelopes_task_result_lookup_idx/);
  assert.match(sql, /ON envelopes \(conversation_id, \(body->>'task_id'\)\)/);
  assert.match(sql, /WHERE message_type = 'task\.result' AND envelope_status = 'accepted' AND room_seq IS NOT NULL/);
});
