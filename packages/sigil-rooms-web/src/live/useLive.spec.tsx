import type { ReactNode } from 'react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../api/client';

const sockets = vi.hoisted(
  () => [] as Array<{ onFrame: (f: unknown) => void; onStatus: (s: 'live' | 'off') => void; onReconnect: () => void; resume?: boolean; stopped?: boolean }>,
);
vi.mock('./socket', () => ({
  LiveSocket: class {
    constructor(private options: (typeof sockets)[number]) { sockets.push(options); }
    start() {}
    stop() { this.options.stopped = true; }
  },
}));

// Reset the module graph so useLive.ts binds to the mocked ./socket even when an earlier spec in
// the same non-isolated worker already loaded App.tsx -> useLive.ts with the real LiveSocket.
vi.resetModules();
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { act, cleanup, renderHook, waitFor } = await import('@testing-library/react');
const { TestAuthProvider } = await import('../auth/AuthContext');
const { useLive } = await import('./useLive');

const fakeClient = { wsTicket: async () => ({ code: 'OK', ticket: 't', expires_at: 'e' }) } as unknown as ApiClient;

describe('useLive', () => {
  beforeEach(() => { sockets.length = 0; });
  // Nested afterEach runs before the setupTests hook, which is bound to the pre-reset Testing Library.
  afterEach(() => { cleanup(); });
  afterAll(() => {
    vi.doUnmock('./socket');
    vi.resetModules();
  });

  function setup() {
    const queryClient = new QueryClient();
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    const cancel = vi.spyOn(queryClient, 'cancelQueries');
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TestAuthProvider client={fakeClient}>{children}</TestAuthProvider>
      </QueryClientProvider>
    );
    return { spy, cancel, ...renderHook(() => useLive(), { wrapper }) };
  }

  it('invalidates the room history on a messages frame', async () => {
    const { spy } = setup();
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0]!.onFrame({ type: 'room.updated', room_id: 'room_1', room_seq: '3', changed: 'messages' });
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ queryKey: ['room', 'room_1', 'messages'] }));
    expect(spy).toHaveBeenCalledWith({ queryKey: ['room', 'room_1', 'invocations'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['room', 'room_1', 'preview'] });
  });

  it('cancels in-flight history fetches before invalidating on a messages frame', async () => {
    const { spy, cancel } = setup();
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0]!.onFrame({ type: 'room.updated', room_id: 'room_1', room_seq: '3', changed: 'messages' });
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ queryKey: ['room', 'room_1', 'messages'] }));
    expect(cancel).toHaveBeenCalledWith({ queryKey: ['room', 'room_1', 'messages'] });
    const messageInvalidation = spy.mock.calls.findIndex(([args]) => args?.queryKey?.[2] === 'messages');
    expect(cancel.mock.invocationCallOrder[0]!).toBeLessThan(spy.mock.invocationCallOrder[messageInvalidation]!);
  });

  it('still invalidates when cancelQueries rejects', async () => {
    const { spy, cancel } = setup();
    cancel.mockRejectedValueOnce(new Error('boom'));
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0]!.onFrame({ type: 'room.updated', room_id: 'room_1', room_seq: '3', changed: 'messages' });
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ queryKey: ['room', 'room_1', 'messages'] }));
  });

  it('invalidates the room list and the roster on a members frame', async () => {
    const { spy } = setup();
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0]!.onFrame({ type: 'room.updated', room_id: 'room_1', changed: 'members' });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['rooms'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['room', 'room_1', 'members'] });
  });

  it('invalidates the join request queue and the own requests on a join_requests frame', async () => {
    const { spy } = setup();
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0]!.onFrame({ type: 'room.updated', room_id: 'room_1', changed: 'join_requests' });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['room', 'room_1', 'join-requests'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['join-requests'] });
    expect(spy).not.toHaveBeenCalledWith({ queryKey: ['room', 'room_1', 'messages'] });
  });

  it('refetches only the room approvals on an approvals frame (#269)', async () => {
    const { spy } = setup();
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0]!.onFrame({ type: 'room.updated', room_id: 'room_1', changed: 'approvals' });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['room', 'room_1', 'approvals'] });
    expect(spy).not.toHaveBeenCalledWith({ queryKey: ['room', 'room_1', 'messages'] });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('invalidates only the room list on a room frame', async () => {
    const { spy } = setup();
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0]!.onFrame({ type: 'room.updated', room_id: 'room_1', changed: 'room' });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['rooms'] });
    expect(spy).not.toHaveBeenCalledWith({ queryKey: ['room', 'room_1', 'messages'] });
    expect(spy).not.toHaveBeenCalledWith({ queryKey: ['room', 'room_1', 'members'] });
  });

  it('opens a new stream for a new session, and has it catch up on what it missed', async () => {
    const queryClient = new QueryClient();
    let sessionEpoch = 0;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TestAuthProvider client={fakeClient} sessionEpoch={sessionEpoch}>{children}</TestAuthProvider>
      </QueryClientProvider>
    );
    const { rerender } = renderHook(() => useLive(), { wrapper });
    rerender();
    expect(sockets.map(({ resume, stopped }) => ({ resume, stopped }))).toEqual([{ resume: false, stopped: undefined }]);
    sessionEpoch = 1;
    rerender();
    expect(sockets.map(({ resume, stopped }) => ({ resume, stopped }))).toEqual([{ resume: false, stopped: true }, { resume: true, stopped: undefined }]);
  });

  it('invalidates everything after a reconnect and reports status', async () => {
    const { spy, result } = setup();
    await waitFor(() => expect(sockets.length).toBe(1));
    act(() => sockets[0]!.onStatus('live'));
    await waitFor(() => expect(result.current).toBe('live'));
    sockets[0]!.onReconnect();
    expect(spy).toHaveBeenCalledWith();
  });
});
