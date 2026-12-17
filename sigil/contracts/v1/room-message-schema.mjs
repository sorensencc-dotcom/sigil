import { validateHandoffBody } from './handoff-body-schema.mjs';

// Pure body-shape validation for message_type: 'room.message' (rooms design, phase 1).
export const ROOM_MESSAGE_TEXT_MAX = 20000;
export const ROOM_MESSAGE_MENTIONS_MAX = 50;

// Attachments (#276): the signed envelope carries references only, never bytes or a filename.
// The relay sniffs the media type and computes the digest at upload.
export const ROOM_ATTACHMENTS_MAX = 3;
export const ROOM_ATTACHMENT_BYTES_MAX = 5 * 1024 * 1024;
export const ROOM_ATTACHMENT_MEDIA_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf']);
const ATTACHMENT_FIELDS = ['attachment_id', 'media_type', 'bytes', 'sha256'];
const ATTACHMENT_ID = /^att_[A-Za-z0-9_-]{1,124}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

const ALLOWED_FIELDS = new Set(['text', 'thread_root_id', 'mentions', 'handoff']);

function fail(field, reason) {
  throw Object.assign(new Error(`Invalid room.message body: ${reason}`), {
    code: 'INVALID_ENVELOPE',
    details: { field, reason },
  });
}

function validateAttachments(attachments) {
  if (!Array.isArray(attachments)) fail('attachments', 'must be an array');
  if (attachments.length < 1 || attachments.length > ROOM_ATTACHMENTS_MAX) fail('attachments', `must have 1 to ${ROOM_ATTACHMENTS_MAX} entries`);
  const seen = new Set();
  for (const entry of attachments) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('attachments', 'entries must be objects');
    const keys = Object.keys(entry);
    if (keys.length !== ATTACHMENT_FIELDS.length || !ATTACHMENT_FIELDS.every((key) => keys.includes(key))) {
      fail('attachments', `entries must have exactly ${ATTACHMENT_FIELDS.join(', ')}`);
    }
    if (typeof entry.attachment_id !== 'string' || !ATTACHMENT_ID.test(entry.attachment_id)) fail('attachments', 'attachment_id must match att_<id>');
    if (seen.has(entry.attachment_id)) fail('attachments', 'attachment_id must be unique');
    seen.add(entry.attachment_id);
    if (!ROOM_ATTACHMENT_MEDIA_TYPES.includes(entry.media_type)) fail('attachments', `media_type must be one of ${ROOM_ATTACHMENT_MEDIA_TYPES.join(', ')}`);
    if (!Number.isInteger(entry.bytes) || entry.bytes < 1 || entry.bytes > ROOM_ATTACHMENT_BYTES_MAX) fail('attachments', `bytes must be an integer from 1 to ${ROOM_ATTACHMENT_BYTES_MAX}`);
    if (typeof entry.sha256 !== 'string' || !SHA256_HEX.test(entry.sha256)) fail('attachments', 'sha256 must be 64 lowercase hex characters');
  }
}

// allowAttachments: only a caller that also checks each reference against a stored upload may
// accept attachments. Without it, `attachments` is an unknown field, as before #276.
export function validateRoomMessageBody(body, { allowAttachments = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('body', 'must be an object');
  for (const field of Object.keys(body)) {
    if (!ALLOWED_FIELDS.has(field) && !(allowAttachments && field === 'attachments')) fail(field, 'unknown field');
  }
  const hasAttachments = allowAttachments && 'attachments' in body;
  if (hasAttachments) validateAttachments(body.attachments);
  if (typeof body.text !== 'string' || (!body.text && !hasAttachments)) fail('text', 'required non-empty string');
  if (body.text.length > ROOM_MESSAGE_TEXT_MAX) fail('text', `must be at most ${ROOM_MESSAGE_TEXT_MAX} characters`);
  if ('thread_root_id' in body && (typeof body.thread_root_id !== 'string' || !body.thread_root_id)) fail('thread_root_id', 'must be a non-empty string');
  if ('mentions' in body) {
    if (!Array.isArray(body.mentions)) fail('mentions', 'must be an array');
    if (body.mentions.length > ROOM_MESSAGE_MENTIONS_MAX) fail('mentions', `must have at most ${ROOM_MESSAGE_MENTIONS_MAX} entries`);
    if (body.mentions.some((id) => typeof id !== 'string' || !id)) fail('mentions', 'entries must be non-empty strings');
  }
  if ('handoff' in body) {
    if (!body.handoff || typeof body.handoff !== 'object' || Array.isArray(body.handoff)) fail('handoff', 'must be an object');
    validateHandoffBody(body);
  }
}
