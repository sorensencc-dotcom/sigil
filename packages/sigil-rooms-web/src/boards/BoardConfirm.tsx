import { useMutation } from '@tanstack/react-query';
import { AdminDialog } from '../admin/AdminDialog';
import { describeBoardError } from './cards';

/** A destructive board write. It goes out only on confirm, and a refusal keeps the dialog open. */
export function BoardConfirm({ title, effect, confirm, run, onDone, onClose }: {
  title: string;
  effect: string;
  confirm: string;
  run: () => Promise<unknown>;
  onDone: () => void;
  onClose: () => void;
}) {
  // onDone belongs to the hook, not to mutate(): it still runs if the refetched list unmounts this.
  const write = useMutation({ mutationFn: run, networkMode: 'always', onSuccess: onDone });
  return (
    <AdminDialog title={title} busy={write.isPending} onClose={onClose}>
      <p>{effect}</p>
      {write.error ? <p role="alert">{describeBoardError(write.error)}</p> : null}
      <div className="admin-buttons">
        <button type="button" className="ghost" disabled={write.isPending} onClick={onClose}>Cancel</button>
        <button type="button" className="danger" disabled={write.isPending} onClick={() => write.mutate()}>{confirm}</button>
      </div>
    </AdminDialog>
  );
}
