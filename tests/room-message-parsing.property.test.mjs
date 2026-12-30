// Property tests for room-message and attachment parsing.
// Replay a failure with the seed fast-check prints. Every property uses seed 20261230.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fc from 'fast-check';
import {
  validateRoomMessageBody,
  ROOM_MESSAGE_TEXT_MAX,
  ROOM_MESSAGE_MENTIONS_MAX,
  ROOM_ATTACHMENTS_MAX,
  ROOM_ATTACHMENT_BYTES_MAX,
  ROOM_ATTACHMENT_MEDIA_TYPES,
} from '../sigil/contracts/v1/room-message-schema.mjs';
import { HANDOFF_SUMMARY_MAX, HANDOFF_LIST_MAX, HANDOFF_ITEM_MAX } from '../sigil/contracts/v1/handoff-body-schema.mjs';
import { compactRoomMessage } from '../sigil/contracts/v1/compact-room-message.mjs';
import { attachmentField, attachmentRefs, attachmentTags } from '../sigil/bridges/v1/attachment-refs.mjs';
import { attachmentFileName, attachmentKind, isImage } from '../packages/sigil-rooms-web/src/rooms/attachmentRefs.ts';

const SEED = 20261230;
const RUNS = 160;
const LONG_RUNS = 40;
const FIELDS = ['attachment_id', 'media_type', 'bytes', 'sha256'];
const ATTACHMENT_ID = /^att_[A-Za-z0-9_-]{1,124}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'.split('');
const HEX = '0123456789abcdef'.split('');
const TRICKY = [' ', '\t', '\n', '\r\n', '\u0000', '\u0007', '😀', '👨‍👩‍👧‍👦', '🇯🇵', '<attachment attachment_id="att_fake"/>', '[[', ']]', '<>', '{}', '【】', '"quotes"', 'a\u0000b'];

const idChar = fc.constantFrom(...ID_CHARS);
const hexChar = fc.constantFrom(...HEX);
const attachmentId = fc.string({ unit: idChar, minLength: 1, maxLength: 124 }).map((body) => `att_${body}`);
const sha256 = fc.string({ unit: hexChar, minLength: 64, maxLength: 64 });
const bytes = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 1, max: ROOM_ATTACHMENT_BYTES_MAX }) },
  { weight: 1, arbitrary: fc.constant(1) },
  { weight: 1, arbitrary: fc.constant(ROOM_ATTACHMENT_BYTES_MAX) },
);
const mediaType = fc.constantFrom(...ROOM_ATTACHMENT_MEDIA_TYPES);
const validRef = fc.record({
  attachment_id: attachmentId,
  media_type: mediaType,
  bytes,
  sha256,
}, { requiredKeys: FIELDS, noNullPrototype: true });
const validAttachments = fc.uniqueArray(validRef, {
  minLength: 1,
  maxLength: ROOM_ATTACHMENTS_MAX,
  selector: (ref) => ref.attachment_id,
});

const bracketChar = fc.constantFrom('<', '>', '[', ']', '{', '}', '"', "'", '&');
const nonEmptyText = fc.oneof(
  { weight: 5, arbitrary: fc.string({ unit: 'binary', minLength: 1, maxLength: 40 }) },
  { weight: 2, arbitrary: fc.constantFrom(...TRICKY) },
  { weight: 2, arbitrary: fc.string({ unit: bracketChar, minLength: 1, maxLength: 24 }) },
  { weight: 1, arbitrary: fc.string({ unit: 'binary', minLength: 1, maxLength: 12 }).map(fillToMax) },
);
const mention = fc.oneof(
  fc.string({ unit: 'binary', minLength: 1, maxLength: 16 }),
  fc.constantFrom(' ', '\t', '<ep>', '[[ep]]', '😀', '\u0000'),
);
const threadRoot = fc.oneof(
  fc.string({ unit: 'binary', minLength: 1, maxLength: 24 }),
  fc.constantFrom(' ', '<root>', '[[root]]', '😀', '\u0000'),
);
const handoffItem = fc.string({ unit: 'binary', minLength: 0, maxLength: 30 }).map((value) => `I${value}`.slice(0, HANDOFF_ITEM_MAX));
const handoffSummary = fc.string({ unit: 'binary', minLength: 0, maxLength: 40 }).map((value) => `S${value}< >`.slice(0, HANDOFF_SUMMARY_MAX));
const handoff = fc.record({
  summary: handoffSummary,
  decisions: fc.array(handoffItem, { maxLength: 3 }),
  remaining: fc.array(handoffItem, { maxLength: 3 }),
  failed_attempts: fc.array(handoffItem, { maxLength: 3 }),
  links: fc.array(handoffItem, { maxLength: 3 }),
}, { requiredKeys: ['summary'], noNullPrototype: true });
const textBody = fc.record({
  text: nonEmptyText,
  thread_root_id: threadRoot,
  mentions: fc.array(mention, { maxLength: ROOM_MESSAGE_MENTIONS_MAX }),
  handoff,
}, { requiredKeys: ['text'], noNullPrototype: true });
const fileBody = fc.record({
  text: fc.oneof({ weight: 1, arbitrary: fc.constant('') }, { weight: 3, arbitrary: nonEmptyText }),
  thread_root_id: threadRoot,
  mentions: fc.array(mention, { maxLength: ROOM_MESSAGE_MENTIONS_MAX }),
  handoff,
  attachments: validAttachments,
}, { requiredKeys: ['text', 'attachments'], noNullPrototype: true });

const badId = fc.oneof(
  fc.constantFrom('', 'att_', 'ATT_abc', 'att_ ', 'att_é', 'att_<x>', 'att_[0]', 'att_{id}', `att_${'a'.repeat(125)}`, '<att_abc>'),
  fc.string({ unit: 'binary', maxLength: 20 }).map((value) => `att_${value}<${value}>`),
);
const badMedia = fc.oneof(
  fc.constantFrom('image/svg+xml', 'text/html', 'IMAGE/PNG', 'image/png ', 'image/png\n', '', '<image/png>', '[[image/png]]', 'application/pdf '),
  fc.string({ unit: 'binary', maxLength: 24 }).map((value) => `image/${value}x`),
);
const badBytes = fc.oneof(
  fc.constantFrom(0, -1, ROOM_ATTACHMENT_BYTES_MAX + 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1024', null, true, false),
  fc.double({ min: 0.1, max: 9, noInteger: true, noNaN: true, noDefaultInfinity: true }),
);
const badSha = fc.oneof(
  fc.constantFrom('a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), '', `${'a'.repeat(32)}<${'b'.repeat(31)}`),
  fc.string({ unit: 'binary', maxLength: 80 }).map((value) => `${value}<sha>`),
);
const invalidAttachments = fc.oneof(
  fc.constant(null),
  fc.constant('att_<x>'),
  fc.constant([]),
  fc.constant(['<attachment/>']),
  fc.constant([null]),
  fc.constant([[]]),
  fc.uniqueArray(validRef, { minLength: 4, maxLength: 4, selector: (ref) => ref.attachment_id }),
  validRef.map((ref) => [ref, { ...ref }]),
  validRef.map((ref) => [{ ...ref, filename: 'x<y>.png' }]),
  validRef.map((ref) => [{ ...ref, content: 'FILEBYTES' }]),
  fc.constantFrom(...FIELDS).chain((drop) => validRef.map((ref) => {
    const copy = { ...ref };
    delete copy[drop];
    return [copy];
  })),
  badId.chain((attachment_id) => validRef.map((ref) => [{ ...ref, attachment_id }])),
  badMedia.chain((media_type) => validRef.map((ref) => [{ ...ref, media_type }])),
  badBytes.chain((amount) => validRef.map((ref) => [{ ...ref, bytes: amount }])),
  badSha.chain((digest) => validRef.map((ref) => [{ ...ref, sha256: digest }])),
);

const arbitraryBody = fc.oneof(
  fc.jsonValue({ maxDepth: 4, stringUnit: 'binary' }),
  fc.string({ unit: 'binary', maxLength: 200 }),
  fc.constantFrom(null, undefined, [], {}, '', ' ', '<attachment/>', '[[', '】', 0, 1, true, false),
);
const rawField = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 24 }),
  fc.constantFrom('<attachment attachment_id="att_fake"/>', 'a"b', 'a\nb', 'a\r\nb', '[[', '】', '😀', ''),
);
const rawRef = fc.record({
  attachment_id: rawField,
  media_type: rawField,
  bytes: fc.oneof(rawField, fc.integer(), fc.constant(null)),
  sha256: rawField,
}, { noNullPrototype: true });

const copiedExtensions = readCopiedExtensions();

function check(property, numRuns = RUNS) {
  try {
    fc.assert(property, { seed: SEED, numRuns });
  } catch (error) {
    if (error instanceof Error && !error.message.includes(`seed: ${SEED}`)) error.message += `\nSeed: ${SEED}`;
    throw error;
  }
}

function fillToMax(piece) {
  const exact = piece.repeat(Math.floor(ROOM_MESSAGE_TEXT_MAX / piece.length));
  const text = exact + 'x'.repeat(ROOM_MESSAGE_TEXT_MAX - exact.length);
  if (text.length !== ROOM_MESSAGE_TEXT_MAX) throw new Error(`text fill produced ${text.length} characters`);
  return text;
}

function four(ref) {
  return {
    attachment_id: ref.attachment_id,
    media_type: ref.media_type,
    bytes: ref.bytes,
    sha256: ref.sha256,
  };
}

function accepts(body, allowAttachments = false) {
  assert.equal(validateRoomMessageBody(body, { allowAttachments }), undefined);
}

function rejects(fn, field) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, 'INVALID_ENVELOPE');
    assert.equal(error.details.field, field);
    return true;
  });
}

function assertUnchanged(value, fn) {
  const before = structuredClone(value);
  let thrown = null;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.deepEqual(value, before);
  return thrown;
}

function attachmentIssue(attachments) {
  if (!Array.isArray(attachments)) return 'not-array';
  if (attachments.length < 1 || attachments.length > ROOM_ATTACHMENTS_MAX) return 'count';
  const seen = new Set();
  for (const entry of attachments) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'entry';
    const keys = Object.keys(entry);
    if (keys.length !== FIELDS.length || FIELDS.some((key) => !keys.includes(key))) return 'fields';
    if (typeof entry.attachment_id !== 'string' || !ATTACHMENT_ID.test(entry.attachment_id)) return 'id';
    if (seen.has(entry.attachment_id)) return 'duplicate';
    seen.add(entry.attachment_id);
    if (!ROOM_ATTACHMENT_MEDIA_TYPES.includes(entry.media_type)) return 'media';
    if (!Number.isInteger(entry.bytes) || entry.bytes < 1 || entry.bytes > ROOM_ATTACHMENT_BYTES_MAX) return 'bytes';
    if (typeof entry.sha256 !== 'string' || !SHA256_HEX.test(entry.sha256)) return 'sha256';
  }
  return null;
}

function escapeAngles(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function readCopiedExtensions() {
  const source = fs.readFileSync(new URL('../packages/sigil-rooms-web/src/rooms/attachmentRefs.ts', import.meta.url), 'utf8');
  const start = source.indexOf('const EXTENSIONS');
  const end = source.indexOf('};', start);
  if (start === -1 || end === -1) throw new Error('EXTENSIONS block is missing from attachmentRefs.ts');
  const entries = [...source.slice(start, end).matchAll(/'([^']+)'\s*:\s*'([^']+)'/g)];
  if (entries.length === 0) throw new Error('EXTENSIONS block has no media types');
  return Object.fromEntries(entries.map((match) => [match[1], match[2]]));
}

function roundTrip(body, allowAttachments) {
  const parsed = JSON.parse(JSON.stringify(body));
  assert.deepEqual(parsed, body);
  accepts(parsed, allowAttachments);
  accepts(body, allowAttachments);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), parsed);
}

test('valid room messages round-trip through JSON and stay accepted', () => {
  check(fc.property(textBody, (body) => {
    assert.ok(body.text.length > 0 && body.text.length <= ROOM_MESSAGE_TEXT_MAX);
    roundTrip(body, false);
    roundTrip(body, true);
  }));
});

test('valid room messages that carry attachment references round-trip and stay accepted', () => {
  check(fc.property(fileBody, (body) => {
    assert.equal(attachmentIssue(body.attachments), null);
    assert.ok(body.attachments.length >= 1 && body.attachments.length <= ROOM_ATTACHMENTS_MAX);
    roundTrip(body, true);
    if (body.text.length === 0) rejects(() => validateRoomMessageBody(body), 'attachments');
  }));
});

test('validation does not mutate its input', () => {
  check(fc.property(fc.oneof(textBody, fileBody), arbitraryBody, fc.boolean(), (valid, junk, allow) => {
    for (const body of [valid, junk]) {
      const thrown = assertUnchanged(body, () => validateRoomMessageBody(body, { allowAttachments: allow }));
      if (thrown) {
        assert.equal(thrown.code, 'INVALID_ENVELOPE');
        assert.equal(typeof thrown.details.field, 'string');
      }
    }
  }));
});

test('arbitrary input is accepted or throws INVALID_ENVELOPE', () => {
  check(fc.property(arbitraryBody, fc.boolean(), (body, allow) => {
    const thrown = assertUnchanged(body, () => validateRoomMessageBody(body, { allowAttachments: allow }));
    if (!thrown) return;
    assert.equal(thrown instanceof Error, true);
    assert.equal(thrown.code, 'INVALID_ENVELOPE');
    assert.equal(typeof thrown.details.field, 'string');
    assert.equal(typeof thrown.details.reason, 'string');
  }));
});

test('invalid attachment fields are rejected, and the same references pass when they are well formed', () => {
  check(fc.property(nonEmptyText, invalidAttachments, validAttachments, (text, attachments, good) => {
    assert.ok(attachmentIssue(attachments), 'generator produced a valid attachment list');
    const bad = { text, attachments };
    rejects(() => validateRoomMessageBody(bad, { allowAttachments: true }), 'attachments');
    assertUnchanged(bad, () => validateRoomMessageBody(bad, { allowAttachments: true }));
    accepts({ text, attachments: good }, true);
    rejects(() => validateRoomMessageBody({ text, attachments: good }), 'attachments');
  }));
});

test('text and mention boundaries cover unicode, emoji, controls, brackets, whitespace, empty input, and length', () => {
  check(fc.property(
    fc.string({ unit: 'binary', minLength: 1, maxLength: 24 }),
    fc.string({ unit: 'binary', maxLength: 16 }),
    (piece, mentionSeed) => {
      for (const text of ['', ...TRICKY]) {
        if (text.length === 0) rejects(() => validateRoomMessageBody({ text }), 'text');
        else accepts({ text });
      }
      accepts({ text: fillToMax(piece) });
      rejects(() => validateRoomMessageBody({ text: fillToMax(piece) + 'y' }), 'text');
      const longText = piece.repeat(Math.ceil((ROOM_MESSAGE_TEXT_MAX + 50) / piece.length));
      assert.ok(longText.length > ROOM_MESSAGE_TEXT_MAX);
      rejects(() => validateRoomMessageBody({ text: longText }), 'text');

      const mentionText = mentionSeed.length > 0 ? mentionSeed : 'm';
      accepts({ text: 'hi', mentions: Array.from({ length: ROOM_MESSAGE_MENTIONS_MAX }, () => mentionText) });
      rejects(() => validateRoomMessageBody({ text: 'hi', mentions: Array.from({ length: ROOM_MESSAGE_MENTIONS_MAX + 1 }, () => mentionText) }), 'mentions');
      rejects(() => validateRoomMessageBody({ text: 'hi', mentions: [''] }), 'mentions');
      rejects(() => validateRoomMessageBody({ text: 'hi', mentions: 'ep' }), 'mentions');
      accepts({ text: 'hi', mentions: [' ', '\t', '<ep>', '[[ep]]', '😀', '\u0000', mentionText] });
      accepts({ text: 'hi', thread_root_id: ' ' });
      accepts({ text: 'hi', thread_root_id: '<root>' });
      accepts({ text: 'hi', thread_root_id: mentionText });
      rejects(() => validateRoomMessageBody({ text: 'hi', thread_root_id: '' }), 'thread_root_id');
    },
  ));
});

test('very long text and attachment fields are rejected without throwing an unexpected error', () => {
  check(fc.property(fc.string({ unit: 'binary', minLength: 1, maxLength: 8 }), fc.boolean(), (piece, allow) => {
    const text = piece.repeat(Math.ceil(100000 / piece.length));
    assert.ok(text.length >= 100000);
    const body = {
      text,
      thread_root_id: `<${text.slice(0, 8)}>`,
      mentions: [text.slice(0, 12) || 'm'],
      attachments: [{
        attachment_id: `att_${'<'.repeat(30)}`,
        media_type: `image/${text.slice(0, 12)}`,
        bytes: text,
        sha256: `${text.slice(0, 20)}<sha>`,
      }],
    };
    const thrown = assertUnchanged(body, () => validateRoomMessageBody(body, { allowAttachments: allow }));
    assert.equal(thrown.code, 'INVALID_ENVELOPE');
    rejects(() => validateRoomMessageBody({ text }), 'text');
  }), LONG_RUNS);
});

test('attachment id, digest, size, and media-type boundaries reject malformed values', () => {
  check(fc.property(idChar, hexChar, badId, badMedia, badSha, badBytes, (idPiece, hexPiece, id, media, digest, amount) => {
    const sha = 'ab'.repeat(32);
    const good = (overrides) => ({ attachment_id: 'att_a', media_type: 'image/png', bytes: 1, sha256: sha, ...overrides });
    for (const ch of ID_CHARS) accepts({ text: 'a', attachments: [good({ attachment_id: `att_${ch}` })] }, true);
    accepts({ text: 'a', attachments: [good({ attachment_id: `att_${idPiece.repeat(124)}` })] }, true);
    rejects(() => validateRoomMessageBody({ text: 'a', attachments: [good({ attachment_id: `att_${idPiece.repeat(125)}` })] }, { allowAttachments: true }), 'attachments');
    assert.equal(ATTACHMENT_ID.test(id), false);
    rejects(() => validateRoomMessageBody({ text: 'a', attachments: [good({ attachment_id: id })] }, { allowAttachments: true }), 'attachments');

    for (const ch of HEX) accepts({ text: 'a', attachments: [good({ sha256: ch.repeat(64) })] }, true);
    for (const type of ROOM_ATTACHMENT_MEDIA_TYPES) {
      accepts({ text: '', attachments: [good({ media_type: type, bytes: ROOM_ATTACHMENT_BYTES_MAX, sha256: hexPiece.repeat(64) })] }, true);
    }
    for (const [field, bad] of [['sha256', digest], ['bytes', amount], ['media_type', media]]) {
      const entry = good({ [field]: bad });
      assert.equal(attachmentIssue([entry]), field === 'sha256' ? 'sha256' : field === 'bytes' ? 'bytes' : 'media');
      rejects(() => validateRoomMessageBody({ text: 'a', attachments: [entry] }, { allowAttachments: true }), 'attachments');
    }
    accepts({ text: 'a', attachments: [good({ bytes: 1 }), good({ attachment_id: 'att_b', bytes: ROOM_ATTACHMENT_BYTES_MAX })] }, true);
  }));
});

test('compaction keeps the four attachment fields and drops every other file field', () => {
  check(fc.property(validAttachments, nonEmptyText, fc.array(mention, { maxLength: 5 }), (attachments, text, mentions) => {
    const stored = attachments.map((ref) => ({
      ...ref,
      filename: `${ref.attachment_id}<x>.png`,
      content: 'FILEBYTES',
      note: '[[brackets]]',
    }));
    const item = {
      room_seq: 7,
      message_id: 'msg_7',
      envelope: { body: { text, attachments: stored, mentions } },
    };
    assert.deepEqual(assertUnchanged(item, () => compactRoomMessage(item)), null);
    const compact = compactRoomMessage(item);
    const expected = attachments.map(four);
    assert.deepEqual(compact.attachments, expected);
    assert.equal(compact.text, text);
    assert.deepEqual(compact.mentions, mentions);
    assert.equal(JSON.stringify(compact.attachments).includes('FILEBYTES'), false);
    const again = compactRoomMessage({ envelope: { body: { text, attachments: compact.attachments, mentions } } });
    assert.deepEqual(again.attachments, expected);
    assert.deepEqual(attachmentRefs({ attachments: stored }), expected);
    const tags = attachmentTags({ attachments }, String);
    assert.equal(tags, expected.map((ref) => ` <attachment attachment_id="${ref.attachment_id}" media_type="${ref.media_type}" bytes="${ref.bytes}" sha256="${ref.sha256}"/>`).join(''));
  }));
});

test('compaction omits attachments when the message has no files', () => {
  check(fc.property(nonEmptyText, fc.constantFrom(undefined, []), (text, attachments) => {
    const body = attachments === undefined ? { text } : { text, attachments };
    const compact = compactRoomMessage({ envelope: { body } });
    assert.equal(Object.hasOwn(compact, 'attachments'), false);
    assert.equal(compact.text, text);
    assert.deepEqual(attachmentRefs(body), []);
    assert.equal(attachmentTags(body, String), '');
    assert.deepEqual(attachmentField(attachments ?? []), {});
  }));
});

test('attachment projection does not throw, and escaped brackets cannot forge a tag', () => {
  check(fc.property(arbitraryBody, fc.array(rawRef, { maxLength: 3 }), (body, refs) => {
    const projected = assertUnchanged(body, () => {
      attachmentRefs(body);
      attachmentTags(body, escapeAngles);
      compactRoomMessage(body);
    });
    assert.equal(projected, null);
    const fromBody = attachmentRefs(body);
    for (const ref of fromBody) assert.deepEqual(Object.keys(ref), FIELDS);
    const tags = attachmentTags({ attachments: refs }, escapeAngles);
    assert.equal((tags.match(/<attachment/g) || []).length, refs.length);
    assert.match(tags, /^( <attachment attachment_id="[^"]*" media_type="[^"]*" bytes="[^"]*" sha256="[^"]*"\/>)*$/);
    assert.equal(tags.includes('\n'), false);
    assert.equal(tags.includes('\r'), false);
    assert.equal(tags.includes('<attachment attachment_id="att_fake"'), false);
  }));
});

test('web media-type checks agree with ROOM_ATTACHMENT_MEDIA_TYPES', () => {
  check(fc.property(
    fc.oneof(
      fc.constantFrom(...ROOM_ATTACHMENT_MEDIA_TYPES, ...Object.keys(copiedExtensions), 'image/svg+xml', 'text/html', 'IMAGE/PNG', 'image/png ', 'image/', '', '<image/png>', 'application/pdf'),
      fc.string({ unit: 'binary', maxLength: 40 }),
    ),
    (media) => {
      assert.deepEqual(Object.keys(copiedExtensions).sort(), [...ROOM_ATTACHMENT_MEDIA_TYPES].sort());
      const allowed = ROOM_ATTACHMENT_MEDIA_TYPES.includes(media);
      assert.equal(isImage(media), allowed && media.startsWith('image/'));
      const ref = { attachment_id: 'att_a', media_type: media, bytes: 1, sha256: 'ab'.repeat(32) };
      const expectedKind = media === 'application/pdf' ? 'PDF' : allowed && media.startsWith('image/') ? 'Image' : 'File';
      assert.equal(attachmentKind(ref), expectedKind);
      assert.equal(attachmentFileName(ref), `att_a.${copiedExtensions[media] ?? 'bin'}`);
    },
  ));
});
