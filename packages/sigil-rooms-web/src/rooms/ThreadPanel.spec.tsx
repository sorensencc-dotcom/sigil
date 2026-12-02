import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { HistoryItem, Member } from '../api/types';
import { renderWithClient } from '../testUtils';
import { ThreadPanel } from './ThreadPanel';

function msg(seq: number, id: string, text: string, root?: string): HistoryItem {
  return {
    room_seq: String(seq), message_id: id, canonical_bytes: 'b',
    envelope: { message_id: id, message_type: 'room.message', sender: { endpoint_id: 'ep_a', owner_id: 'u' }, body: { text, ...(root ? { thread_root_id: root } : {}) }, created_at: 't' },
  };
}

function panel(items: HistoryItem[], extra: Partial<Parameters<typeof ThreadPanel>[0]> = {}) {
  const history = vi.fn(async () => ({ code: 'OK', items, next_after_seq: '9' }));
  const onSend = vi.fn();
  renderWithClient(<ThreadPanel roomId="room_1" rootId="m1" pending={[]} onSend={onSend} onClose={() => {}} disabledReason={null} {...extra} />, { history });
  return { onSend };
}

function holdRequested(seq: number, held: string): HistoryItem {
  const id = `e${seq}`;
  return {
    room_seq: String(seq), message_id: id, canonical_bytes: 'b',
    envelope: { message_id: id, message_type: 'room.event', sender: { endpoint_id: 'ep_relay_system', owner_id: 'relay_system' }, body: { kind: 'approval_requested', endpoint_ids: ['ep_a'], held_message_id: held, reason: 'payments.send' }, created_at: 't' },
  };
}

describe('ThreadPanel', () => {
  it('marks a reply held by a pending approval as held, as the timeline does', async () => {
    const items = [msg(1, 'm1', 'root text'), msg(2, 'm2', 'held reply', 'm1'), holdRequested(3, 'm2')];
    const history = vi.fn(async () => ({ code: 'OK', items, next_after_seq: '3' }));
    const listApprovals = vi.fn(async () => [{ approver_name: 'Chris', approval_url: null, message_id: 'm2', sender_endpoint_id: 'ep_a', expires_at: new Date(Date.now() + 300_000).toISOString() }]);
    renderWithClient(<ThreadPanel roomId="room_1" rootId="m1" pending={[]} onSend={() => {}} onClose={() => {}} disabledReason={null} />, { history, listApprovals });
    const reply = (await screen.findByText('held reply')).closest('li')!;
    expect(await within(reply).findByText('Held for approval')).toBeInTheDocument();
  });

  it('leaves a reply unmarked as held once its hold has an outcome', async () => {
    const outcome: HistoryItem = { ...holdRequested(4, 'm2'), message_id: 'e4' };
    outcome.envelope = { ...outcome.envelope, message_id: 'e4', body: { ...outcome.envelope.body, kind: 'approval_granted' } };
    const items = [msg(1, 'm1', 'root text'), msg(2, 'm2', 'held reply', 'm1'), holdRequested(3, 'm2'), outcome];
    const history = vi.fn(async () => ({ code: 'OK', items, next_after_seq: '4' }));
    renderWithClient(<ThreadPanel roomId="room_1" rootId="m1" pending={[]} onSend={() => {}} onClose={() => {}} disabledReason={null} />, { history, listApprovals: async () => [] });
    expect(await screen.findByText('held reply')).toBeInTheDocument();
    expect(screen.queryByText('Held for approval')).toBeNull();
  });

  it('shows the root and its replies, a depth-2 reply included', async () => {
    panel([msg(1, 'm1', 'root text'), msg(2, 'm2', 'first reply', 'm1'), msg(3, 'm3', 'nested reply', 'm2'), msg(4, 'm4', 'other thread')]);
    expect(await screen.findByText('root text')).toBeInTheDocument();
    expect(screen.getByText('first reply')).toBeInTheDocument();
    expect(screen.getByText('nested reply')).toBeInTheDocument();
    expect(screen.queryByText('other thread')).toBeNull();
  });

  it('lets the thread root open its envelope in the shared drawer', async () => {
    const onInspect = vi.fn();
    panel([msg(1, 'm1', 'root text')], { onInspect });
    await userEvent.click(await screen.findByRole('button', { name: 'Envelope' }));
    expect(onInspect).toHaveBeenCalledWith(expect.objectContaining({ message_id: 'm1' }));
  });

  it('shows a placeholder when the root is not loaded and keeps the reply', async () => {
    panel([msg(5, 'm5', 'orphan reply', 'm1')]);
    expect(await screen.findByText('orphan reply')).toBeInTheDocument();
    expect(screen.getByText('Original message not loaded')).toBeInTheDocument();
  });

  it('renders contact names in the root, reply, and sender label', async () => {
    const items = [msg(1, 'm1', 'root @ep_a'), msg(2, 'm2', 'reply @ep_a', 'm1')];
    panel(items, { nameFor: (id: string) => id === 'ep_a' ? 'Contact A' : id });
    expect(await screen.findByText('root @Contact A')).toBeInTheDocument();
    expect(screen.getByText('reply @Contact A')).toBeInTheDocument();
    // One sender label on the root, one on the reply.
    expect(screen.getAllByText('Contact A')).toHaveLength(2);
  });

  it('shows a sender chip with the acting-for line on the thread root', async () => {
    const members: Member[] = [
      { endpoint_id: 'ep_a', role: 'member', response_mode: 'joins', added_at: 't', invokable_by: 'owner', owner_id: 'u', display_name: 'Bot A' },
      { endpoint_id: 'ep_h', role: 'owner', response_mode: null, added_at: 't', invokable_by: 'owner', owner_id: 'u', display_name: 'Hana' },
    ];
    panel([msg(1, 'm1', 'root text')], { members });
    expect(await screen.findByText('root text')).toBeInTheDocument();
    expect(screen.getByText('Bot A')).toHaveClass('sender');
    expect(screen.getByText('Agent')).toBeInTheDocument();
    expect(screen.getByText('acting for Hana')).toBeInTheDocument();
  });

  it('sends a reply through onSend and shows a failed pending reply for this thread only', async () => {
    const pending = [
      { idempotencyKey: 'k1', text: 'in this thread', status: 'failed' as const, error: 'boom', threadRootId: 'm1' },
      { idempotencyKey: 'k2', text: 'in another thread', status: 'sending' as const, threadRootId: 'm9' },
    ];
    const { onSend } = panel([msg(1, 'm1', 'root text')], { pending });
    expect(await screen.findByText('in this thread')).toBeInTheDocument();
    expect(screen.queryByText('in another thread')).toBeNull();
    await userEvent.type(screen.getByLabelText('Reply in thread'), 'my reply');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSend).toHaveBeenCalledWith('my reply');
  });
});
