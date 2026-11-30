import { notifyManager, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { VerifyResult } from '../verify/verifyRow';

function failedIds(queryClient: QueryClient): string {
  const ids: string[] = [];
  for (const query of queryClient.getQueryCache().findAll({ queryKey: ['verify'] })) {
    const data = query.state.data as VerifyResult | undefined;
    if (data?.state === 'failed') ids.push(String(query.queryKey[1]));
  }
  return ids.sort().join('\n');
}

// Message ids whose signature check (useVerification, keyed ['verify', message_id, ...]) already
// failed. It reads the shared query cache and starts no key fetch, so only rows someone has
// inspected can carry a failed flag.
export function useFailedVerifications(): ReadonlySet<string> {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(() => notifyManager.schedule(onChange)),
    [queryClient],
  );
  const snapshot = useSyncExternalStore(subscribe, () => failedIds(queryClient));
  return useMemo(() => new Set(snapshot ? snapshot.split('\n') : []), [snapshot]);
}

export interface RowVerification {
  verify: VerifyResult | null;
  checking: boolean;
}

function verificationSnapshot(queryClient: QueryClient): string {
  const states = new Map<string, string>();
  for (const query of queryClient.getQueryCache().findAll({ queryKey: ['verify'] })) {
    const id = String(query.queryKey[1]);
    const data = query.state.data as VerifyResult | undefined;
    if (query.state.fetchStatus === 'fetching') states.set(id, JSON.stringify({ verify: data ?? null, checking: true }));
    else if (data && !states.has(id)) states.set(id, JSON.stringify({ verify: data, checking: false }));
  }
  return [...states].sort(([a], [b]) => a.localeCompare(b)).map(([id, state]) => `${id}\t${state}`).join('\n');
}

// Every browser signature check the cache holds, by message id, so the timeline can mark rows by
// exception. Like useFailedVerifications it starts no check of its own.
export function useRowVerifications(): ReadonlyMap<string, RowVerification> {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(() => notifyManager.schedule(onChange)),
    [queryClient],
  );
  const snapshot = useSyncExternalStore(subscribe, () => verificationSnapshot(queryClient));
  return useMemo(() => new Map(snapshot ? snapshot.split('\n').map((line) => {
    const tab = line.indexOf('\t');
    return [line.slice(0, tab), JSON.parse(line.slice(tab + 1)) as RowVerification] as const;
  }) : []), [snapshot]);
}
