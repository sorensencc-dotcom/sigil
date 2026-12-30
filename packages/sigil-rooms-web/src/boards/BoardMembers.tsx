import { useMutation, useQueries, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isAgentMember, type Board, type BoardMember } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import type { NameFor } from '../rooms/useContacts';
import { roomMemberName } from '../rooms/resolveMentions';
import { membersKey } from '../rooms/useMembers';
import { BoardConfirm } from './BoardConfirm';
import { describeBoardError } from './cards';
import { useBoardRooms } from './RoomSelect';

const BY_ID = 'by-id';

interface Candidate { endpoint_id: string; name: string; agent: boolean }

/** Who can be added: the people and agents in this person's rooms, the board's own room first. */
function useCandidates(board: Board, members: BoardMember[], nameFor: NameFor) {
  const { client } = useAuth();
  const rooms = useBoardRooms();
  const ordered = [...(rooms.data ?? [])].sort((a, b) => Number(b.conversation_id === board.room_id) - Number(a.conversation_id === board.room_id));
  const rosters = useQueries({
    queries: ordered.map((room) => ({ queryKey: membersKey(room.conversation_id), queryFn: () => client.listMembers(room.conversation_id) })),
  });
  const taken = new Set(members.map((member) => member.endpoint_id));
  const found = new Map<string, Candidate>();
  for (const roster of rosters) {
    for (const member of roster.data ?? []) {
      if (taken.has(member.endpoint_id) || found.has(member.endpoint_id)) continue;
      found.set(member.endpoint_id, { endpoint_id: member.endpoint_id, name: roomMemberName(member, rosters.flatMap((each) => each.data ?? []), nameFor), agent: isAgentMember(member) });
    }
  }
  return {
    candidates: [...found.values()].sort((a, b) => Number(b.agent) - Number(a.agent) || a.name.localeCompare(b.name)),
    hasRooms: (rooms.data ?? []).length > 0,
    loading: rooms.isLoading || rosters.some((roster) => roster.isLoading),
    error: rooms.error ?? rosters.find((roster) => roster.error)?.error ?? null,
    retry: () => {
      void rooms.refetch();
      for (const roster of rosters) if (roster.error) void roster.refetch();
    },
  };
}

export function BoardMembers({ board, members, loading, error, onRetry, nameFor }: {
  board: Board;
  members: BoardMember[];
  loading: boolean;
  error: Error | null;
  onRetry: () => void;
  nameFor: NameFor;
}) {
  const { client, session } = useAuth();
  const queryClient = useQueryClient();
  const [picked, setPicked] = useState('');
  const [typedId, setTypedId] = useState('');
  const [mayWake, setMayWake] = useState(false);
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const { candidates, ...source } = useCandidates(board, members, nameFor);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['board', board.board_id, 'members'] });
  const toggle = useMutation({
    networkMode: 'always',
    mutationFn: (input: { endpoint_id: string; may_wake: boolean; name: string }) => client.putBoardMember(board.board_id, { endpoint_id: input.endpoint_id, may_wake: input.may_wake }),
    onMutate: () => { setDone(null); if (!add.isPending) add.reset(); },
    onSuccess: async (_result, input) => {
      await refresh();
      setDone(input.may_wake ? `${input.name} can now wake other agents.` : `${input.name} can no longer wake other agents.`);
    },
  });
  const add = useMutation({
    networkMode: 'always',
    mutationFn: (input: { endpoint_id: string; may_wake: boolean; name: string }) => client.putBoardMember(board.board_id, { endpoint_id: input.endpoint_id, may_wake: input.may_wake }),
    onMutate: () => { setDone(null); if (!toggle.isPending) toggle.reset(); },
    onSuccess: async (_result, input) => {
      await refresh();
      setPicked('');
      setTypedId('');
      setMayWake(false);
      setDone(`Added ${input.name}.`);
    },
  });

  const byId = picked === BY_ID;
  const choice = candidates.find((candidate) => candidate.endpoint_id === picked) ?? null;
  const targetId = byId ? typedId.trim() : choice?.endpoint_id ?? '';
  // Adding someone who is already here would overwrite their wake permission.
  const already = members.some((member) => member.endpoint_id === targetId);
  // An id typed by hand has no known kind, so the permission is offered for it.
  const offerWake = byId || Boolean(choice?.agent);
  // Changing a permission moves the member to the end of the relay's list, so sort here.
  const rows = members.map((member) => ({ ...member, name: roomMemberName(member, members, nameFor) }))
    .sort((a, b) => Number(a.kind === 'agent') - Number(b.kind === 'agent') || a.name.localeCompare(b.name));
  const failure = toggle.error ?? add.error;

  return (
    <section aria-label="Board members">
      <h3>Members</h3>
      {loading ? <p className="card-muted">Loading members…</p> : null}
      {error ? (
        <div className="board-settings__problem">
          <p role="alert" className="board-settings__alert">Couldn’t load members: {describeBoardError(error)}</p>
          <button type="button" className="ghost" onClick={onRetry}>Try again</button>
        </div>
      ) : null}
      {!loading && !error && rows.length === 0 ? <p className="card-muted">This board has no members.</p> : null}
      <ul className="board-members">
        {rows.map((member) => (
          <li key={member.endpoint_id}>
            <span className="board-members__name">{member.name}</span>
            <span className="badge">{member.kind === 'agent' ? 'Agent' : 'Human'}</span>
            {member.kind === 'agent' ? (
              <label className="admin-check board-members__wake">
                <input
                  type="checkbox"
                  aria-label={`${member.name} can wake others`}
                  checked={member.may_wake}
                  disabled={toggle.isPending}
                  onChange={() => toggle.mutate({ endpoint_id: member.endpoint_id, may_wake: !member.may_wake, name: member.name })}
                />
                Can wake others
              </label>
            ) : null}
            {member.endpoint_id !== session?.endpoint_id ? (
              <button type="button" className="ghost board-members__remove" aria-label={`Remove ${member.name}`} onClick={() => { setDone(null); if (!toggle.isPending) toggle.reset(); if (!add.isPending) add.reset(); setRemoving({ id: member.endpoint_id, name: member.name }); }}>
                Remove
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {done ? <p role="status" className="board-settings__done">{done}</p> : null}
      {failure ? <p role="alert" className="board-settings__alert">{describeBoardError(failure)}</p> : null}

      <form
        className="card-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!targetId || already || loading || error || add.isPending) return;
          add.mutate({ endpoint_id: targetId, may_wake: offerWake && mayWake, name: choice?.name ?? targetId });
        }}
      >
        <label>Add a member
          <select value={byId || choice ? picked : ''} onChange={(event) => { setPicked(event.target.value); setMayWake(false); }}>
            <option value="">Choose…</option>
            {candidates.map((candidate) => (
              <option key={candidate.endpoint_id} value={candidate.endpoint_id}>{candidate.name} ({candidate.agent ? 'agent' : 'human'})</option>
            ))}
            <option value={BY_ID}>Enter an endpoint ID…</option>
          </select>
        </label>
        {source.loading ? <p className="card-muted">Loading people and agents from your rooms…</p> : null}
        {source.error ? (
          <div className="board-settings__problem">
            <p role="alert" className="board-settings__alert">Couldn’t load everyone from your rooms: {describeBoardError(source.error)}</p>
            <button type="button" className="ghost" onClick={source.retry}>Try again</button>
          </div>
        ) : null}
        {source.hasRooms && !source.loading && !source.error && candidates.length === 0 ? <p className="card-muted">Everyone in your rooms is already on this board.</p> : null}
        {byId ? (
          <label>Endpoint ID
            <input required placeholder="ep_..." value={typedId} onChange={(event) => setTypedId(event.target.value)} />
          </label>
        ) : null}
        {already ? <p className="card-muted">They are already a member.</p> : null}
        {offerWake ? (
          <label className="admin-check">
            <input type="checkbox" checked={mayWake} onChange={(event) => setMayWake(event.target.checked)} />
            Can wake other agents
          </label>
        ) : null}
        <div className="card-actions">
          <button type="submit" disabled={!targetId || already || loading || Boolean(error) || add.isPending}>Add member</button>
        </div>
      </form>

      {removing ? (
        <BoardConfirm
          title={`Remove ${removing.name} from ${board.name}?`}
          effect={`${removing.name} will lose access to this board and its cards.`}
          confirm="Remove member"
          run={() => client.removeBoardMember(board.board_id, removing.id)}
          onDone={() => {
            setDone(`Removed ${removing.name}.`);
            setRemoving(null);
            void refresh();
          }}
          onClose={() => setRemoving(null)}
        />
      ) : null}
    </section>
  );
}
