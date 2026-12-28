import type { BoardMember, CardSummary } from '../api/types';
import type { NameFor } from '../rooms/useContacts';
import { COLUMNS, shortDate, sortCards } from './cards';
import { Person } from './Person';

export const tileId = (cardId: string) => `tile-${cardId}`;

export interface BoardColumnsProps {
  cards: CardSummary[];
  openId: string | null;
  onOpen: (cardId: string) => void;
  members: BoardMember[];
  nameFor: NameFor;
  now?: Date;
}

export function BoardColumns({ cards, openId, onOpen, members, nameFor, now = new Date() }: BoardColumnsProps) {
  const tile = (card: CardSummary) => {
    const overdue = card.due_at !== null && card.state !== 'done' && Date.parse(card.due_at) < now.getTime();
    return (
      <button type="button" className="card-tile" id={tileId(card.card_id)} aria-current={card.card_id === openId ? 'true' : undefined} onClick={() => onOpen(card.card_id)}>
        <span className="card-tile__title">{card.title}</span>
        {card.decision_question && !card.decision_pick ? <span className="card-flag" data-tone="act">Decision open</span> : null}
        {card.check_overdue ? <span className="card-flag" data-tone="bad">Check overdue</span> : null}
        {card.labels.length > 0 ? <span className="card-labels">{card.labels.map((label) => <span key={label} className="badge">{label}</span>)}</span> : null}
        <span className="card-tile__foot">
          {card.owner_endpoint_id ? <Person endpointId={card.owner_endpoint_id} members={members} nameFor={nameFor} /> : <span className="card-muted">No owner</span>}
          {card.due_at ? <time dateTime={card.due_at} data-overdue={overdue || undefined}>{overdue ? 'Overdue ' : 'Due '}{shortDate(card.due_at, now)}</time> : null}
        </span>
      </button>
    );
  };
  return (
    // Focusable because it scrolls sideways, and a board with no cards has nothing else in it to focus.
    <div className="board-columns" role="group" aria-label="Cards by state" tabIndex={0}>
      {COLUMNS.map(({ state, label, kanban }) => {
        const own = sortCards(cards.filter((card) => card.state === state));
        return (
          <section key={state} className="board-column" aria-labelledby={`column-${state}`}>
            <h2 id={`column-${state}`}>
              {label}
              {kanban && kanban !== label ? <span className="card-muted"> {kanban}</span> : null}{' '}
              <span className="board-column__count">{own.length}</span>
            </h2>
            {own.length === 0 ? <p className="card-muted">No cards</p> : <ul>{own.map((card) => <li key={card.card_id}>{tile(card)}</li>)}</ul>}
          </section>
        );
      })}
    </div>
  );
}
