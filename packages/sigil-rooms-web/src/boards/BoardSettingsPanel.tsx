import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { AdminDialog } from '../admin/AdminDialog';
import type { Board, BoardMember } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import type { NameFor } from '../rooms/useContacts';
import { BoardConfirm } from './BoardConfirm';
import { BoardMembers } from './BoardMembers';
import { describeBoardError } from './cards';
import { RoomSelect } from './RoomSelect';

export function NewBoardDialog({ onCreated, onClose }: {
  onCreated: (board: Board) => void;
  onClose: () => void;
}) {
  const { client } = useAuth();
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [roomId, setRoomId] = useState('');

  const create = useMutation({
    mutationFn: () => client.createBoard({ name: name.trim(), room_id: roomId || null }),
    networkMode: 'always',
    onSuccess: async ({ board }) => {
      await queryClient.invalidateQueries({ queryKey: ['boards'] });
      onCreated(board);
    },
  });

  return (
    <AdminDialog title="New board" busy={create.isPending} onClose={onClose}>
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
        <RoomSelect value={roomId} onChange={setRoomId} />
        {create.error ? <p role="alert" className="board-settings__alert">{describeBoardError(create.error)}</p> : null}
        <div className="admin-buttons">
          <button type="button" className="ghost" disabled={create.isPending} onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={!name.trim() || create.isPending}>Create board</button>
        </div>
      </form>
    </AdminDialog>
  );
}

const LIFECYCLE = {
  archive: {
    button: 'Archive board',
    confirm: 'Archive',
    title: (name: string) => `Archive ${name}?`,
    effect: (name: string) => `${name} will be hidden from every member and its name can be used again. This app cannot bring it back.`,
    done: (name: string) => `Archived ${name}.`,
  },
  delete: {
    button: 'Delete board',
    confirm: 'Delete',
    title: (name: string) => `Delete ${name}?`,
    effect: (name: string) => `${name} and its cards will be gone for every member and the name can be used again. You cannot undo this.`,
    done: (name: string) => `Deleted ${name}.`,
  },
} as const;

export function BoardSettingsPanel({ board, members, membersLoading, membersError, onRetryMembers, nameFor, onDone, onRemoved }: {
  board: Board;
  members: BoardMember[];
  membersLoading: boolean;
  membersError: Error | null;
  onRetryMembers: () => void;
  nameFor: NameFor;
  onDone: () => void;
  onRemoved: (message: string) => void;
}) {
  const { client } = useAuth();
  const queryClient = useQueryClient();
  const [name, setName] = useState(board.name);
  const [roomId, setRoomId] = useState(board.room_id ?? '');
  const [confirming, setConfirming] = useState<keyof typeof LIFECYCLE | null>(null);

  const trimmedName = name.trim();
  const nextRoomId = roomId || null;
  const nameChanged = trimmedName !== '' && trimmedName !== board.name;
  const roomChanged = nextRoomId !== board.room_id;
  const dirty = (nameChanged || roomChanged) && trimmedName !== '';

  const update = useMutation({
    networkMode: 'always',
    mutationFn: () => client.updateBoard(board.board_id, {
      ...(nameChanged ? { name: trimmedName } : {}),
      ...(roomChanged ? { room_id: nextRoomId } : {}),
    }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['boards'] });
      await queryClient.invalidateQueries({ queryKey: ['board', board.board_id] });
    },
  });

  const action = confirming ? LIFECYCLE[confirming] : null;

  return (
    <div className="board-settings">
      <form
        className="card-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!dirty || update.isPending) return;
          update.mutate();
        }}
      >
        <label>Board name
          <input required maxLength={80} value={name} onChange={(event) => { setName(event.target.value); if (!update.isPending) update.reset(); }} />
        </label>
        <RoomSelect value={roomId} attached={board.room_id} onChange={(next) => { setRoomId(next); if (!update.isPending) update.reset(); }} />
        {update.isSuccess ? <p role="status" className="board-settings__done">Board saved.</p> : null}
        {update.error ? <p role="alert" className="board-settings__alert">{describeBoardError(update.error)}</p> : null}
        <div className="card-actions">
          <button type="submit" className="primary" disabled={!dirty || update.isPending}>Save board</button>
          <button type="button" className="ghost" onClick={onDone}>Done</button>
        </div>
      </form>

      <BoardMembers board={board} members={members} loading={membersLoading} error={membersError} onRetry={onRetryMembers} nameFor={nameFor} />

      <section aria-label="Board lifecycle">
        <h3>Lifecycle</h3>
        <div className="card-actions">
          {(['archive', 'delete'] as const).map((kind) => (
            <button key={kind} type="button" className={kind === 'delete' ? 'danger' : undefined} onClick={() => setConfirming(kind)}>{LIFECYCLE[kind].button}</button>
          ))}
        </div>
      </section>

      {action && confirming ? (
        <BoardConfirm
          title={action.title(board.name)}
          effect={action.effect(board.name)}
          confirm={action.confirm}
          run={() => (confirming === 'archive' ? client.archiveBoard(board.board_id) : client.deleteBoard(board.board_id))}
          onDone={() => {
            queryClient.setQueryData<Board[]>(['boards'], (old) => old?.filter((item) => item.board_id !== board.board_id));
            onRemoved(action.done(board.name));
            void queryClient.invalidateQueries({ queryKey: ['boards'] });
          }}
          onClose={() => setConfirming(null)}
        />
      ) : null}
    </div>
  );
}
