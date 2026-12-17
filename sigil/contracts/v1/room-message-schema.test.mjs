import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateRoomMessageBody, ROOM_MESSAGE_TEXT_MAX, ROOM_ATTACHMENTS_MAX, ROOM_ATTACHMENT_BYTES_MAX, ROOM_ATTACHMENT_MEDIA_TYPES,
} from './room-message-schema.mjs';

const SHA = 'a'.repeat(64);
const attachment = (n = 1, extra = {}) => ({ attachment_id: `att_${n}`, media_type: 'image/png', bytes: 1024, sha256: SHA, ...extra });
const withAttachments = (body) => validateRoomMessageBody(body, { allowAttachments: true });

test('accepts a minimal room message', () => {
  assert.doesNotThrow(() => validateRoomMessageBody({ text: 'hello room' }));
});

test('accepts a threaded reply with mentions', () => {
  assert.doesNotThrow(() => validateRoomMessageBody({ text: 'on it', thread_root_id: 'msg_root', mentions: ['ep_claude', 'ep_codex'] }));
});

for (const [name, body, field] of [
  ['non-object body', 'text', 'body'],
  ['array body', [], 'body'],
  ['missing text', {}, 'text'],
  ['empty text', { text: '' }, 'text'],
  ['oversized text', { text: 'x'.repeat(ROOM_MESSAGE_TEXT_MAX + 1) }, 'text'],
  ['empty thread root', { text: 'a', thread_root_id: '' }, 'thread_root_id'],
  ['mentions not an array', { text: 'a', mentions: 'ep_claude' }, 'mentions'],
  ['empty mention', { text: 'a', mentions: [''] }, 'mentions'],
  ['too many mentions', { text: 'a', mentions: Array.from({ length: 51 }, (_, i) => `ep_${i}`) }, 'mentions'],
  ['unknown field', { text: 'a', priority: 'high' }, 'priority'],
]) {
  test(`rejects ${name}`, () => {
    assert.throws(() => validateRoomMessageBody(body), (error) => error.code === 'INVALID_ENVELOPE' && error.details.field === field);
  });
}

// Attachments (#276): references only, never bytes or a filename.
test('the allowlist is exactly PNG, JPEG, WebP, GIF, and PDF', () => {
  assert.deepEqual([...ROOM_ATTACHMENT_MEDIA_TYPES].sort(), ['application/pdf', 'image/gif', 'image/jpeg', 'image/png', 'image/webp']);
  assert.equal(ROOM_ATTACHMENTS_MAX, 3);
  assert.equal(ROOM_ATTACHMENT_BYTES_MAX, 5 * 1024 * 1024);
});

test('accepts one to three attachments, each allowlisted media type, and a 5 MB file', () => {
  assert.doesNotThrow(() => withAttachments({ text: 'see this', attachments: [attachment(1)] }));
  assert.doesNotThrow(() => withAttachments({ text: 'three', attachments: [attachment(1), attachment(2), attachment(3)] }));
  for (const media_type of ROOM_ATTACHMENT_MEDIA_TYPES) assert.doesNotThrow(() => withAttachments({ text: 'a', attachments: [attachment(1, { media_type })] }));
  assert.doesNotThrow(() => withAttachments({ text: 'a', attachments: [attachment(1, { bytes: ROOM_ATTACHMENT_BYTES_MAX })] }));
});

test('accepts empty text when the message carries an attachment, in a thread with mentions', () => {
  assert.doesNotThrow(() => withAttachments({ text: '', attachments: [attachment()] }));
  assert.doesNotThrow(() => withAttachments({ text: '', thread_root_id: 'msg_root', mentions: ['ep_claude'], attachments: [attachment()] }));
});

test('old text-only bodies validate the same with attachments allowed', () => {
  assert.doesNotThrow(() => withAttachments({ text: 'hello room' }));
  assert.throws(() => withAttachments({ text: '' }), (error) => error.details.field === 'text');
  assert.throws(() => withAttachments({}), (error) => error.details.field === 'text');
});

test('accepts an optional handoff object and still rejects other unknown fields', () => {
  assert.doesNotThrow(() => validateRoomMessageBody({ text: 'hello', handoff: { summary: 'Paused here.', remaining: ['wire compact'] } }));
  assert.throws(() => validateRoomMessageBody({ text: 'a', handoff: { summary: '' } }), (error) => error.code === 'INVALID_ENVELOPE' && error.details.field === 'handoff.summary');
  assert.throws(() => validateRoomMessageBody({ text: 'a', handoff: 'later' }), (error) => error.code === 'INVALID_ENVELOPE' && error.details.field === 'handoff' && error.message.startsWith('Invalid room.message body:'));
  assert.throws(() => validateRoomMessageBody({ text: 'a', kind: 'handoff', summary: 'x' }), (error) => error.details.field === 'kind');
});

test('a verifier that has not opted in still refuses attachments as an unknown field', () => {
  assert.throws(() => validateRoomMessageBody({ text: 'a', attachments: [attachment()] }), (error) => error.code === 'INVALID_ENVELOPE' && error.details.field === 'attachments');
});

for (const [name, body, field] of [
  ['attachments not an array', { text: 'a', attachments: attachment() }, 'attachments'],
  ['an empty attachments array', { text: 'a', attachments: [] }, 'attachments'],
  ['a fourth attachment', { text: 'a', attachments: [attachment(1), attachment(2), attachment(3), attachment(4)] }, 'attachments'],
  ['a duplicate attachment_id', { text: 'a', attachments: [attachment(1), attachment(1)] }, 'attachments'],
  ['a non-object entry', { text: 'a', attachments: ['att_1'] }, 'attachments'],
  ['an extra field on an entry', { text: 'a', attachments: [attachment(1, { filename: 'cat.png' })] }, 'attachments'],
  ['inline bytes on an entry', { text: 'a', attachments: [attachment(1, { data: 'iVBORw0KGgo=' })] }, 'attachments'],
  ['a missing attachment_id', { text: 'a', attachments: [{ media_type: 'image/png', bytes: 1, sha256: SHA }] }, 'attachments'],
  ['a malformed attachment_id', { text: 'a', attachments: [attachment(1, { attachment_id: '../etc/passwd' })] }, 'attachments'],
  ['an unknown media type', { text: 'a', attachments: [attachment(1, { media_type: 'image/svg+xml' })] }, 'attachments'],
  ['HTML', { text: 'a', attachments: [attachment(1, { media_type: 'text/html' })] }, 'attachments'],
  ['oversized bytes', { text: 'a', attachments: [attachment(1, { bytes: ROOM_ATTACHMENT_BYTES_MAX + 1 })] }, 'attachments'],
  ['zero bytes', { text: 'a', attachments: [attachment(1, { bytes: 0 })] }, 'attachments'],
  ['fractional bytes', { text: 'a', attachments: [attachment(1, { bytes: 1.5 })] }, 'attachments'],
  ['bytes as a string', { text: 'a', attachments: [attachment(1, { bytes: '1024' })] }, 'attachments'],
  ['a short sha256', { text: 'a', attachments: [attachment(1, { sha256: 'a'.repeat(63) })] }, 'attachments'],
  ['an uppercase sha256', { text: 'a', attachments: [attachment(1, { sha256: 'A'.repeat(64) })] }, 'attachments'],
  ['a non-hex sha256', { text: 'a', attachments: [attachment(1, { sha256: 'g'.repeat(64) })] }, 'attachments'],
]) {
  test(`with attachments allowed, rejects ${name}`, () => {
    assert.throws(() => withAttachments(body), (error) => error.code === 'INVALID_ENVELOPE' && error.details.field === field);
  });
}
