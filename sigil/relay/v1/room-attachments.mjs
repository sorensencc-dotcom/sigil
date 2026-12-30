// Room attachments (#276, docs/superpowers/specs/2026-12-02-sigil-rooms-attachments-design.md).
// The relay decides the media type from the bytes, never from the declared
// content-type or a filename, and computes the digest while it reads.
import crypto from 'node:crypto';
import { ROOM_ATTACHMENT_BYTES_MAX } from '../../contracts/v1/room-message-schema.mjs';
import { positiveIntFromEnv } from './pool-instrumentation.mjs';

const MB = 1024 * 1024;
// userBytes and userPendingBytes count one human in one room, across all their
// endpoints. userBytes (half the room) covers attached and unsent files, so one
// member cannot fill a room. userPendingBytes (two full messages of 3 x 5 MB)
// bounds what unsent or abandoned uploads can hold until pendingTtlMs passes.
export const ATTACHMENT_LIMITS = Object.freeze({
  roomBytes: 100 * MB,
  userBytes: 50 * MB,
  userPendingBytes: 30 * MB,
  pendingTtlMs: 60 * 60_000,
});

export const attachmentLimitsFromEnv = (env = process.env) => Object.freeze({
  roomBytes: positiveIntFromEnv(env.SIGIL_ATTACHMENT_ROOM_MAX_BYTES, ATTACHMENT_LIMITS.roomBytes),
  userBytes: positiveIntFromEnv(env.SIGIL_ATTACHMENT_USER_MAX_BYTES, ATTACHMENT_LIMITS.userBytes),
  userPendingBytes: positiveIntFromEnv(env.SIGIL_ATTACHMENT_USER_PENDING_MAX_BYTES, ATTACHMENT_LIMITS.userPendingBytes),
  pendingTtlMs: positiveIntFromEnv(env.SIGIL_ATTACHMENT_PENDING_TTL_MS, ATTACHMENT_LIMITS.pendingTtlMs),
});

// The first limit an upload of `bytes` would pass, as [code, message], or null.
export function attachmentLimitExceeded({ room, user, userPending }, bytes, limits) {
  const size = (n) => `${Math.round((n / MB) * 10) / 10} MB`;
  if (room + bytes > limits.roomBytes) return ['ROOM_ATTACHMENTS_FULL', `This room has reached its ${size(limits.roomBytes)} attachment limit`];
  if (user + bytes > limits.userBytes) return ['USER_ATTACHMENTS_FULL', `You have reached your ${size(limits.userBytes)} attachment limit in this room`];
  if (userPending + bytes > limits.userPendingBytes) {
    return ['ATTACHMENT_PENDING_LIMIT', `Your unsent uploads in this room are limited to ${size(limits.userPendingBytes)}. Send or remove some, or wait ${Math.ceil(limits.pendingTtlMs / 60_000)} minutes for them to expire.`];
  }
  return null;
}
const ATTACHMENT_ID = /^att_[0-9a-f]{32}$/;

export const newAttachmentId = () => `att_${crypto.randomBytes(16).toString('hex')}`;
export const isAttachmentId = (value) => typeof value === 'string' && ATTACHMENT_ID.test(value);

const startsWith = (buf, bytes, offset = 0) => buf.length >= offset + bytes.length && bytes.every((byte, i) => buf[offset + i] === byte);
const ascii = (text) => [...Buffer.from(text, 'latin1')];

// Only the allowlist from the design. Anything else, SVG and HTML included, is null.
export function sniffMediaType(buf) {
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(buf, ascii('GIF87a')) || startsWith(buf, ascii('GIF89a'))) return 'image/gif';
  if (startsWith(buf, ascii('RIFF')) && startsWith(buf, ascii('WEBP'), 8)) return 'image/webp';
  if (startsWith(buf, ascii('%PDF-'))) return 'application/pdf';
  return null;
}

const uploadError = (code, message) => Object.assign(new Error(message), { code });

// Reads a raw upload body. Rejects on a declared content-length over the cap
// before reading, and again as soon as the streamed size passes it, so a
// chunked body cannot grow without bound.
export async function readAttachmentUpload(request, { maxBytes = ROOM_ATTACHMENT_BYTES_MAX } = {}) {
  const declared = Number(request.headers?.['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) throw uploadError('ATTACHMENT_TOO_LARGE', `Attachments are limited to ${maxBytes} bytes`);
  const hash = crypto.createHash('sha256');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > maxBytes) throw uploadError('ATTACHMENT_TOO_LARGE', `Attachments are limited to ${maxBytes} bytes`);
    hash.update(buf);
    chunks.push(buf);
  }
  if (size === 0) throw uploadError('ATTACHMENT_EMPTY', 'The upload is empty');
  const content = Buffer.concat(chunks, size);
  const mediaType = sniffMediaType(content);
  if (!mediaType) throw uploadError('ATTACHMENT_TYPE_UNSUPPORTED', 'Only PNG, JPEG, WebP, GIF, and PDF files can be attached');
  return { content, bytes: size, sha256: hash.digest('hex'), mediaType };
}

// Deletes uploads no signed message claimed within the pending window.
export async function runAttachmentReaperPass({ repository, now = new Date(), limits = ATTACHMENT_LIMITS }) {
  if (typeof repository?.deleteStalePendingRoomAttachments !== 'function') return 0;
  return repository.deleteStalePendingRoomAttachments({ olderThan: new Date(now.getTime() - limits.pendingTtlMs) });
}

export function startAttachmentReaper({ repository, intervalMs = 10 * 60_000, limits = ATTACHMENT_LIMITS, logger = console }) {
  const timer = setInterval(async () => {
    try {
      const removed = await runAttachmentReaperPass({ repository, now: new Date(), limits });
      if (removed) logger?.log?.(`attachment reaper: removed ${removed} unclaimed upload(s)`);
    } catch (error) {
      logger?.error?.(`attachment reaper pass failed: ${error?.message ?? error}`);
    }
  }, intervalMs).unref();
  timer.stop = () => clearInterval(timer);
  return timer;
}
