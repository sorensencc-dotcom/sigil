import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { Board, BoardMember } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import type { NameFor } from '../rooms/useContacts';
import { describeBoardError } from './cards';

export function NewBoardForm({ onCreated, onCancel }: {
  onCreated: (board: Board) => void;
  onCancel: () => void;
}) {
  const { client } = useAuth();
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [roomId, setRoomId] = useState('');
  const rooms = useQuery({ queryKey: ['rooms'], queryFn: () => client.listRooms() });

  const create = useMutation({
    mutationFn: () => client.createBoard({ name: name.trim(), room_id: roomId || null }),
    onSuccess: async ({ board }) => {
      await queryClient.invalidateQueries({ queryKey: ['boards'] });
      onCreated(board);
    },
  });

  return (
    <form
      className="card-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!name.trim() || create.isPending) return;
        create.mutate();
      }}
    >
      <label>Board name
        <input required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <label>Room for wakes
        <select value={roomId} onChange={(event) => setRoomId(event.target.value)}>
          <option value="">No room (no agent wakes)</option>
          {(rooms.data ?? []).map((room) => (
            <option key={room.conversation_id} value={room.conversation_id}>{room.name}</option>
          ))}
        </select>
      </label>
      {create.error ? <p role="alert" className="board-message">{describeBoardError(create.error)}</p> : null}
      <div className="card-form__actions">
        <button type="submit" className="primary" disabled={!name.trim() || create.isPending}>Create board</button>
        <button type="button" className="ghost" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

export function BoardSettingsPanel({ board, members, nameFor, onDone, onRemoved }: {
  board: Board;
  members: BoardMember[];
  nameFor: NameFor;
  onDone: () => void;
  onRemoved: () => void;
}) {
  const { client, session } = useAuth();
  const queryClient = useQueryClient();
  const [name, setName] = useState(board.name);
  const [roomId, setRoomId] = useState(board.room_id ?? '');
  const [endpointId, setEndpointId] = useState('');
  const [mayWake, setMayWake] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'archive' | 'delete' | null>(null);

  const rooms = useQuery({ queryKey: ['rooms'], queryFn: () => client.listRooms() });

  const trimmedName = name.trim();
  const nextRoomId = roomId || null;
  const nameChanged = trimmedName !== '' && trimmedName !== board.name;
  const roomChanged = nextRoomId !== board.room_id;

  const update = useMutation({
    mutationFn: () => client.updateBoard(board.board_id, {
      ...(nameChanged ? { name: trimmedName } : {}),
      ...(roomChanged ? { room_id: nextRoomId } : {}),
    }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['boards'] });
      await queryClient.invalidateQueries({ queryKey: ['board', board.board_id] });
    },
  });

  const putMember = useMutation({
    mutationFn: (input: { endpoint_id: string; may_wake: boolean }) => client.putBoardMember(board.board_id, input),
    onSuccess: async () => {
      setEndpointId('');
      setMayWake(false);
      await queryClient.invalidateQueries({ queryKey: ['board', board.board_id, 'members'] });
    },
  });

  const removeMember = useMutation({
    mutationFn: (memberId: string) => client.removeBoardMember(board.board_id, memberId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['board', board.board_id, 'members'] });
    },
  });

  const archive = useMutation({
    mutationFn: () => client.archiveBoard(board.board_id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['boards'] });
      onRemoved();
    },
  });

  const remove = useMutation({
    mutationFn: () => client.deleteBoard(board.board_id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['boards'] });
      onRemoved();
    },
  });

  const error = update.error ?? putMember.error ?? removeMember.error ?? archive.error ?? remove.error;

  return (
    <div className="board-settings">
      {error ? <p role="alert" className="board-message">{describeBoardError(error)}</p> : null}

      <form
        className="card-form"
        onSubmit={(event) => {
          event.preventDefault();
          if ((!nameChanged && !roomChanged) || !trimmedName || update.isPending) return;
          update.mutate();
        }}
      >
        <label>Board name
          <input required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <label>Room for wakes
          <select value={roomId} onChange={(event) => setRoomId(event.target.value)}>
            <option value="">No room (no agent wakes)</option>
            {(rooms.data ?? []).map((room) => (
              <option key={room.conversation_id} value={room.conversation_id}>{room.name}</option>
            ))}
          </select>
        </label>
        <div className="card-form__actions">
          <button type="submit" className="primary" disabled={(!nameChanged && !roomChanged) || !trimmedName || update.isPending}>
            Save board
          </button>
          <button type="button" className="ghost" onClick={onDone}>Done</button>
        </div>
      </form>

      <section aria-label="Board members">
        <h3>Members</h3>
        <ul>
          {members.map((member) => {
            const label = nameFor(member.endpoint_id, member.display_name);
            const isSelf = member.endpoint_id === session?.endpoint_id;
            return (
              <li key={member.endpoint_id}>
                <span>{label}</span>{' '}
                <span className="badge">{member.kind === 'agent' ? 'Agent' : 'Human'}</span>
                {member.kind === 'agent' ? (
                  <label>
                    <input
                      type="checkbox"
                      checked={member.may_wake}
                      disabled={putMember.isPending}
                      onChange={() => putMember.mutate({ endpoint_id: member.endpoint_id, may_wake: !member.may_wake })}
                    />
                    May wake
                  </label>
                ) : null}
                {!isSelf ? (
                  <button
                    type="button"
                    className="ghost"
                    disabled={removeMember.isPending}
                    onClick={() => removeMember.mutate(member.endpoint_id)}
                  >
                    Remove {label}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>

        <form
          className="card-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!endpointId.trim() || putMember.isPending) return;
            putMember.mutate({ endpoint_id: endpointId.trim(), may_wake: mayWake });
          }}
        >
          <label>Endpoint ID
            <input required placeholder="ep_..." value={endpointId} onChange={(event) => setEndpointId(event.target.value)} />
          </label>
          <label>
            <input type="checkbox" checked={mayWake} onChange={(event) => setMayWake(event.target.checked)} />
            May wake other agents
          </label>
          <div className="card-form__actions">
            <button type="submit" disabled={!endpointId.trim() || putMember.isPending}>Add member</button>
          </div>
        </form>
      </section>

      <section aria-label="Board lifecycle">
        <h3>Lifecycle</h3>
        {confirmAction === null ? (
          <div className="card-form__actions">
            <button type="button" className="ghost" onClick={() => setConfirmAction('archive')}>Archive board</button>
            <button type="button" className="ghost" onClick={() => setConfirmAction('delete')}>Delete board</button>
          </div>
        ) : (
          <div className="card-form__actions">
            <p className="card-muted">
              {confirmAction === 'archive'
                ? 'Archiving hides this board and frees its name for reuse.'
                : 'Deleting permanently hides this board and frees its name for reuse.'}
            </p>
            <button
              type="button"
              className="primary"
              disabled={archive.isPending || remove.isPending}
              onClick={() => (confirmAction === 'archive' ? archive.mutate() : remove.mutate())}
            >
              {confirmAction === 'archive' ? 'Confirm archive' : 'Confirm delete'}
            </button>
            <button type="button" className="ghost" onClick={() => setConfirmAction(null)}>Cancel</button>
          </div>
        )}
      </section>
    </div>
  );
}
