import { ApiError, type ApiClient } from '../api/client';
import type { Board, BoardWake, CardState, CardSummary } from '../api/types';

/** The columns, left to right. The relay's CARD_STATES in the same order (client.boards.spec.ts checks). */
export const COLUMNS: ReadonlyArray<{ state: CardState; label: string; kanban?: string }> = [
  { state: 'inbox', label: 'Inbox', kanban: 'Queued' },
  { state: 'needs_human', label: 'Needs human' },
  { state: 'in_progress', label: 'In progress', kanban: 'Running' },
  { state: 'blocked', label: 'Blocked', kanban: 'Blocked' },
  { state: 'done', label: 'Done', kanban: 'Completed' },
];

/** An open board asks the relay again this often: the live stream has no board frame. */
export const BOARD_POLL_MS = 30_000;

// A board has no kind field, so the everyday board is known by its name.
const isDayToDay = (board: Board) => /^day[- ]to[- ]day$/i.test(board.name.trim());
export const orderBoards = (boards: Board[]) => [...boards].sort((a, b) => Number(isDayToDay(b)) - Number(isDayToDay(a)));

export function sortCards<T extends Pick<CardSummary, 'due_at' | 'change_seq'>>(cards: T[]): T[] {
  const due = (card: T) => (card.due_at ? Date.parse(card.due_at) : Number.MAX_SAFE_INTEGER);
  return [...cards].sort((a, b) => due(a) - due(b) || b.change_seq - a.change_seq);
}

/** Every card on the board. Pages run by change_seq, so a card that changes mid-read comes twice; the later copy wins. */
export async function allCards(client: Pick<ApiClient, 'listCards'>, boardId: string): Promise<CardSummary[]> {
  const cards = new Map<string, CardSummary>();
  let since = 0;
  for (;;) {
    const page = await client.listCards(boardId, since);
    for (const card of page.items) cards.set(card.card_id, card);
    if (!page.has_more || page.next_changed_since <= since) return [...cards.values()];
    since = page.next_changed_since;
  }
}

export const isConflict = (error: unknown) => error instanceof ApiError && error.code === 'VERSION_CONFLICT';

/** The relay words its board refusals for people, so they show as sent. describeError's wording is about rooms. */
export function describeBoardError(error: unknown): string {
  if (isConflict(error)) return 'This card changed since you read it, so your change was not saved. Check the latest version, then try again.';
  if (error instanceof ApiError && error.code === 'NOT_FOUND') return 'This relay does not serve boards yet.';
  return error instanceof Error && error.message ? error.message : 'Something went wrong';
}

const WAKE_REASONS: Record<string, string> = {
  board_has_no_room: 'this board has no room',
  sender_not_in_room: "you are not in the board's room",
  target_not_invocable_in_room: "it cannot be asked in the board's room",
  notify_disabled: 'notifications are turned off for this agent',
  notify_not_configured: 'notifications are not configured for this agent',
  notify_rate_limited: 'this agent reached its hourly notification limit',
};

export function wakeSentence(wake: BoardWake, name: string): string {
  if (wake.status === 'pending') return `${name} will be notified by ${wake.channel ?? 'notify'}.`;
  if (wake.status === 'sent') {
    return wake.channel && wake.channel !== 'bridge'
      ? `${name} was notified by ${wake.channel}.`
      : `${name} was asked in the board's room.`;
  }
  const reason = wake.reason ?? wake.status;
  return `${name} was not woken: ${WAKE_REASONS[reason] ?? reason}.`;
}

/** ISO time to the value a datetime-local input takes, in the reader's time zone. */
export function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const at = new Date(iso);
  const two = (value: number) => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}T${two(at.getHours())}:${two(at.getMinutes())}`;
}
export const fromLocalInput = (value: string): string | null => (value ? new Date(value).toISOString() : null);

export function shortDate(iso: string, now: Date): string {
  const at = new Date(iso);
  return at.toLocaleDateString([], { month: 'short', day: 'numeric', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}
export const fullTime = (iso: string) => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
