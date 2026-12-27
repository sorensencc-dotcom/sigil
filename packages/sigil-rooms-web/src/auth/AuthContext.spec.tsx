import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from './AuthContext';
import { setToken } from './tokenStore';

function setup(mode: 'token' | 'cookie' = 'token') {
  const queryClient = new QueryClient();
  queryClient.setQueryData(['rooms'], [{ id: 'stale' }]);
  let auth!: ReturnType<typeof useAuth>;
  function Probe() {
    auth = useAuth();
    return null;
  }
  render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider mode={mode} baseUrl={mode === 'token' ? 'http://relay' : ''} streamUrl="ws://relay">
        <Probe />
      </AuthProvider>
    </QueryClientProvider>,
  );
  return { queryClient, get auth() { return auth; } };
}

describe('AuthProvider cache clearing', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('clears the query cache on signOut', () => {
    setToken('t1');
    const ctx = setup();
    expect(ctx.queryClient.getQueryData(['rooms'])).toBeDefined();
    act(() => ctx.auth.signOut());
    expect(ctx.queryClient.getQueryData(['rooms'])).toBeUndefined();
    expect(ctx.auth.token).toBeNull();
  });

  it('clears the query cache when a request gets a 401', async () => {
    setToken('t1');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 'UNAUTHORIZED' }), { status: 401 })));
    const ctx = setup();
    await act(async () => {
      await ctx.auth.client.listRooms().catch(() => {});
    });
    expect(ctx.queryClient.getQueryData(['rooms'])).toBeUndefined();
    expect(ctx.auth.token).toBeNull();
    expect(ctx.auth.rejected).toBe(true);
  });

  it('clears the query cache on login with a new token', () => {
    const ctx = setup();
    expect(ctx.queryClient.getQueryData(['rooms'])).toBeDefined();
    act(() => ctx.auth.login('t2'));
    expect(ctx.queryClient.getQueryData(['rooms'])).toBeUndefined();
    expect(ctx.auth.token).toBe('t2');
  });
});

describe('AuthProvider in cookie mode, when a request gets a 401', () => {
  afterEach(() => vi.unstubAllGlobals());

  const ME = { human_id: 'h', endpoint_id: 'ep', display_name: 'Ada', is_operator: false };
  type Me = () => Promise<Response>;
  const signedIn: Me = async () => new Response(JSON.stringify(ME), { status: 200 });
  const signedOut: Me = async () => new Response(JSON.stringify({ code: 'UNAUTHENTICATED' }), { status: 401 });

  /** Signs in, then has every other request refused with a 401. `me` is what the relay says when asked again. */
  async function refused(me: Me) {
    const asked = vi.fn(signedIn);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url === '/v1/auth/me' ? asked() : signedOut())));
    const ctx = setup('cookie');
    await waitFor(() => expect(ctx.auth.isLoggedIn).toBe(true));
    asked.mockClear();
    asked.mockImplementation(me);
    await act(async () => {
      await Promise.allSettled([ctx.auth.client.listRooms(), ctx.auth.client.listContacts()]);
    });
    return { ctx, asked };
  }

  it('signs out and clears the cache when the relay says there is no session', async () => {
    const { ctx } = await refused(signedOut);
    await waitFor(() => expect(ctx.auth.isLoggedIn).toBe(false));
    expect(ctx.queryClient.getQueryData(['rooms'])).toBeUndefined();
  });

  it('stays signed in when the session is still good, and asks only once', async () => {
    const { ctx, asked } = await refused(signedIn);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(ctx.auth.session).toEqual(ME);
    expect(ctx.queryClient.getQueryData(['rooms'])).toBeDefined();
  });

  it('stays signed in when it can’t ask', async () => {
    const { ctx, asked } = await refused(async () => { throw new TypeError('Failed to fetch'); });
    expect(asked).toHaveBeenCalledTimes(1);
    expect(ctx.auth.isLoggedIn).toBe(true);
  });
});
