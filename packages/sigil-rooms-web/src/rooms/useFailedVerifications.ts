import { notifyManager, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { VerifyResult } from '../verify/verifyRow';

export interface RowVerification {
  verify: VerifyResult | null;
  checking: boolean;
}

// The current browser check per message id. useVerification keys checks
// ['verify', message_id, bytes, signature, relay keys, pinned key], so one message can have
// several cached checks, one per verification context. A check in flight wins; otherwise the
// most recently settled one does, so a result from an older context (before a pin, unpin or
// relay key change) never overrides the current one (#349 review).
function currentChecks(queryClient: QueryClient): Map<string, RowVerification> {
  const latest = new Map<string, RowVerification & { at: number }>();
  for (const query of queryClient.getQueryCache().findAll({ queryKey: ['verify'] })) {
    const id = String(query.queryKey[1]);
    const data = query.state.data as VerifyResult | undefined;
    const checking = query.state.fetchStatus === 'fetching';
    if (!data && !checking) continue;
    const at = checking ? Number.POSITIVE_INFINITY : query.state.dataUpdatedAt;
    const current = latest.get(id);
    if (!current || at >= current.at) latest.set(id, { verify: data ?? null, checking, at });
  }
  const result = new Map<string, RowVerification>();
  for (const [id, { verify, checking }] of latest) result.set(id, { verify, checking });
  return result;
}

// Snapshots are JSON, not delimiter-joined text, so a relay-supplied message id holding a tab or
// newline cannot split or corrupt a record (#349 review).
function failedSnapshot(queryClient: QueryClient): string {
  const ids: string[] = [];
  for (const [id, check] of currentChecks(queryClient)) if (check.verify?.state === 'failed') ids.push(id);
  return JSON.stringify(ids.sort());
}

function verificationSnapshot(queryClient: QueryClient): string {
  return JSON.stringify([...currentChecks(queryClient)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function useCacheSnapshot(read: (queryClient: QueryClient) => string): string {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(() => notifyManager.schedule(onChange)),
    [queryClient],
  );
  return useSyncExternalStore(subscribe, () => read(queryClient));
}

// Message ids whose current signature check (useVerification) failed. It reads the shared query
// cache and starts no key fetch, so only rows someone has inspected can carry a failed flag.
export function useFailedVerifications(): ReadonlySet<string> {
  const snapshot = useCacheSnapshot(failedSnapshot);
  return useMemo(() => new Set(JSON.parse(snapshot) as string[]), [snapshot]);
}

// Every browser signature check the cache holds, by message id, so the timeline can mark rows by
// exception. Like useFailedVerifications it starts no check of its own.
export function useRowVerifications(): ReadonlyMap<string, RowVerification> {
  const snapshot = useCacheSnapshot(verificationSnapshot);
  return useMemo(() => new Map(JSON.parse(snapshot) as [string, RowVerification][]), [snapshot]);
}
