import test from 'node:test';
import assert from 'node:assert/strict';
import { compactRoomMessage } from './compact-room-message.mjs';

const file = { attachment_id: 'att_1', media_type: 'image/png', bytes: 12, sha256: 'ab'.repeat(32) };
const compact = (body) => compactRoomMessage({ room_seq: 1, message_id: 'msg_1', envelope: { body } });

test('a compact row carries attachment references and nothing else about the file', () => {
  const stored = { ...file, data: 'aGVsbG8=', filename: 'x.png' };
  assert.deepEqual(compact({ attachments: [stored] }).attachments, [file]);
  const both = compact({ text: 'see this', attachments: [stored] });
  assert.equal(both.text, 'see this');
  assert.deepEqual(both.attachments, [file]);
});

test('a compact row for a message without files has no attachments key', () => {
  for (const body of [{ text: 'hi' }, { text: 'hi', attachments: [] }]) {
    assert.equal(Object.hasOwn(compact(body), 'attachments'), false);
  }
});
