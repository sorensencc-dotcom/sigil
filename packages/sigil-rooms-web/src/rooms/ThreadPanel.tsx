import { useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { HistoryItem, Member } from '../api/types';
import { useAuth, useSelfEndpoint } from '../auth/AuthContext';
import { Composer } from './Composer';
import { mergeRows, type PendingMessage } from './mergeRows';
import { formatMentionText } from './resolveMentions';
import { RowView } from './RowView';
import { Attachments } from './Attachments';
import type { AttachmentRef } from './attachmentRefs';
import { classifyRow, groupAgentStretches } from './agentStretches';
import { FoldedRows } from './CollapsedExchange';
import { SenderChip, senderName } from './SenderChip';
import { rowsById, threadReplies, threadRootOf } from './threads';
import { useFailedVerifications, useRowVerifications } from './useFailedVerifications';
import { hasFoldBlockingMark, rowTrust } from './rowTrust';
import { indexHolds, isPendingHold } from './holds';
import { useNow } from './ApprovalCard';
import { useHistory } from './useHistory';
import type { LoginFor, NameFor, OwnerNameFor } from './useContacts';

// Cap and halt events stay top-level in the Timeline; they also show here when they name this
// thread, so a folded agent stretch in the panel unfolds on them.
function threadStopEvents(items: HistoryItem[], byId: Map<string, HistoryItem>, rootId: string): HistoryItem[] {
  return items.filter((item) => item.envelope.message_type === 'room.event'
    && (item.envelope.body.kind === 'agent_cap_reached' || item.envelope.body.kind === 'room_halted')
    && !!item.envelope.body.thread_root_id
    && threadRootOf(item, byId) === rootId);
}

export function ThreadPanel({
  roomId,
  rootId,
  pending,
  onSend,
  onClose,
  disabledReason,
  nameFor,
  loginFor,
  ownerNameFor,
  members = [],
  inspectingId = null,
  onInspect,
  postingAs = null,
}: {
  roomId: string;
  rootId: string;
  pending: PendingMessage[];
  onSend: (text: string, attachments?: AttachmentRef[]) => void;
  onClose: () => void;
  disabledReason: string | null;
  nameFor?: NameFor;
  loginFor?: LoginFor;
  ownerNameFor?: OwnerNameFor;
  members?: Member[];
  inspectingId?: string | null;
  onInspect?: (item: HistoryItem) => void;
  postingAs?: string | null;
}) {
  // The same query the timeline reads, so the panel adds no fetch.
  const { items } = useHistory(roomId);
  const byId = useMemo(() => rowsById(items), [items]);
  const root = byId.get(rootId) ?? null;
  const rows = useMemo(
    () => mergeRows([...threadReplies(items, byId, rootId), ...threadStopEvents(items, byId, rootId)], pending.filter((message) => message.threadRootId === rootId)),
    [items, byId, rootId, pending],
  );
  const sender = useSelfEndpoint();
  const failedSignatures = useFailedVerifications();
  const verifications = useRowVerifications();
  // The same approvals query the timeline polls, so a held reply carries its "Held for approval"
  // mark here too (#349 review). The timeline drives the refresh; the panel only reads.
  const { client } = useAuth();
  const { data: approvals = [] } = useQuery({ queryKey: ['room', roomId, 'approvals'], queryFn: () => client.listApprovals(roomId), staleTime: 5_000 });
  const pendingHolds = useMemo(() => [...indexHolds(items, approvals).byEvent.values()].filter((state) => !state.outcome), [items, approvals]);
  const now = useNow(pendingHolds.length > 0);
  const heldMessageIds = useMemo(
    () => new Set(pendingHolds.filter((state) => isPendingHold(state, now)).map((state) => state.heldMessageId)),
    [pendingHolds, now],
  );
  const trustOf = useCallback((item: HistoryItem) => {
    const check = verifications.get(item.message_id);
    return rowTrust(item, { verify: check?.verify, checking: check?.checking, held: heldMessageIds.has(item.message_id) });
  }, [verifications, heldMessageIds]);
  const parts = useMemo(() => groupAgentStretches(rows, (row) => classifyRow(row, members), {
    isFailed: (id) => failedSignatures.has(id),
    isForcedOpen: (id) => id === inspectingId,
    isHeld: (ids) => ids.some((id) => heldMessageIds.has(id)),
    hasTrustMark: (id) => hasFoldBlockingMark(byId.get(id), trustOf),
  }), [rows, members, failedSignatures, inspectingId, heldMessageIds, trustOf, byId]);
  return (
    <aside className="thread" aria-label="Thread">
      <header className="thread-head">
        <strong>Thread</strong>
        <button type="button" className="ghost" onClick={onClose}>Close</button>
      </header>
      <ul className="thread-rows">
        <li data-root="true">
          {root ? (
            <>
              <div className="meta">
                <SenderChip
                  endpointId={root.envelope.sender.endpoint_id}
                  ownerId={root.envelope.sender.owner_id}
                  name={senderName(root.envelope.sender.endpoint_id, root.display_name, members, nameFor, loginFor)}
                  members={members}
                  viewer={sender}
                  ownerNameFor={ownerNameFor}
                  nameFor={nameFor}
                  loginFor={loginFor}
                />
              </div>
              {root.envelope.body.text ? <span className="text">{formatMentionText(root.envelope.body.text, nameFor, members)}</span> : null}
              <Attachments roomId={roomId} attachments={root.envelope.body.attachments} />
              {onInspect ? (
                <div className="row-actions">
                  <button type="button" className="ghost" aria-expanded={inspectingId === root.message_id} aria-controls={inspectingId === root.message_id ? 'envelope-drawer' : undefined} onClick={() => onInspect(root)}>Envelope</button>
                </div>
              ) : null}
            </>
          ) : <em>Original message not loaded</em>}
        </li>
        <FoldedRows
          parts={parts}
          nameOf={(row) => row.item ? senderName(row.item.envelope.sender.endpoint_id, row.item.display_name, members, nameFor, loginFor) : ''}
          renderEntry={(row) => (
            <RowView key={row.key} row={row} roomId={roomId} sender={sender} nameFor={nameFor} loginFor={loginFor} ownerNameFor={ownerNameFor} members={members} inspectingId={inspectingId} onInspect={onInspect} trust={row.item ? trustOf(row.item) : null} />
          )}
        />
      </ul>
      <Composer roomId={roomId} send={onSend} disabledReason={disabledReason} label="Reply in thread" members={members} nameFor={nameFor} loginFor={loginFor} viewer={sender} postingAs={postingAs} />
    </aside>
  );
}
