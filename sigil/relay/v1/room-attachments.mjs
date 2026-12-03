// Room attachments (#276, docs/superpowers/specs/2026-12-02-sigil-rooms-attachments-design.md).
// The relay decides the media type from the bytes, never from the declared
// content-type or a filename, and computes the digest while it reads.
import crypto from 'node:crypto';
import { ROOM_ATTACHMENT_BYTES_MAX } from '../../contracts/v1/room-message-schema.mjs';

export const ROOM_ATTACHMENT_ROOM_BYTES_MAX = 100 * 1024 * 1024;
export const ROOM_ATTACHMENT_PENDING_TTL_MS = 60 * 60_000;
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
export async function runAttachmentReaperPass({ repository, now = new Date() }) {
  if (typeof repository?.deleteStalePendingRoomAttachments !== 'function') return 0;
  return repository.deleteStalePendingRoomAttachments({ olderThan: new Date(now.getTime() - ROOM_ATTACHMENT_PENDING_TTL_MS) });
}

export function startAttachmentReaper({ repository, intervalMs = 10 * 60_000, logger = console }) {
  const timer = setInterval(async () => {
    try {
      const removed = await runAttachmentReaperPass({ repository, now: new Date() });
      if (removed) logger?.log?.(`attachment reaper: removed ${removed} unclaimed upload(s)`);
    } catch (error) {
      logger?.error?.(`attachment reaper pass failed: ${error?.message ?? error}`);
    }
  }, intervalMs).unref();
  timer.stop = () => clearInterval(timer);
  return timer;
}
