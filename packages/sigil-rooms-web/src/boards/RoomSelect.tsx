import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../auth/AuthContext';
import { describeBoardError } from './cards';

/** The rooms this person is in, which are the only rooms the relay lets them attach. */
export function useBoardRooms() {
  const { client } = useAuth();
  return useQuery({ queryKey: ['rooms'], queryFn: () => client.listRooms() });
}

export function RoomSelect({ value, attached, onChange }: {
  value: string;
  /** The room the board is in now, which may be one this person is not in. */
  attached?: string | null;
  onChange: (roomId: string) => void;
}) {
  const rooms = useBoardRooms();
  const listed = rooms.data ?? [];
  const unlisted = attached && !listed.some((room) => room.conversation_id === attached) ? attached : null;
  return (
    <>
      <label>Room
        <select value={value} onChange={(event) => onChange(event.target.value)}>
          <option value="">No room</option>
          {unlisted ? <option value={unlisted}>{rooms.data ? 'Current room (not one of your rooms)' : 'Current room'}</option> : null}
          {listed.map((room) => <option key={room.conversation_id} value={room.conversation_id}>{room.name}</option>)}
        </select>
      </label>
      {rooms.isLoading ? <p className="card-muted">Loading rooms…</p> : null}
      {rooms.error ? (
        <div className="board-settings__problem">
          <p role="alert" className="board-settings__alert">Couldn’t load your rooms: {describeBoardError(rooms.error)}</p>
          <button type="button" className="ghost" onClick={() => void rooms.refetch()}>Try again</button>
        </div>
      ) : null}
      {rooms.data && listed.length === 0 ? <p className="card-muted">You are not in any room yet.</p> : null}
      <p className="card-muted">An agent reached through a room is only woken when the board is in that room. Email notify does not need a room.</p>
    </>
  );
}
