import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError, type AdminApi } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { adminKey } from './adminData';

/**
 * One admin write. The relay takes it only from a passkey sign-in less than five minutes old. When it
 * refuses for that reason, `needsPasskey` goes up. Nothing here ever sends a write a second time:
 * after the sign-in, the operator has to ask for it again.
 */
export function useAdminWrite<Input, Result>(send: (client: AdminApi, input: Input) => Promise<Result>, onDone?: (result: Result) => void) {
  const { client } = useAuth();
  const queryClient = useQueryClient();
  const [renewed, setRenewed] = useState(false);
  const write = useMutation({
    mutationFn: (input: Input) => send(client, input),
    // By default a write made offline would wait, and go out by itself once the browser is online.
    networkMode: 'always',
    retry: false,
    // An invite's answer holds its token: drop it as soon as the page lets go of it.
    gcTime: 0,
    onMutate: () => setRenewed(false),
    onSuccess: onDone,
    onSettled: () => { void queryClient.invalidateQueries({ queryKey: adminKey }); },
  });
  return {
    write,
    needsPasskey: write.error instanceof ApiError && write.error.code === 'PASSKEY_REQUIRED',
    /** True from a passkey sign-in until the next try. */
    renewed,
    onRenewed: () => { write.reset(); setRenewed(true); },
  };
}
