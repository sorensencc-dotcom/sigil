import { act, fireEvent, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type ApiClient } from '../api/client';
import type { Member } from '../api/types';
import { TestAuthProvider } from '../auth/AuthContext';
import { getSender } from '../auth/tokenStore';
import { renderWithClient } from '../testUtils';
import { Composer } from './Composer';
import { useSend } from './useSend';

function wrapper(client: Partial<ApiClient>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <TestAuthProvider client={client as ApiClient}>{children}</TestAuthProvider>
    </QueryClientProvider>
  );
}

const emptyHistory = async () => ({ code: 'OK', items: [], next_after_seq: '0' });

describe('sending an expired attachment', () => {
  it('fails the row with the relay message, keeps the text, and offers no retry', async () => {
    const message = 'An attachment is not available. Unsent uploads expire. Attach the file again and resend.';
    const sendMessage = vi.fn().mockRejectedValue(new ApiError('ATTACHMENT_NOT_FOUND', 400, message));
    const { result } = renderHook(() => useSend('room_1'), { wrapper: wrapper({ sendMessage }) });
    const attachment = { attachment_id: 'att_1', media_type: 'image/png', bytes: 2, sha256: 'd'.repeat(64) };
    act(() => result.current.send('with a file', undefined, [attachment]));
    await waitFor(() => expect(result.current.pending[0]?.status).toBe('failed'));
    expect(result.current.pending[0]).toMatchObject({ text: 'with a file', error: message, retryable: false });
  });
});

describe('Composer', () => {
  it('sends the typed text and clears the box', async () => {
    const send = vi.fn();
    renderWithClient(<Composer send={send} disabledReason={null} />, {});
    await userEvent.type(screen.getByRole('textbox'), 'hello');
    await userEvent.click(screen.getByRole('button', { name: /send/i }));
    expect(send).toHaveBeenCalledWith('hello');
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('ignores blank text', async () => {
    const send = vi.fn();
    renderWithClient(<Composer send={send} disabledReason={null} />, {});
    await userEvent.type(screen.getByRole('textbox'), '   ');
    await userEvent.click(screen.getByRole('button', { name: /send/i }));
    expect(send).not.toHaveBeenCalled();
  });

  it('is disabled with a reason', () => {
    renderWithClient(<Composer send={() => {}} disabledReason="Sending is not configured." />, {});
    expect(screen.getByRole('textbox')).toBeDisabled();
    expect(screen.getByText('Sending is not configured.')).toBeInTheDocument();
  });

  it('offers room members by name and inserts the selected name', async () => {
    const send = vi.fn();
    const members: Member[] = [
      { endpoint_id: 'ep_ada', role: 'member', response_mode: null, added_at: 't', invokable_by: 'owner', owner_id: null, display_name: 'Ada' },
    ];
    renderWithClient(<Composer send={send} disabledReason={null} members={members} />, {});
    await userEvent.type(screen.getByRole('textbox'), '@Ad');
    await userEvent.click(screen.getByRole('option', { name: 'Mention Ada' }));
    expect(screen.getByRole('textbox')).toHaveValue('@Ada ');
    await userEvent.click(screen.getByRole('button', { name: /send/i }));
    expect(send).toHaveBeenCalledWith('@Ada');
  });

  it('names who is posting and does not name a signing key', () => {
    renderWithClient(<Composer send={() => {}} disabledReason={null} postingAs="Ada" />, {});
    expect(screen.getByText('Posting as Ada')).toBeInTheDocument();
    expect(screen.queryByText(/signed by/i)).toBeNull();
  });

  it('inserts @ and lists members', async () => {
    const members: Member[] = [
      { endpoint_id: 'ep_ada', role: 'member', response_mode: null, added_at: 't', invokable_by: 'owner', owner_id: null, display_name: 'Ada' },
    ];
    renderWithClient(<Composer send={() => {}} disabledReason={null} members={members} />, {});
    await userEvent.click(screen.getByRole('button', { name: 'Mention someone' }));
    expect(screen.getByRole('textbox')).toHaveValue('@');
    expect(screen.getByRole('option', { name: 'Mention Ada' })).toBeInTheDocument();
  });
});

describe('useSend', () => {
  beforeEach(() => sessionStorage.clear());

  it('adds a sending row, then records message_id and the sender on success', async () => {
    const sendMessage = vi.fn(async () => ({ code: 'OK', message_id: 'm9', room_seq: '9' }));
    const historyBefore = vi.fn(async () => ({
      code: 'OK', next_after_seq: '9', next_before_seq: null, has_older: false,
      items: [{ room_seq: '9', message_id: 'm9', canonical_bytes: 'b', envelope: { message_id: 'm9', message_type: 'room.message', sender: { endpoint_id: 'ep_web', owner_id: 'u' }, body: { text: 'hi' }, created_at: 't' } }],
    }));
    const { result } = renderHook(() => useSend('room_1'), { wrapper: wrapper({ sendMessage, historyBefore }) });
    act(() => result.current.send('hi'));
    expect(result.current.pending[0]).toMatchObject({ text: 'hi', status: 'sending' });
    await waitFor(() => expect(result.current.pending[0]?.messageId).toBe('m9'));
    await waitFor(() => expect(getSender()).toBe('ep_web'));
  });

  it('marks the row failed and retries with the same idempotency key', async () => {
    const sendMessage = vi.fn()
      .mockRejectedValueOnce(new ApiError('NETWORK', 0, 'offline'))
      .mockResolvedValueOnce({ code: 'OK', message_id: 'm1', room_seq: '1' });
    const history = vi.fn(emptyHistory);
    const { result } = renderHook(() => useSend('room_1'), { wrapper: wrapper({ sendMessage, history }) });
    act(() => result.current.send('hi'));
    await waitFor(() => expect(result.current.pending[0]?.status).toBe('failed'));
    expect(result.current.pending[0]?.retryable).toBe(true);
    const key = result.current.pending[0]!.idempotencyKey;
    act(() => result.current.retry(key));
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    expect(sendMessage.mock.calls[0]![2]).toBe(sendMessage.mock.calls[1]![2]);
    expect(sendMessage.mock.calls[1]![2]).toBe(key);
  });

  it('treats a 200 replay like a 201', async () => {
    const sendMessage = vi.fn(async () => ({ code: 'OK', message_id: 'm2', room_seq: '2' }));
    const history = vi.fn(emptyHistory);
    const { result } = renderHook(() => useSend('room_1'), { wrapper: wrapper({ sendMessage, history }) });
    act(() => result.current.send('again'));
    await waitFor(() => expect(result.current.pending[0]?.messageId).toBe('m2'));
  });

  it('keeps the relay message on a 400 and marks it not retryable', async () => {
    const sendMessage = vi.fn(async () => { throw new ApiError('INVALID_ENVELOPE', 400, 'text too long'); });
    const { result } = renderHook(() => useSend('room_1'), { wrapper: wrapper({ sendMessage }) });
    act(() => result.current.send('x'));
    await waitFor(() => expect(result.current.pending[0]).toMatchObject({ status: 'failed', error: 'text too long', retryable: false }));
  });

  it('marks a 403 NO_SIGNING_KEY not retryable but a 403 with another code retryable', async () => {
    const sendMessage = vi.fn()
      .mockRejectedValueOnce(new ApiError('NO_SIGNING_KEY', 403, 'no key'))
      .mockRejectedValueOnce(new ApiError('FORBIDDEN', 403, 'nope'));
    const { result } = renderHook(() => useSend('room_1'), { wrapper: wrapper({ sendMessage }) });
    act(() => result.current.send('a'));
    act(() => result.current.send('b'));
    await waitFor(() => expect(result.current.pending.every((row) => row.status === 'failed')).toBe(true));
    expect(result.current.pending.find((row) => row.text === 'a')?.retryable).toBe(false);
    expect(result.current.pending.find((row) => row.text === 'b')?.retryable).toBe(true);
  });

  it('does not mark an accepted message failed when the history refetch fails', async () => {
    const sendMessage = vi.fn(async () => ({ code: 'OK', message_id: 'm3', room_seq: '3' }));
    const historyBefore = vi.fn(async () => { throw new ApiError('NETWORK', 0, 'offline'); });
    const { result } = renderHook(() => useSend('room_1'), { wrapper: wrapper({ sendMessage, historyBefore }) });
    act(() => result.current.send('ok'));
    await waitFor(() => expect(historyBefore).toHaveBeenCalled());
    await waitFor(() => expect(result.current.pending[0]?.messageId).toBe('m3'));
    expect(result.current.pending[0]?.status).toBe('sending');
    expect(result.current.sendError).toBeNull();
  });

  it('clears sendError once a retry succeeds', async () => {
    const sendMessage = vi.fn()
      .mockRejectedValueOnce(new ApiError('NETWORK', 0, 'offline'))
      .mockResolvedValueOnce({ code: 'OK', message_id: 'm5', room_seq: '5' });
    const history = vi.fn(emptyHistory);
    const { result } = renderHook(() => useSend('room_1'), { wrapper: wrapper({ sendMessage, history }) });
    act(() => result.current.send('hi'));
    await waitFor(() => expect(result.current.sendError).not.toBeNull());
    act(() => result.current.retry(result.current.pending[0]!.idempotencyKey));
    await waitFor(() => expect(result.current.pending[0]?.messageId).toBe('m5'));
    expect(result.current.sendError).toBeNull();
  });

  it('keeps pending rows per room', async () => {
    const sendMessage = vi.fn(async () => ({ code: 'OK', message_id: 'm4', room_seq: '4' }));
    const history = vi.fn(emptyHistory);
    const { result, rerender } = renderHook(({ room }) => useSend(room), { wrapper: wrapper({ sendMessage, history }), initialProps: { room: 'room_1' } });
    act(() => result.current.send('in one'));
    rerender({ room: 'room_2' });
    expect(result.current.pending).toEqual([]);
    rerender({ room: 'room_1' });
    expect(result.current.pending).toHaveLength(1);
  });
});

describe('useSend ordering and unavailable rows', () => {
  beforeEach(() => sessionStorage.clear());

  it('cancels the in-flight history fetch before the post-send refetch', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const cancel = vi.spyOn(queryClient, 'cancelQueries');
    const fetchQuery = vi.spyOn(queryClient, 'fetchQuery');
    const sendMessage = vi.fn(async () => ({ code: 'OK', message_id: 'm7', room_seq: '7' }));
    const history = vi.fn(emptyHistory);
    const wrap = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TestAuthProvider client={{ sendMessage, history } as unknown as ApiClient}>{children}</TestAuthProvider>
      </QueryClientProvider>
    );
    const { result } = renderHook(() => useSend('room_1'), { wrapper: wrap });
    act(() => result.current.send('hi'));
    await waitFor(() => expect(fetchQuery).toHaveBeenCalled());
    expect(cancel).toHaveBeenCalledWith({ queryKey: ['room', 'room_1', 'messages'] });
    expect(cancel.mock.invocationCallOrder[0]!).toBeLessThan(fetchQuery.mock.invocationCallOrder[0]!);
  });

  it('marks a 503 ROOM_SEND_UNAVAILABLE not retryable', async () => {
    const sendMessage = vi.fn(async () => { throw new ApiError('ROOM_SEND_UNAVAILABLE', 503, 'unavailable'); });
    const { result } = renderHook(() => useSend('room_1'), { wrapper: wrapper({ sendMessage }) });
    act(() => result.current.send('x'));
    await waitFor(() => expect(result.current.pending[0]).toMatchObject({ status: 'failed', retryable: false }));
  });
});

describe('Composer recipient preview', () => {
  const me: Member = { endpoint_id: 'ep_me', role: 'owner', response_mode: null, added_at: 't', invokable_by: 'owner', owner_id: 'hu_me', display_name: 'Me' };
  const router: Member = { endpoint_id: 'ep_router', role: 'member', response_mode: 'router', added_at: 't', invokable_by: 'owner', owner_id: 'hu_me', display_name: 'Router' };
  const ada: Member = { endpoint_id: 'ep_ada', role: 'member', response_mode: 'joins', added_at: 't', invokable_by: 'owner', owner_id: 'hu_me', display_name: 'Ada' };
  const quiet: Member = { endpoint_id: 'ep_quiet', role: 'member', response_mode: 'mentions_only', added_at: 't', invokable_by: 'members', owner_id: 'hu_me', display_name: 'Quiet' };
  const members = [me, router, ada, quiet];

  it('names the mentioned agent that will wake and why the others will not', async () => {
    renderWithClient(<Composer send={() => {}} disabledReason={null} members={members} viewer="ep_me" />, {});
    await userEvent.type(screen.getByRole('textbox'), '@Quiet look');
    expect(screen.getByText('Will wake: Quiet')).toBeInTheDocument();
    expect(screen.getByText("Won't wake: Ada (not mentioned)")).toBeInTheDocument();
    expect(screen.queryByText(/router decides/i)).not.toBeInTheDocument();
  });

  it('words a plain message in a router room as a prediction, never as a certain wake', async () => {
    renderWithClient(<Composer send={() => {}} disabledReason={null} members={members} viewer="ep_me" />, {});
    await userEvent.type(screen.getByRole('textbox'), 'who can help?');
    expect(screen.getByText('The router decides. It may wake Ada.')).toBeInTheDocument();
    expect(screen.getByText("Won't wake: Quiet (not mentioned)")).toBeInTheDocument();
    expect(screen.queryByText(/will wake/i)).not.toBeInTheDocument();
  });

  it('does not claim an owner-only router will decide before the viewer is known', async () => {
    renderWithClient(<Composer send={() => {}} disabledReason={null} members={members} />, {});
    await userEvent.type(screen.getByRole('textbox'), 'who can help?');
    expect(screen.queryByText(/router decides/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Who this message wakes')).not.toBeInTheDocument();
  });

  it('labels owner-only joins agents as conditional instead of router candidates', async () => {
    const sharedRouter = { ...router, invokable_by: 'members' as const };
    renderWithClient(<Composer send={() => {}} disabledReason={null} members={[me, sharedRouter, ada]} />, {});
    await userEvent.type(screen.getByRole('textbox'), 'who can help?');
    expect(screen.getByText('The router may also consider these agents if you own them: Ada.')).toBeInTheDocument();
    expect(screen.queryByText('The router decides. It may wake Ada.')).not.toBeInTheDocument();
  });

  it('shows nothing before text is typed or while members are unknown', async () => {
    const { unmount } = renderWithClient(<Composer send={() => {}} disabledReason={null} members={members} viewer="ep_me" />, {});
    expect(screen.queryByLabelText('Who this message wakes')).not.toBeInTheDocument();
    unmount();
    renderWithClient(<Composer send={() => {}} disabledReason={null} viewer="ep_me" />, {});
    await userEvent.type(screen.getByRole('textbox'), 'hello');
    expect(screen.queryByLabelText('Who this message wakes')).not.toBeInTheDocument();
  });
});

describe('Composer attachments (#276)', () => {
  it('uploads a selected file, shows it pending, and sends without text', async () => {
    const ref = { attachment_id: 'att_1', media_type: 'image/png', bytes: 4, sha256: 'c'.repeat(64) };
    const uploadAttachment = vi.fn(async () => ref);
    const send = vi.fn();
    renderWithClient(<Composer roomId="room_1" send={send} disabledReason={null} />, { uploadAttachment });

    const file = new File([new Uint8Array([1, 2, 3, 4])], 'shot.png', { type: 'image/png' });
    await userEvent.upload(screen.getByLabelText('Choose attachment'), file);

    await waitFor(() => expect(uploadAttachment).toHaveBeenCalledWith('room_1', file, 'image/png'));
    expect(screen.getByText('shot.png')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(send).toHaveBeenCalledWith('', [ref]);
    expect(screen.queryByText('shot.png')).not.toBeInTheDocument();
  });

  it('disables Send while uploading and shows upload or validation errors inline', async () => {
    let finishUpload!: (ref: { attachment_id: string; media_type: string; bytes: number; sha256: string }) => void;
    const uploadAttachment = vi
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => { finishUpload = resolve; }))
      .mockRejectedValueOnce(new ApiError('ROOM_QUOTA', 413, 'Room attachment limit (100 MB) reached.'));
    const send = vi.fn();
    renderWithClient(<Composer roomId="room_1" send={send} disabledReason={null} />, { uploadAttachment });

    const good = new File([new Uint8Array([1, 2])], 'first.png', { type: 'image/png' });
    await userEvent.upload(screen.getByLabelText('Choose attachment'), good);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

    finishUpload({ attachment_id: 'att_1', media_type: 'image/png', bytes: 2, sha256: 'd'.repeat(64) });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled());

    const second = new File([new Uint8Array([3, 4])], 'second.pdf', { type: 'application/pdf' });
    await userEvent.upload(screen.getByLabelText('Choose attachment'), second);
    await waitFor(() => expect(screen.getByText('Room attachment limit (100 MB) reached.')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Remove second.pdf' }));
    expect(screen.queryByText('second.pdf')).not.toBeInTheDocument();

    const badType = new File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' });
    const input = screen.getByLabelText('Choose attachment');
    fireEvent.change(input, { target: { files: [badType] } });
    expect(screen.getByText('Unsupported file type. Allowed: PNG, JPEG, WebP, GIF, PDF.')).toBeInTheDocument();
  });

  it('discards a removed upload, including one removed before the relay answered', async () => {
    const ref = (id: string) => ({ attachment_id: id, media_type: 'image/png', bytes: 2, sha256: 'd'.repeat(64) });
    let finishUpload!: (value: ReturnType<typeof ref>) => void;
    const uploadAttachment = vi
      .fn()
      .mockResolvedValueOnce(ref('att_ready'))
      .mockImplementationOnce(() => new Promise((resolve) => { finishUpload = resolve; }));
    const discardAttachment = vi.fn(async () => {});
    renderWithClient(<Composer roomId="room_1" send={() => {}} disabledReason={null} />, { uploadAttachment, discardAttachment });
    const file = (name: string) => new File([new Uint8Array([1, 2])], name, { type: 'image/png' });

    await userEvent.upload(screen.getByLabelText('Choose attachment'), file('ready.png'));
    await waitFor(() => expect(screen.queryByText('Uploading…')).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: 'Remove ready.png' }));
    expect(discardAttachment).toHaveBeenCalledWith('room_1', 'att_ready');

    await userEvent.upload(screen.getByLabelText('Choose attachment'), file('slow.png'));
    await userEvent.click(screen.getByRole('button', { name: 'Remove slow.png' }));
    await act(async () => finishUpload(ref('att_slow')));
    expect(discardAttachment).toHaveBeenCalledWith('room_1', 'att_slow');
    expect(screen.queryByText('slow.png')).not.toBeInTheDocument();
  });

  it('discards unsent uploads when the composer goes away, including one still uploading', async () => {
    const ref = (id: string) => ({ attachment_id: id, media_type: 'image/png', bytes: 2, sha256: 'e'.repeat(64) });
    let finishUpload!: (value: ReturnType<typeof ref>) => void;
    const uploadAttachment = vi
      .fn()
      .mockResolvedValueOnce(ref('att_left'))
      .mockImplementationOnce(() => new Promise((resolve) => { finishUpload = resolve; }));
    const discardAttachment = vi.fn(async () => {});
    const { unmount } = renderWithClient(<Composer roomId="room_1" send={() => {}} disabledReason={null} />, { uploadAttachment, discardAttachment });
    const file = (name: string) => new File([new Uint8Array([1, 2])], name, { type: 'image/png' });

    await userEvent.upload(screen.getByLabelText('Choose attachment'), file('left.png'));
    await waitFor(() => expect(screen.queryByText('Uploading…')).not.toBeInTheDocument());
    await userEvent.upload(screen.getByLabelText('Choose attachment'), file('slow.png'));
    unmount();
    expect(discardAttachment).toHaveBeenCalledWith('room_1', 'att_left');
    await act(async () => finishUpload(ref('att_slow')));
    expect(discardAttachment).toHaveBeenCalledWith('room_1', 'att_slow');
  });

  it('does not discard files that were sent', async () => {
    const ref = { attachment_id: 'att_sent', media_type: 'image/png', bytes: 2, sha256: 'f'.repeat(64) };
    const discardAttachment = vi.fn(async () => {});
    const send = vi.fn();
    const { unmount } = renderWithClient(<Composer roomId="room_1" send={send} disabledReason={null} />, { uploadAttachment: vi.fn(async () => ref), discardAttachment });
    await userEvent.upload(screen.getByLabelText('Choose attachment'), new File([new Uint8Array([1, 2])], 'sent.png', { type: 'image/png' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(send).toHaveBeenCalledWith('', [ref]);
    unmount();
    expect(discardAttachment).not.toHaveBeenCalled();
  });

  it('keeps a failed file visible after sending the rest, so it is not dropped silently', async () => {
    const send = vi.fn();
    renderWithClient(<Composer roomId="room_1" send={send} disabledReason={null} />, { uploadAttachment: vi.fn() });
    fireEvent.change(screen.getByLabelText('Choose attachment'), { target: { files: [new File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' })] } });
    await userEvent.type(screen.getByRole('textbox'), 'hello');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(send).toHaveBeenCalledWith('hello');
    expect(screen.getByText('bad.svg')).toBeInTheDocument();
  });

  it('takes over file drags only, and never lets a dropped file navigate away', () => {
    const uploadAttachment = vi.fn();
    const { unmount } = renderWithClient(<Composer roomId="room_1" send={() => {}} disabledReason={null} />, { uploadAttachment });
    const text = { dataTransfer: { types: ['text/plain'], files: [] } };
    const files = { dataTransfer: { types: ['Files'], files: [new File(['x'], 'a.png', { type: 'image/png' })] } };
    // fireEvent returns false when the handler called preventDefault.
    expect(fireEvent.dragOver(screen.getByRole('textbox'), text)).toBe(true);
    expect(fireEvent.drop(screen.getByRole('textbox'), text)).toBe(true);
    unmount();
    renderWithClient(<Composer roomId="room_1" send={() => {}} disabledReason="Removed." />, { uploadAttachment });
    expect(fireEvent.dragOver(screen.getByRole('textbox'), files)).toBe(false);
    expect(fireEvent.drop(screen.getByRole('textbox'), files)).toBe(false);
    expect(uploadAttachment).not.toHaveBeenCalled();
  });
});
