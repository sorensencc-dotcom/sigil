import type { HistoryItem, Member } from '../api/types';
import type { Row } from './mergeRows';
import { formatMentionText } from './resolveMentions';
import { SenderChip, senderKind, senderName } from './SenderChip';
import { previewText } from './threads';
import type { LoginFor, NameFor, OwnerNameFor } from './useContacts';
import type { RowTrustException } from './rowTrust';
import { RowTrustMark } from './RowTrustMark';
import { SenderAvatar } from './SenderAvatar';

function RowMenu({ roomId, messageId, text }: { roomId?: string; messageId: string; text: string }) {
  const copy = (value: string) => navigator.clipboard.writeText(value);
  const link = new URL(window.location.href);
  if (roomId) link.searchParams.set('room', roomId);
  link.hash = `message-${messageId}`;
  return (
    <details className="row-menu">
      <summary aria-label="More message actions">More</summary>
      <div className="row-menu-items">
        <button type="button" className="ghost" onClick={() => void copy(text)}>Copy text</button>
        <button type="button" className="ghost" onClick={() => void copy(link.href)}>Copy link</button>
      </div>
    </details>
  );
}

function Stamp({ at }: { at: string }) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return null;
  return <time dateTime={at}>{date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>;
}

export function RowView({
  row,
  sender,
  nameFor,
  loginFor,
  ownerNameFor,
  members = [],
  replies = 0,
  latestReplies = [],
  inspectingId = null,
  onInspect,
  onReply,
  onContinue,
  roomId,
  highlighted = false,
  focused = false,
  trust = null,
  continued = false,
}: {
  row: Row;
  roomId?: string;
  sender: string | null;
  nameFor?: NameFor;
  loginFor?: LoginFor;
  ownerNameFor?: OwnerNameFor;
  members?: Member[];
  replies?: number;
  latestReplies?: HistoryItem[];
  inspectingId?: string | null;
  onInspect?: (item: HistoryItem) => void;
  onReply?: () => void;
  onContinue?: (threadRootId: string) => void;
  highlighted?: boolean;
  focused?: boolean;
  // Set only for an exception state; an ordinary attested row carries no mark.
  trust?: RowTrustException | null;
  // Same sender, actor type, key and trust as the row above: the sender header is visually hidden.
  continued?: boolean;
}) {
  if (row.pending) {
    return (
      <li data-mine="true" data-pending={row.pending.status}>
        <span className="text">{row.pending.text}</span>
        <em className="status">{row.pending.status === 'failed' ? `Failed: ${row.pending.error ?? 'send error'}` : 'Sending…'}</em>
      </li>
    );
  }
  const item = row.item!;
  const envelope = item.envelope;
  const inspecting = inspectingId === item.message_id;
  const inspect = onInspect ? (
    <button type="button" className="ghost" aria-expanded={inspecting} aria-controls={inspecting ? 'envelope-drawer' : undefined} onClick={() => onInspect(item)}>Envelope</button>
  ) : null;
  if (envelope.message_type === 'room.event') {
    const { kind, reason, thread_root_id: threadRootId } = envelope.body;
    return (
      <li data-kind="event" data-room-seq={row.item!.room_seq} data-search-match={highlighted || undefined}>
        <em>{kind}{reason ? `: ${reason}` : ''}</em>
        <div className="row-actions">
          {kind === 'agent_cap_reached' && onContinue && threadRootId ? (
            <button type="button" className="ghost" onClick={() => onContinue(threadRootId)}>Continue</button>
          ) : null}
          {inspect}
        </div>
      </li>
    );
  }
  const mine = sender !== null && envelope.sender.endpoint_id === sender;
  const kind = senderKind(envelope.sender.endpoint_id, members);
  const name = senderName(envelope.sender.endpoint_id, item.display_name, members, nameFor, loginFor);
  // Flat row: the avatar sits in its own column, the sender line and text beside it, and the row's
  // buttons float in a small toolbar that shows on hover or keyboard focus (always shown on touch).
  return (
<li
  id={`message-${envelope.message_id}`}
  data-mine={mine ? 'true' : undefined}
  data-sender-kind={kind}
  data-room-seq={row.item!.room_seq}
  data-search-match={highlighted || undefined}
  aria-current={focused ? 'true' : undefined}
  data-row-trust={trust ?? undefined}
  data-continued={continued || undefined}
>
      <span className="row-avatar">
        <SenderAvatar endpointId={envelope.sender.endpoint_id} name={name} kind={kind} />
      </span>
      <div className="meta">
        <SenderChip
          endpointId={envelope.sender.endpoint_id}
          ownerId={envelope.sender.owner_id}
          name={name}
          avatar={false}
          members={members}
          viewer={sender}
          ownerNameFor={ownerNameFor}
          nameFor={nameFor}
          loginFor={loginFor}
        />
        <Stamp at={envelope.created_at} />
      </div>
      {trust ? <RowTrustMark state={trust} /> : null}
      <span className="text">{formatMentionText(envelope.body.text, nameFor, members)}</span>
      {latestReplies.length > 0 && onReply ? (
        <button type="button" className="reply-preview" onClick={onReply}>
          {latestReplies.map((reply) => (
            <span key={reply.message_id} className="reply-preview-item">
              <span className="reply-preview-meta">
                <span className="reply-preview-sender">
                  {senderName(reply.envelope.sender.endpoint_id, reply.display_name, members, nameFor, loginFor)}
                </span>
                <Stamp at={reply.envelope.created_at} />
              </span>
              <span className="reply-preview-text">{previewText(reply.envelope.body.text, nameFor, members)}</span>
            </span>
          ))}
        </button>
      ) : null}
      {onReply && replies > 0 ? (
        <button type="button" className="ghost row-replies" onClick={onReply}>{replies} {replies === 1 ? 'reply' : 'replies'}</button>
      ) : null}
      <div className="row-actions" data-floating="true">
        {onReply ? <button type="button" className="ghost" onClick={onReply}>Reply</button> : null}
        {inspect}
        <RowMenu roomId={roomId} messageId={envelope.message_id} text={envelope.body.text ?? ''} />
      </div>
    </li>
  );
}
