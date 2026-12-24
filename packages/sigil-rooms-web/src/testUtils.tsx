import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { vi } from 'vitest';
import type { ApiClient } from './api/client';
import type { Session } from './api/types';
import { TestAuthProvider, type AuthMode } from './auth/AuthContext';

export function renderWithClient(ui: ReactElement, client: Partial<ApiClient>, auth: { mode?: AuthMode; session?: Session | null } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const api: Partial<ApiClient> = {
    ...client,
    historyBefore: client.historyBefore ?? (async (roomId, beforeSeq, limit) => {
      if (!client.history) return { code: 'OK', items: [], next_after_seq: '0', has_older: false };
      const page = await client.history(roomId, beforeSeq === 'latest' ? '0' : beforeSeq, limit);
      return { ...page, has_older: false };
    }),
    searchHistory: client.searchHistory ?? (async () => ({ code: 'OK', items: [], next_before_seq: null, has_more: false })),
    listApprovals: client.listApprovals ?? (async () => []),
  };
  const wrapped = (
    <QueryClientProvider client={queryClient}>
      <TestAuthProvider client={api as ApiClient} {...auth}>{ui}</TestAuthProvider>
    </QueryClientProvider>
  );
  return { queryClient, ...render(wrapped) };
}

/** A fake WebAuthn browser API for passkey tests. Call unstubWebAuthn after. */
type FakeGet = (options?: CredentialRequestOptions) => Promise<unknown>;
type FakeCreate = (options?: CredentialCreationOptions) => Promise<unknown>;

export function stubWebAuthn({ get, create }: { get?: FakeGet; create?: FakeCreate } = {}) {
  Object.defineProperty(window, 'PublicKeyCredential', { value: function PublicKeyCredential() {}, configurable: true, writable: true });
  const none = async () => null;
  const credentials = { get: vi.fn<FakeGet>(get ?? none), create: vi.fn<FakeCreate>(create ?? none) };
  Object.defineProperty(window.navigator, 'credentials', { value: credentials, configurable: true });
  return credentials;
}

export function unstubWebAuthn() {
  delete (window as unknown as Record<string, unknown>).PublicKeyCredential;
  Object.defineProperty(window.navigator, 'credentials', { value: undefined, configurable: true });
}
