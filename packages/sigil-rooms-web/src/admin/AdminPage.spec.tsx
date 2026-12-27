import { onlineManager } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminHuman, AdminIdentity, AdminInvite, AdminRoom, AdminRoomMember, AdminSession, Session } from '../api/types';
import { App } from '../App';
import { captureInviteFragment } from '../pages/InvitePage';
import { stubWebAuthn, unstubWebAuthn } from '../testUtils';

// The whole app over a fake relay, because who sees the page and what a new session does to it are App's business.

const OPERATOR: Session = { human_id: 'hum_op', endpoint_id: 'ep_op', display_name: 'Morgan', is_operator: true };
const GUEST: Session = { human_id: 'hum_ada', endpoint_id: 'ep_ada', display_name: 'Ada', is_operator: false };
const T = '2026-12-01T10:00:00.000Z';
const LATER = '2999-01-01T00:00:00.000Z';

const human = (human_id: string, display_name: string | null, status: AdminHuman['status'] = 'active'): AdminHuman => ({ human_id, status, created_at: T, endpoint_id: display_name && `ep_${human_id}`, display_name, endpoint_status: display_name && 'active' });
const identity = (human_id: string, over: Partial<AdminIdentity>): AdminIdentity => ({ issuer: 'https://github.com', subject: '42', human_id, endpoint_id: null, status: 'active', verified_via: 'oauth', created_at: T, ...over });
const session = (human_id: string, over: Partial<AdminSession> = {}): AdminSession => ({ human_id, endpoint_id: null, authentication_method: 'oauth_github', assurance: 'standard', identity_issuer: 'https://github.com', issued_at: T, last_seen_at: T, expires_at: LATER, revoked_at: null, ...over });
const room = (conversation_id: string, name: string, archived_at: string | null = null): AdminRoom => ({ conversation_id, name, created_by_human_id: 'hum_op', created_at: T, archived_at, member_count: 2 });
const member = (endpoint_id: string, display_name: string, over: Partial<AdminRoomMember> = {}): AdminRoomMember => ({ endpoint_id, display_name, kind: 'human', owner_human_id: null, role: 'member', added_at: T, ...over });
const invite = (invite_id: string, name: string, over: Partial<AdminInvite> = {}): AdminInvite => ({ invite_id, name, rooms: [], expires_at: LATER, consumed_by_human_id: null, email: null, state: 'open', ...over });

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const refuse = (status: number, code: string) => json(status, { code, message: 'Admin action refused' });
const list = <T,>(items: T[], truncated = false) => ({ code: 'OK', items, truncated });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

type Answer = (body: Record<string, unknown>, url: URL) => unknown;

/** Answers by route: a body, or a Response for anything but a 200. Change `answers` to change its mind. */
function fakeRelay(over: Record<string, Answer> = {}) {
  const answers: Record<string, Answer> = {
    'GET /config.json': () => ({ authMode: 'cookie' }),
    'GET /v1/auth/me': () => OPERATOR,
    'GET /v1/auth/identities': () => ({ identities: [{ issuer: 'sigil:passkey', subject: 'c', provider: 'passkey', label: 'Laptop', added_at: T, current: false }], providers: [], passkeys: true, reauth_until: null }),
    'GET /v1/rooms': () => ({ items: [{ conversation_id: 'room_1', name: 'build' }, { conversation_id: 'room_2', name: 'research' }, { conversation_id: 'room_old', name: 'pilot' }] }),
    'POST /v1/rooms/ws-ticket': () => ({ code: 'OK', ticket: 'one-use', expires_at: LATER }),
    'GET /v1/admin/humans': () => list([human('hum_ada', 'Ada'), human('hum_ben', 'Ben', 'suspended'), human('hum_op', 'Morgan')]),
    'GET /v1/admin/identities': () => list([identity('hum_ada', {}), identity('hum_ada', { issuer: 'sigil:passkey', subject: null, verified_via: 'passkey' }), identity('hum_op', { subject: '7' })]),
    'GET /v1/admin/sessions': () => list([session('hum_op'), session('hum_ada'), session('hum_ada', { identity_issuer: 'sigil:passkey' }), session('hum_ben', { revoked_at: T })]),
    'GET /v1/admin/rooms': () => list([room('room_1', 'build'), room('room_2', 'research'), room('room_old', 'pilot', T)]),
    'GET /v1/admin/rooms/members': () => list([member('ep_op', 'Morgan', { role: 'owner' }), member('ep_ada', 'Ada'), member('ep_bot', 'Codex', { kind: 'agent', owner_human_id: 'hum_ada' })]),
    'GET /v1/admin/invites': () => list([invite('inv_1', 'Hana', { email: 'hana@example.com', rooms: [{ room_id: 'room_1', role: 'room_manager' }] }), invite('inv_2', 'Ivo', { state: 'expired', expires_at: T })]),
    ...over,
  };
  const calls: { route: string; path: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit = {}) => {
    const url = new URL(path, 'https://rooms.test');
    const route = `${init.method ?? 'GET'} ${url.pathname}`;
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    calls.push({ route, path, body });
    const answer = await answers[route]?.(body, url);
    return answer instanceof Response ? answer : json(200, answer ?? { code: 'OK', items: [] });
  }));
  return { answers, calls, sent: (route: string) => calls.filter((call) => call.route === route) };
}

const SUSPEND = 'POST /v1/admin/humans/suspend';
const CREATE = 'POST /v1/admin/invites';
const VERIFY = 'POST /v1/auth/passkey/verify';

/** Refuses writes until someone signs in with a passkey. The browser has one ready. */
function relayWantingPasskey(over: Record<string, Answer> = {}) {
  let fresh = false;
  const relay = fakeRelay({
    [SUSPEND]: () => (fresh ? { code: 'OK' } : refuse(403, 'PASSKEY_REQUIRED')),
    'POST /v1/auth/passkey/options': () => ({ publicKey: { challenge: 'AQID', rpId: 'r', timeout: 1, userVerification: 'required', allowCredentials: [] } }),
    [VERIFY]: () => { fresh = true; return { code: 'OK' }; },
    ...over,
  });
  const credentials = stubWebAuthn({ get: async () => ({ id: 'c', type: 'public-key', response: { clientDataJSON: new ArrayBuffer(1), authenticatorData: new ArrayBuffer(1), signature: new ArrayBuffer(1), userHandle: null } }) });
  return { ...relay, credentials, isFresh: () => fresh };
}

class FakeSocket {
  static all: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  closed = false;
  constructor(public url: string) { FakeSocket.all.push(this); }
  close() { this.closed = true; }
}

const mainNav = () => within(screen.getByRole('navigation', { name: 'Main navigation' }));
const press = async (name: string, scope: { findByRole: typeof screen.findByRole } = screen) => userEvent.click(await scope.findByRole('button', { name }));
const section = async (name: string) => press(name, within(await screen.findByRole('navigation', { name: 'Admin sections' })));
const dialog = async (name: string) => within(await screen.findByRole('dialog', { name }));

async function openAdmin() {
  window.history.replaceState(null, '', '/admin');
  render(<App />);
  await screen.findByRole('heading', { name: 'Admin' });
}

/** Asks to suspend Ada, confirms, and answers the passkey dialog that follows. */
async function suspendAdaWithPasskey() {
  await press('Suspend Ada');
  await press('Suspend', await dialog('Suspend Ada?'));
  await press('Use your passkey', await dialog('Use your passkey first'));
}

beforeEach(() => {
  FakeSocket.all = [];
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => {
  vi.unstubAllGlobals();
  unstubWebAuthn();
  onlineManager.setOnline(true);
  window.history.replaceState(null, '', '/');
});

describe('who sees the admin page', () => {
  it('links it for the operator, and opens on a direct load of /admin', async () => {
    fakeRelay();
    await openAdmin();
    expect(mainNav().getByRole('button', { name: 'Admin' })).toHaveAttribute('aria-current', 'page');
    expect(mainNav().getByRole('button', { name: 'Rooms' })).not.toHaveAttribute('aria-current');
    await userEvent.click(mainNav().getByRole('button', { name: 'Rooms' }));
    expect(await screen.findByText('Pick a room.')).toBeInTheDocument();
    await userEvent.click(mainNav().getByRole('button', { name: 'Admin' }));
    expect(await screen.findByText('Ada')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/admin');
  });

  it('gives anyone else the rooms page at /admin, with no link and no admin request', async () => {
    const relay = fakeRelay({ 'GET /v1/auth/me': () => GUEST });
    window.history.replaceState(null, '', '/admin');
    render(<App />);
    expect(await screen.findByText('Pick a room.')).toBeInTheDocument();
    expect(mainNav().queryByRole('button', { name: 'Admin' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Admin' })).toBeNull();
    expect(relay.calls.filter(({ route }) => route.includes('/v1/admin'))).toEqual([]);
  });
});

describe('what the lists show', () => {
  it('says when the relay cut a list short', async () => {
    fakeRelay({ 'GET /v1/admin/humans': () => list([human('hum_ada', 'Ada'), human('hum_op', 'Morgan')], true) });
    await openAdmin();
    expect(await screen.findByText('Only the first 2 people are shown. There are more.')).toBeInTheDocument();
    await section('Rooms');
    await screen.findByText('research');
    expect(screen.queryByText(/There are more/)).toBeNull();
  });

  it('keeps the operator from suspending themselves', async () => {
    fakeRelay();
    await openAdmin();
    expect(await screen.findByRole('button', { name: 'Suspend Morgan' })).toBeDisabled();
    expect(screen.getByText('You can’t suspend yourself')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Suspend Ada' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Restore access for Ben' })).toBeEnabled();
  });

  it('offers no way to revoke a passkey or the operator’s own sign-in', async () => {
    fakeRelay();
    await openAdmin();
    await section('Sign-ins');
    expect(await screen.findByRole('button', { name: 'Revoke Passkey sign-in for Ada' })).toBeDisabled();
    expect(screen.getByText('Passkeys can’t be revoked here')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Revoke GitHub sign-in for Morgan' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Revoke GitHub sign-in for Ada' })).toBeEnabled();
  });

  it('shows one button per signed-in person, and ended sessions apart', async () => {
    fakeRelay({ 'POST /v1/admin/sessions/revoke': () => ({ code: 'OK', sessions: 2 }) });
    await openAdmin();
    await section('Sessions');
    expect(await screen.findByText('2 active sessions')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'End sessions for Ben' })).toBeNull();
    expect(screen.getByText('1 ended session')).toBeInTheDocument();
    await press('End sessions for Ada');
    await press('End sessions', await dialog('End all sessions for Ada?'));
    expect(await screen.findByText('2 sessions ended for Ada.')).toBeInTheDocument();
  });

  it('loads a room’s members when asked, and offers only the removals the relay allows', async () => {
    const relay = fakeRelay({ 'POST /v1/admin/rooms/remove-member': () => ({ code: 'OK', removed: true }) });
    await openAdmin();
    await section('Rooms');
    await press('Members of build');
    expect(await screen.findByRole('button', { name: 'Remove Morgan from build' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove Codex from build' })).toBeDisabled();
    expect(relay.sent('GET /v1/admin/rooms/members').map(({ path }) => path)).toEqual(['/v1/admin/rooms/members?room_id=room_1']);
    await press('Remove Ada from build');
    await press('Remove', await dialog('Remove Ada from build?'));
    expect(await screen.findByText('Ada is no longer in build.')).toBeInTheDocument();
    expect(relay.sent('POST /v1/admin/rooms/remove-member')[0]!.body).toEqual({ room_id: 'room_1', endpoint_id: 'ep_ada' });
  });
});

describe('confirming a write', () => {
  it('sends nothing until the operator confirms, and nothing at all on Cancel', async () => {
    const relay = fakeRelay({ [SUSPEND]: () => ({ code: 'OK' }) });
    await openAdmin();
    await press('Suspend Ada');
    const first = await dialog('Suspend Ada?');
    expect(first.getByText(/signed out everywhere/)).toBeInTheDocument();
    expect(relay.sent(SUSPEND)).toHaveLength(0);
    await press('Cancel', first);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(relay.sent(SUSPEND)).toHaveLength(0);

    const before = relay.sent('GET /v1/admin/humans').length;
    await press('Suspend Ada');
    await press('Suspend', await dialog('Suspend Ada?'));
    expect(await screen.findByText('Ada is suspended.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(relay.sent(SUSPEND).map(({ body }) => body)).toEqual([{ human_id: 'hum_ada' }]);
    await waitFor(() => expect(relay.sent('GET /v1/admin/humans').length).toBeGreaterThan(before));
  });

  it('does not call it done when the relay changed nothing', async () => {
    fakeRelay({ 'POST /v1/admin/invites/revoke': () => ({ code: 'OK', revoked: false }) });
    await openAdmin();
    await section('Invites');
    await press('Revoke the invite for Hana');
    await press('Revoke', await dialog('Revoke the invite for Hana?'));
    expect(await (await dialog('Revoke the invite for Hana?')).findByRole('alert')).toHaveTextContent('already used or revoked, so nothing changed');
    expect(screen.queryByText('The invite for Hana is revoked.')).toBeNull();
  });

  it('does not save up a write made offline and send it later', async () => {
    const relay = fakeRelay({ [SUSPEND]: () => { throw new TypeError('Failed to fetch'); } });
    await openAdmin();
    await press('Suspend Ada');
    onlineManager.setOnline(false);
    await press('Suspend', await dialog('Suspend Ada?'));
    expect(await (await dialog('Suspend Ada?')).findByRole('alert')).toHaveTextContent('may or may not have gone through');
    const before = relay.sent('GET /v1/admin/humans').length;
    onlineManager.setOnline(true);
    await waitFor(() => expect(relay.sent('GET /v1/admin/humans').length).toBeGreaterThan(before));
    expect(relay.sent(SUSPEND)).toHaveLength(1);
  });
});

describe('the passkey sign-in before a write', () => {
  it('sends the write again only when the operator confirms again', async () => {
    const relay = relayWantingPasskey();
    await openAdmin();
    await suspendAdaWithPasskey();
    const again = await dialog('Suspend Ada?');
    expect(again.getByRole('status')).toHaveTextContent('Nothing has changed yet');
    expect(relay.isFresh()).toBe(true);
    expect(relay.sent(SUSPEND)).toHaveLength(1);
    await press('Suspend', again);
    expect(await screen.findByText('Ada is suspended.')).toBeInTheDocument();
    expect(relay.sent(SUSPEND)).toHaveLength(2);
  });

  it('moves the live stream and the lists to the new session', async () => {
    const relay = relayWantingPasskey();
    await openAdmin();
    await waitFor(() => expect(FakeSocket.all).toHaveLength(1));
    const lists = () => relay.sent('GET /v1/admin/humans').length;
    await suspendAdaWithPasskey();
    await waitFor(() => expect(FakeSocket.all).toHaveLength(2));
    expect(relay.sent('POST /v1/rooms/ws-ticket')).toHaveLength(2);
    expect(FakeSocket.all.map(({ closed }) => closed)).toEqual([true, false]);
    await (await dialog('Suspend Ada?')).findByRole('status');
    // Frames sent between the two streams were missed, so the first open refreshes what is on screen.
    const before = lists();
    act(() => FakeSocket.all[1]!.onopen!());
    await waitFor(() => expect(lists()).toBeGreaterThan(before));
  });

  it('keeps the operator signed in when a request on the old session is refused meanwhile', async () => {
    const late = deferred<Response>();
    const verified = deferred<object>();
    let swapping = false;
    const relay = relayWantingPasskey({
      // The relay ends the old session before it answers with the new one.
      [VERIFY]: async () => { swapping = true; const answer = await verified.promise; swapping = false; return answer; },
      'GET /v1/auth/me': () => (swapping ? refuse(401, 'UNAUTHENTICATED') : OPERATOR),
    });
    await openAdmin();
    await press('Suspend Ada');
    relay.answers['GET /v1/admin/humans'] = () => late.promise;
    await press('Suspend', await dialog('Suspend Ada?'));
    await press('Use your passkey', await dialog('Use your passkey first'));
    await waitFor(() => expect(relay.sent(VERIFY)).toHaveLength(1));
    relay.answers['GET /v1/admin/humans'] = () => list([human('hum_ada', 'Ada'), human('hum_op', 'Morgan')]);
    await act(async () => { late.resolve(refuse(401, 'UNAUTHENTICATED')); });
    expect(screen.getByRole('dialog', { name: 'Use your passkey first' })).toBeInTheDocument();
    await act(async () => { verified.resolve({ code: 'OK' }); });
    expect((await dialog('Suspend Ada?')).getByRole('status')).toHaveTextContent('signed in again');
    expect(await screen.findByRole('button', { name: 'Suspend Ada' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('drops the write and the page when the passkey was someone else’s', async () => {
    let me = OPERATOR;
    const relay = relayWantingPasskey({ 'GET /v1/auth/me': () => me, [VERIFY]: () => { me = GUEST; return { code: 'OK' }; } });
    await openAdmin();
    await suspendAdaWithPasskey();
    expect(await screen.findByText('Pick a room.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mainNav().queryByRole('button', { name: 'Admin' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Signed in as Ada' })).toBeInTheDocument();
    expect(relay.sent(SUSPEND)).toHaveLength(1);
  });

  it('says nothing when the operator closes the passkey prompt, and lets them try again', async () => {
    const relay = relayWantingPasskey();
    relay.credentials.get.mockRejectedValueOnce(Object.assign(new Error('closed'), { name: 'NotAllowedError' }));
    await openAdmin();
    await suspendAdaWithPasskey();
    const passkey = await dialog('Use your passkey first');
    await waitFor(() => expect(passkey.getByRole('button', { name: 'Use your passkey' })).toBeEnabled());
    expect(relay.credentials.get).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    await press('Use your passkey', passkey);
    expect((await dialog('Suspend Ada?')).getByRole('status')).toHaveTextContent('signed in again');
    expect(relay.sent(SUSPEND)).toHaveLength(1);
  });

  it('sends an operator without a passkey to Settings', async () => {
    relayWantingPasskey({ 'GET /v1/auth/identities': () => ({ identities: [{ issuer: 'https://github.com', subject: '7', provider: 'github', label: 'GitHub', added_at: T, current: true }], providers: [], passkeys: true, reauth_until: null }) });
    await openAdmin();
    await press('Suspend Ada');
    await press('Suspend', await dialog('Suspend Ada?'));
    const passkey = await dialog('Use your passkey first');
    expect(await passkey.findByText(/You don’t have a passkey yet/)).toBeInTheDocument();
    expect(passkey.queryByRole('button', { name: 'Use your passkey' })).toBeNull();
    await press('Open Settings', passkey);
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/settings');
  });
});

describe('inviting someone', () => {
  const linkToken = 'example-only';
  const created = () => ({ code: 'OK', invite_id: 'inv_new', token: linkToken });

  async function openForm() {
    await openAdmin();
    await section('Invites');
    await userEvent.type(await screen.findByLabelText('Name'), ' Kai ');
  }

  it('pins the link to a Google address by default, and shows it once', async () => {
    const relay = fakeRelay({ [CREATE]: created });
    await openForm();
    await userEvent.type(screen.getByLabelText('Google email'), 'kai@example.com');
    await userEvent.click(await screen.findByLabelText('build'));
    await userEvent.click(screen.getByLabelText('research'));
    await userEvent.selectOptions(screen.getByLabelText('Role in research'), 'Room manager');
    // An archived room takes nobody new.
    await waitFor(() => expect(screen.queryByLabelText('pilot')).toBeNull());
    await press('Create invite link');

    const field = await screen.findByLabelText<HTMLInputElement>('Invite link');
    expect(relay.sent(CREATE).map(({ body }) => body)).toEqual([{
      name: 'Kai', email: 'kai@example.com', provider: 'google',
      rooms: [{ room_id: 'room_1', role: 'member' }, { room_id: 'room_2', role: 'room_manager' }],
    }]);
    const link = field.value;
    expect(link).toBe(`${window.location.origin}/invite#${linkToken}`);

    await press('Done');
    expect(screen.queryByLabelText('Invite link')).toBeNull();
    expect(document.body.innerHTML).not.toContain(linkToken);
    expect(screen.getByLabelText('Name')).toHaveValue('');
    // The invite page has to be able to read it.
    window.history.replaceState(null, '', link);
    expect(captureInviteFragment()).toBe(linkToken);
  });

  it('leaves the pin out only when the operator turns it off', async () => {
    const relay = fakeRelay({ [CREATE]: created });
    await openForm();
    // With the pin on, a missing address stops the form: it never becomes an open link.
    await press('Create invite link');
    expect(relay.sent(CREATE)).toHaveLength(0);
    await userEvent.click(screen.getByLabelText('Only this Google account can use the link'));
    expect(screen.getByText(/Anyone who gets the link can use it/)).toBeInTheDocument();
    await press('Create invite link');
    expect(await screen.findByText(/Anyone who has it can use it/)).toBeInTheDocument();
    expect(relay.sent(CREATE).map(({ body }) => body)).toEqual([{ name: 'Kai', rooms: [] }]);
  });

  it('makes no invite until the operator asks again after the passkey sign-in', async () => {
    let taken = 0;
    const relay = relayWantingPasskey({ [CREATE]: () => (relay.isFresh() ? (taken += 1, created()) : refuse(403, 'PASSKEY_REQUIRED')) });
    await openForm();
    await userEvent.type(screen.getByLabelText('Google email'), 'kai@example.com');
    await press('Create invite link');
    await press('Use your passkey', await dialog('Use your passkey first'));
    expect(await screen.findByText(/No invite exists yet/)).toBeInTheDocument();
    expect(relay.sent(CREATE)).toHaveLength(1);
    expect(screen.getByLabelText('Google email')).toHaveValue('kai@example.com');
    await press('Create invite link');
    expect(await screen.findByLabelText('Invite link')).toBeInTheDocument();
    expect(taken).toBe(1);
  });

  it('keeps a new link on screen when a sign-in the operator gave up on finishes late', async () => {
    const answered = deferred<object>();
    let fresh = false;
    const relay = relayWantingPasskey({
      [CREATE]: () => (fresh ? created() : refuse(403, 'PASSKEY_REQUIRED')),
      [VERIFY]: () => { fresh = true; return answered.promise; },
    });
    await openForm();
    await userEvent.type(screen.getByLabelText('Google email'), 'kai@example.com');
    await press('Create invite link');
    const passkey = await dialog('Use your passkey first');
    await press('Use your passkey', passkey);
    await waitFor(() => expect(relay.sent(VERIFY)).toHaveLength(1));
    await press('Cancel', passkey);
    await press('Create invite link');
    expect(await screen.findByLabelText('Invite link')).toBeInTheDocument();
    await act(async () => { answered.resolve({ code: 'OK' }); });
    await waitFor(() => expect(relay.sent('POST /v1/rooms/ws-ticket')).toHaveLength(2));
    expect(screen.getByLabelText('Invite link')).toBeInTheDocument();
  });
});
