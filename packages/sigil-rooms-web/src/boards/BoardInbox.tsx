import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { Board, BoardAttentionWake, BoardInboxItem, BoardMember } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import type { NameFor } from '../rooms/useContacts';
import { BOARD_POLL_MS, describeBoardError } from './cards';

export function BoardInbox({ board, members, nameFor, onOpen }: {
  board: Board;
  members: BoardMember[];
  nameFor: NameFor;
  onOpen: (cardId: string) => void;
}) {
  const { client, mode, session } = useAuth();
  const queryClient = useQueryClient();
  const [showAcked, setShowAcked] = useState(false);
  const ownerView = mode === 'cookie' && session?.human_id === board.owner_human_id;
  const query = useInfiniteQuery({
    queryKey: ['board', board.board_id, 'inbox', showAcked],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) => client.listBoardInbox(board.board_id, {
      include_acked: showAcked,
      ...(pageParam === undefined ? {} : { after_seq: pageParam }),
    }),
    getNextPageParam: (page) => (page.has_more && page.next_after_seq != null ? page.next_after_seq : undefined),
    refetchInterval: BOARD_POLL_MS,
  });
  const wakes = useInfiniteQuery({
    queryKey: ['board', board.board_id, 'wakes', 'attention'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => client.listBoardWakes(board.board_id, {
      attention: true,
      ...(pageParam === undefined ? {} : { before_wake_id: pageParam }),
    }),
    getNextPageParam: (page) => (page.has_more && page.next_before_wake_id ? page.next_before_wake_id : undefined),
    refetchInterval: BOARD_POLL_MS,
    enabled: ownerView,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['board', board.board_id] });
  const ackOne = useMutation({
    mutationFn: (itemId: string) => client.ackBoardInboxItem(board.board_id, itemId),
    onSettled: refresh,
  });
  const ackShown = useMutation({
    mutationFn: (seq: number) => client.ackBoardInboxThrough(board.board_id, seq),
    onSettled: refresh,
  });
  const redeliver = useMutation({
    mutationFn: (wakeId: string) => client.redeliverBoardWake(board.board_id, wakeId),
    onSettled: refresh,
  });
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];
  const unread = items.filter((item) => item.acked_at === null);
  const lastSeq = unread.at(-1)?.seq;
  const nameOf = (id: string) => nameFor(id, members.find((member) => member.endpoint_id === id)?.display_name);
  const attention = wakes.data?.pages.flatMap((page) => page.wakes) ?? [];
  return (
    <>
      <section className="board-inbox" aria-label="Board inbox">
        <header className="board-inbox__head">
          <h2>Inbox</h2>
          <label className="board-inbox__acked">
            <input type="checkbox" checked={showAcked} onChange={(event) => setShowAcked(event.target.checked)} />
            Show acked
          </label>
          <button type="button" disabled={!lastSeq || ackShown.isPending} onClick={() => lastSeq && ackShown.mutate(lastSeq)}>Ack all shown</button>
        </header>
        {query.error ? <p role="alert" className="board-message">{describeBoardError(query.error)}</p> : null}
        {ackOne.error || ackShown.error ? <p role="alert" className="board-message">{describeBoardError(ackOne.error ?? ackShown.error)}</p> : null}
        {query.isLoading ? <p className="empty">Loading inbox…</p> : null}
        {query.data && unread.length === 0 && !showAcked ? <p className="empty">Nothing unread.</p> : null}
        {query.data && items.length === 0 && showAcked ? <p className="empty">No inbox items.</p> : null}
        {items.length > 0 ? (
          <ul className="board-inbox__list">
            {items.map((item) => (
              <InboxRow
                key={item.inbox_item_id}
                item={item}
                actorName={nameOf(item.actor_endpoint_id)}
                pending={ackOne.isPending}
                onOpen={() => onOpen(item.card_id)}
                onAck={() => ackOne.mutate(item.inbox_item_id)}
              />
            ))}
          </ul>
        ) : null}
        {query.hasNextPage ? (
          <button type="button" disabled={query.isFetchingNextPage} onClick={() => { void query.fetchNextPage(); }}>Load more</button>
        ) : null}
      </section>
      {ownerView ? (
        <section className="board-inbox" aria-label="Wakes needing attention">
          <header className="board-inbox__head">
            <h2>Wakes needing attention</h2>
          </header>
          {wakes.error ? <p role="alert" className="board-message">{describeBoardError(wakes.error)}</p> : null}
          {redeliver.error ? <p role="alert" className="board-message">{describeBoardError(redeliver.error)}</p> : null}
          {redeliver.isSuccess ? <p role="status" className="board-message">Wake asked again.</p> : null}
          {wakes.isLoading ? <p className="empty">Loading wakes…</p> : null}
          {wakes.data && attention.length === 0 ? <p className="empty">No wakes need attention.</p> : null}
          {attention.length > 0 ? (
            <ul className="board-inbox__list">
              {attention.map((wake) => (
                <AttentionRow
                  key={wake.wake_id}
                  wake={wake}
                  targetName={nameOf(wake.target_endpoint_id)}
                  pending={redeliver.isPending && redeliver.variables === wake.wake_id}
                  onOpen={() => onOpen(wake.card_id)}
                  onRedeliver={() => redeliver.mutate(wake.wake_id)}
                />
              ))}
            </ul>
          ) : null}
          {wakes.hasNextPage ? (
            <button type="button" disabled={wakes.isFetchingNextPage} onClick={() => { void wakes.fetchNextPage(); }}>Load older wakes</button>
          ) : null}
        </section>
      ) : null}
    </>
  );
}

function InboxRow({ item, actorName, pending, onOpen, onAck }: {
  item: BoardInboxItem;
  actorName: string;
  pending: boolean;
  onOpen: () => void;
  onAck: () => void;
}) {
  return (
    <li className="board-inbox__item">
      <button type="button" className="board-inbox__card" onClick={onOpen}>{item.card_title}</button>
      <span className="badge">{item.reason}</span>
      <span className="card-muted">{actorName}</span>
      {item.wake_status ? <span className="card-muted">{item.wake_status}{item.wake_reason ? ` · ${item.wake_reason}` : ''}</span> : null}
      {item.acked_at ? <span className="card-muted">Acked</span> : <button type="button" disabled={pending} onClick={onAck}>Ack</button>}
    </li>
  );
}

function AttentionRow({ wake, targetName, pending, onOpen, onRedeliver }: {
  wake: BoardAttentionWake;
  targetName: string;
  pending: boolean;
  onOpen: () => void;
  onRedeliver: () => void;
}) {
  return (
    <li className="board-inbox__item">
      <button type="button" className="board-inbox__card" onClick={onOpen}>{wake.card_title}</button>
      <span className="card-muted">{targetName}</span>
      <span className="badge">{wake.trigger}</span>
      <span className="badge">{wake.attention_reason ?? wake.status}</span>
      {wake.reason ? <span className="card-muted">{wake.reason}</span> : null}
      <button type="button" disabled={pending} onClick={onRedeliver}>{pending ? 'Redelivering…' : 'Redeliver'}</button>
    </li>
  );
}
