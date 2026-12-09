import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresRepository } from './postgres-repository.mjs';

test('room history uses descending keyset queries and returns pages in chronological order', async () => {
  let call;
  const pool = { async query(text, values) {
    call = { text, values };
    return { rows: [{ room_seq: '8' }, { room_seq: '7' }] };
  } };
  const repository = new PostgresRepository({ pool });
  const rows = await repository.listRoomMessagesBefore('room_1', 9n, 2);
  assert.match(call.text, /room_seq < \$2/);
  assert.match(call.text, /ORDER BY room_seq DESC/);
  assert.deepEqual(call.values, ['room_1', '9', 2]);
  assert.deepEqual(rows.map((row) => row.room_seq), ['7', '8']);
});

test('the newest room history page skips envelopes without a room sequence and keeps stream_seq (#373)', async () => {
  let call;
  const pool = { async query(text, values) {
    call = { text, values };
    return { rows: [{ room_seq: '8', streamSeq: '41' }, { room_seq: '7', streamSeq: null }] };
  } };
  const repository = new PostgresRepository({ pool });
  const rows = await repository.listRoomMessagesBefore('room_1', null, 500);
  assert.match(call.text, /room_seq IS NOT NULL/);
  assert.match(call.text, /stream_seq AS "streamSeq"/);
  assert.deepEqual(call.values, ['room_1', null, 500]);
  assert.deepEqual(rows.map((row) => [row.room_seq, row.stream_seq]), [['7', null], ['8', '41']]);
});

test('lookupTaskResult finds an accepted, room-sequenced task.result for the task (#373)', async () => {
  let call;
  // The stub answers only a query that keeps the result in the caller's room,
  // so a result from another room can never end the run.
  const pool = { async query(text, values) {
    call = { text, values };
    return { rows: /conversation_id = \$1/.test(text) && values[0] === 'room_1' ? [{ message_id: 'msg_result', room_seq: '2' }] : [] };
  } };
  const repository = new PostgresRepository({ pool });
  assert.deepEqual(await repository.lookupTaskResult('task_1', 'room_1'), { message_id: 'msg_result', room_seq: '2' });
  assert.match(call.text, /conversation_id = \$1/);
  assert.match(call.text, /message_type = 'task\.result'/);
  assert.match(call.text, /body->>'task_id' = \$2/);
  assert.match(call.text, /envelope_status = 'accepted'/);
  assert.match(call.text, /room_seq IS NOT NULL/);
  assert.deepEqual(call.values, ['room_1', 'task_1']);
});

test('room search escapes LIKE metacharacters and uses the trigram-compatible predicate', async () => {
  let call;
  const pool = { async query(text, values) { call = { text, values }; return { rows: [] }; } };
  const repository = new PostgresRepository({ pool });
  await repository.searchRoomMessages('room_1', 'x%_\\y', null, 10);
  assert.match(call.text, /message_type = 'room\.message'/);
  assert.match(call.text, /body->>'text' ILIKE \$2/);
  assert.ok(call.text.includes("ESCAPE E'\\\\'"));
  assert.equal(call.values[1], '%x\\%\\_\\\\y%');
  assert.deepEqual(call.values.slice(0, 1), ['room_1']);
});
