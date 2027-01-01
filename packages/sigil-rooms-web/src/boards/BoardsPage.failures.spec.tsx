// Board management when something goes wrong: offline, slow or failed reads, and overlapping writes.
import { onlineManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type ApiClient } from '../api/client';
import type { Board, BoardMember, Member, Session } from '../api/types';
import { renderWithClient } from '../testUtils';
import { BoardsPage } from './BoardsPage';

const OWNER: Session = { human_id: 'usr_chris', endpoint_id: 'ep_chris', display_name: 'Chris', is_operator: true };
const day: Board = { board_id: 'board_d', name: 'Day-to-day', owner_human_id: 'usr_chris', room_id: null, change_seq: 3, created_at: '2026-12-01T00:00:00Z' };
const sig: Board = { ...day, board_id: 'board_s', name: 'Sigil', created_at: '2026-12-02T00:00:00Z' };
const members: BoardMember[] = [
  { endpoint_id: 'ep_chris', may_wake: false, kind: 'human', display_name: 'Chris' },
  { endpoint_id: 'ep_codex', may_wake: true, kind: 'agent', display_name: 'Codex' },
  { endpoint_id: 'ep_grok', may_wake: false, kind: 'agent', display_name: 'Grok' },
];
const room = (id: string, name: string) => ({ conversation_id: id, workspace_id: 'ws_1', name, description: null, max_agent_turns: 6, created_at: '2026-12-01T00:00:00Z' });
const inRoom = (endpoint_id: string, display_name: string, agent = true): Member => ({ endpoint_id, display_name, role: 'member', response_mode: agent ? 'mentions_only' : null, added_at: '2026-12-01T00:00:00Z', invokable_by: 'members', owner_id: null });
const unreachable = () => new ApiError('NETWORK', 0, "Can't reach the server.");
const down = () => new ApiError('DATABASE_UNAVAILABLE', 503, 'Boards temporarily unavailable');

function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const relay = (over: Partial<ApiClient> = {}): Partial<ApiClient> => ({
  listContacts: vi.fn(async () => []),
  listBoards: vi.fn(async () => [day, sig]),
  readBoard: vi.fn(async (id: string) => ({ board: id === 'board_s' ? sig : day, members })),
  listCards: vi.fn(async () => ({ items: [], has_more: false, next_changed_since: 0 })),
  listBoardInbox: vi.fn(async () => ({ items: [], read_position: { last_acked_seq: 0, updated_at: null }, has_more: false, next_after_seq: null })),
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
  listRooms: vi.fn(async () => [room('room_1', 'general')]),
  listMembers: vi.fn(async () => [inRoom('ep_chris', 'Chris', false), inRoom('ep_codex', 'Codex'), inRoom('ep_claude', 'Claude')]),
  ...over,
});
const show = (client: Partial<ApiClient>) => renderWithClient(<BoardsPage />, client, { mode: 'cookie', session: OWNER });
const openSettings = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Board settings' }));
  return within(await screen.findByRole('complementary', { name: 'Board settings' }));
};
const said = (role: 'alert' | 'status') => screen.queryAllByRole(role).map((node) => node.textContent).join(' | ');
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });

afterEach(() => { onlineManager.setOnline(true); window.history.replaceState(null, '', '/'); });

describe('offline', () => {
  const confirmOffline = async () => {
    // A real request made with no network is refused at once.
    const deleteBoard = vi.fn(async () => { if (!onlineManager.isOnline()) throw unreachable(); return { deleted: true, board_id: 'board_d' }; });
    show(relay({ deleteBoard }));
    const panel = await openSettings();
    await userEvent.click(panel.getByRole('button', { name: 'Delete board' }));
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await settle();
    return deleteBoard;
  };
  it('a delete confirmed offline says why nothing happened and can be cancelled', async () => {
    await confirmOffline();
    expect(said('alert')).toContain("Can't reach the server");
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' })).toBeEnabled();
  });
  it('a delete confirmed offline is not sent by itself on reconnect', async () => {
    const deleteBoard = await confirmOffline();
    const before = deleteBoard.mock.calls.length;
    act(() => onlineManager.setOnline(true));
    await settle();
    expect(deleteBoard.mock.calls.length).toBe(before);
    expect(said('status')).toBe('');
  });
});

describe('a refusal that arrives after another action', () => {
  const startAdd = async (panel: Awaited<ReturnType<typeof openSettings>>) => {
    const picker = panel.getByLabelText('Add a member');
    await within(picker).findByRole('option', { name: 'Claude (agent)' });
    await userEvent.selectOptions(picker, 'ep_claude');
  };
  it('add refused after a toggle was clicked', async () => {
    const add = deferred<{ members: BoardMember[] }>();
    show(relay({ putBoardMember: ((_id: string, input: { endpoint_id: string }) => (input.endpoint_id === 'ep_claude' ? add.promise : Promise.resolve({ members }))) as never }));
    const panel = await openSettings();
    await startAdd(panel);
    await userEvent.click(panel.getByRole('button', { name: 'Add member' }));
    await userEvent.click(panel.getByLabelText('Grok can wake others'));
    await settle();
    add.reject(new ApiError('INVALID_REQUEST', 400, 'endpoint_id must be an active human or agent endpoint'));
    await settle();
    expect(said('alert')).toContain('must be an active human or agent endpoint');
  });
  it('toggle refused after Add was clicked', async () => {
    const toggle = deferred<{ members: BoardMember[] }>();
    show(relay({ putBoardMember: ((_id: string, input: { endpoint_id: string }) => (input.endpoint_id === 'ep_codex' ? toggle.promise : Promise.resolve({ members }))) as never }));
    const panel = await openSettings();
    await startAdd(panel);
    await userEvent.click(panel.getByLabelText('Codex can wake others'));
    await userEvent.click(panel.getByRole('button', { name: 'Add member' }));
    await settle();
    toggle.reject(new ApiError('RATE_LIMITED', 429, 'Too many requests'));
    await settle();
    expect(said('alert')).toContain('Too many requests');
  });
  it('save refused after one more keystroke', async () => {
    const save = deferred<{ board: Board }>();
    show(relay({ updateBoard: vi.fn(() => save.promise) }));
    const panel = await openSettings();
    await userEvent.clear(panel.getByLabelText('Board name'));
    await userEvent.type(panel.getByLabelText('Board name'), 'Sigi');
    await userEvent.click(panel.getByRole('button', { name: 'Save board' }));
    await userEvent.type(panel.getByLabelText('Board name'), 'l');
    save.reject(new ApiError('BOARD_NAME_TAKEN', 409, 'You already have a board with that name'));
    await settle();
    expect(said('alert')).toContain('You already have a board with that name');
  });
});

describe('adding someone who is already a member', () => {
  const tryCodex = async (readBoard: ApiClient['readBoard']) => {
    const put = vi.fn(async () => ({ members }));
    show(relay({ readBoard, putBoardMember: put }));
    const panel = await openSettings();
    await settle();
    const picker = panel.getByLabelText('Add a member');
    if (within(picker).queryByRole('option', { name: 'Codex (agent)' })) await userEvent.selectOptions(picker, 'ep_codex');
    const add = panel.getByRole('button', { name: 'Add member' });
    if (!(add as HTMLButtonElement).disabled) await userEvent.click(add);
    await settle();
    return put;
  };
  it('is not possible while the member list failed to load', async () => {
    const put = await tryCodex(async () => { throw down(); });
    expect(put.mock.calls).toEqual([]);
    expect(said('status')).toBe('');
  });
  it('is not possible while the member list is still loading', async () => {
    const put = await tryCodex(() => new Promise(() => {}));
    expect(put.mock.calls).toEqual([]);
  });
});

describe('after a delete', () => {
  const deleteDay = async (second: () => Promise<Board[]>) => {
    let calls = 0;
    show(relay({ listBoards: vi.fn(() => (calls++ === 0 ? Promise.resolve([day, sig]) : second())), deleteBoard: vi.fn(async () => ({ deleted: true, board_id: 'board_d' })) }));
    const panel = await openSettings();
    await userEvent.click(panel.getByRole('button', { name: 'Delete board' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(said('status')).toBe('Deleted Day-to-day.'));
  };
  it('the board is gone from the screen while the list refetches', async () => {
    await deleteDay(() => new Promise(() => {}));
    expect(screen.queryByRole('button', { name: 'Day-to-day' })).toBeNull();
  });
  it('the board is gone from the screen when the refetch fails', async () => {
    await deleteDay(async () => { throw down(); });
    await settle();
    expect(screen.queryByRole('button', { name: 'Day-to-day' })).toBeNull();
  });
});

describe('two endpoints with one name', () => {
  it('can be told apart in the picker and in the remove dialog', async () => {
    const danas: BoardMember[] = [members[0]!, { endpoint_id: 'ep_dana_github', may_wake: false, kind: 'human', display_name: 'Dana' }, { endpoint_id: 'ep_dana_google', may_wake: false, kind: 'human', display_name: 'Dana' }];
    show(relay({ readBoard: vi.fn(async () => ({ board: day, members: danas })), listMembers: vi.fn(async () => [inRoom('ep_claude_a', 'Claude'), inRoom('ep_claude_b', 'Claude')]) }));
    const panel = await openSettings();
    await settle();
    const options = within(panel.getByLabelText('Add a member')).getAllByRole('option').map((option) => option.textContent);
    expect.soft(new Set(options).size, options.join(', ')).toBe(options.length);
    const removes = panel.getAllByRole('button', { name: /^Remove / }).map((button) => button.getAttribute('aria-label'));
    expect.soft(new Set(removes).size, removes.join(', ')).toBe(removes.length);
  });
});

describe('messages', () => {
  it('an old refusal goes away when a later action works', async () => {
    let live = members;
    show(relay({
      readBoard: vi.fn(async () => ({ board: day, members: live })),
      putBoardMember: vi.fn(async () => { throw down(); }),
      removeBoardMember: vi.fn(async () => { live = members.filter((member) => member.endpoint_id !== 'ep_grok'); return { members: live }; }),
    }));
    const panel = await openSettings();
    await userEvent.click(panel.getByLabelText('Codex can wake others'));
    await panel.findByRole('alert');
    await userEvent.click(panel.getByRole('button', { name: 'Remove Grok' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove member' }));
    await waitFor(() => expect(said('status')).toBe('Removed Grok.'));
    expect(said('alert')).toBe('');
  });
  it('does not claim everyone in your rooms is on the board when you are in no room', async () => {
    show(relay({ listRooms: vi.fn(async () => []) }));
    const panel = await openSettings();
    expect(await panel.findByText('You are not in any room yet.')).toBeInTheDocument();
    expect(panel.queryByText('Everyone in your rooms is already on this board.')).toBeNull();
  });
});

describe('what a change leaves behind', () => {
  it('reads the members again and shows the new permission', async () => {
    let live = members;
    show(relay({
      readBoard: vi.fn(async () => ({ board: day, members: live })),
      putBoardMember: vi.fn(async () => { live = members.map((member) => ({ ...member, may_wake: true })); return { members: live }; }),
    }));
    const panel = await openSettings();
    await userEvent.click(panel.getByLabelText('Grok can wake others'));
    await waitFor(() => expect(said('status')).toBe('Grok can now wake other agents.'));
    expect(panel.getByLabelText('Grok can wake others')).toBeChecked();
  });
  it('offers to read a failed member list again, and offers no removal of yourself', async () => {
    let fail = true;
    show(relay({ readBoard: vi.fn(async () => { if (fail) throw down(); return { board: day, members }; }) }));
    const panel = await openSettings();
    await waitFor(() => expect(said('alert')).toContain('Couldn’t load members'));
    fail = false;
    await userEvent.click(panel.getByRole('button', { name: 'Try again' }));
    expect(await panel.findByRole('button', { name: 'Remove Codex' })).toBeInTheDocument();
    expect(panel.queryByRole('button', { name: 'Remove Chris' })).toBeNull();
  });
  it('can take a board out of its room, and a rename does not send the room again', async () => {
    const attached = { ...day, room_id: 'room_1' };
    const updateBoard = vi.fn(async () => ({ board: attached }));
    show(relay({ listBoards: vi.fn(async () => [attached]), updateBoard }));
    const panel = await openSettings();
    await userEvent.type(panel.getByLabelText('Board name'), ' 2');
    await userEvent.click(panel.getByRole('button', { name: 'Save board' }));
    await waitFor(() => expect(updateBoard).toHaveBeenLastCalledWith('board_d', { name: 'Day-to-day 2' }));
    await userEvent.clear(panel.getByLabelText('Board name'));
    await userEvent.type(panel.getByLabelText('Board name'), 'Day-to-day');
    await userEvent.selectOptions(panel.getByLabelText('Room'), '');
    await userEvent.click(panel.getByRole('button', { name: 'Save board' }));
    await waitFor(() => expect(updateBoard).toHaveBeenLastCalledWith('board_d', { room_id: null }));
  });
});
