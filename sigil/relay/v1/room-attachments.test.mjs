import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { sniffMediaType, readAttachmentUpload, isAttachmentId, newAttachmentId, ATTACHMENT_LIMITS, runAttachmentReaperPass } from './room-attachments.mjs';
import { ROOM_ATTACHMENT_BYTES_MAX } from '../../contracts/v1/room-message-schema.mjs';

const SAMPLES = {
  png: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest-of-png')]),
  jpeg: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jfif')]),
  gif87: Buffer.from('GIF87a....'),
  gif89: Buffer.from('GIF89a....'),
  webp: Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBPVP8 ')]),
  pdf: Buffer.from('%PDF-1.7\n%...'),
};

test('sniffs each allowlisted type from its magic bytes', () => {
  assert.equal(sniffMediaType(SAMPLES.png), 'image/png');
  assert.equal(sniffMediaType(SAMPLES.jpeg), 'image/jpeg');
  assert.equal(sniffMediaType(SAMPLES.gif87), 'image/gif');
  assert.equal(sniffMediaType(SAMPLES.gif89), 'image/gif');
  assert.equal(sniffMediaType(SAMPLES.webp), 'image/webp');
  assert.equal(sniffMediaType(SAMPLES.pdf), 'application/pdf');
});

test('returns null for SVG, HTML, a RIFF that is not WebP, short input, and empty input', () => {
  assert.equal(sniffMediaType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  assert.equal(sniffMediaType(Buffer.from('<!doctype html><html>')), null);
  assert.equal(sniffMediaType(Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WAVEfmt ')])), null);
  assert.equal(sniffMediaType(Buffer.from([0x89, 0x50, 0x4e])), null);
  assert.equal(sniffMediaType(Buffer.alloc(0)), null);
});

function upload(chunks, headers = {}) {
  const stream = Readable.from(chunks.map((chunk) => Buffer.from(chunk)));
  stream.headers = headers;
  return stream;
}

test('reads the body, sniffs it, and hashes it, ignoring the declared content-type', async () => {
  const body = SAMPLES.png;
  const result = await readAttachmentUpload(upload([body.subarray(0, 3), body.subarray(3)], { 'content-type': 'application/pdf' }));
  assert.equal(result.mediaType, 'image/png');
  assert.equal(result.bytes, body.length);
  assert.equal(result.sha256, crypto.createHash('sha256').update(body).digest('hex'));
  assert.deepEqual(result.content, body);
});

test('rejects a declared content-length over the cap before reading', async () => {
  let read = false;
  const stream = new Readable({ read() { read = true; this.push(null); } });
  stream.headers = { 'content-length': String(ROOM_ATTACHMENT_BYTES_MAX + 1) };
  await assert.rejects(readAttachmentUpload(stream), { code: 'ATTACHMENT_TOO_LARGE' });
  assert.equal(read, false);
});

test('rejects a chunked body that grows past the cap while streaming', async () => {
  const big = Buffer.alloc(1024 * 1024, 1);
  const chunks = [SAMPLES.png, ...Array.from({ length: 6 }, () => big)];
  await assert.rejects(readAttachmentUpload(upload(chunks)), { code: 'ATTACHMENT_TOO_LARGE' });
});

test('accepts a file of exactly the cap', async () => {
  const body = Buffer.concat([SAMPLES.pdf, Buffer.alloc(ROOM_ATTACHMENT_BYTES_MAX - SAMPLES.pdf.length, 0x20)]);
  const result = await readAttachmentUpload(upload([body]));
  assert.equal(result.bytes, ROOM_ATTACHMENT_BYTES_MAX);
});

test('rejects an empty body and a type outside the allowlist', async () => {
  await assert.rejects(readAttachmentUpload(upload([])), { code: 'ATTACHMENT_EMPTY' });
  await assert.rejects(readAttachmentUpload(upload(['<svg></svg>'], { 'content-type': 'image/png' })), { code: 'ATTACHMENT_TYPE_UNSUPPORTED' });
});

test('attachment ids are att_ plus 32 hex characters and the format check is strict', () => {
  const id = newAttachmentId();
  assert.match(id, /^att_[0-9a-f]{32}$/);
  assert.equal(isAttachmentId(id), true);
  for (const bad of ['att_', 'att_../x', `att_${'A'.repeat(32)}`, 'msg_1', 7, null]) assert.equal(isAttachmentId(bad), false, String(bad));
  assert.deepEqual(ATTACHMENT_LIMITS, { roomBytes: 100 * 1024 * 1024, userBytes: 50 * 1024 * 1024, userPendingBytes: 30 * 1024 * 1024, pendingTtlMs: 60 * 60_000 });
});

test('the reaper pass deletes pending rows older than an hour and tolerates a repository without the method', async () => {
  const calls = [];
  const repository = { deleteStalePendingRoomAttachments: async (args) => { calls.push(args); return 2; } };
  const now = new Date('2026-12-03T12:00:00Z');
  assert.equal(await runAttachmentReaperPass({ repository, now }), 2);
  assert.deepEqual(calls, [{ olderThan: new Date('2026-12-03T11:00:00Z') }]);
  assert.equal(await runAttachmentReaperPass({ repository: {}, now }), 0);
});
