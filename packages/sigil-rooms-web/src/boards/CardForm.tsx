import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { Board, BoardMember, Card, CardFields, CardType, CardWrite } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import type { NameFor } from '../rooms/useContacts';
import { describeBoardError, fromLocalInput, isConflict, toLocalInput } from './cards';

const FIELD_NAMES = { title: 'Title', body: 'Details', card_type: 'Type', owner: 'Owner', labels: 'Labels', due: 'Due' };
type Field = keyof typeof FIELD_NAMES;
type Draft = Record<Field, string>;

const EMPTY: Draft = { title: '', body: '', card_type: 'task', owner: '', labels: '', due: '' };
const draftOf = (card: Card): Draft => ({
  title: card.title, body: card.body, card_type: card.card_type, owner: card.owner_endpoint_id ?? '', labels: card.labels.join(', '), due: toLocalInput(card.due_at),
});

/** The request fields for just the inputs that differ from `base`, so a save cannot undo someone else's edit to another field. */
function changedFields(draft: Draft, base: Draft): CardFields {
  const changed = (field: Field) => draft[field] !== base[field];
  return {
    ...(changed('title') ? { title: draft.title } : {}),
    ...(changed('body') ? { body: draft.body } : {}),
    ...(changed('card_type') ? { card_type: draft.card_type as CardType } : {}),
    ...(changed('owner') ? { owner_endpoint_id: draft.owner || null } : {}),
    ...(changed('labels') ? { labels: draft.labels.split(',').map((label) => label.trim()).filter(Boolean) } : {}),
    ...(changed('due') ? { due_at: fromLocalInput(draft.due) } : {}),
  };
}

/** What asking an agent does, said before the person does it. */
export function AskHint({ board, member }: { board: Board; member?: BoardMember }) {
  const channel = member?.channel;
  let text: string;
  if (channel === 'email') text = 'This notifies the agent by email with the card ID.';
  else if (channel === 'webhook') text = 'This notifies the agent by webhook with the card ID.';
  else if (channel === 'none') text = 'Notifications are turned off for this agent, so it will not be woken.';
  else text = board.room_id ? "This posts a message in the board's room, signed as you, that asks the agent to look at the card." : 'This board has no room, so the agent will not be woken.';
  return <p className="card-muted">{text}</p>;
}

/** Creates a card, or edits `card`. */
export function CardForm({ board, members, nameFor, card, onSaved, onCancel }: {
  board: Board;
  members: BoardMember[];
  nameFor: NameFor;
  card?: Card;
  onSaved: (result: CardWrite | null) => void;
  onCancel: () => void;
}) {
  const { client } = useAuth();
  const queryClient = useQueryClient();
  // The card as it was when the form opened. A later refresh does not replace it: its version tells
  // the relay which card this edit was based on.
  const [read, setRead] = useState(card);
  const [edits, setEdits] = useState<Partial<Draft>>({});
  const [clashes, setClashes] = useState<Field[]>([]);
  // One key for the life of the form, so trying again after a lost answer cannot make a second card.
  const [key] = useState(() => globalThis.crypto.randomUUID());
  const base = read ? draftOf(read) : EMPTY;
  const draft = { ...base, ...edits };
  const set = (field: Field) => (event: { target: { value: string } }) => setEdits((prev) => ({ ...prev, [field]: event.target.value }));

  const save = useMutation({
    mutationFn: async () => {
      const fields = changedFields(draft, base);
      if (!read) return client.createCard(board.board_id, { ...fields, title: draft.title, idempotency_key: key });
      return Object.keys(fields).length > 0 ? client.updateCard(board.board_id, read.card_id, { ...fields, version: read.version }) : null;
    },
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ['board', board.board_id] });
      onSaved(result);
    },
    onError: async (error) => {
      if (!read || !isConflict(error)) return;
      const latest = (await client.readCard(board.board_id, read.card_id)).card;
      const theirs = draftOf(latest);
      setClashes((Object.keys(edits) as Field[]).filter((field) => theirs[field] !== base[field] && theirs[field] !== edits[field]));
      setRead(latest);
    },
  });

  const owner = members.find((member) => member.endpoint_id === draft.owner);
  return (
    <form
      className="card-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (save.isPending || !draft.title.trim()) return;
        setClashes([]);
        save.mutate();
      }}
    >
      <label>Title<input value={draft.title} onChange={set('title')} /></label>
      <label>Details (Markdown)<textarea rows={8} value={draft.body} onChange={set('body')} /></label>
      <label>Owner
        <select value={draft.owner} onChange={set('owner')}>
          <option value="">No one</option>
          {draft.owner && !owner ? <option value={draft.owner}>{nameFor(draft.owner)}</option> : null}
          {members.map((member) => <option key={member.endpoint_id} value={member.endpoint_id}>{nameFor(member.endpoint_id, member.display_name)}{member.kind === 'agent' ? ' (agent)' : ''}</option>)}
        </select>
      </label>
      {owner?.kind === 'agent' && draft.owner !== base.owner ? <AskHint board={board} member={owner} /> : null}
      <label>Type
        <select value={draft.card_type} onChange={set('card_type')}>
          <option value="task">Task</option>
          <option value="code">Code</option>
          <option value="decision">Decision</option>
        </select>
      </label>
      <label>Due<input type="datetime-local" value={draft.due} onChange={set('due')} /></label>
      <label>Labels, separated by commas<input value={draft.labels} onChange={set('labels')} /></label>
      {save.error ? <p role="alert">{describeBoardError(save.error)}</p> : null}
      {clashes.length > 0 ? <p className="card-clash">Someone else also changed: {clashes.map((field) => FIELD_NAMES[field]).join(', ')}. Save again to keep yours, or cancel to see theirs.</p> : null}
      <div className="card-actions">
        <button type="submit" className="primary" disabled={save.isPending || !draft.title.trim()}>{read ? 'Save' : 'Create card'}</button>
        <button type="button" className="ghost" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
