import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Board, BoardMember, BoardWake, Card, CardLink, CardMove, CardState, CardWrite, InboxReceipt } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import type { NameFor } from '../rooms/useContacts';
import { CardComments } from './CardComments';
import { CardForm } from './CardForm';
import { BOARD_POLL_MS, COLUMNS, describeBoardError, fullTime, wakeSentence } from './cards';
import { DecisionBlock } from './DecisionBlock';
import { Markdown, UntrustedLink } from './Markdown';
import { Person } from './Person';

const TYPE_LABEL = { task: 'Task', code: 'Code', decision: 'Decision' } as const;

export function Panel({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const close = useRef<HTMLButtonElement>(null);
  // On a phone the panel covers the board, so focus goes with it.
  useEffect(() => close.current?.focus(), []);
  return (
    <aside className="card-panel" aria-label={label}>
      <header className="card-panel__head">
        <span>{label}</span>
        <button type="button" className="ghost" ref={close} onClick={onClose}>Close</button>
      </header>
      <div className="card-panel__body">{children}</div>
    </aside>
  );
}

function MoveForm({ card, pending, onMove }: { card: Card; pending: boolean; onMove: (move: CardMove) => void }) {
  const [state, setState] = useState<CardState>(card.state);
  const [url, setUrl] = useState('');
  const [note, setNote] = useState('');
  const moved = state !== card.state;
  return (
    <form
      className="card-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (pending || !moved) return;
        // The relay decides what counts as proof. Blank fields send nothing, so stored evidence stays.
        const evidence = state === 'done' && (url.trim() || note.trim()) ? { url: url.trim(), ...(note.trim() ? { note: note.trim() } : {}) } : null;
        onMove({ state, version: card.version, ...(evidence ? { evidence } : {}) });
      }}
    >
      <div className="card-move">
        <label>State
          <select value={state} onChange={(event) => setState(event.target.value as CardState)}>
            {COLUMNS.map((column) => <option key={column.state} value={column.state}>{column.label}</option>)}
          </select>
        </label>
        <button type="submit" disabled={pending || !moved}>Move</button>
      </div>
      {moved && state === 'done' ? (
        <>
          <label>Evidence link<input inputMode="url" placeholder="https://" value={url} onChange={(event) => setUrl(event.target.value)} /></label>
          <label>Evidence note (optional)<input value={note} onChange={(event) => setNote(event.target.value)} /></label>
          {card.evidence_url ? <p className="card-muted">Leave the link blank to keep the evidence already on the card.</p> : null}
        </>
      ) : null}
    </form>
  );
}

function ProposeForm({ pending, onPropose, onCancel }: { pending: boolean; onPropose: (question: string, options: string[]) => void; onCancel: () => void }) {
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState('');
  return (
    <form
      className="card-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!pending) onPropose(question.trim(), options.split('\n').map((line) => line.trim()).filter(Boolean));
      }}
    >
      <label>Question<input value={question} onChange={(event) => setQuestion(event.target.value)} /></label>
      <label>Options, one per line<textarea rows={3} value={options} onChange={(event) => setOptions(event.target.value)} /></label>
      <div className="card-actions">
        <button type="submit" disabled={pending || !question.trim()}>Ask</button>
        <button type="button" className="ghost" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

function InboxReceipts({ receipts, truncated, members, nameFor }: { receipts: InboxReceipt[]; truncated: boolean; members: BoardMember[]; nameFor: NameFor }) {
  if (receipts.length === 0) return null;
  return (
    <section>
      <h3>Seen by</h3>
      <ul className="card-receipts">
        {receipts.map((receipt) => (
          <li key={receipt.inbox_item_id}>
            <Person endpointId={receipt.target_endpoint_id} members={members} nameFor={nameFor} />
            <span className="badge">{receipt.reason}</span>
            {receipt.acked_at
              ? <span className="card-muted">Acked <time dateTime={receipt.acked_at}>{fullTime(receipt.acked_at)}</time></span>
              : <span className="card-muted">not acked</span>}
          </li>
        ))}
      </ul>
      {truncated ? <p className="card-muted">Showing the oldest {receipts.length} receipts. Newer ones are not listed here.</p> : null}
    </section>
  );
}

function CardFacts({ card, links, members, nameFor }: { card: Card; links: CardLink[]; members: BoardMember[]; nameFor: NameFor }) {
  return (
    <dl className="card-facts">
      <dt>Owner</dt><dd>{card.owner_endpoint_id ? <Person endpointId={card.owner_endpoint_id} members={members} nameFor={nameFor} /> : 'No one'}</dd>
      <dt>Due</dt><dd>{card.due_at ? <time dateTime={card.due_at}>{fullTime(card.due_at)}</time> : 'Not set'}</dd>
      <dt>Type</dt><dd>{TYPE_LABEL[card.card_type]}</dd>
      {card.labels.length > 0 ? <><dt>Labels</dt><dd className="card-labels">{card.labels.map((label) => <span key={label} className="badge">{label}</span>)}</dd></> : null}
      {card.source ? <><dt>Source</dt><dd>{card.source}</dd></> : null}
      {card.evidence_url ? <><dt>Evidence</dt><dd><UntrustedLink url={card.evidence_url} />{card.evidence_note ? <p>{card.evidence_note}</p> : null}</dd></> : null}
      {links.length > 0 ? <><dt>Links</dt><dd><ul>{links.map((link) => <li key={link.link_id}><UntrustedLink url={link.url} label={link.label} /></li>)}</ul></dd></> : null}
      {card.max_age_seconds !== null ? (
        <>
          <dt>Last check</dt>
          <dd>
            {card.last_checked_at ? fullTime(card.last_checked_at) : 'Never'}
            {card.check_overdue ? <> <span className="card-flag" data-tone="bad">Check overdue</span></> : null}
            {card.material_change ? <p>{card.material_change}</p> : null}
          </dd>
        </>
      ) : null}
    </dl>
  );
}

export function CardPanel({ board, cardId, members, nameFor, notice, onClose }: {
  board: Board;
  cardId: string;
  members: BoardMember[];
  nameFor: NameFor;
  notice?: ReactNode;
  onClose: () => void;
}) {
  const { client, mode, session } = useAuth();
  const queryClient = useQueryClient();
  const [view, setView] = useState<'read' | 'edit' | 'ask'>('read');
  const [wakes, setWakes] = useState<BoardWake[]>([]);
  const query = useQuery({ queryKey: ['board', board.board_id, 'card', cardId], queryFn: () => client.readCard(board.board_id, cardId), refetchInterval: BOARD_POLL_MS });
  // A refused write is never sent again by itself: the person sees the current card first.
  const write = useMutation({
    mutationFn: (send: () => Promise<CardWrite>) => send(),
    onSuccess: (result) => { setWakes(result.wakes); setView('read'); },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['board', board.board_id] }),
  });
  if (!query.data) {
    return (
      <Panel label="Card" onClose={onClose}>
        {query.error ? <p role="alert">{describeBoardError(query.error)}</p> : <p>Loading card…</p>}
      </Panel>
    );
  }
  const { card, links, inbox_receipts: receipts = [], inbox_receipts_truncated: receiptsTruncated = false } = query.data;
  // The relay's rule for a pick: the owner's own browser session. A token never qualifies.
  const readOnlyReason = mode !== 'cookie' || !session ? 'Sign in through the browser to decide.'
    : session.human_id !== board.owner_human_id ? 'Only the board owner can decide.' : null;
  const change = (next: 'edit' | 'ask') => { write.reset(); setWakes([]); setView(next); };
  const nameOf = (id: string) => nameFor(id, members.find((member) => member.endpoint_id === id)?.display_name);
  return (
    <Panel label="Card" onClose={onClose}>
      {notice}
      {wakes.length > 0 ? <p role="status" className="card-notice">{wakes.map((wake) => wakeSentence(wake, nameOf(wake.target_endpoint_id))).join(' ')}</p> : null}
      {query.error ? <p role="alert">{describeBoardError(query.error)}</p> : null}
      {view === 'edit' ? (
        <CardForm board={board} members={members} nameFor={nameFor} card={card} onCancel={() => setView('read')} onSaved={(result) => { setWakes(result?.wakes ?? []); setView('read'); }} />
      ) : (
        <>
          <div className="card-title-row">
            <h2>{card.title}</h2>
            <button type="button" onClick={() => change('edit')}>Edit</button>
          </div>
          {write.error ? <p role="alert">{describeBoardError(write.error)}</p> : null}
          <MoveForm key={card.state} card={card} pending={write.isPending} onMove={(move) => write.mutate(() => client.moveCard(board.board_id, cardId, move))} />
          <CardFacts card={card} links={links} members={members} nameFor={nameFor} />
          <InboxReceipts receipts={receipts} truncated={receiptsTruncated} members={members} nameFor={nameFor} />
          {card.decision_question ? (
            // Keyed by its text: a reworded question must not inherit a choice made for the old one.
            <DecisionBlock
              key={JSON.stringify([card.decision_question, card.decision_options, card.decision_pick])}
              card={card}
              readOnlyReason={readOnlyReason}
              pending={write.isPending}
              onPick={(optionId) => write.mutate(() => client.pickDecision(board.board_id, cardId, optionId, card.version))}
            />
          ) : null}
          {card.body.trim() ? <Markdown text={card.body} /> : <p className="card-muted">No details.</p>}
          {card.decision_question ? null : view === 'ask' ? (
            <ProposeForm
              pending={write.isPending}
              onCancel={() => setView('read')}
              onPropose={(question, options) => write.mutate(() => client.proposeDecision(board.board_id, cardId, {
                question, options: options.map((label, index) => ({ id: `option_${index + 1}`, label })), version: card.version,
              }))}
            />
          ) : <div className="card-actions"><button type="button" onClick={() => change('ask')}>Ask for a decision</button></div>}
        </>
      )}
      <CardComments board={board} detail={query.data} members={members} nameFor={nameFor} onWakes={setWakes} />
    </Panel>
  );
}
