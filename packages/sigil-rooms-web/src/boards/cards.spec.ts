import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import type { Board, CardSummary } from '../api/types';
import { allCards, describeBoardError, fromLocalInput, orderBoards, sortCards, toLocalInput, wakeSentence } from './cards';

const board = (name: string) => ({ board_id: name, name }) as Board;
const card = (card_id: string, change_seq: number, due_at: string | null = null) => ({ card_id, change_seq, due_at }) as CardSummary;

describe('orderBoards', () => {
  it('puts Day-to-day first and keeps the relay order for the rest', () => {
    expect(orderBoards([board('Sigil'), board('Atlas'), board('Day-to-day')]).map((b) => b.name)).toEqual(['Day-to-day', 'Sigil', 'Atlas']);
  });
});

describe('sortCards', () => {
  it('puts the soonest due first, then the latest change', () => {
    const sorted = sortCards([card('old', 1), card('late', 2, '2027-02-01T00:00:00Z'), card('new', 9), card('soon', 3, '2027-01-01T00:00:00Z')]);
    expect(sorted.map((c) => c.card_id)).toEqual(['soon', 'late', 'new', 'old']);
  });
});

describe('allCards', () => {
  it('reads every page and keeps the latest copy of a card that changed between pages', async () => {
    const listCards = vi.fn(async (_board: string, since?: number) => since
      ? { items: [card('b', 3), card('a', 4)], has_more: false, next_changed_since: 4 }
      : { items: [card('a', 1), card('c', 2)], has_more: true, next_changed_since: 2 });
    const cards = await allCards({ listCards }, 'board_1');
    expect(cards.map((c) => [c.card_id, c.change_seq]).sort()).toEqual([['a', 4], ['b', 3], ['c', 2]]);
    expect(listCards).toHaveBeenNthCalledWith(2, 'board_1', 2);
  });

  it('stops if the relay claims more but does not move on', async () => {
    const listCards = vi.fn(async () => ({ items: [], has_more: true, next_changed_since: 0 }));
    expect(await allCards({ listCards }, 'board_1')).toEqual([]);
    expect(listCards).toHaveBeenCalledTimes(1);
  });
});

describe('describeBoardError', () => {
  it('uses the relay\'s own words, not the wording made for rooms', () => {
    expect(describeBoardError(new ApiError('ROUTE_NOT_AUTHORIZED', 403, 'Only the board owner can do this'))).toBe('Only the board owner can do this');
    expect(describeBoardError(new ApiError('EVIDENCE_REQUIRED', 409, 'Done needs an evidence link'))).toBe('Done needs an evidence link');
  });
  it('says what a version conflict means and that nothing was saved', () => {
    expect(describeBoardError(new ApiError('VERSION_CONFLICT', 409, 'The card is at version 4.'))).toMatch(/changed since you read it.*not saved/i);
  });
  it('explains a relay that has no board routes', () => {
    expect(describeBoardError(new ApiError('NOT_FOUND', 404, 'Not found'))).toBe('This relay does not serve boards yet.');
  });
});

describe('due date input', () => {
  it('survives a round trip through the local input format', () => {
    const iso = new Date(2027, 0, 5, 16, 30).toISOString();
    expect(toLocalInput(iso)).toBe('2027-01-05T16:30');
    expect(fromLocalInput(toLocalInput(iso))).toBe(iso);
    expect(toLocalInput(null)).toBe('');
    expect(fromLocalInput('')).toBeNull();
  });
});

describe('wakeSentence', () => {
  const wake = { wake_id: 'w', target_endpoint_id: 'ep_a', trigger: 'assignment' as const };
  it('never claims a refused wake was delivered', () => {
    expect(wakeSentence({ ...wake, status: 'sent', reason: null }, 'Codex')).toBe('Codex was asked in the board\'s room.');
    expect(wakeSentence({ ...wake, status: 'sent', channel: 'email', reason: null }, 'Torque')).toBe('Torque was notified by email.');
    expect(wakeSentence({ ...wake, status: 'pending', channel: 'email', reason: null }, 'Torque')).toBe('Torque will be notified by email.');
    expect(wakeSentence({ ...wake, status: 'refused', reason: 'board_has_no_room' }, 'Codex')).toBe('Codex was not woken: this board has no room.');
    expect(wakeSentence({ ...wake, status: 'refused', reason: 'notify_disabled' }, 'Codex')).toBe('Codex was not woken: notifications are turned off for this agent.');
    expect(wakeSentence({ ...wake, status: 'refused', reason: 'notify_rate_limited' }, 'Codex')).toBe('Codex was not woken: this agent reached its hourly notification limit.');
    expect(wakeSentence({ ...wake, status: 'failed', reason: 'new_reason' }, 'Codex')).toBe('Codex was not woken: new_reason.');
  });
});
