import { useMutation } from '@tanstack/react-query';
import { useAuth } from '../auth/AuthContext';
import { PasskeyError, passkeysAvailable } from '../auth/passkey';
import { describeError } from '../errors/ErrorBanner';
import { useSignInIdentities } from '../pages/SignInMethods';
import { AdminDialog } from './AdminDialog';

/** The passkey sign-in that an admin write needs first. */
export function PasskeyDialog({ onRenewed, onClose, onOpenSettings }: { onRenewed: () => void; onClose: () => void; onOpenSettings: () => void }) {
  const { confirmWithPasskey } = useAuth();
  const signIns = useSignInIdentities();
  const signIn = useMutation({ mutationFn: confirmWithPasskey, networkMode: 'always', retry: false });
  // Only while this is open. After a Cancel, the page may be showing the result of a newer write.
  const start = () => signIn.mutate(undefined, { onSuccess: onRenewed });
  const supported = passkeysAvailable();
  const hasNone = signIns.data !== undefined && !signIns.data.identities.some((identity) => identity.provider === 'passkey');
  const promptClosed = signIn.error instanceof PasskeyError && signIn.error.code === 'cancelled';
  return (
    <AdminDialog title="Use your passkey first" onClose={onClose}>
      <p>Admin changes need a passkey sign-in from the last 5 minutes. Nothing has changed yet.</p>
      {!supported ? <p>This browser can’t use passkeys. Open this page in one that can.</p>
        : hasNone ? <p>You don’t have a passkey yet. Add one in Settings, then come back here.</p> : null}
      {signIn.error && !promptClosed ? <p role="alert">{describeError(signIn.error)}</p> : null}
      <div className="admin-buttons">
        <button type="button" className="ghost" onClick={onClose}>Cancel</button>
        {supported && hasNone
          ? <button type="button" onClick={onOpenSettings}>Open Settings</button>
          : <button type="button" disabled={!supported || signIns.isLoading || signIn.isPending} onClick={start}>Use your passkey</button>}
      </div>
    </AdminDialog>
  );
}
