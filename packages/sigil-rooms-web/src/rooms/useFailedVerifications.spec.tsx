import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import type { VerifyResult } from '../verify/verifyRow';
import { useFailedVerifications, useRowVerifications } from './useFailedVerifications';

function wrapperFor(queryClient: QueryClient) {
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

function seed(queryClient: QueryClient, id: string, context: string, result: VerifyResult, at: number) {
  queryClient.setQueryData(['verify', id, 'bytes', 'sig', null, context], result, { updatedAt: at });
}

describe('useRowVerifications', () => {
  it('reads the most recent check when one message has checks from several verification contexts', () => {
    const queryClient = new QueryClient();
    // A failed check from an older key context sits beside a newer pinned check for the same message.
    // The newer one must decide the row, whatever order the cache happens to iterate in.
    seed(queryClient, 'm1', 'old-key', { state: 'failed', reason: 'bad' }, 1_000);
    seed(queryClient, 'm1', 'pinned-key', { state: 'pinned', keyId: 'k1' }, 2_000);
    const { result } = renderHook(() => ({ rows: useRowVerifications(), failed: useFailedVerifications() }), { wrapper: wrapperFor(queryClient) });
    expect(result.current.rows.get('m1')).toEqual({ verify: { state: 'pinned', keyId: 'k1' }, checking: false });
    expect(result.current.failed.has('m1')).toBe(false);
  });

  it('does not let an older settled check win over a newer one cached later', () => {
    const queryClient = new QueryClient();
    seed(queryClient, 'm1', 'pinned-key', { state: 'pinned', keyId: 'k1' }, 1_000);
    seed(queryClient, 'm1', 'relay-key', { state: 'failed', reason: 'bad' }, 2_000);
    const { result } = renderHook(() => ({ rows: useRowVerifications(), failed: useFailedVerifications() }), { wrapper: wrapperFor(queryClient) });
    expect(result.current.rows.get('m1')?.verify).toEqual({ state: 'failed', reason: 'bad' });
    expect(result.current.failed.has('m1')).toBe(true);
  });

  it('keeps message ids holding tabs and newlines intact instead of crashing', () => {
    const queryClient = new QueryClient();
    const odd = 'msg\tone\nwith {"json": 1}';
    seed(queryClient, odd, 'ctx', { state: 'failed', reason: 'bad' }, 1_000);
    seed(queryClient, 'm2', 'ctx', { state: 'pinned', keyId: 'k1' }, 1_000);
    const { result } = renderHook(() => ({ rows: useRowVerifications(), failed: useFailedVerifications() }), { wrapper: wrapperFor(queryClient) });
    expect([...result.current.rows.keys()].sort()).toEqual([odd, 'm2'].sort());
    expect(result.current.rows.get(odd)?.verify).toEqual({ state: 'failed', reason: 'bad' });
    expect([...result.current.failed]).toEqual([odd]);
  });
});
