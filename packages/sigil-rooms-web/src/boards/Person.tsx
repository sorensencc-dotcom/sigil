import type { BoardMember } from '../api/types';
import { SenderAvatar } from '../rooms/SenderAvatar';
import type { NameFor } from '../rooms/useContacts';

/** Board members carry a kind but no room role or owner, so the rooms' SenderChip does not fit. */
export function Person({ endpointId, members, nameFor }: { endpointId: string; members: BoardMember[]; nameFor: NameFor }) {
  const member = members.find((candidate) => candidate.endpoint_id === endpointId);
  const name = nameFor(endpointId, member?.display_name);
  const kind = member?.kind ?? 'unknown';
  return (
    <span className="sender-chip" data-sender-kind={kind}>
      <span className="sender-line">
        <SenderAvatar endpointId={endpointId} name={name} kind={kind} />
        <small className="sender">{name}</small>
        {member ? <span className="kind-mark">{member.kind === 'agent' ? 'Agent' : 'Human'}</span> : null}
      </span>
    </span>
  );
}
