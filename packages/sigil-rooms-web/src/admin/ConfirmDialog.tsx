import type { AdminApi } from '../api/client';
import { AdminDialog } from './AdminDialog';
import { describeAdminError } from './adminData';
import { PasskeyDialog } from './PasskeyDialog';
import { useAdminWrite } from './useAdminWrite';

/** A write the operator asked for from a list. It goes out only when they confirm it. */
export interface AdminAction {
  title: string;
  /** What will happen, before it does. */
  effect: string;
  confirm: string;
  destructive: boolean;
  /** What to say for a refusal code that means something special for this write. */
  refusals?: Record<string, string>;
  /** Sends the write. Answers with what to tell the operator, and throws when nothing changed. */
  run(client: AdminApi): Promise<string>;
}

const UNKNOWN_OUTCOME = 'Can’t reach the server, so this may or may not have gone through. Check the list before you try again.';

export function ConfirmDialog({ action, onDone, onClose, onOpenSettings }: {
  action: AdminAction;
  onDone: (message: string) => void;
  onClose: () => void;
  onOpenSettings: () => void;
}) {
  const { write, needsPasskey, renewed, onRenewed } = useAdminWrite<void, string>((client) => action.run(client), onDone);
  if (needsPasskey) return <PasskeyDialog onRenewed={onRenewed} onClose={onClose} onOpenSettings={onOpenSettings} />;
  return (
    <AdminDialog title={action.title} busy={write.isPending} onClose={onClose}>
      <p>{action.effect}</p>
      {renewed ? <p role="status" className="sign-in-outcome is-good">You’re signed in again. Nothing has changed yet: confirm to go ahead.</p> : null}
      {write.error ? <p role="alert">{describeAdminError(write.error, { NETWORK: UNKNOWN_OUTCOME, ...action.refusals })}</p> : null}
      <div className="admin-buttons">
        <button type="button" className="ghost" disabled={write.isPending} onClick={onClose}>Cancel</button>
        <button type="button" className={action.destructive ? 'danger' : undefined} disabled={write.isPending} onClick={() => write.mutate()}>{action.confirm}</button>
      </div>
    </AdminDialog>
  );
}
