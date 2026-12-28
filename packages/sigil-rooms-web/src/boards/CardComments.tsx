import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { Board, BoardMember, BoardWake, CardDetail } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import type { NameFor } from '../rooms/useContacts';
import { AskHint } from './CardForm';
import { describeBoardError, fullTime } from './cards';
import { Markdown } from './Markdown';
import { Person } from './Person';

export function CardComments({ board, detail, members, nameFor, onWakes }: {
  board: Board;
  detail: CardDetail;
  members: BoardMember[];
  nameFor: NameFor;
  onWakes: (wakes: BoardWake[]) => void;
}) {
  const { client } = useAuth();
  const queryClient = useQueryClient();
  const cardId = detail.card.card_id;
  const [body, setBody] = useState('');
  const [agent, setAgent] = useState('');
  // The card read brings the newest 50. Only a longer list needs its own paged read.
  const paged = useInfiniteQuery({
    queryKey: ['board', board.board_id, 'card', cardId, 'comments'],
    enabled: detail.comments_truncated,
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) => client.listComments(board.board_id, cardId, pageParam),
    getNextPageParam: (page) => (page.has_more ? page.items.at(-1)?.comment_id : undefined),
  });
  const comments = detail.comments_truncated && paged.data ? paged.data.pages.flatMap((page) => page.items) : detail.comments;
  const post = useMutation({
    mutationFn: () => client.commentCard(board.board_id, cardId, body, agent ? [agent] : []),
    onSuccess: async ({ wakes }) => {
      setBody('');
      setAgent('');
      onWakes(wakes);
      await queryClient.invalidateQueries({ queryKey: ['board', board.board_id] });
    },
  });
  const agents = members.filter((member) => member.kind === 'agent');
  const nameOf = (id: string) => nameFor(id, members.find((member) => member.endpoint_id === id)?.display_name);
  return (
    <section className="card-comments" aria-labelledby="card-comments">
      <h3 id="card-comments">Comments</h3>
      <form className="card-form" onSubmit={(event) => { event.preventDefault(); if (body.trim() && !post.isPending) post.mutate(); }}>
        <label>Comment<textarea rows={3} value={body} onChange={(event) => setBody(event.target.value)} /></label>
        {agents.length > 0 ? (
          <label>Ask an agent
            <select value={agent} onChange={(event) => setAgent(event.target.value)}>
              <option value="">No one</option>
              {agents.map((member) => <option key={member.endpoint_id} value={member.endpoint_id}>{nameOf(member.endpoint_id)}</option>)}
            </select>
          </label>
        ) : null}
        {agent ? <AskHint board={board} member={agents.find((member) => member.endpoint_id === agent)} /> : null}
        {post.error ? <p role="alert">{describeBoardError(post.error)}</p> : null}
        <div className="card-actions"><button type="submit" disabled={post.isPending || !body.trim()}>Post</button></div>
      </form>
      {comments.length === 0 ? <p className="card-muted">No comments yet.</p> : (
        <ul>
          {comments.map((comment) => (
            <li key={comment.comment_id}>
              <div className="meta">
                <Person endpointId={comment.created_by_endpoint_id} members={members} nameFor={nameFor} />
                <time dateTime={comment.created_at}>{fullTime(comment.created_at)}</time>
              </div>
              <Markdown text={comment.body} />
              {comment.mentions.length > 0 ? <p className="card-muted">Mentions {comment.mentions.map(nameOf).join(', ')}</p> : null}
            </li>
          ))}
        </ul>
      )}
      {paged.error ? <p role="alert">{describeBoardError(paged.error)}</p> : null}
      {detail.comments_truncated && paged.hasNextPage ? (
        <button type="button" className="ghost" disabled={paged.isFetchingNextPage} onClick={() => { void paged.fetchNextPage(); }}>Load older comments</button>
      ) : null}
    </section>
  );
}
