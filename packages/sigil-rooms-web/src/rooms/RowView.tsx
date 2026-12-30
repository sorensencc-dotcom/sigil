import type { HistoryItem, Member } from '../api/types';
import type { Row } from './mergeRows';
import { formatMentionText } from './resolveMentions';
import { SenderChip, senderKind, senderName } from './SenderChip';
import { previewText } from './threads';
import type { LoginFor, NameFor, OwnerNameFor } from './useContacts';
import type { RowTrustException } from './rowTrust';
import { RowTrustMark } from './RowTrustMark';
import { SenderAvatar } from './SenderAvatar';
import { describeEvent, type EventTone } from './eventText';
import { Attachments } from './Attachments';
import { attachmentSummary } from './attachmentRefs';

function RowMenu({ roomId, messageId, text }: { roomId?: string; messageId: string; text: string }) {
  const copy = (value: string) => navigator.clipboard.writeText(value);
  const link = new URL(window.location.href);
  if (roomId) link.searchParams.set('room', roomId);
  link.hash = `message-${messageId}`;
  return (
    <details className="row-menu">
      <summary aria-label="More message actions">More</summary>
      <div className="row-menu-items">
        {text ? <button type="button" className="ghost" onClick={() => void copy(text)}>Copy text</button> : null}
        <button type="button" className="ghost" onClick={() => void copy(link.href)}>Copy link</button>
      </div>
    </details>
  );
}

// One shape per tone, so the event's kind never rests on color alone.
function EventIcon({ tone }: { tone: EventTone }) {
  let shape;
  switch (tone) {
    case 'route': shape = <path d="M3 8 H11 M8 4.5 L11.5 8 L8 11.5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />; break;
    case 'stop': shape = <rect x="4" y="4" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.75" />; break;
    case 'warn': shape = <path d="M8 2.5 L14 13 H2 Z M8 6.5 V9.5 M8 11.25 V11.3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />; break;
    case 'join': shape = <path d="M8 3.5 V12.5 M3.5 8 H12.5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />; break;
    case 'approval': shape = <path d="M3 8.5 L6.5 12 L13 4.5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />; break;
    default: shape = <><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M8 7.5 V11 M8 5 V5.05" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" /></>;
  }
  return <svg className="event-icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">{shape}</svg>;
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
        <span className="text">{row.pending.text || attachmentSummary(row.pending.attachments)}</span>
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
    const sentence = describeEvent(envelope.body, (endpointId) => senderName(endpointId, undefined, members, nameFor, loginFor));
    return (
      <li data-kind="event" data-event-tone={sentence.tone} data-room-seq={row.item!.room_seq} data-search-match={highlighted || undefined}>
        <EventIcon tone={sentence.tone} />
        <em>{sentence.text}</em>
        {reason ? <span className="event-reason">{reason}</span> : null}
        <Stamp at={envelope.created_at} />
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
      {envelope.body.text ? <span className="text">{formatMentionText(envelope.body.text, nameFor, members)}</span> : null}
      <Attachments roomId={roomId} attachments={envelope.body.attachments} />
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
              <span className="reply-preview-text">{previewText(reply.envelope.body.text || attachmentSummary(reply.envelope.body.attachments), nameFor, members)}</span>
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
