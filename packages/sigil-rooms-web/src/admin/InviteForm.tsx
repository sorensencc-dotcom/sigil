import { useQuery } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import type { GrantableRole, NewAdminInvite } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { describeAdminError, ROLE_LABEL, useAdminRooms } from './adminData';
import { PasskeyDialog } from './PasskeyDialog';
import { useAdminWrite } from './useAdminWrite';

const REFUSALS = {
  ROUTE_NOT_AUTHORIZED: 'You can only add people to rooms you own or manage. Clear the others and try again.',
  NETWORK: 'Can’t reach the server. Check the open invites below before you try again: this one may be there, without its link.',
};

/** Shows the link the one time it exists. The relay keeps only a hash of it. */
function InviteLink({ link, invite, onFinished }: { link: string; invite: NewAdminInvite; onFinished: () => void }) {
  const field = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      field.current?.select();
    }
  };
  return (
    <div className="admin-invite">
      <h3>Invite link for {invite.name}</h3>
      <p>Copy it now, because it is not shown again. {invite.email ? `Only ${invite.email} can use it, signed in with Google.` : 'Anyone who has it can use it.'}</p>
      <input ref={field} className="machine-id" readOnly aria-label="Invite link" value={link} onFocus={(event) => event.currentTarget.select()} />
      <div className="admin-buttons">
        <button type="button" onClick={copy}>Copy link</button>
        <button type="button" className="ghost" onClick={onFinished}>Done</button>
        <span role="status" className="settings-note">{copied ? 'Copied.' : ''}</span>
      </div>
    </div>
  );
}

export function InviteForm({ onFinished, onOpenSettings }: { onFinished: () => void; onOpenSettings: () => void }) {
  const { client } = useAuth();
  const [name, setName] = useState('');
  const [pinned, setPinned] = useState(true);
  const [email, setEmail] = useState('');
  const [roles, setRoles] = useState<Record<string, GrantableRole | undefined>>({});
  const joined = useQuery({ queryKey: ['rooms'], queryFn: () => client.listRooms() });
  const archived = new Set(useAdminRooms().data?.items.filter((room) => room.archived_at).map((room) => room.conversation_id));
  const rooms = (joined.data ?? []).filter((room) => !archived.has(room.conversation_id));
  const { write, needsPasskey, renewed, onRenewed } = useAdminWrite<NewAdminInvite, string>(async (api, invite) => {
    const { token } = await api.createAdminInvite(invite);
    return `${window.location.origin}/invite#${token}`;
  });
  if (write.data) return <InviteLink link={write.data} invite={write.variables} onFinished={onFinished} />;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (write.isPending) return;
    write.mutate({
      name: name.trim(),
      rooms: rooms.flatMap(({ conversation_id: room_id }) => { const role = roles[room_id]; return role ? [{ room_id, role }] : []; }),
      ...(pinned ? { email: email.trim() } : {}),
    });
  }

  return (
    <>
      <form className="admin-invite" onSubmit={submit}>
        <h3>Invite someone</h3>
        <div className="admin-invite__fields">
          <label>
            Name
            <input value={name} onChange={(event) => setName(event.target.value)} required maxLength={80} pattern=".*\S.*" title="Enter a name" autoComplete="off" />
          </label>
          <label>
            Google email
            <input type="email" value={email} onChange={(event) => setEmail(event.target.value)} required={pinned} disabled={!pinned} maxLength={254} autoComplete="off" />
          </label>
        </div>
        <label className="admin-check">
          <input type="checkbox" checked={pinned} onChange={(event) => setPinned(event.target.checked)} />
          Only this Google account can use the link
        </label>
        {pinned ? null : <p className="settings-note">Anyone who gets the link can use it, with any sign-in this relay offers.</p>}
        <fieldset>
          <legend>Rooms (optional)</legend>
          {joined.data && rooms.length === 0 ? <p className="settings-note">You are not in a room yet.</p> : null}
          {rooms.map(({ conversation_id: id, name: room }) => {
            const role = roles[id];
            return (
              <div key={id} className="admin-room-choice">
                <label className="admin-check">
                  <input type="checkbox" checked={Boolean(role)} onChange={(event) => setRoles({ ...roles, [id]: event.target.checked ? 'member' : undefined })} />
                  {room}
                </label>
                {role ? (
                  <select aria-label={`Role in ${room}`} value={role} onChange={(event) => setRoles({ ...roles, [id]: event.target.value as GrantableRole })}>
                    {(['member', 'room_manager'] as const).map((value) => <option key={value} value={value}>{ROLE_LABEL[value]}</option>)}
                  </select>
                ) : null}
              </div>
            );
          })}
        </fieldset>
        {renewed ? <p role="status" className="sign-in-outcome is-good">You’re signed in again. No invite exists yet: create it now.</p> : null}
        {write.error && !needsPasskey ? <p role="alert">{describeAdminError(write.error, REFUSALS)}</p> : null}
        {/* Not disabled while it runs: that would drop focus, and the passkey dialog gives focus back here. */}
        <button type="submit">Create invite link</button>
      </form>
      {needsPasskey ? <PasskeyDialog onRenewed={onRenewed} onClose={() => write.reset()} onOpenSettings={onOpenSettings} /> : null}
    </>
  );
}
