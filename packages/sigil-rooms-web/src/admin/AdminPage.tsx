import { useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { useAdminHumans } from './adminData';
import { Invites, People, Rooms, Sessions, SignIns, type ListProps } from './AdminLists';
import { ConfirmDialog, type AdminAction } from './ConfirmDialog';

const SECTIONS = ['People', 'Sign-ins', 'Sessions', 'Rooms', 'Invites'] as const;

/**
 * The operator's page. App.tsx renders it only for the operator, and the relay checks again on every
 * call. The write being confirmed lives here, so it goes away with the page when a passkey turns out
 * to be someone else's.
 */
export function AdminPage({ onOpenSettings }: { onOpenSettings: () => void }) {
  const { session } = useAuth();
  const humans = useAdminHumans();
  const [section, setSection] = useState<(typeof SECTIONS)[number]>('People');
  const [action, setAction] = useState<AdminAction | null>(null);
  const [notice, setNotice] = useState('');
  const list: ListProps = {
    self: session?.human_id ?? '',
    nameOf: (humanId) => humans.data?.items.find((human) => human.human_id === humanId)?.display_name || humanId,
    ask: (next) => { setNotice(''); setAction(next); },
  };
  return (
    <section className="settings-page admin-page">
      <header className="settings-header"><h1>Admin</h1></header>
      <nav className="admin-nav" aria-label="Admin sections">
        {SECTIONS.map((name) => (
          <button key={name} type="button" className="ghost" aria-current={name === section ? 'true' : undefined} onClick={() => { setNotice(''); setSection(name); }}>{name}</button>
        ))}
      </nav>
      <p role="status" className="admin-notice">{notice}</p>
      {section === 'People' ? <People {...list} />
        : section === 'Sign-ins' ? <SignIns {...list} />
        : section === 'Sessions' ? <Sessions {...list} />
        : section === 'Rooms' ? <Rooms {...list} />
        : <Invites {...list} onOpenSettings={onOpenSettings} />}
      {action ? (
        <ConfirmDialog
          action={action}
          onDone={(message) => { setNotice(message); setAction(null); }}
          onClose={() => setAction(null)}
          onOpenSettings={onOpenSettings}
        />
      ) : null}
    </section>
  );
}
