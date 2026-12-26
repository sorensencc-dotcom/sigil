import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';

const ME = { human_id: 'h', endpoint_id: 'ep', display_name: 'Ada', is_operator: false };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function stubRelay({ session = false, providers = {}, accessStatus = 201 }: { session?: boolean; providers?: object; accessStatus?: number } = {}) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    void init;
    if (url === '/config.json') return json({ authMode: 'cookie' });
    if (url === '/v1/auth/me') return session ? json(ME) : json({ code: 'UNAUTHENTICATED' }, 401);
    if (url === '/v1/auth/providers') return json({ providers: [{ name: 'google', label: 'Google' }, { name: 'github', label: 'GitHub' }], ...providers });
    if (url === '/v1/access-requests') return json({}, accessStatus);
    return json([]);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const pitch = () => screen.queryByRole('heading', { name: 'Signed, auditable rooms for people and AI agents' });
const byEmail = () => screen.findByRole('link', { name: 'info@rewritelabs.io' });

async function fillAndSend() {
  await userEvent.type(await screen.findByLabelText('Name'), 'Grace');
  await userEvent.type(screen.getByLabelText('Email'), 'grace@example.com');
  await userEvent.type(screen.getByLabelText('Why do you want access?'), 'To review runs.');
  await userEvent.click(screen.getByRole('button', { name: 'Request access' }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('signed-out welcome page', () => {
  it('shows what Sigil Rooms is, the sign-in buttons and the email path at the root', async () => {
    stubRelay();
    render(<App />);
    expect(await byEmail()).toHaveAttribute('href', 'mailto:info@rewritelabs.io?subject=Sigil%20Rooms%20access');
    expect(pitch()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue with GitHub' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('sends an account with no invite to request access', async () => {
    window.history.replaceState(null, '', '/login?error=invite_required');
    stubRelay();
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Sigil Rooms is invite-only. Request access below, or open your invite link to sign in.');
    expect(await byEmail()).toBeInTheDocument();
    expect(pitch()).toBeInTheDocument();
  });

  it.each(['/', '/login?error=invite_required'])('takes a signed-in visit to %s straight to the rooms', async (path) => {
    window.history.replaceState(null, '', path);
    stubRelay({ session: true });
    render(<App />);
    expect(await screen.findByRole('button', { name: 'Sign out' })).toBeInTheDocument();
    expect(screen.getByText('Pick a room.')).toBeInTheDocument();
    expect(pitch()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('posts the form when the relay takes access requests', async () => {
    const fetchMock = stubRelay({ providers: { access_requests: true } });
    render(<App />);
    await fillAndSend();
    expect(await screen.findByRole('status')).toHaveTextContent('Your request was sent.');
    const [, init] = fetchMock.mock.calls.find(([url]) => url === '/v1/access-requests')!;
    expect(init).toMatchObject({ method: 'POST' });
    expect(JSON.parse(String(init!.body))).toEqual({ name: 'Grace', email: 'grace@example.com', why: 'To review runs.' });
  });

  it('keeps what was typed and offers email when the request fails', async () => {
    stubRelay({ providers: { access_requests: true }, accessStatus: 429 });
    render(<App />);
    await fillAndSend();
    expect(await screen.findByRole('alert')).toHaveTextContent('Your request could not be sent. Email info@rewritelabs.io instead.');
    expect(screen.getByLabelText('Name')).toHaveValue('Grace');
  });
});
