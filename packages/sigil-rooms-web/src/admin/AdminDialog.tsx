import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';

/** A modal, open for as long as it is rendered. The browser gives focus back when it closes. */
export function AdminDialog({ title, busy = false, onClose, children }: {
  title: string;
  /** Escape does not close it while a write is on its way. */
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="admin-dialog"
      aria-labelledby={titleId}
      // Closes by unmounting, at once. A close event comes later, when the operator may have opened another one.
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
      // The browser can close it without asking first. In development, StrictMode closes and reopens it on mount.
      onClose={(event) => { if (!event.currentTarget.open) onClose(); }}
    >
      {/* Takes focus when it opens, so the title is read first and Enter does nothing yet. */}
      <h2 id={titleId} tabIndex={-1}>{title}</h2>
      {children}
    </dialog>
  );
}
