import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../api/client';
import type { Board, BoardAttentionWake, BoardInboxItem, BoardMember, Card, InboxReceipt, Session } from '../api/types';
import { renderWithClient } from '../testUtils';
import { BoardsPage } from './BoardsPage';

const OWNER: Session = { human_id: 'usr_chris', endpoint_id: 'ep_chris', display_name: 'Chris', is_operator: true };
const GUEST: Session = { ...OWNER, human_id: 'usr_dana', endpoint_id: 'ep_dana', display_name: 'Dana', is_operator: false };
const board: Board = { board_id: 'board_d', name: 'Day-to-day', owner_human_id: 'usr_chris', room_id: 'room_1', change_seq: 3, created_at: '2026-12-02T00:00:00Z' };
const members: BoardMember[] = [
  { endpoint_id: 'ep_chris', may_wake: false, kind: 'human', display_name: 'Chris' },
  { endpoint_id: 'ep_codex', may_wake: true, kind: 'agent', display_name: 'Codex' },
];

function makeCard(over: Partial<Card> = {}): Card {
  return {
    card_id: 'card_1', board_id: 'board_d', card_type: 'task', title: 'Rotate keys', body: 'Do this.', state: 'inbox',
    owner_endpoint_id: 'ep_chris', labels: [], due_at: null, source: null, evidence_url: null, evidence_note: null,
    decision_question: null, decision_options: null, decision_pick: null, decided_by_human_id: null, decided_at: null,
    last_checked_at: null, max_age_seconds: null, material_change: null,
    version: 1, change_seq: 1, created_by_endpoint_id: 'ep_codex', updated_by_endpoint_id: 'ep_codex',
    created_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-20T00:00:00Z', ...over,
  };
}

const unread: BoardInboxItem = {
  inbox_item_id: 'binb_1', seq: 4, board_id: 'board_d', card_id: 'card_1', comment_id: null, wake_id: 'bwake_1',
  target_endpoint_id: 'ep_chris', actor_endpoint_id: 'ep_codex', reason: 'assignment',
  created_at: '2026-12-20T00:00:00Z', acked_at: null, acked_by_endpoint_id: null,
  card_state: 'inbox', card_title: 'Rotate keys', wake_status: 'sent', wake_reason: null, wake_channel: 'bridge',
};

const attentionWake: BoardAttentionWake = {
  wake_id: 'bwake_attn', board_id: 'board_d', card_id: 'card_1', card_title: 'Rotate keys', card_state: 'inbox',
  actor_endpoint_id: 'ep_chris', actor_kind: 'human', target_endpoint_id: 'ep_codex', trigger: 'assignment',
  channel: 'bridge', status: 'refused', reason: 'agent_delivery_unavailable', created_at: '2026-12-20T00:00:00Z',
  finished_at: '2026-12-20T00:00:00Z', inbox_item_id: 'binb_attn', acked_at: null, acked_by_endpoint_id: null,
  attention_reason: 'refused', message_id: null,
};

const receipt: InboxReceipt = {
  inbox_item_id: 'binb_1', seq: 4, wake_id: 'bwake_1', target_endpoint_id: 'ep_chris', actor_endpoint_id: 'ep_codex',
  reason: 'assignment', created_at: '2026-12-20T00:00:00Z', acked_at: null, acked_by_endpoint_id: null,
  wake_status: 'sent', wake_reason: null, wake_channel: 'bridge',
};

function fake(over: Partial<ApiClient> = {}) {
  const items = [{ ...unread }];
  const client = {
    listContacts: vi.fn(async () => []),
    listBoards: vi.fn(async () => [board]),
    readBoard: vi.fn(async () => ({ board, members })),
    listCards: vi.fn(async () => ({ items: [makeCard()], has_more: false, next_changed_since: 0 })),
    readCard: vi.fn(async () => ({ card: makeCard(), links: [], comments: [], comments_truncated: false, inbox_receipts: [receipt] })),
    listComments: vi.fn(async () => ({ items: [], has_more: false })),
    listBoardInbox: vi.fn(async (_id: string, query?: { include_acked?: boolean; after_seq?: number }) => ({
      items: query?.include_acked ? items : items.filter((item) => item.acked_at === null),
      read_position: { last_acked_seq: 0, updated_at: null },
      has_more: false,
      next_after_seq: null,
    })),
    ackBoardInboxItem: vi.fn(async (_board: string, itemId: string) => {
      const item = items.find((row) => row.inbox_item_id === itemId)!;
      item.acked_at = '2026-12-21T00:00:00Z';
      item.acked_by_endpoint_id = 'ep_chris';
      return { item, already_acked: false, read_position: { last_acked_seq: item.seq, updated_at: item.acked_at } };
    }),
    ackBoardInboxThrough: vi.fn(async (_board: string, seq: number) => {
      for (const item of items) if (item.seq <= seq && item.acked_at === null) {
        item.acked_at = '2026-12-21T00:00:00Z';
        item.acked_by_endpoint_id = 'ep_chris';
      }
      return { acked_count: 1, read_position: { last_acked_seq: seq, updated_at: '2026-12-21T00:00:00Z' } };
    }),
    listBoardWakes: vi.fn(async () => ({ wakes: [{ ...attentionWake }], stale_minutes: 30, has_more: false, next_before: null, untrusted_fields: ['wakes[].card_title'] })),
    redeliverBoardWake: vi.fn(async () => ({ wake: { ...attentionWake, wake_id: 'bwake_new', status: 'sent' as const, reason: null, attention_reason: null, message_id: 'msg_new' }, original_wake_id: attentionWake.wake_id, untrusted_fields: ['wake.card_title'] })),
    ...over,
  };
  return client as typeof client & Partial<ApiClient>;
}

afterEach(() => window.history.replaceState(null, '', '/'));

describe('board inbox', () => {
  it('shows unread inbox items and acks one', async () => {
    const client = fake();
    renderWithClient(<BoardsPage />, client, { mode: 'cookie', session: OWNER });
    const inbox = within(await screen.findByRole('region', { name: 'Board inbox' }));
    expect(await inbox.findByText('Rotate keys')).toBeInTheDocument();
    expect(inbox.getByText('assignment')).toBeInTheDocument();
    expect(inbox.getByText(/sent/i)).toBeInTheDocument();
    await userEvent.click(inbox.getByRole('button', { name: 'Ack' }));
    await waitFor(() => expect(client.ackBoardInboxItem).toHaveBeenCalledWith('board_d', 'binb_1'));
    expect(await inbox.findByText('Nothing unread.')).toBeInTheDocument();
  });

  it('acks every shown item and can show acked ones', async () => {
    const client = fake();
    renderWithClient(<BoardsPage />, client, { mode: 'cookie', session: OWNER });
    const inbox = within(await screen.findByRole('region', { name: 'Board inbox' }));
    await inbox.findByText('Rotate keys');
    await userEvent.click(inbox.getByRole('button', { name: 'Ack all shown' }));
    await waitFor(() => expect(client.ackBoardInboxThrough).toHaveBeenCalledWith('board_d', 4));
    await userEvent.click(inbox.getByRole('checkbox', { name: 'Show acked' }));
    await waitFor(() => expect(client.listBoardInbox).toHaveBeenCalledWith('board_d', { include_acked: true }));
    expect(await inbox.findByText('Rotate keys')).toBeInTheDocument();
  });

  it('loads the next page when the inbox has more items', async () => {
    const next = { ...unread, inbox_item_id: 'binb_2', seq: 9, card_id: 'card_2', card_title: 'Next card' };
    const client = fake({
      listBoardInbox: vi.fn(async (_id: string, query?: { include_acked?: boolean; after_seq?: number }) => (
        query?.after_seq
          ? { items: [next], read_position: { last_acked_seq: 0, updated_at: null }, has_more: false, next_after_seq: null }
          : { items: [{ ...unread }], read_position: { last_acked_seq: 0, updated_at: null }, has_more: true, next_after_seq: unread.seq }
      )),
    });
    renderWithClient(<BoardsPage />, client, { mode: 'cookie', session: OWNER });
    const inbox = within(await screen.findByRole('region', { name: 'Board inbox' }));
    await inbox.findByText('Rotate keys');
    await userEvent.click(inbox.getByRole('button', { name: 'Load more' }));
    expect(await inbox.findByText('Next card')).toBeInTheDocument();
    expect(inbox.getByText('Rotate keys')).toBeInTheDocument();
    await waitFor(() => expect(client.listBoardInbox).toHaveBeenCalledWith('board_d', { include_acked: false, after_seq: 4 }));
  });

  it('opens the card from an inbox item and shows receipts on the card', async () => {
    const client = fake();
    renderWithClient(<BoardsPage />, client, { mode: 'cookie', session: OWNER });
    const inbox = within(await screen.findByRole('region', { name: 'Board inbox' }));
    await userEvent.click(await inbox.findByRole('button', { name: 'Rotate keys' }));
    const panel = within(await screen.findByRole('complementary', { name: 'Card' }));
    const seen = within((await panel.findByRole('heading', { name: 'Seen by' })).closest('section')!);
    expect(seen.getByText('Chris')).toBeInTheDocument();
    expect(seen.getByText(/not acked/i)).toBeInTheDocument();
  });

  it('lets the owner see wakes that need attention and redeliver one', async () => {
    const client = fake();
    renderWithClient(<BoardsPage />, client, { mode: 'cookie', session: OWNER });
    const attention = within(await screen.findByRole('region', { name: 'Wakes needing attention' }));
    expect(await attention.findByRole('button', { name: 'Rotate keys' })).toBeInTheDocument();
    expect(attention.getByText('Codex')).toBeInTheDocument();
    expect(attention.getByText('assignment')).toBeInTheDocument();
    expect(attention.getByText('refused')).toBeInTheDocument();
    expect(attention.getByText(/agent_delivery_unavailable/)).toBeInTheDocument();
    await waitFor(() => expect(client.listBoardWakes).toHaveBeenCalledWith('board_d', { attention: true }));
    await userEvent.click(attention.getByRole('button', { name: 'Redeliver' }));
    await waitFor(() => expect(client.redeliverBoardWake).toHaveBeenCalledWith('board_d', 'bwake_attn'));
    await userEvent.click(attention.getByRole('button', { name: 'Rotate keys' }));
    expect(await screen.findByRole('complementary', { name: 'Card' })).toBeInTheDocument();
  });

  it('says when a card has more receipts than it shows', async () => {
    const client = fake({
      readCard: vi.fn(async () => ({ card: makeCard(), links: [], comments: [], comments_truncated: false, inbox_receipts: [receipt], inbox_receipts_truncated: true })),
    });
    renderWithClient(<BoardsPage />, client, { mode: 'cookie', session: OWNER });
    const inbox = within(await screen.findByRole('region', { name: 'Board inbox' }));
    await userEvent.click(await inbox.findByRole('button', { name: 'Rotate keys' }));
    const panel = within(await screen.findByRole('complementary', { name: 'Card' }));
    expect(await panel.findByText(/Showing the oldest 1 receipts/)).toBeInTheDocument();
  });

  it('hides the attention wakes from a member who is not the owner', async () => {
    const client = fake();
    renderWithClient(<BoardsPage />, client, { mode: 'cookie', session: GUEST });
    await screen.findByRole('region', { name: 'Board inbox' });
    expect(screen.queryByRole('region', { name: 'Wakes needing attention' })).toBeNull();
    expect(client.listBoardWakes).not.toHaveBeenCalled();
  });

  it('loads the next page of wakes that need attention', async () => {
    const next = { ...attentionWake, wake_id: 'bwake_next', card_id: 'card_2', card_title: 'Next wake' };
    const client = fake({
      listBoardWakes: vi.fn(async (_id: string, query?: { before?: string }) => (
        query?.before
          ? { wakes: [next], stale_minutes: 30, has_more: false, next_before: null, untrusted_fields: ['wakes[].card_title'] }
          : { wakes: [{ ...attentionWake }], stale_minutes: 30, has_more: true, next_before: attentionWake.wake_id, untrusted_fields: ['wakes[].card_title'] }
      )),
    });
    renderWithClient(<BoardsPage />, client, { mode: 'cookie', session: OWNER });
    const attention = within(await screen.findByRole('region', { name: 'Wakes needing attention' }));
    await attention.findByRole('button', { name: 'Rotate keys' });
    await userEvent.click(attention.getByRole('button', { name: 'Load more wakes' }));
    expect(await attention.findByRole('button', { name: 'Next wake' })).toBeInTheDocument();
    expect(attention.getByRole('button', { name: 'Rotate keys' })).toBeInTheDocument();
    await waitFor(() => expect(client.listBoardWakes).toHaveBeenCalledWith('board_d', { attention: true, before: 'bwake_attn' }));
  });
});
