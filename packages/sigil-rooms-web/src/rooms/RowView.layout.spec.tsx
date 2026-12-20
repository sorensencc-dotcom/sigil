import { render, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { HistoryItem, Member } from '../api/types';
import { RowView } from './RowView';

// Flat rows (#266 follow-up): one avatar in its own column, the row's buttons in one floating
// toolbar, and the reply count outside it so it stays readable without hovering.

const members: Member[] = [
  { endpoint_id: 'ep_claude', role: 'member', response_mode: 'joins', added_at: 't', invokable_by: 'members', owner_id: 'usr_a', display_name: 'Claude' },
  { endpoint_id: 'ep_ada', role: 'member', response_mode: null, added_at: 't', invokable_by: 'members', owner_id: 'usr_a', display_name: 'Ada Lovelace' },
];

function row(sender: string) {
  const item: HistoryItem = {
    room_seq: '1',
    message_id: 'm1',
    canonical_bytes: 'c',
    envelope: { message_id: 'm1', message_type: 'room.message', sender: { endpoint_id: sender, owner_id: 'usr_a' }, body: { text: 'hi' }, created_at: '2026-10-12T00:00:00Z' },
  };
  return { key: 'm1', seq: 1n, item };
}

function renderRow(sender: string, replies = 0) {
  const { container } = render(
    <ul><RowView row={row(sender)} sender={null} members={members} replies={replies} onReply={() => {}} onInspect={() => {}} /></ul>,
  );
  return container.querySelector('li')!;
}

describe('RowView flat layout', () => {
  it('draws exactly one avatar, in the avatar column, and none inside the sender chip', () => {
    const li = renderRow('ep_claude');
    expect(li.querySelectorAll('.sender-avatar')).toHaveLength(1);
    expect(li.querySelector('.row-avatar > .sender-avatar')).toHaveAttribute('data-sender-kind', 'agent');
    expect(li.querySelector('.sender-chip .sender-avatar')).toBeNull();
    expect(li.firstElementChild).toHaveClass('row-avatar');
  });

  it('uses initials from the name for a person', () => {
    const li = renderRow('ep_ada');
    expect(li.querySelector('.row-avatar .sender-avatar')).toHaveTextContent('AL');
  });

  it('puts Reply, Envelope and More in one floating toolbar', () => {
    const li = renderRow('ep_ada');
    const toolbar = li.querySelector<HTMLElement>('.row-actions[data-floating]')!;
    expect(li.querySelectorAll('.row-actions')).toHaveLength(1);
    expect(within(toolbar).getByRole('button', { name: 'Reply' })).toBeInTheDocument();
    expect(within(toolbar).getByRole('button', { name: 'Envelope' })).toBeInTheDocument();
    expect(within(toolbar).getByText('More')).toBeInTheDocument();
  });

  it('keeps the reply count outside the toolbar, and leaves it out when there are no replies', () => {
    const withReplies = renderRow('ep_ada', 2);
    const count = within(withReplies).getByRole('button', { name: '2 replies' });
    expect(count).toHaveClass('row-replies');
    expect(count.closest('.row-actions')).toBeNull();
    const none = renderRow('ep_claude', 0);
    expect(none.querySelector('.row-replies')).toBeNull();
  });
});
