import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Member } from '../api/types';
import { renderWithClient } from '../testUtils';
import { Composer } from './Composer';

const members: Member[] = [
  { endpoint_id: 'ep_claude', role: 'member', response_mode: 'joins', added_at: 't', invokable_by: 'members', owner_id: 'usr_a', display_name: 'Claude' },
];

function setCoarsePointer(coarse: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: coarse && query === '(pointer: coarse)', media: query, addEventListener() {}, removeEventListener() {} }));
}

afterEach(() => vi.unstubAllGlobals());

describe('Composer keyboard', () => {
  it('sends on Enter and clears the box', async () => {
    setCoarsePointer(false);
    const send = vi.fn();
    renderWithClient(<Composer send={send} disabledReason={null} />, {});
    await userEvent.type(screen.getByRole('textbox'), 'hello{Enter}');
    expect(send).toHaveBeenCalledWith('hello');
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('adds a new line on Shift+Enter and sends nothing', async () => {
    setCoarsePointer(false);
    const send = vi.fn();
    renderWithClient(<Composer send={send} disabledReason={null} />, {});
    await userEvent.type(screen.getByRole('textbox'), 'line one{Shift>}{Enter}{/Shift}line two');
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox')).toHaveValue('line one\nline two');
    await userEvent.type(screen.getByRole('textbox'), '{Enter}');
    expect(send).toHaveBeenCalledWith('line one\nline two');
  });

  it('does not send blank text on Enter', async () => {
    setCoarsePointer(false);
    const send = vi.fn();
    renderWithClient(<Composer send={send} disabledReason={null} />, {});
    await userEvent.type(screen.getByRole('textbox'), '   {Enter}');
    expect(send).not.toHaveBeenCalled();
  });

  it('picks the first suggested member on Enter while the mention list is open', async () => {
    setCoarsePointer(false);
    const send = vi.fn();
    renderWithClient(<Composer send={send} disabledReason={null} members={members} />, {});
    await userEvent.type(screen.getByRole('textbox'), 'hi @Cla');
    expect(screen.getByRole('listbox', { name: 'Room members' })).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox'), '{Enter}');
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox')).toHaveValue('hi @Claude ');
  });

  it('leaves Enter alone while an input method is composing', () => {
    setCoarsePointer(false);
    const send = vi.fn();
    renderWithClient(<Composer send={send} disabledReason={null} />, {});
    const box = screen.getByRole('textbox');
    fireEvent.change(box, { target: { value: 'こんにちは' } });
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps Enter as a new line on a touch screen, where Send sends', async () => {
    setCoarsePointer(true);
    const send = vi.fn();
    renderWithClient(<Composer send={send} disabledReason={null} />, {});
    await userEvent.type(screen.getByRole('textbox'), 'one{Enter}two');
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox')).toHaveValue('one\ntwo');
    expect(screen.getByRole('textbox')).not.toHaveAttribute('placeholder');
  });

  it('tells a keyboard user how Enter works', () => {
    setCoarsePointer(false);
    renderWithClient(<Composer send={vi.fn()} disabledReason={null} />, {});
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'Enter to send, Shift+Enter for a new line');
    expect(screen.getByRole('textbox')).toHaveAttribute('aria-keyshortcuts', 'Enter');
  });
});
