import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type ApiClient } from '../api/client';
import type { Board, BoardMember, Card, ResponseMode, Session } from '../api/types';
import { renderWithClient } from '../testUtils';
import { BoardsPage } from './BoardsPage';

const OWNER: Session = { human_id: 'usr_chris', endpoint_id: 'ep_chris', display_name: 'Chris', is_operator: true };
const GUEST: Session = { ...OWNER, human_id: 'usr_dana', endpoint_id: 'ep_dana', display_name: 'Dana' };
const sigilBoard: Board = { board_id: 'board_s', name: 'Sigil', owner_human_id: 'usr_chris', room_id: 'room_1', change_seq: 3, created_at: '2026-12-01T00:00:00Z' };
const dayBoard: Board = { ...sigilBoard, board_id: 'board_d', name: 'Day-to-day', created_at: '2026-12-02T00:00:00Z' };
const members: BoardMember[] = [
  { endpoint_id: 'ep_chris', may_wake: false, kind: 'human', display_name: 'Chris' },
  { endpoint_id: 'ep_codex', may_wake: true, kind: 'agent', display_name: 'Codex' },
];

function makeCard(over: Partial<Card> = {}): Card {
  return {
    card_id: 'card_1', board_id: 'board_d', card_type: 'task', title: 'Rotate keys', body: 'Do **this**.', state: 'inbox',
    owner_endpoint_id: null, labels: [], due_at: null, source: null, evidence_url: null, evidence_note: null,
    decision_question: null, decision_options: null, decision_pick: null, decided_by_human_id: null, decided_at: null,
    last_checked_at: null, max_age_seconds: null, material_change: null,
    version: 1, change_seq: 1, created_by_endpoint_id: 'ep_codex', updated_by_endpoint_id: 'ep_codex',
    created_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-20T00:00:00Z', ...over,
  };
}
const DECISION = { decision_question: 'Ship it?', decision_options: [{ id: 'yes', label: 'Ship now' }, { id: 'no', label: 'Wait' }] };

// A relay stand-in: holds cards, so a test can change one behind the page's back.
function fake(cards: Card[], over: Partial<ApiClient> = {}) {
  const store = new Map(cards.map((card) => [card.card_id, card]));
  const write = (id: string, version: number, fields: Partial<Card>) => {
    const card = store.get(id)!;
    if (version !== card.version) throw new ApiError('VERSION_CONFLICT', 409, `The card is at version ${card.version}.`);
    const next = { ...card, ...fields, version: card.version + 1, change_seq: card.change_seq + 10 };
    store.set(id, next);
    return { card: next, changed: true, wakes: [] };
  };
  const client = {
    listContacts: vi.fn(async () => []),
    listBoards: vi.fn(async () => [sigilBoard, dayBoard]),
    readBoard: vi.fn(async (id: string) => ({ board: id === 'board_s' ? sigilBoard : dayBoard, members })),
    listCards: vi.fn(async (id: string) => ({ items: [...store.values()].filter((card) => card.board_id === id), has_more: false, next_changed_since: 0 })),
    readCard: vi.fn(async (_board: string, id: string) => ({ card: store.get(id)!, links: [], comments: [], comments_truncated: false, inbox_receipts: [] })),
    listBoardInbox: vi.fn(async () => ({ items: [], read_position: { last_acked_seq: 0, updated_at: null }, has_more: false, next_after_seq: null })),
    ackBoardInboxItem: vi.fn(async () => ({ item: {}, already_acked: false, read_position: { last_acked_seq: 0, updated_at: null } })),
    ackBoardInboxThrough: vi.fn(async () => ({ acked_count: 0, read_position: { last_acked_seq: 0, updated_at: null } })),
    listBoardWakes: vi.fn(async () => ({ wakes: [], stale_minutes: 30, has_more: false, next_before: null, untrusted_fields: ['wakes[].card_title'] })),
    redeliverBoardWake: vi.fn(async () => ({
      wake: {
        wake_id: 'bwake_new', board_id: 'board_d', card_id: 'card_1', card_title: 'Rotate keys', card_state: 'inbox' as const,
        actor_endpoint_id: 'ep_chris', actor_kind: 'human' as const, target_endpoint_id: 'ep_codex', trigger: 'assignment' as const,
        status: 'sent' as const, reason: null, created_at: '2026-12-20T00:00:00Z', finished_at: '2026-12-20T00:00:00Z',
        inbox_item_id: 'binb_new', acked_at: null, acked_by_endpoint_id: null, attention_reason: null, message_id: null,
      },
      original_wake_id: 'bwake_1',
      untrusted_fields: ['wake.card_title'],
    })),
    listComments: vi.fn(async () => ({ items: [], has_more: false })),
    createCard: vi.fn(async (_board: string, input: { title: string }) => {
      const card = makeCard({ card_id: 'card_new', title: input.title });
      store.set(card.card_id, card);
      return { card, duplicate: false, wakes: [] };
    }),
    moveCard: vi.fn(async (_board: string, id: string, { version, state }: { version: number; state: Card['state'] }) => write(id, version, { state })),
    updateCard: vi.fn(async (_board: string, id: string, { version, ...fields }: { version: number }) => write(id, version, fields)),
    commentCard: vi.fn(async () => ({ wakes: [] })),
    proposeDecision: vi.fn(async (_board: string, id: string, { version }: { version: number }) => write(id, version, DECISION)),
    pickDecision: vi.fn(async (_board: string, id: string, option: string, version: number) => write(id, version, { decision_pick: option })),
    ...over,
  };
  return { client: client as typeof client & Partial<ApiClient>, store };
}

const show = (client: Partial<ApiClient>, session: Session | null = OWNER, mode: 'cookie' | 'token' = 'cookie') =>
  renderWithClient(<BoardsPage />, client, { mode, session });
const column = (name: string) => within(screen.getByRole('region', { name: new RegExp(`^${name}`) }));
const openCard = async (name = /Rotate keys/) => {
  await userEvent.click(await screen.findByRole('button', { name }));
  const panel = within(await screen.findByRole('complementary', { name: 'Card' }));
  // The panel opens before its card has loaded.
  await panel.findByRole('heading', { level: 2 });
  return panel;
};

afterEach(() => window.history.replaceState(null, '', '/'));

describe('BoardsPage', () => {
  it('opens Day-to-day first, sorts cards into state columns, and switches boards', async () => {
    const { client } = fake([
      makeCard({ owner_endpoint_id: 'ep_codex', labels: ['ops'], due_at: '2020-01-05T12:00:00Z' }),
      makeCard({ card_id: 'card_2', title: 'Pick a name', state: 'needs_human', ...DECISION }),
      makeCard({ card_id: 'card_3', title: 'Relay work', board_id: 'board_s', state: 'blocked' }),
    ]);
    show(client);
    const tile = await screen.findByRole('button', { name: /Rotate keys/ });
    expect(screen.getByRole('button', { name: 'Day-to-day' })).toHaveAttribute('aria-current', 'true');
    expect(column('Inbox').getByRole('button', { name: /Rotate keys/ })).toBe(tile);
    expect(tile).toHaveTextContent('Codex');
    expect(tile).toHaveTextContent('Agent');
    expect(tile).toHaveTextContent('ops');
    expect(tile).toHaveTextContent('Overdue');
    expect(column('Needs human').getByRole('button', { name: /Pick a name/ })).toHaveTextContent('Decision open');
    await userEvent.click(screen.getByRole('button', { name: 'Sigil' }));
    expect(await screen.findByRole('button', { name: /Relay work/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Rotate keys/ })).toBeNull();
    expect(new URL(window.location.href).searchParams.get('board')).toBe('board_s');
  });

  it('filters by label', async () => {
    const { client } = fake([makeCard({ labels: ['ops'] }), makeCard({ card_id: 'card_2', title: 'Write post', labels: ['blog'] })]);
    show(client);
    await screen.findByRole('button', { name: /Rotate keys/ });
    await userEvent.selectOptions(screen.getByLabelText('Label'), 'blog');
    expect(screen.queryByRole('button', { name: /Rotate keys/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Write post/ })).toBeInTheDocument();
  });

  it('opens the board and card named in the URL, and says so when the board is not yours', async () => {
    const { client } = fake([makeCard({ board_id: 'board_s' })]);
    window.history.replaceState(null, '', '/boards?board=board_s&card=card_1');
    const { unmount } = show(client);
    const panel = within(await screen.findByRole('complementary', { name: 'Card' }));
    expect(await panel.findByRole('heading', { name: 'Rotate keys' })).toBeInTheDocument();
    unmount();
    window.history.replaceState(null, '', '/boards?board=board_gone');
    show(client);
    expect(await screen.findByText(/does not exist, or you are not on it/)).toBeInTheDocument();
  });

  it('lets the keyboard reach the columns of an empty board, which scroll sideways on a phone', async () => {
    show(fake([]).client);
    expect(await screen.findByRole('group', { name: 'Cards by state' })).toHaveAttribute('tabindex', '0');
  });

  it('says so when you are on no board, and shows the relay\'s reason when boards are off', async () => {
    const { unmount } = show(fake([], { listBoards: async () => [] }).client);
    expect(await screen.findByText(/You are not on a board yet/)).toBeInTheDocument();
    unmount();
    show(fake([], { listBoards: async () => { throw new ApiError('DATABASE_UNAVAILABLE', 503, 'Boards need Postgres'); } }).client);
    expect(await screen.findByRole('alert')).toHaveTextContent('Boards need Postgres');
  });
});

describe('moving a card', () => {
  it('asks the relay even without evidence, shows its refusal, and leaves the card where it was', async () => {
    const moveCard = vi.fn(async () => { throw new ApiError('EVIDENCE_REQUIRED', 409, 'Done needs an evidence link'); });
    show(fake([makeCard()], { moveCard }).client);
    const panel = await openCard();
    await userEvent.selectOptions(panel.getByLabelText('State'), 'done');
    await userEvent.click(panel.getByRole('button', { name: 'Move' }));
    expect(await panel.findByRole('alert')).toHaveTextContent('Done needs an evidence link');
    // No evidence key at all: null would clear stored evidence.
    expect(moveCard).toHaveBeenCalledWith('board_d', 'card_1', { state: 'done', version: 1 });
    expect(column('Inbox').getByRole('button', { name: /Rotate keys/ })).toBeInTheDocument();
    expect(column('Done').queryByRole('button')).toBeNull();
  });

  it('sends the evidence with the move to Done', async () => {
    const { client } = fake([makeCard()]);
    show(client);
    const panel = await openCard();
    await userEvent.selectOptions(panel.getByLabelText('State'), 'done');
    await userEvent.type(panel.getByLabelText('Evidence link'), 'https://ci.example/1');
    await userEvent.type(panel.getByLabelText('Evidence note (optional)'), 'green');
    await userEvent.click(panel.getByRole('button', { name: 'Move' }));
    await waitFor(() => expect(column('Done').getByRole('button', { name: /Rotate keys/ })).toBeInTheDocument());
    expect(client.moveCard).toHaveBeenCalledWith('board_d', 'card_1', { state: 'done', version: 1, evidence: { url: 'https://ci.example/1', note: 'green' } });
  });
});

describe('the decision block', () => {
  it('lets the signed-in board owner choose, then confirm', async () => {
    const { client } = fake([makeCard({ state: 'needs_human', ...DECISION })]);
    show(client);
    const panel = await openCard();
    const confirm = panel.getByRole('button', { name: 'Record decision' });
    expect(confirm).toBeDisabled();
    await userEvent.click(panel.getByRole('radio', { name: 'Ship now' }));
    expect(client.pickDecision).not.toHaveBeenCalled();
    await userEvent.click(confirm);
    expect(await panel.findByText(/Decided: Ship now/)).toBeInTheDocument();
    expect(client.pickDecision).toHaveBeenCalledWith('board_d', 'card_1', 'yes', 1);
  });

  it.each([
    ['another person', GUEST, 'cookie' as const, /Only the board owner can decide/],
    ['a pasted token, the owner\'s included', null, 'token' as const, /Sign in through the browser to decide/],
  ])('gives %s no way to pick', async (_who, session, mode, reason) => {
    show(fake([makeCard(DECISION)]).client, session, mode);
    const panel = await openCard();
    expect(panel.getByText('Ship now')).toBeInTheDocument();
    expect(panel.getByText(reason)).toBeInTheDocument();
    expect(panel.queryByRole('radio')).toBeNull();
    expect(panel.queryByRole('button', { name: /decision/i })).toBeNull();
  });

  it('does not retry a pick on a card that changed, and drops a choice whose question was reworded', async () => {
    const { client, store } = fake([makeCard(DECISION)]);
    show(client);
    const panel = await openCard();
    await userEvent.click(panel.getByRole('radio', { name: 'Ship now' }));
    store.set('card_1', { ...store.get('card_1')!, version: 2, decision_question: 'Delete it?' });
    await userEvent.click(panel.getByRole('button', { name: 'Record decision' }));
    expect(await panel.findByText('Delete it?')).toBeInTheDocument();
    expect(panel.getByRole('alert')).toHaveTextContent(/changed since you read it/);
    expect(client.pickDecision).toHaveBeenCalledTimes(1);
    expect(panel.getByRole('radio', { name: 'Ship now' })).not.toBeChecked();
  });

  it('proposes a question with its options', async () => {
    const { client } = fake([makeCard()]);
    show(client);
    const panel = await openCard();
    await userEvent.click(panel.getByRole('button', { name: 'Ask for a decision' }));
    await userEvent.type(panel.getByLabelText('Question'), 'Ship it?');
    await userEvent.type(panel.getByLabelText('Options, one per line'), 'Ship now\n\nWait');
    await userEvent.click(panel.getByRole('button', { name: 'Ask' }));
    expect(await panel.findByRole('radio', { name: 'Wait' })).toBeInTheDocument();
    expect(client.proposeDecision).toHaveBeenCalledWith('board_d', 'card_1', {
      question: 'Ship it?', options: [{ id: 'option_1', label: 'Ship now' }, { id: 'option_2', label: 'Wait' }], version: 1,
    });
  });
});

describe('creating and editing', () => {
  it('creates a card and opens it, reusing one key when a try fails', async () => {
    const createCard = vi.fn(fake([]).client.createCard).mockRejectedValueOnce(new ApiError('NETWORK', 0, "Can't reach the server."));
    show(fake([makeCard({ card_id: 'card_new', title: 'Buy cable' })], { createCard }).client);
    await userEvent.click(await screen.findByRole('button', { name: 'New card' }));
    const form = within(screen.getByRole('complementary', { name: 'New card' }));
    await userEvent.type(form.getByLabelText('Title'), 'Buy cable');
    await userEvent.type(form.getByLabelText('Labels, separated by commas'), 'home, shop');
    await userEvent.click(form.getByRole('button', { name: 'Create card' }));
    expect(await form.findByRole('alert')).toHaveTextContent("Can't reach the server.");
    await userEvent.click(form.getByRole('button', { name: 'Create card' }));
    expect(await screen.findByRole('complementary', { name: 'Card' })).toBeInTheDocument();
    const [first, second] = createCard.mock.calls.map((call) => call[1] as unknown as Record<string, unknown>);
    expect(first).toEqual({ title: 'Buy cable', labels: ['home', 'shop'], idempotency_key: expect.any(String) });
    expect(second!.idempotency_key).toBe(first!.idempotency_key);
  });

  it('sends only the fields that changed', async () => {
    const { client } = fake([makeCard({ owner_endpoint_id: 'ep_codex' })]);
    show(client);
    const panel = await openCard();
    await userEvent.click(panel.getByRole('button', { name: 'Edit' }));
    expect(panel.getByLabelText('Details (Markdown)')).toHaveValue('Do **this**.');
    await userEvent.selectOptions(panel.getByLabelText('Owner'), '');
    await userEvent.click(panel.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(client.updateCard).toHaveBeenCalledWith('board_d', 'card_1', { owner_endpoint_id: null, version: 1 }));
  });

  it('keeps the draft on a conflict, names what the other person changed, and saves on a second try', async () => {
    const { client, store } = fake([makeCard()]);
    const { queryClient } = show(client);
    const panel = await openCard();
    await userEvent.click(panel.getByRole('button', { name: 'Edit' }));
    const title = panel.getByLabelText('Title');
    await userEvent.clear(title);
    await userEvent.type(title, 'My title');
    store.set('card_1', { ...store.get('card_1')!, version: 2, title: 'Their title', body: 'Their body' });
    // A background refresh must not hand the open form the newer version.
    await queryClient.invalidateQueries();
    await userEvent.click(panel.getByRole('button', { name: 'Save' }));
    expect(await panel.findByText(/Someone else also changed: Title/)).toBeInTheDocument();
    expect(client.updateCard).toHaveBeenLastCalledWith('board_d', 'card_1', { title: 'My title', version: 1 });
    expect(panel.getByLabelText('Title')).toHaveValue('My title');
    expect(panel.getByLabelText('Details (Markdown)')).toHaveValue('Their body');
    await userEvent.click(panel.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(store.get('card_1')).toMatchObject({ title: 'My title', body: 'Their body' }));
  });

  it('says what assigning an agent does, and reports a wake that was refused', async () => {
    const updateCard = vi.fn(async () => ({ card: makeCard(), changed: true, wakes: [{ wake_id: 'w', target_endpoint_id: 'ep_codex', trigger: 'assignment' as const, status: 'refused' as const, reason: 'target_not_invocable_in_room' }] }));
    show(fake([makeCard()], { updateCard }).client);
    const panel = await openCard();
    await userEvent.click(panel.getByRole('button', { name: 'Edit' }));
    await userEvent.selectOptions(panel.getByLabelText('Owner'), 'ep_codex');
    expect(panel.getByText(/posts a message in the board's room, signed as you/)).toBeInTheDocument();
    await userEvent.click(panel.getByRole('button', { name: 'Save' }));
    expect(await panel.findByRole('status')).toHaveTextContent('Codex was not woken');
  });

  it('shows email notify wording when the agent channel is email even without a room', async () => {
    const noRoomBoard: Board = { ...dayBoard, room_id: null };
    const emailMembers: BoardMember[] = [
      { endpoint_id: 'ep_chris', may_wake: false, kind: 'human', display_name: 'Chris' },
      { endpoint_id: 'ep_codex', may_wake: true, kind: 'agent', display_name: 'Codex', channel: 'email' },
    ];
    const client = fake([makeCard()], {
      readBoard: vi.fn(async () => ({ board: noRoomBoard, members: emailMembers })),
    }).client;
    show(client);
    const panel = await openCard();
    await userEvent.click(panel.getByRole('button', { name: 'Edit' }));
    await userEvent.selectOptions(panel.getByLabelText('Owner'), 'ep_codex');
    expect(panel.getByText(/notifies the agent by email with the card ID/)).toBeInTheDocument();
  });
});

describe('comments', () => {
  it('posts a comment and asks an agent only when one is chosen', async () => {
    const { client } = fake([makeCard()]);
    show(client);
    const panel = await openCard();
    await userEvent.type(panel.getByLabelText('Comment'), 'hello @ep_codex');
    await userEvent.click(panel.getByRole('button', { name: 'Post' }));
    await waitFor(() => expect(client.commentCard).toHaveBeenCalledWith('board_d', 'card_1', 'hello @ep_codex', []));
    await waitFor(() => expect(panel.getByLabelText('Comment')).toHaveValue(''));
    await userEvent.type(panel.getByLabelText('Comment'), 'your turn');
    await userEvent.selectOptions(panel.getByLabelText('Ask an agent'), 'ep_codex');
    await userEvent.click(panel.getByRole('button', { name: 'Post' }));
    await waitFor(() => expect(client.commentCard).toHaveBeenLastCalledWith('board_d', 'card_1', 'your turn', ['ep_codex']));
  });
});

describe('board management', () => {
  const room = (id: string, name: string) => ({ conversation_id: id, workspace_id: 'ws_1', name, description: null, role: 'owner' as const, max_agent_turns: 6, created_at: '2026-12-01T00:00:00Z' });
  const roomMember = (endpoint_id: string, display_name: string, agent = true) => ({ endpoint_id, display_name, role: 'member' as const, response_mode: agent ? ('mention' as ResponseMode) : null, added_at: '2026-12-01T00:00:00Z', invokable_by: 'members' as const, owner_id: null });
  const noRoomBoard: Board = { ...dayBoard, room_id: null };

  const writes = (over: Partial<ApiClient> = {}) => {
    const spies = {
      updateBoard: vi.fn(async (_id: string, input: { name?: string; room_id?: string | null }) => ({ board: { ...noRoomBoard, ...input } })),
      putBoardMember: vi.fn(async () => ({ members })),
      removeBoardMember: vi.fn(async () => ({ members: [members[0]!] })),
      archiveBoard: vi.fn(async () => ({ board: noRoomBoard })),
      deleteBoard: vi.fn(async () => ({ deleted: true, board_id: noRoomBoard.board_id })),
    };
    const { client } = fake([], {
      listBoards: vi.fn(async () => [noRoomBoard]),
      readBoard: vi.fn(async () => ({ board: noRoomBoard, members })),
      listRooms: vi.fn(async () => [room('room_1', 'general'), room('room_2', 'ops')]),
      // Codex is already on the board, and Claude is in both rooms.
      listMembers: vi.fn(async (id: string) => (id === 'room_1' ? [roomMember('ep_codex', 'Codex'), roomMember('ep_claude', 'Claude')] : [roomMember('ep_claude', 'Claude'), roomMember('ep_dana', 'Dana', false)])),
      ...spies,
      ...over,
    });
    return { client, ...spies, ...(over as Partial<typeof spies>) };
  };
  const openSettings = async () => {
    await userEvent.click(await screen.findByRole('button', { name: 'Board settings' }));
    return within(await screen.findByRole('complementary', { name: 'Board settings' }));
  };
  const dialog = (name: string | RegExp) => within(screen.getByRole('dialog', { name }));

  it('lets the operator create a board in a room or with none, and says it did', async () => {
    const createdBoard: Board = { ...sigilBoard, board_id: 'board_new', name: 'Ops', room_id: 'room_1' };
    const boards = [sigilBoard, dayBoard];
    const createBoard = vi.fn(async () => {
      boards.push(createdBoard);
      return { board: createdBoard };
    });
    const { client } = writes({ listBoards: vi.fn(async () => boards), createBoard });
    show(client, OWNER);
    await userEvent.click(await screen.findByRole('button', { name: 'New board' }));
    const form = dialog('New board');
    await userEvent.type(form.getByLabelText('Board name'), 'Ops');
    expect(form.getByLabelText('Room')).toHaveDisplayValue('No room');
    await form.findByRole('option', { name: 'general' });
    await userEvent.selectOptions(form.getByLabelText('Room'), 'room_1');
    await userEvent.click(form.getByRole('button', { name: 'Create board' }));
    await waitFor(() => expect(createBoard).toHaveBeenCalledWith({ name: 'Ops', room_id: 'room_1' }));
    expect(await screen.findByRole('button', { name: 'Ops' })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('Created Ops.');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the create dialog open with the relay\'s reason, and claims no success', async () => {
    const createBoard = vi.fn(async () => { throw new ApiError('BOARD_NAME_TAKEN', 409, 'You already have a board with that name'); });
    show(writes({ createBoard }).client);
    await userEvent.click(await screen.findByRole('button', { name: 'New board' }));
    const form = dialog('New board');
    await userEvent.type(form.getByLabelText('Board name'), 'Ops');
    await userEvent.click(form.getByRole('button', { name: 'Create board' }));
    expect(await form.findByRole('alert')).toHaveTextContent('You already have a board with that name');
    expect(createBoard).toHaveBeenCalledWith({ name: 'Ops', room_id: null });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('hides creation and settings from someone who is not the owner or operator', async () => {
    show(writes().client, { ...GUEST, is_operator: false });
    await screen.findByRole('button', { name: 'New card' });
    expect(screen.queryByRole('button', { name: 'New board' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Board settings' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Wakes needing attention' })).toBeNull();
  });

  it('renames a board and attaches it to a room', async () => {
    const { client, updateBoard } = writes();
    show(client);
    const panel = await openSettings();
    await userEvent.clear(panel.getByLabelText('Board name'));
    await userEvent.type(panel.getByLabelText('Board name'), 'Daily Ops');
    await panel.findByRole('option', { name: 'general' });
    await userEvent.selectOptions(panel.getByLabelText('Room'), 'room_1');
    await userEvent.click(panel.getByRole('button', { name: 'Save board' }));
    await waitFor(() => expect(updateBoard).toHaveBeenCalledWith('board_d', { name: 'Daily Ops', room_id: 'room_1' }));
    expect(await panel.findByText('Board saved.')).toBeInTheDocument();
  });

  it('shows a refused save and no success', async () => {
    const updateBoard = vi.fn(async () => { throw new ApiError('ROOM_NOT_FOUND', 404, 'Room not found'); });
    show(writes({ updateBoard }).client);
    const panel = await openSettings();
    await panel.findByRole('option', { name: 'general' });
    await userEvent.selectOptions(panel.getByLabelText('Room'), 'room_1');
    await userEvent.click(panel.getByRole('button', { name: 'Save board' }));
    expect(await panel.findByRole('alert')).toHaveTextContent('Room not found');
    expect(panel.queryByText('Board saved.')).toBeNull();
  });

  it('names an attached room the owner is not in, so it does not read as no room', async () => {
    const { client } = writes({ listBoards: vi.fn(async () => [{ ...noRoomBoard, room_id: 'room_elsewhere' }]) });
    show(client);
    const panel = await openSettings();
    expect(await panel.findByRole('option', { name: 'Current room (not one of your rooms)' })).toBeInTheDocument();
    expect(panel.getByLabelText('Room')).toHaveValue('room_elsewhere');
  });

  it('offers people and agents from the owner\'s rooms once each, leaving out members', async () => {
    const { client, putBoardMember } = writes();
    show(client);
    const panel = await openSettings();
    const picker = panel.getByLabelText('Add a member');
    await within(picker).findByRole('option', { name: 'Dana (human)' });
    expect(within(picker).getAllByRole('option').map((option) => option.textContent)).toEqual(['Choose…', 'Claude (agent)', 'Dana (human)', 'Enter an endpoint ID…']);
    await userEvent.selectOptions(picker, 'ep_dana');
    expect(panel.queryByLabelText('Can wake other agents')).toBeNull();
    await userEvent.selectOptions(picker, 'ep_claude');
    await userEvent.click(panel.getByLabelText('Can wake other agents'));
    await userEvent.click(panel.getByRole('button', { name: 'Add member' }));
    await waitFor(() => expect(putBoardMember).toHaveBeenCalledWith('board_d', { endpoint_id: 'ep_claude', may_wake: true }));
    expect(await panel.findByText('Added Claude.')).toBeInTheDocument();
  });

  it('adds by endpoint id, but not someone already on the board', async () => {
    const { client, putBoardMember } = writes();
    show(client);
    const panel = await openSettings();
    await userEvent.selectOptions(panel.getByLabelText('Add a member'), 'by-id');
    await userEvent.type(panel.getByLabelText('Endpoint ID'), 'ep_codex');
    expect(panel.getByRole('button', { name: 'Add member' })).toBeDisabled();
    await userEvent.clear(panel.getByLabelText('Endpoint ID'));
    await userEvent.type(panel.getByLabelText('Endpoint ID'), 'ep_new');
    await userEvent.click(panel.getByRole('button', { name: 'Add member' }));
    await waitFor(() => expect(putBoardMember).toHaveBeenCalledWith('board_d', { endpoint_id: 'ep_new', may_wake: false }));
  });

  it('toggles an agent\'s wake permission and reports a refusal', async () => {
    const putBoardMember = vi.fn(async () => { throw new ApiError('ROUTE_NOT_AUTHORIZED', 403, 'Only the board owner can do this'); });
    show(writes({ putBoardMember }).client);
    const panel = await openSettings();
    await userEvent.click(panel.getByLabelText('Codex can wake others'));
    expect(await panel.findByRole('alert')).toHaveTextContent('Only the board owner can do this');
    expect(putBoardMember).toHaveBeenCalledWith('board_d', { endpoint_id: 'ep_codex', may_wake: false });
    expect(panel.getByLabelText('Codex can wake others')).toBeChecked();
    expect(panel.queryByRole('status')).toBeNull();
  });

  it('removes a member only after a confirmation that names them and the board', async () => {
    const { client, removeBoardMember } = writes();
    show(client);
    const panel = await openSettings();
    await userEvent.click(panel.getByRole('button', { name: 'Remove Codex' }));
    await userEvent.click(dialog('Remove Codex from Day-to-day?').getByRole('button', { name: 'Cancel' }));
    expect(removeBoardMember).not.toHaveBeenCalled();
    await userEvent.click(panel.getByRole('button', { name: 'Remove Codex' }));
    await userEvent.click(dialog('Remove Codex from Day-to-day?').getByRole('button', { name: 'Remove member' }));
    await waitFor(() => expect(removeBoardMember).toHaveBeenCalledWith('board_d', 'ep_codex'));
    expect(await panel.findByText('Removed Codex.')).toBeInTheDocument();
  });

  it.each([
    ['Archive board', 'Archive', 'archiveBoard', 'Archived Day-to-day.'],
    ['Delete board', 'Delete', 'deleteBoard', 'Deleted Day-to-day.'],
  ] as const)('%s goes out only on confirm, and says it did', async (open, confirm, method, said) => {
    const spies = writes();
    const boards = [noRoomBoard];
    spies.client.listBoards = vi.fn(async () => [...boards]);
    spies[method].mockImplementation(async () => { boards.length = 0; return {} as never; });
    show(spies.client);
    const panel = await openSettings();
    await userEvent.click(panel.getByRole('button', { name: open }));
    await userEvent.click(dialog(`${confirm} Day-to-day?`).getByRole('button', { name: 'Cancel' }));
    expect(spies[method]).not.toHaveBeenCalled();
    await userEvent.click(panel.getByRole('button', { name: open }));
    await userEvent.click(dialog(`${confirm} Day-to-day?`).getByRole('button', { name: confirm }));
    await waitFor(() => expect(spies[method]).toHaveBeenCalledWith('board_d'));
    expect(await screen.findByRole('status')).toHaveTextContent(said);
    expect(screen.queryByRole('complementary', { name: 'Board settings' })).toBeNull();
  });

  it('keeps a refused delete open with the relay\'s reason', async () => {
    const deleteBoard = vi.fn(async () => { throw new ApiError('HUMAN_CONTEXT_REQUIRED', 403, 'Only the board owner signed in through the browser can do this'); });
    show(writes({ deleteBoard }).client);
    const panel = await openSettings();
    await userEvent.click(panel.getByRole('button', { name: 'Delete board' }));
    await userEvent.click(dialog('Delete Day-to-day?').getByRole('button', { name: 'Delete' }));
    expect(await dialog('Delete Day-to-day?').findByRole('alert')).toHaveTextContent('signed in through the browser');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows loading, failure and empty states for rooms and candidates', async () => {
    let release: (rooms: never[]) => void = () => {};
    const slow = writes({ listRooms: vi.fn(() => new Promise<never[]>((resolve) => { release = resolve; })) });
    const first = show(slow.client);
    let panel = await openSettings();
    expect(panel.getByText('Loading rooms…')).toBeInTheDocument();
    release([]);
    expect(await panel.findByText('You are not in any room yet.')).toBeInTheDocument();
    expect(panel.queryByText('Everyone in your rooms is already on this board.')).toBeNull();
    first.unmount();

    show(writes({ listRooms: vi.fn(async () => { throw new ApiError('DATABASE_UNAVAILABLE', 503, 'Boards temporarily unavailable'); }) }).client);
    panel = await openSettings();
    const alerts = await panel.findAllByRole('alert');
    expect(alerts.map((alert) => alert.textContent).join(' ')).toContain('Boards temporarily unavailable');
  });
});
