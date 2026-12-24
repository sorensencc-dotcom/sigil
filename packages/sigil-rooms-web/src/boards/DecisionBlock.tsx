import { useId, useState } from 'react';
import type { CardSummary } from '../api/types';
import { fullTime } from './cards';

/**
 * A card's question and its options. Only the board owner, signed in through the browser, gets
 * controls: the relay refuses everyone else, agents and tokens included, so for them this is text.
 * A null `readOnlyReason` means this viewer is that owner.
 */
export function DecisionBlock({ card, readOnlyReason, pending, onPick }: {
  card: Pick<CardSummary, 'decision_question' | 'decision_options' | 'decision_pick' | 'decided_at'>;
  readOnlyReason: string | null;
  pending: boolean;
  onPick: (optionId: string) => void;
}) {
  const [choice, setChoice] = useState<string | null>(null);
  const id = useId();
  const options = card.decision_options ?? [];
  const picked = options.find((option) => option.id === card.decision_pick);
  return (
    <section className="decision" aria-labelledby={id} data-open={!card.decision_pick || undefined}>
      <h3 id={id}>Decision</h3>
      <p className="decision__question">{card.decision_question}</p>
      {card.decision_pick ? (
        <p className="decision__result">Decided: {picked?.label ?? card.decision_pick}{card.decided_at ? <span className="card-muted"> · {fullTime(card.decided_at)}</span> : null}</p>
      ) : null}
      {readOnlyReason !== null ? (
        <>
          {card.decision_pick ? null : <ul>{options.map((option) => <li key={option.id}>{option.label}</li>)}</ul>}
          <p className="card-muted">{readOnlyReason}</p>
        </>
      ) : (
        <form onSubmit={(event) => { event.preventDefault(); if (choice && !pending) onPick(choice); }}>
          <fieldset disabled={pending}>
            <legend className="sr-only">Options</legend>
            {options.map((option) => (
              <label key={option.id}>
                <input type="radio" name={id} checked={(choice ?? card.decision_pick) === option.id} onChange={() => setChoice(option.id)} />
                <span>{option.label}</span>
              </label>
            ))}
          </fieldset>
          <p className="card-muted">This records your answer on the card. It does not approve or run anything.</p>
          <button type="submit" disabled={pending || !choice || choice === card.decision_pick}>{card.decision_pick ? 'Change decision' : 'Record decision'}</button>
        </form>
      )}
    </section>
  );
}
