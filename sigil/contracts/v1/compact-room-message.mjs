// Projection of a room history row for view=compact. Full rows stay the default.
import { attachmentField, attachmentRefs } from '../../bridges/v1/attachment-refs.mjs';

export function isFullRoomHistoryItem(item) {
  return Boolean(item && typeof item === 'object' && (item.envelope || Object.prototype.hasOwnProperty.call(item, 'canonical_bytes')));
}

export function compactRoomMessage(item) {
  const envelope = item?.envelope && typeof item.envelope === 'object' ? item.envelope : {};
  const body = envelope.body && typeof envelope.body === 'object' && !Array.isArray(envelope.body) ? envelope.body : {};
  const sender = { endpoint_id: envelope.sender?.endpoint_id ?? null };
  if (typeof item?.display_name === 'string' && item.display_name) sender.display_name = item.display_name;
  const compact = {
    room_seq: item?.room_seq ?? null,
    message_id: item?.message_id ?? null,
    message_type: envelope.message_type ?? null,
    sender,
    text: typeof body.text === 'string' ? body.text : null,
  };
  if (typeof body.thread_root_id === 'string' && body.thread_root_id) compact.thread_root_id = body.thread_root_id;
  compact.mentions = Array.isArray(body.mentions) ? body.mentions : [];
  compact.created_at = envelope.created_at ?? null;
  return { ...compact, ...attachmentField(attachmentRefs(body)) };
}
