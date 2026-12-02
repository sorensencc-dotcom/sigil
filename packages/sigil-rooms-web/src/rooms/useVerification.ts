import { hashKey, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import type { HistoryItem } from '../api/types';
import { getPin, setPin } from '../verify/pins';
import { verifyRow, type RelayKey, type VerifyResult } from '../verify/verifyRow';

export interface Verification {
  result: VerifyResult | null; // null while checking
  pinned: boolean;
  relayKey: RelayKey | null; // the relay-served key that signed this row, if any
  pin: () => void;
  unpin: () => void;
}

export function useVerification(roomId: string, item: HistoryItem): Verification {
  const { client } = useAuth();
  const endpointId = item.envelope.sender.endpoint_id;
  const [pinVersion, setPinVersion] = useState(0);
  const pinned = useMemo(() => getPin(endpointId), [endpointId, pinVersion]);
  const keys = useQuery({ queryKey: ['room', roomId, 'keys', endpointId], queryFn: () => client.roomKeys(roomId, endpointId), staleTime: 60_000, retry: false });
  const settled = !keys.isPending || pinned !== null;
  const verifyKey = ['verify', item.message_id, item.canonical_bytes, item.envelope.signature?.value, keys.data, pinned?.public_key ?? null] as const;
  const verifyHash = hashKey(verifyKey);
  const result = useQuery({
    queryKey: verifyKey,
    queryFn: () => verifyRow(item, keys.data ?? null, pinned),
    enabled: settled,
    staleTime: Infinity,
  });
  // Drop this message's checks from earlier verification contexts (another pinned key, an older
  // relay key list), so the timeline's trust marks read only the current one (#349 review).
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!settled) return;
    queryClient.removeQueries({ queryKey: ['verify', item.message_id], predicate: (query) => query.queryHash !== verifyHash });
  }, [queryClient, item.message_id, verifyHash, settled]);
  const relayKey = keys.data?.find((key) => key.key_id === item.envelope.signature?.key_id && key.algorithm === 'Ed25519') ?? null;
  const pin = useCallback(() => {
    if (relayKey) setPin(endpointId, { key_id: relayKey.key_id, public_key: relayKey.public_key });
    setPinVersion((v) => v + 1);
  }, [endpointId, relayKey]);
  const unpin = useCallback(() => { setPin(endpointId, null); setPinVersion((v) => v + 1); }, [endpointId]);
  return { result: settled ? (result.data ?? null) : null, pinned: pinned !== null, relayKey, pin, unpin };
}
