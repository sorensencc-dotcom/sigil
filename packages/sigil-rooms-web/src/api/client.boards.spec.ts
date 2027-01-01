// @vitest-environment node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { COLUMNS } from '../boards/cards';
import { createClient } from './client';

// The board routes are not in relay-api.json yet, so this checks the client against the relay's own
// route table instead. A renamed route or state fails here.
const relayBoards = pathToFileURL(path.resolve(import.meta.dirname, '../../../../sigil/relay/v1/boards.mjs')).href;
const { matchBoardRoute, CARD_STATES, CARD_TYPES } = (await import(/* @vite-ignore */ relayBoards)) as {
  matchBoardRoute(method: string, pathname: string): { name: string } | null;
  CARD_STATES: string[];
  CARD_TYPES: string[];
};

interface Call { method: string; url: URL; body: unknown; csrf: string | null }

function recorder() {
  const calls: Call[] = [];
  const client = createClient({
    mode: 'cookie',
    baseUrl: '',
    fetchImpl: (async (url: string, init: RequestInit) => {
      calls.push({ method: init.method!, url: new URL(url, 'http://x'), body: init.body ? JSON.parse(String(init.body)) : undefined, csrf: new Headers(init.headers).get('x-sigil-csrf') });
      return new Response(JSON.stringify({ code: 'OK', items: [], has_more: false, next_changed_since: 0 }), { status: 200 });
    }) as typeof fetch,
  });
  return { calls, client };
}

describe('board client', () => {
  it('calls only routes the relay serves', async () => {
    const { calls, client } = recorder();
    await client.listBoards();
    await client.createBoard({ name: 'Ops', room_id: 'room_1' });
    await client.readBoard('board_1');
    await client.updateBoard('board_1', { name: 'Ops 2', room_id: 'room_2' });
    await client.archiveBoard('board_1');
    await client.deleteBoard('board_1');
    await client.putBoardMember('board_1', { endpoint_id: 'ep_a', may_wake: true });
    await client.removeBoardMember('board_1', 'ep_a');
    await client.listCards('board_1', 7);
    await client.readCard('board_1', 'card_1');
    await client.listComments('board_1', 'card_1', 9);
    await client.createCard('board_1', { title: 't', idempotency_key: 'k' });
    await client.moveCard('board_1', 'card_1', { state: 'done', version: 1 });
    await client.updateCard('board_1', 'card_1', { title: 'n', version: 1 });
    await client.commentCard('board_1', 'card_1', 'hi', ['ep_a']);
    await client.proposeDecision('board_1', 'card_1', { question: 'q', options: [], version: 1 });
    await client.pickDecision('board_1', 'card_1', 'yes', 1);
    await client.listBoardInbox('board_1');
    await client.ackBoardInboxThrough('board_1', 4);
    await client.ackBoardInboxItem('board_1', 'binb_1');
    await client.listBoardWakes('board_1', { attention: true });
    await client.redeliverBoardWake('board_1', 'bwake_1');
    expect(calls.map(({ method, url }) => matchBoardRoute(method, url.pathname)?.name)).toEqual([
      'board.list', 'board.create', 'board.read', 'board.update', 'board.archive', 'board.delete',
      'board.member_put', 'board.member_remove',
      'board.cards_list', 'board.card_read', 'board.comments_list', 'board.card_create',
      'board.card_move', 'board.card_update', 'board.card_comment', 'board.decision_propose', 'board.decision_pick',
      'board.inbox_list', 'board.inbox_ack_through', 'board.inbox_ack',
      'board.wakes_list', 'board.wake_redeliver',
    ]);
    expect(calls[20]!.url.search).toBe('?attention=true');
    expect(calls[21]!.body).toEqual({});
    expect(calls[8]!.url.search).toBe('?limit=100&changed_since=7');
    expect(calls[10]!.url.search).toBe('?before=9');
    expect(calls[14]!.body).toEqual({ body: 'hi', mentions: ['ep_a'] });
    expect(calls[16]!.body).toEqual({ option_id: 'yes', version: 1 });
    expect(calls[18]!.body).toEqual({ seq: 4 });
    // The cookie listener refuses a write without this header.
    expect(calls.filter((call) => call.method !== 'GET').every((call) => call.csrf === '1')).toBe(true);
  });

  it('has one column for each state the relay knows, in the same order', () => {
    expect(COLUMNS.map((column) => column.state)).toEqual(CARD_STATES);
    expect(CARD_TYPES).toEqual(['task', 'code', 'decision']);
  });

  it('sends stale_minutes and limit when they are zero, and pages with before', async () => {
    const { calls, client } = recorder();
    const cursor = `bwake_${'ab'.repeat(16)}`;
    await client.listBoardWakes('board_1', { stale_minutes: 0, limit: 0, before: cursor });
    expect(calls[0]!.url.search).toBe(`?stale_minutes=0&limit=0&before=${cursor}`);
    await client.listBoardWakes('board_1', { stale_minutes: null, limit: null, before: null });
    expect(calls[1]!.url.search).toBe('');
  });

  it('sends stale_minutes when redelivering a wake', async () => {
    const { calls, client } = recorder();
    await client.redeliverBoardWake('board_1', 'bwake_1', { stale_minutes: 10 });
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url.pathname).toBe('/v1/boards/board_1/wakes/bwake_1/redeliver');
    expect(calls[0]!.body).toEqual({ stale_minutes: 10 });
  });
});
