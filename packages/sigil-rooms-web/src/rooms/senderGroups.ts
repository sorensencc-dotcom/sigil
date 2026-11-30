import type { HistoryItem, Member } from '../api/types';
import { senderKind, type SenderKind } from './SenderChip';

// Same-sender grouping (#266). A row that continues the one above it drops its sender header.
// The run breaks on any change a reader must notice: another sender, a gap longer than the
// window, a different trust state, a different signing key, or a different actor type. Null
// entries (day and New dividers, events, hold cards, pending posts, folded stretches) also break it.

export const GROUP_WINDOW_MS = 5 * 60_000;

export interface GroupKey {
  messageId: string;
  sender: string;
  at: number;
  kind: SenderKind;
  keyId: string | null;
  trust: string | null;
}

export function continuations(sequence: readonly (GroupKey | null)[], windowMs = GROUP_WINDOW_MS): Set<string> {
  const continued = new Set<string>();
  let previous: GroupKey | null = null;
  for (const current of sequence) {
    if (
      current && previous
      && current.sender === previous.sender
      && current.kind === previous.kind
      && current.kind !== 'unknown'
      && current.keyId === previous.keyId
      && current.trust === previous.trust
      && Number.isFinite(current.at) && Number.isFinite(previous.at)
      && current.at >= previous.at
      && current.at - previous.at <= windowMs
    ) {
      continued.add(current.messageId);
    }
    previous = current;
  }
  return continued;
}

// The grouping key for a room.message row; Timeline and the /design guide share it.
export function groupKey(item: HistoryItem, members: Member[], trust: string | null): GroupKey {
  return {
    messageId: item.message_id,
    sender: item.envelope.sender.endpoint_id,
    at: Date.parse(item.envelope.created_at),
    kind: senderKind(item.envelope.sender.endpoint_id, members),
    keyId: item.envelope.signature?.key_id ?? null,
    trust,
  };
}
