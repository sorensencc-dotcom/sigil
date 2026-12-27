import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, createClient, type ApiClient } from '../api/client';
import type { Session } from '../api/types';
import { signInWithPasskey } from './passkey';
import { clearToken, getSender, getToken, setToken } from './tokenStore';

export type AuthMode = 'token' | 'cookie';

interface AuthValue {
  mode: AuthMode;
  /** Cookie mode only: the signed-in human, or null. */
  session: Session | null;
  token: string | null;
  /** The single "is there a credential" check: a session in cookie mode, a token in token mode. */
  isLoggedIn: boolean;
  /** Cookie mode only: true until the first GET /v1/auth/me settles. */
  loading: boolean;
  login(token: string): void;
  signOut(): void;
  client: ApiClient;
  streamUrl: string;
  rejected: boolean;
  /** Cookie mode only: goes up each time this page moves to a new session. The live stream restarts on it. */
  sessionEpoch: number;
  /** Cookie mode only: signs in again with a passkey without leaving the page. The relay ends the session before it. */
  confirmWithPasskey(): Promise<void>;
}

export const AuthContext = createContext<AuthValue | null>(null);

function cookieStreamUrl(): string {
  return `${window.location.protocol === 'http:' ? 'ws' : 'wss'}://${window.location.host}`;
}

export function AuthProvider({
  mode = 'token',
  baseUrl = '',
  streamUrl,
  children,
}: {
  mode?: AuthMode;
  baseUrl?: string;
  streamUrl?: string;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const cookie = mode === 'cookie';
  const [token, setTokenState] = useState<string | null>(() => (cookie ? null : getToken()));
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(cookie);
  const [rejected, setRejected] = useState(false);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const [sessionEpoch, setSessionEpoch] = useState(0);
  // The passkey sign-in under way, if any.
  const swap = useRef<Promise<void> | null>(null);
  const rechecking = useRef(false);

  const dropSession = useCallback(() => {
    setSession(null);
    queryClient.clear();
  }, [queryClient]);

  const clientRef = useRef<ApiClient | null>(null);

  // A passkey prompt takes any passkey on the device, so the new session can be someone else's.
  // Then nothing the page has loaded is theirs.
  const adopt = useCallback((me: Session) => {
    if (!sessionRef.current) return;
    const changed = me.human_id !== sessionRef.current.human_id;
    setSession(me);
    if (changed) void queryClient.resetQueries();
  }, [queryClient]);

  // A 401 ends the session here only once the relay says there is none. Signing in again with a
  // passkey ends the old session first, so a request sent on the old cookie can be refused while the
  // new one is on its way.
  const recheckSession = useCallback(async () => {
    if (!sessionRef.current || rechecking.current) return;
    rechecking.current = true;
    try {
      await swap.current?.catch(() => {});
      adopt(await clientRef.current!.me());
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) dropSession();
    } finally {
      rechecking.current = false;
    }
  }, [adopt, dropSession]);

  const confirmWithPasskey = useCallback(async () => {
    const signIn = signInWithPasskey();
    swap.current = signIn;
    try { await signIn; } finally { swap.current = null; }
    setSessionEpoch((epoch) => epoch + 1);
    adopt(await clientRef.current!.me());
    // Cancel first: a first load still waiting on the old session would otherwise be reused.
    await queryClient.cancelQueries();
    void queryClient.invalidateQueries();
  }, [adopt, queryClient]);

  const signOut = useCallback(() => {
    if (cookie) {
      // Best effort: the server revokes the session, and the UI leaves the signed-in state either way.
      void clientRef.current?.logout().catch(() => {});
      dropSession();
      return;
    }
    clearToken();
    setTokenState(null);
    queryClient.clear();
  }, [cookie, dropSession, queryClient]);

  const client = useMemo(
    () =>
      createClient({
        mode,
        baseUrl,
        getToken: () => tokenRef.current,
        onUnauthorized: () => {
          if (cookie) {
            void recheckSession();
            return;
          }
          setRejected(true);
          signOut();
        },
      }),
    [mode, baseUrl, cookie, recheckSession, signOut],
  );
  clientRef.current = client;

  useEffect(() => {
    if (!cookie) return;
    let cancelled = false;
    client.me().then(
      (me) => {
        if (cancelled) return;
        setSession(me);
        setLoading(false);
      },
      () => {
        if (cancelled) return;
        setSession(null);
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [cookie, client]);

  const login = useCallback(
    (next: string) => {
      if (cookie) return;
      setToken(next);
      setRejected(false);
      setTokenState(getToken());
      queryClient.clear();
    },
    [cookie, queryClient],
  );

  const resolvedStreamUrl = cookie ? cookieStreamUrl() : (streamUrl ?? '');
  const isLoggedIn = cookie ? session !== null : !!token;
  const value = useMemo(
    () => ({ mode, session, token, isLoggedIn, loading, login, signOut, client, streamUrl: resolvedStreamUrl, rejected, sessionEpoch, confirmWithPasskey }),
    [mode, session, token, isLoggedIn, loading, login, signOut, client, resolvedStreamUrl, rejected, sessionEpoch, confirmWithPasskey],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth outside AuthProvider');
  return value;
}

/** This browser's own endpoint ID: the session's in cookie mode (never reads the sender store), the learned sender in token mode. */
export function useSelfEndpoint(): string | null {
  const { mode, session } = useAuth();
  return mode === 'cookie' ? (session?.endpoint_id ?? null) : getSender();
}

export function TestAuthProvider({
  client,
  children,
  streamUrl = 'ws://stream.test',
  mode = 'token',
  session = null,
  sessionEpoch = 0,
}: {
  client: ApiClient;
  children: ReactNode;
  streamUrl?: string;
  mode?: AuthMode;
  session?: Session | null;
  sessionEpoch?: number;
}) {
  const value: AuthValue = { mode, session, token: mode === 'token' ? 'tok' : null, isLoggedIn: mode === 'token' || session !== null, loading: false, login() {}, signOut() {}, client, streamUrl, rejected: false, sessionEpoch, async confirmWithPasskey() {} };
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
