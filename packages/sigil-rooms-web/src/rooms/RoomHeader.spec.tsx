import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { Member } from '../api/types';
import { renderWithClient } from '../testUtils';
import { RoomHeader } from './RoomHeader';

const members: Member[] = [
  { endpoint_id: 'ep_web', role: 'owner', response_mode: null, added_at: 't', invokable_by: 'owner', owner_id: null, display_name: 'ep_web' },
  { endpoint_id: 'ep_claude', role: 'member', response_mode: 'joins', added_at: 't', invokable_by: 'owner', owner_id: null, display_name: 'ep_claude' },
];
const listMembers = vi.fn(async () => members);

describe('RoomHeader', () => {
  it('shows the room purpose with the title', async () => {
    renderWithClient(<RoomHeader roomId="room_1" name="build" purpose="the build room" sender="ep_web" onGone={() => {}} />, { listMembers });
    expect(screen.getByText('the build room')).toBeInTheDocument();
    expect(await screen.findByText('2 members')).toBeInTheDocument();
  });
  it('shows rename and editable modes to a manager, and neither before the sender is known', async () => {
    const first = renderWithClient(<RoomHeader roomId="room_1" name="build" maxAgentTurns={6} sender="ep_web" onGone={() => {}} />, { listMembers });
    expect(await screen.findByRole('button', { name: 'Rename room' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Roster' }));
    const roster = await screen.findByRole('region', { name: 'Roster' });
    expect(screen.getByRole('banner')).not.toContainElement(roster);
    expect(await screen.findByLabelText('Wake rule for ep_claude')).toBeInTheDocument();
    expect(screen.getByText('Turn cap: 6 agent turns per thread.').tagName).toBe('P');
    first.unmount();
    renderWithClient(<RoomHeader roomId="room_1" name="build" sender={null} onGone={() => {}} />, { listMembers });
    await userEvent.click(screen.getByRole('button', { name: 'Roster' }));
    expect(await screen.findByText('ep_claude')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rename room' })).toBeNull();
    expect(screen.queryByLabelText('Wake rule for ep_claude')).toBeNull();
  });

  it('opens an honest trust summary for any room member', async () => {
    renderWithClient(<RoomHeader roomId="room_1" name="build" sender={null} onGone={() => {}} />, { listMembers });
    await userEvent.click(screen.getByRole('button', { name: 'Trust' }));
    const summary = screen.getByRole('region', { name: 'Room trust summary' });
    expect(summary).toHaveTextContent('What is signed');
    expect(summary).toHaveTextContent('What the relay can see');
    expect(summary).toHaveTextContent('check its signature in this browser');
    expect(summary).toHaveTextContent('relay-custodial key');
    expect(screen.getByRole('button', { name: 'Trust' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('shows member faces inside the Roster button without renaming it', async () => {
    renderWithClient(<RoomHeader roomId="room_1" name="build" sender="ep_web" onGone={() => {}} />, { listMembers });
    const roster = await screen.findByRole('button', { name: 'Roster' });
    await screen.findByText('2 members');
    const faces = roster.querySelectorAll('.avatar-stack .sender-avatar');
    expect(faces).toHaveLength(2);
    expect(roster.querySelector('.avatar-stack')).toHaveAttribute('aria-hidden', 'true');
    expect(roster.querySelector('.sender-avatar[data-sender-kind="agent"] svg')).not.toBeNull();
  });

  it('keeps Stop out of the header', async () => {
    renderWithClient(<RoomHeader roomId="room_1" name="build" sender="ep_web" onGone={() => {}} />, { listMembers });
    expect(await screen.findByRole('button', { name: 'Roster' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });
});
