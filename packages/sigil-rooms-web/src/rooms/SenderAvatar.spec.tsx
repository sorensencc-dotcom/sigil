import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { agentGlyph, senderAvatarColor } from './avatar';
import { SenderAvatar } from './SenderAvatar';

describe('SenderAvatar', () => {
  it('draws an agent as a glyph with one cell per filled square and no letters', () => {
    const { container } = render(<SenderAvatar endpointId="ep_claude" name="Claude" kind="agent" />);
    const avatar = container.querySelector('.sender-avatar')!;
    expect(avatar).toHaveAttribute('data-sender-kind', 'agent');
    expect(avatar).toHaveAttribute('aria-hidden', 'true');
    expect(avatar).toHaveAttribute('data-color', String(senderAvatarColor('ep_claude')));
    expect(avatar.querySelectorAll('svg rect')).toHaveLength(agentGlyph('ep_claude').flat().filter(Boolean).length);
    expect(avatar.textContent).toBe('');
  });

  it('draws a person as initials from the name, not the id', () => {
    const { container } = render(<SenderAvatar endpointId="ep_7f3a" name="Dana Ruiz" kind="human" />);
    const avatar = container.querySelector('.sender-avatar')!;
    expect(avatar).toHaveTextContent('DR');
    expect(avatar).toHaveAttribute('data-sender-kind', 'human');
    expect(avatar.querySelector('svg')).toBeNull();
  });

  it('gives an unknown sender initials and no color', () => {
    const { container } = render(<SenderAvatar endpointId="ep_left" name="Left" kind="unknown" />);
    const avatar = container.querySelector('.sender-avatar')!;
    expect(avatar).toHaveTextContent('L');
    expect(avatar).not.toHaveAttribute('data-color');
  });
});
