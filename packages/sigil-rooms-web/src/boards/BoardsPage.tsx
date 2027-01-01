import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import type { Board, CardWrite } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { useContacts } from '../rooms/useContacts';
import { BoardColumns, tileId } from './BoardColumns';
import { BoardInbox } from './BoardInbox';
import { BoardSettingsPanel, NewBoardDialog } from './BoardSettingsPanel';
import { CardForm } from './CardForm';
import { CardPanel, Panel } from './CardPanel';
import { allCards, BOARD_POLL_MS, describeBoardError, orderBoards, wakeSentence } from './cards';

interface Selection { board: string | null; card: string | null }

const readSelection = (): Selection => {
  const params = new URLSearchParams(window.location.search);
  return { board: params.get('board'), card: params.get('card') };
};

/** The open board and card live in the URL, so a link can name them. */
function useSelection() {
  const [selection, setSelection] = useState(readSelection);
  useEffect(() => {
    const sync = () => setSelection(readSelection());
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  const select = useCallback((board: string | null, card: string | null) => {
    const params = new URLSearchParams({ ...(board ? { board } : {}), ...(card ? { card } : {}) });
    const search = params.toString();
    window.history.replaceState(null, '', search ? `${window.location.pathname}?${search}` : window.location.pathname);
    setSelection({ board, card });
  }, []);
  return [selection, select] as const;
}

export function BoardsPage() {
  const { client, session } = useAuth();
  const [selection, select] = useSelection();
  const [creatingBoard, setCreatingBoard] = useState(false);
  // Said here, because the form that did it is gone by the time there is something to say.
  const [done, setDone] = useState<string | null>(null);
  const query = useQuery({ queryKey: ['boards'], queryFn: () => client.listBoards() });
  const boards = orderBoards(query.data ?? []);
  const board = selection.board ? boards.find((candidate) => candidate.board_id === selection.board) : boards[0];
  return (
    <section className="boards-page">
      <header className="board-bar">
        <h1>Boards</h1>
        {boards.length > 0 ? (
          <nav className="board-switcher" aria-label="Choose a board">
            {boards.map((item) => (
              <button key={item.board_id} type="button" className="ghost" aria-current={item === board ? 'true' : undefined} onClick={() => { setDone(null); select(item.board_id, null); }}>{item.name}</button>
            ))}
          </nav>
        ) : null}
        {session?.is_operator ? (
          <button type="button" className="ghost" onClick={() => { setDone(null); setCreatingBoard(true); }}>New board</button>
        ) : null}
      </header>
      {creatingBoard ? (
        <NewBoardDialog
          onClose={() => setCreatingBoard(false)}
          onCreated={(createdBoard) => {
            setCreatingBoard(false);
            select(createdBoard.board_id, null);
            setDone(`Created ${createdBoard.name}.`);
          }}
        />
      ) : null}
      {done ? <p role="status" className="board-message board-settings__done">{done}</p> : null}
      {query.error ? <p role="alert" className="board-message">{describeBoardError(query.error)}</p> : null}
      {query.isLoading ? <p className="empty">Loading boards…</p> : null}
      {query.data && boards.length === 0 ? <p className="empty">You are not on a board yet. The relay operator creates boards.</p> : null}
      {boards.length > 0 && !board ? <p className="empty">This board does not exist, or you are not on it.</p> : null}
      {board ? <BoardView key={board.board_id} board={board} cardId={selection.card} onOpen={(card) => select(board.board_id, card)} onRemoved={(message) => { select(null, null); setDone(message); }} /> : null}
    </section>
  );
}

function BoardView({ board, cardId, onOpen, onRemoved }: { board: Board; cardId: string | null; onOpen: (cardId: string | null) => void; onRemoved: (message: string) => void }) {
  const { client, session } = useAuth();
  const { nameFor } = useContacts();
  const [label, setLabel] = useState('');
  const [creating, setCreating] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [created, setCreated] = useState<CardWrite | null>(null);
  const isOwner = session?.human_id === board.owner_human_id;
  const detail = useQuery({ queryKey: ['board', board.board_id, 'members'], queryFn: () => client.readBoard(board.board_id) });
  // React Query does not poll from a hidden tab, which matters here: the relay audits every read.
  const cards = useQuery({ queryKey: ['board', board.board_id, 'cards'], queryFn: () => allCards(client, board.board_id), refetchInterval: BOARD_POLL_MS });
  const members = detail.data?.members ?? [];
  const labels = [...new Set((cards.data ?? []).flatMap((card) => card.labels))].sort((a, b) => a.localeCompare(b));
  // A label that left the board stops filtering, or the board would look empty with no way back.
  const active = labels.includes(label) ? label : '';
  const shown = (cards.data ?? []).filter((card) => !active || card.labels.includes(active));
  const error = cards.error ?? detail.error;
  const show = (id: string | null, result: CardWrite | null = null) => {
    setCreating(false);
    setSettingsOpen(false);
    setCreated(result);
    onOpen(id);
  };
  const close = () => {
    show(null);
    if (cardId) document.getElementById(tileId(cardId))?.focus();
  };
  const notices = created && created.card.card_id === cardId ? [
    ...(created.duplicate ? ['An earlier try had already created this card. Anything you changed after it was not saved.'] : []),
    ...created.wakes.map((wake) => wakeSentence(wake, nameFor(wake.target_endpoint_id, members.find((member) => member.endpoint_id === wake.target_endpoint_id)?.display_name))),
  ] : [];
  return (
    <>
      <div className="board-tools">
        <label>Label
          <select value={active} onChange={(event) => setLabel(event.target.value)}>
            <option value="">All labels</option>
            {labels.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </label>
        {isOwner ? (
          <button type="button" className="ghost" onClick={() => { setCreating(false); setSettingsOpen(true); }}>Board settings</button>
        ) : null}
        <button type="button" className="primary" onClick={() => { setSettingsOpen(false); setCreating(true); }}>New card</button>
      </div>
      {error ? <p role="alert" className="board-message">{describeBoardError(error)}</p> : null}
      <BoardInbox board={board} members={members} nameFor={nameFor} onOpen={(id) => show(id)} />
      <div className="board-body">
        {cards.isLoading ? <p className="empty">Loading cards…</p> : null}
        {cards.data ? <BoardColumns cards={shown} openId={creating || settingsOpen ? null : cardId} onOpen={(id) => show(id)} members={members} nameFor={nameFor} /> : null}
        {creating ? (
          <Panel label="New card" onClose={close}>
            <CardForm board={board} members={members} nameFor={nameFor} onCancel={close} onSaved={(result) => { if (result) show(result.card.card_id, result); }} />
          </Panel>
        ) : settingsOpen ? (
          <Panel label="Board settings" onClose={() => setSettingsOpen(false)}>
            <BoardSettingsPanel
              key={board.board_id}
              board={board}
              members={members}
              membersLoading={detail.isLoading}
              membersError={detail.error}
              onRetryMembers={() => void detail.refetch()}
              nameFor={nameFor}
              onDone={() => setSettingsOpen(false)}
              onRemoved={(message) => {
                setSettingsOpen(false);
                onRemoved(message);
              }}
            />
          </Panel>
        ) : cardId ? (
          <CardPanel key={cardId} board={board} cardId={cardId} members={members} nameFor={nameFor} onClose={close} notice={notices.length > 0 ? <p role="status" className="card-notice">{notices.join(' ')}</p> : null} />
        ) : null}
      </div>
    </>
  );
}
