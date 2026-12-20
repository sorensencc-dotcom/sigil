import { useState } from 'react';
import { RenameTitle } from './RenameTitle';
import { RosterPanel } from './RosterPanel';
import { SenderAvatar } from './SenderAvatar';
import { senderKind } from './SenderChip';
import { TrustSummary } from './TrustSummary';
import { isManager } from './roles';
import { useMembers } from './useMembers';

export function RoomHeader({ roomId, name, purpose, maxAgentTurns, sender, onGone }: { roomId: string; name: string; purpose?: string | null; maxAgentTurns?: number; sender: string | null; onGone: () => void }) {
  const members = useMembers(roomId);
  const [openPanel, setOpenPanel] = useState<'roster' | 'trust' | null>(null);
  const manager = isManager(members.data ?? [], sender);
  const roster = members.data ?? [];
  const faces = roster.slice(0, 4);
  return (
    <div className="room-top">
      <header className="room-header">
        <div className="room-heading">
          <RenameTitle roomId={roomId} name={name} canRename={manager} onGone={onGone} />
          <div className="room-subline">
            {purpose ? <p className="room-purpose" title={purpose}>{purpose}</p> : null}
            {members.data ? <p className="member-count">{members.data.length === 1 ? '1 member' : `${members.data.length} members`}</p> : null}
          </div>
        </div>
        <div className="room-actions">
          <button type="button" className="ghost" aria-expanded={openPanel === 'roster'} onClick={() => setOpenPanel((open) => open === 'roster' ? null : 'roster')}>
            {faces.length > 0 ? (
              <span className="avatar-stack" aria-hidden="true">
                {faces.map((member) => (
                  <SenderAvatar key={member.endpoint_id} endpointId={member.endpoint_id} name={member.display_name} kind={senderKind(member.endpoint_id, roster)} />
                ))}
                {roster.length > faces.length ? <span className="avatar-more">+{roster.length - faces.length}</span> : null}
              </span>
            ) : null}
            Roster
          </button>
          <button type="button" className="ghost" aria-expanded={openPanel === 'trust'} onClick={() => setOpenPanel((open) => open === 'trust' ? null : 'trust')}>Trust</button>
        </div>
      </header>
      {openPanel === 'roster' ? <RosterPanel roomId={roomId} maxAgentTurns={maxAgentTurns} members={members.data ?? []} manager={manager} viewer={sender} onGone={onGone} /> : null}
      {openPanel === 'trust' ? <TrustSummary /> : null}
    </div>
  );
}
