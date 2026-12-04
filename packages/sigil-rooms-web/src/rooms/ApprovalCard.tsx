import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ApiError, type RoomApproval } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { historyKey, loadLatestHistory, type RoomHistoryWindow } from './historyQuery';
import { formatCountdown, shownOutcome, type HoldOutcome, type HoldState } from './holds';
import { signApprovalChallenge, webAuthnAvailable } from './webauthn';

const OUTCOME_LABEL: Record<HoldOutcome, string> = {
  granted: 'Approved',
  cancelled: 'Cancelled',
  expired: 'Expired',
};

// A clock that ticks once a second while something on screen counts down, and not otherwise.
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function capabilityText(state: Pick<HoldState, 'reason'>, approval: RoomApproval | null): string {
  const names = approval?.capabilities?.length ? approval.capabilities.join(', ') : state.reason;
  return names || 'a high-risk action';
}

// The approver's passkey button (#255). The challenge is read when the card mounts, so the click
// goes straight to navigator.credentials.get. The card never marks itself approved: it refetches,
// and the signed approval_granted event in history ends the hold.
// The card asks for the challenge of its own hold (challengeId), since a message can be held twice.
function InRoomApprove({ roomId, messageId, challengeId }: { roomId: string; messageId: string; challengeId: string }) {
  const { client } = useAuth();
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<'idle' | 'signing' | 'sent'>('idle');
  const [error, setError] = useState<string | null>(null);
  const challenge = useQuery({
    queryKey: ['room', roomId, 'approvals', messageId, 'challenge', challengeId],
    queryFn: () => client.approvalChallenge!(roomId, messageId, challengeId),
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    enabled: Boolean(client.approvalChallenge && client.submitApprovalAssertion),
  });
  if (!client.approvalChallenge || !client.submitApprovalAssertion) return null;
  async function approve() {
    if (!challenge.data) return;
    if (challenge.data.expires_at && Date.parse(challenge.data.expires_at) <= Date.now()) {
      setError('Challenge expired. Refreshing…');
      await challenge.refetch();
      setError('Challenge expired — refreshed. Click Approve with passkey again.');
      return;
    }
    setPhase('signing');
    setError(null);
    try {
      const assertion = await signApprovalChallenge(challenge.data);
      await client.submitApprovalAssertion!(challenge.data.challenge_id, assertion);
      setPhase('sent');
      const held = queryClient.getQueryData<RoomHistoryWindow>(historyKey(roomId));
      await Promise.all([
        held && !held.atLatest
          ? loadLatestHistory(client, queryClient, roomId)
          : queryClient.invalidateQueries({ queryKey: historyKey(roomId) }),
        queryClient.invalidateQueries({ queryKey: ['room', roomId, 'approvals'], exact: true }),
      ]);
    } catch (caught) {
      setPhase('idle');
      const shouldRefresh = caught instanceof ApiError && (
        caught.code.includes('EXPIRED') || caught.status === 404 || caught.status === 409 || caught.status === 410
      );
      if (shouldRefresh) {
        await challenge.refetch();
      }
      setError(caught instanceof Error && caught.message ? caught.message : 'Approval failed.');
    }
  }
  if (phase === 'sent') return <span role="status">Approval sent. Waiting for the signed record…</span>;
  return (
    <>
      <button type="button" onClick={approve} disabled={!challenge.data || phase === 'signing'}>
        Approve with passkey
      </button>
      {challenge.isError ? <span role="alert">Can't load the approval challenge. Use the relay page.</span> : null}
      {error ? <span role="alert">{error}</span> : null}
    </>
  );
}

// The hold's row in the timeline (#269). While pending: who needs approval, for what, who it
// waits on, and how long is left; only the approver gets the link to the relay's approval page,
// and, given a room and a browser with WebAuthn, a button that approves in place (#255).
// After it ends: one muted line from the signed outcome event.
export function ApprovalCard({ state, senderName, now, roomSeq, roomId }: { state: HoldState; senderName: string; now: number; roomSeq?: string; roomId?: string }) {
  const outcome = shownOutcome(state, now);
  const { approval } = state;
  if (outcome) {
    return (
      <li data-kind="event" data-hold={outcome} data-room-seq={roomSeq}>
        <em>
          {senderName}’s held message: {OUTCOME_LABEL[outcome]}
          {outcome === 'granted' ? <> · <a href={`#message-${state.heldMessageId}`}>View message</a></> : null}
        </em>
      </li>
    );
  }
  const expires = approval?.expires_at ? Date.parse(approval.expires_at) : NaN;
  const canApproveHere = Boolean(roomId && approval?.challenge_id && state.heldMessageId) && webAuthnAvailable();
  return (
    <li className="approval-card" data-trust="held" data-hold="pending" data-room-seq={roomSeq}>
      <strong>{senderName} needs approval</strong>
      <span>
        {capabilityText(state, approval)}
        {approval ? ` · Waiting for ${approval.approver_name}` : null}
      </span>
      {Number.isNaN(expires) ? null : (
        <time dateTime={approval!.expires_at!} aria-label={`Expires in ${formatCountdown(expires - now)}`}>Expires in {formatCountdown(expires - now)}</time>
      )}
      {canApproveHere ? <InRoomApprove roomId={roomId!} messageId={state.heldMessageId} challengeId={approval!.challenge_id!} /> : null}
      {approval?.approval_url ? (
        <a href={approval.approval_url} target="_blank" rel="noreferrer">Approve on the relay page (opens in a new tab)</a>
      ) : null}
    </li>
  );
}

// A pending hold whose request event isn't in the loaded history: same card, after the rows.
export function UnplacedApprovalCard({ approval, senderName, now, roomId }: { approval: RoomApproval; senderName: string; now: number; roomId?: string }) {
  const state: HoldState = {
    eventId: approval.message_id ?? approval.approval_url ?? '',
    heldMessageId: approval.message_id ?? '',
    senderEndpointId: approval.sender_endpoint_id ?? '',
    reason: '',
    outcome: null,
    approval,
  };
  if (!approval.message_id && !approval.sender_endpoint_id) {
    // A relay that predates #269 sends only the approver and the link.
    return (
      <li className="approval-card" data-trust="held" data-hold="pending">
        <strong>Approval required</strong>
        <span>Waiting for {approval.approver_name}</span>
        {approval.approval_url ? <a href={approval.approval_url} target="_blank" rel="noreferrer">Approve on the relay page (opens in a new tab)</a> : null}
      </li>
    );
  }
  return <ApprovalCard state={state} senderName={senderName} now={now} roomId={roomId} />;
}
