import type { UseQueryResult } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import type { AdminHuman, AdminIdentity, AdminInvite, AdminList, AdminRoom, AdminRoomMember, AdminSession } from '../api/types';
import { describeAdminError, providerLabel, ROLE_LABEL, useAdminHumans, useAdminList, useAdminRooms } from './adminData';
import type { AdminAction } from './ConfirmDialog';
import { InviteForm } from './InviteForm';

export interface ListProps {
  /** The operator's own human id. */
  self: string;
  nameOf: (humanId: string) => string;
  /** Asks the operator to confirm a write. */
  ask: (action: AdminAction) => void;
}

function Section({ title, note, children }: { title: string; note: string; children: ReactNode }) {
  const titleId = useId();
  return (
    <section className="settings-content" aria-labelledby={titleId}>
      <h2 id={titleId}>{title}</h2>
      <p className="settings-note">{note}</p>
      {children}
    </section>
  );
}

/** One list in every state it can be in. A list the relay cut short says so before its first row. */
function Listing<T>({ query, noun, empty, children }: {
  query: UseQueryResult<AdminList<T>>;
  noun: string;
  empty: string;
  children: (items: T[]) => ReactNode;
}) {
  const { data, error } = query;
  return (
    <>
      {error ? <p role="alert">{describeAdminError(error)}</p> : null}
      {!data && !error ? <p className="settings-note">Loading {noun}…</p> : null}
      {data?.truncated ? <p className="admin-truncated">Only the first {data.items.length} {noun} are shown. There are more.</p> : null}
      {data ? (data.items.length > 0 ? children(data.items) : <p className="settings-note">{empty}</p>) : null}
    </>
  );
}

/** One thing in a list: what it is on the left, what the operator can do about it on the right. */
function Row({ name, badges = [], action, below, children }: {
  name: string;
  badges?: (string | false | null)[];
  action?: ReactNode;
  below?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li>
      <div className="admin-row">
        <div className="admin-row__what">
          <span className="admin-row__name">{name}</span>
          {badges.map((badge) => badge ? <span key={badge} className="badge">{badge}</span> : null)}
          <span className="admin-row__facts">{children}</span>
        </div>
        {action}
      </div>
      {below}
    </li>
  );
}

/** A row's button. When the relay would refuse, it stays in place but off, and the reason is beside it. */
function RowAction({ label, name, blocked, onClick, tone = 'danger' }: { label: string; name: string; blocked?: string | false | null; onClick: () => void; tone?: 'danger' | 'plain' }) {
  return (
    <div className="admin-row__action">
      {blocked ? <span className="admin-row__reason">{blocked}</span> : null}
      <button type="button" className={tone === 'danger' ? 'danger' : undefined} aria-label={name} disabled={Boolean(blocked)} onClick={onClick}>{label}</button>
    </div>
  );
}

const Day = ({ at }: { at: string }) => <time dateTime={at}>{new Date(at).toLocaleDateString(undefined, { dateStyle: 'medium' })}</time>;
const Moment = ({ at }: { at: string }) => (
  <time dateTime={at}>{new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</time>
);
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

const suspend = (humanId: string, name: string): AdminAction => ({
  title: `Suspend ${name}?`,
  effect: 'They are signed out everywhere and can’t sign in. Their agents stop too, and work they started is cancelled. You can restore access later.',
  confirm: 'Suspend',
  destructive: true,
  run: async (client) => { await client.suspendHuman(humanId); return `${name} is suspended.`; },
});

const restore = (humanId: string, name: string): AdminAction => ({
  title: `Restore access for ${name}?`,
  effect: 'They can sign in again, and the agents that stopped with them can work again. Cancelled work stays cancelled.',
  confirm: 'Restore access',
  destructive: false,
  run: async (client) => { await client.unsuspendHuman(humanId); return `${name} can sign in again.`; },
});

export function People({ self, nameOf, ask }: ListProps) {
  const humans = useAdminHumans();
  const row = (human: AdminHuman) => {
    const name = nameOf(human.human_id);
    const isSelf = human.human_id === self;
    return (
      <Row
        key={human.human_id}
        name={name}
        badges={[
          isSelf && 'You',
          human.status === 'suspended' && 'Suspended',
          human.status === 'revoked' && 'Revoked',
          human.endpoint_id === null && 'On another relay',
        ]}
        action={human.status === 'suspended' ? <RowAction label="Restore access" name={`Restore access for ${name}`} tone="plain" onClick={() => ask(restore(human.human_id, name))} />
          : human.status === 'active' ? <RowAction label="Suspend" name={`Suspend ${name}`} blocked={isSelf && 'You can’t suspend yourself'} onClick={() => ask(suspend(human.human_id, name))} />
          : null}
      >
        <span>Joined <Day at={human.created_at} /></span>
        {name === human.human_id ? null : <span className="machine-id">{human.human_id}</span>}
      </Row>
    );
  };
  return (
    <Section title="People" note="Suspending someone signs them out everywhere and stops their agents until you restore access.">
      <Listing query={humans} noun="people" empty="Nobody has an account yet.">
        {(items) => <ul className="admin-list">{items.map(row)}</ul>}
      </Listing>
    </Section>
  );
}

const revokeSignIn = (issuer: string, subject: string, name: string): AdminAction => ({
  title: `Revoke ${providerLabel(issuer)} sign-in for ${name}?`,
  effect: 'Sessions that used it end now. Any other way they sign in keeps working. Giving this one back takes a pinned invite from the command line.',
  confirm: 'Revoke',
  destructive: true,
  refusals: { CONFLICT: 'You can’t revoke your own sign-in.' },
  run: async (client) => { await client.revokeAdminIdentity(issuer, subject); return `${providerLabel(issuer)} sign-in for ${name} is revoked.`; },
});

function signInBlocked(identity: AdminIdentity, self: string): string | null {
  if (identity.verified_via === 'passkey') return 'Passkeys can’t be revoked here';
  if (identity.verified_via !== 'oauth') return 'Not verified, so it can’t sign anyone in';
  if (identity.human_id === self) return 'This is your own sign-in';
  return null;
}

export function SignIns({ self, nameOf, ask }: ListProps) {
  const identities = useAdminList('identities', (client) => client.adminIdentities());
  return (
    <Section title="Sign-ins" note="Revoking one leaves the person’s other sign-ins working. To lock someone out, suspend them.">
      <Listing query={identities} noun="sign-ins" empty="Nobody has a sign-in yet.">
        {(items) => (
          <ul className="admin-list">
            {items.map((identity, index) => {
              const name = nameOf(identity.human_id);
              const provider = providerLabel(identity.issuer);
              return (
                <Row
                  // A passkey has no subject, and one person can have several.
                  key={`${identity.issuer}|${identity.subject ?? index}`}
                  name={name}
                  badges={[provider, identity.status === 'revoked' && 'Revoked']}
                  action={identity.status === 'revoked' ? null : (
                    <RowAction label="Revoke" name={`Revoke ${provider} sign-in for ${name}`} blocked={signInBlocked(identity, self)} onClick={() => ask(revokeSignIn(identity.issuer, identity.subject!, name))} />
                  )}
                >
                  <span>Added <Day at={identity.created_at} /></span>
                  {identity.subject ? <span className="machine-id">{identity.subject}</span> : null}
                </Row>
              );
            })}
          </ul>
        )}
      </Listing>
    </Section>
  );
}

const endSessions = (humanId: string, name: string, isSelf: boolean): AdminAction => ({
  title: isSelf ? 'End all your own sessions?' : `End all sessions for ${name}?`,
  effect: isSelf ? 'You are signed out in every browser, including this one.' : 'They are signed out in every browser. They can sign in again.',
  confirm: 'End sessions',
  destructive: true,
  run: async (client) => `${count(await client.endHumanSessions(humanId), 'session')} ended for ${name}.`,
});

const sessionMethod = (session: AdminSession) => providerLabel(session.identity_issuer ?? session.authentication_method);

export function Sessions({ self, nameOf, ask }: ListProps) {
  const sessions = useAdminList('sessions', (client) => client.adminSessions());
  return (
    <Section title="Sessions" note="Ending someone’s sessions signs them out in every browser. They can sign in again.">
      <Listing query={sessions} noun="sessions" empty="Nobody has signed in yet.">
        {(items) => {
          const active = items.filter((session) => !session.revoked_at && Date.parse(session.expires_at) > Date.now());
          const ended = items.filter((session) => !active.includes(session));
          return (
            <>
              {active.length === 0 ? <p className="settings-note">Nobody is signed in.</p> : null}
              <ul className="admin-list">
                {[...new Set(active.map((session) => session.human_id))].map((humanId) => {
                  const name = nameOf(humanId);
                  const theirs = active.filter((session) => session.human_id === humanId);
                  return (
                    <Row
                      key={humanId}
                      name={name}
                      badges={[humanId === self && 'You']}
                      action={<RowAction label="End sessions" name={`End sessions for ${name}`} onClick={() => ask(endSessions(humanId, name, humanId === self))} />}
                      below={(
                        <ul className="admin-sublist">
                          {theirs.map((session, index) => (
                            <li key={index} className="admin-row__facts">
                              <span>{sessionMethod(session)}</span>
                              <span>Signed in <Moment at={session.issued_at} /></span>
                              {session.last_seen_at ? <span>Last seen <Moment at={session.last_seen_at} /></span> : null}
                            </li>
                          ))}
                        </ul>
                      )}
                    >
                      <span>{count(theirs.length, 'active session')}</span>
                    </Row>
                  );
                })}
              </ul>
              {ended.length > 0 ? (
                <details className="admin-past">
                  <summary>{count(ended.length, 'ended session')}</summary>
                  <ul className="admin-sublist">
                    {ended.map((session, index) => (
                      <li key={index} className="admin-row__facts">
                        <span className="admin-row__name">{nameOf(session.human_id)}</span>
                        <span>{sessionMethod(session)}</span>
                        <span>{session.revoked_at ? <>Ended <Moment at={session.revoked_at} /></> : <>Expired <Moment at={session.expires_at} /></>}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </>
          );
        }}
      </Listing>
    </Section>
  );
}

const removeMember = (room: AdminRoom, member: AdminRoomMember): AdminAction => ({
  title: `Remove ${member.display_name} from ${room.name}?`,
  effect: member.kind === 'agent' ? 'It can’t read or post in this room any more.' : 'They can’t read or post in this room any more, and work they started in it is cancelled.',
  confirm: 'Remove',
  destructive: true,
  refusals: { ROUTE_NOT_AUTHORIZED: 'The relay refused. A room’s owner can’t be removed, and only its own owner can remove an agent.' },
  run: async (client) => { await client.removeRoomMember(room.conversation_id, member.endpoint_id); return `${member.display_name} is no longer in ${room.name}.`; },
});

function Members({ room, self, nameOf, ask }: ListProps & { room: AdminRoom }) {
  const members = useAdminList(`members of ${room.conversation_id}`, (client) => client.adminRoomMembers(room.conversation_id));
  return (
    <div className="admin-members">
      {room.archived_at ? <p className="settings-note">This room is archived, so its members can’t change.</p> : null}
      <Listing query={members} noun="members" empty="This room has no members.">
        {(items) => (
          <ul className="admin-sublist">
            {items.map((member) => {
              const isAgent = member.kind === 'agent';
              const blocked = member.role === 'owner' ? 'The room’s owner can’t be removed'
                : isAgent && member.owner_human_id !== self ? 'Only its owner can remove it' : null;
              return (
                <Row
                  key={member.endpoint_id}
                  name={member.display_name}
                  badges={[isAgent && 'Agent', member.role === 'owner' ? 'Owner' : member.role === 'room_manager' && ROLE_LABEL.room_manager]}
                  action={room.archived_at ? null : <RowAction label="Remove" name={`Remove ${member.display_name} from ${room.name}`} blocked={blocked} onClick={() => ask(removeMember(room, member))} />}
                >
                  {isAgent && member.owner_human_id ? <span>Owned by {nameOf(member.owner_human_id)}</span> : null}
                  <span>Added <Day at={member.added_at} /></span>
                </Row>
              );
            })}
          </ul>
        )}
      </Listing>
    </div>
  );
}

function RoomRow({ room, ...props }: ListProps & { room: AdminRoom }) {
  const [open, setOpen] = useState(false);
  return (
    <Row
      name={room.name}
      badges={[room.archived_at !== null && 'Archived']}
      action={(
        <div className="admin-row__action">
          <button type="button" aria-expanded={open} aria-label={`${open ? 'Hide members' : 'Members'} of ${room.name}`} onClick={() => setOpen(!open)}>{open ? 'Hide members' : 'Members'}</button>
        </div>
      )}
      below={open ? <Members room={room} {...props} /> : null}
    >
      <span>{count(room.member_count, 'member')}</span>
      <span>Created <Day at={room.created_at} /> by {props.nameOf(room.created_by_human_id)}</span>
    </Row>
  );
}

export function Rooms(props: ListProps) {
  const rooms = useAdminRooms();
  return (
    <Section title="Rooms" note="Every room on this relay, including rooms you are not in.">
      <Listing query={rooms} noun="rooms" empty="There are no rooms yet.">
        {(items) => <ul className="admin-list">{items.map((room) => <RoomRow key={room.conversation_id} room={room} {...props} />)}</ul>}
      </Listing>
    </Section>
  );
}

const revokeInvite = (invite: AdminInvite): AdminAction => ({
  title: `Revoke the invite for ${invite.name}?`,
  effect: 'The link stops working. You can create a new one.',
  confirm: 'Revoke',
  destructive: true,
  run: async (client) => {
    const { revoked } = await client.revokeAdminInvite(invite.invite_id);
    if (!revoked) throw new Error('This invite was already used or revoked, so nothing changed.');
    return `The invite for ${invite.name} is revoked.`;
  },
});

const INVITE_STATE = { open: null, consumed: 'Used', revoked: 'Revoked', expired: 'Expired' } as const;

export function Invites({ nameOf, ask, onOpenSettings }: ListProps & { onOpenSettings: () => void }) {
  const invites = useAdminList('invites', (client) => client.adminInvites());
  const rooms = useAdminRooms();
  // A new key is a blank form, and forgets the last link.
  const [form, setForm] = useState(0);
  const roomName = (roomId: string) => rooms.data?.items.find((room) => room.conversation_id === roomId)?.name ?? roomId;
  const row = (invite: AdminInvite) => (
    <Row
      key={invite.invite_id}
      name={invite.name}
      badges={[INVITE_STATE[invite.state]]}
      action={invite.state === 'open' ? <RowAction label="Revoke" name={`Revoke the invite for ${invite.name}`} onClick={() => ask(revokeInvite(invite))} /> : null}
    >
      <span>{invite.email ? `Only ${invite.email}` : 'Anyone with the link'}</span>
      <span>{invite.rooms.length === 0 ? 'No rooms' : invite.rooms.map(({ room_id, role }) => `${roomName(room_id)} (${ROLE_LABEL[role].toLowerCase()})`).join(', ')}</span>
      {invite.state === 'consumed' ? (invite.consumed_by_human_id ? <span>Used by {nameOf(invite.consumed_by_human_id)}</span> : null)
        : invite.state === 'revoked' ? null
        : <span>{invite.state === 'open' ? 'Expires' : 'Expired'} <Moment at={invite.expires_at} /></span>}
    </Row>
  );
  return (
    <Section title="Invites" note="Each link works once and expires after 7 days.">
      <InviteForm key={form} onFinished={() => setForm(form + 1)} onOpenSettings={onOpenSettings} />
      <Listing query={invites} noun="invites" empty="There are no invites yet.">
        {(items) => {
          const open = items.filter((invite) => invite.state === 'open');
          const past = items.filter((invite) => invite.state !== 'open');
          return (
            <>
              <h3>Open invites</h3>
              {open.length > 0 ? <ul className="admin-list">{open.map(row)}</ul> : <p className="settings-note">No open invites.</p>}
              {past.length > 0 ? (
                <details className="admin-past">
                  <summary>{count(past.length, 'past invite')}</summary>
                  <ul className="admin-list">{past.map(row)}</ul>
                </details>
              ) : null}
            </>
          );
        }}
      </Listing>
    </Section>
  );
}
