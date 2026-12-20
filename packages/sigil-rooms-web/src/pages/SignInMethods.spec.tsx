import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignInMethods } from './SignInMethods';
import { stubWebAuthn, unstubWebAuthn } from '../testUtils';

const GH = { issuer: 'https://github.com', subject: '1', provider: 'github', label: 'GitHub', added_at: '2029-01-01T00:00:00Z', current: true };
const GG = { issuer: 'https://accounts.google.com', subject: 'g-1', provider: 'google', label: 'Google', added_at: '2029-02-01T00:00:00Z', current: false };
const PROVIDERS = [{ name: 'google', label: 'Google' }, { name: 'github', label: 'GitHub' }];

function stub(body: () => unknown, onRemove?: (init: RequestInit) => Response) {
  const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
    if (url === '/v1/auth/identities') return new Response(JSON.stringify(body()), { status: 200 });
    if (url === '/v1/auth/identities/remove' && onRemove) return onRemove(init);
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderIt() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><SignInMethods /></QueryClientProvider>);
}

const inFive = () => new Date(Date.now() + 5 * 60_000).toISOString();

describe('SignInMethods', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('lists each sign-in, marks this session, and after a fresh sign-in offers Add for every provider', async () => {
    stub(() => ({ identities: [GH, GG], providers: PROVIDERS, reauth_until: inFive() }));
    const { container } = renderIt();
    const list = await screen.findByRole('list');
    const items = within(list).getAllByRole('listitem');
    expect(items.map((li) => li.querySelector('.sign-in-name')?.textContent)).toEqual(['GitHub', 'Google']);
    expect(within(items[0]!).getByText('This session')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove GitHub' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove Google' })).toBeEnabled();
    const addForms = [...container.querySelectorAll('.sign-in-add form')];
    expect(addForms.map((f) => f.getAttribute('action'))).toEqual(['/v1/auth/oauth/google/start', '/v1/auth/oauth/github/start']);
    for (const form of addForms) {
      expect(form.getAttribute('method')?.toLowerCase()).toBe('post');
      expect((form.querySelector('input[name="intent"]') as HTMLInputElement).value).toBe('link');
    }
    expect(screen.getByRole('button', { name: 'Add Google' })).toBeInTheDocument();
  });

  it('with an older sign-in, asks to confirm with a linked provider and come back to Settings, and keeps Remove off', async () => {
    stub(() => ({ identities: [GH, GG], providers: PROVIDERS, reauth_until: null }));
    const { container } = renderIt();
    await screen.findByRole('button', { name: 'Confirm with Google' });
    expect(screen.queryByRole('button', { name: /^Add / })).toBeNull();
    const forms = [...container.querySelectorAll('.sign-in-add form')];
    expect(forms.map((f) => (f.querySelector('input[name="return_to"]') as HTMLInputElement).value)).toEqual(['/settings', '/settings']);
    expect(forms.some((f) => f.querySelector('input[name="intent"]'))).toBe(false);
    expect(screen.getByRole('button', { name: 'Remove Google' })).toBeDisabled();
  });

  it('only offers to confirm with providers the person has linked', async () => {
    stub(() => ({ identities: [GH], providers: PROVIDERS, reauth_until: null }));
    renderIt();
    expect(await screen.findByRole('button', { name: 'Confirm with GitHub' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm with Google' })).toBeNull();
    // The only method cannot be removed.
    expect(screen.getByRole('button', { name: 'Remove GitHub' })).toBeDisabled();
  });

  it('shows the outcome of a round trip and clears it from the address bar', async () => {
    stub(() => ({ identities: [GH, GG], providers: PROVIDERS, reauth_until: inFive() }));
    window.history.replaceState(null, '', '/settings?accounts=link_conflict');
    renderIt();
    expect(await screen.findByRole('status')).toHaveTextContent('already signs in someone else');
    expect(window.location.search).toBe('');
    expect(window.location.pathname).toBe('/settings');
  });

  it('ignores an unknown outcome code', async () => {
    stub(() => ({ identities: [GH], providers: PROVIDERS, reauth_until: null }));
    window.history.replaceState(null, '', '/settings?accounts=<script>');
    renderIt();
    await screen.findByRole('list');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('removes a method with the CSRF header after confirming, then reloads the list', async () => {
    let current = [GH, GG];
    const fetchMock = stub(() => ({ identities: current, providers: PROVIDERS, reauth_until: inFive() }), (init) => {
      expect((init.headers as Record<string, string>)['X-Sigil-CSRF']).toBe('1');
      expect(JSON.parse(String(init.body))).toEqual({ issuer: GG.issuer, subject: GG.subject });
      current = [GH];
      return new Response('{"removed":true}', { status: 200 });
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderIt();
    await userEvent.click(await screen.findByRole('button', { name: 'Remove Google' }));
    await waitFor(() => expect(screen.queryByText('Google', { selector: '.sign-in-name' })).toBeNull());
    expect(screen.getByText('GitHub', { selector: '.sign-in-name' })).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/v1/auth/identities/remove')).toHaveLength(1);
  });

  it('shows the relay\'s reason when a removal is refused', async () => {
    stub(() => ({ identities: [GH, GG], providers: PROVIDERS, reauth_until: inFive() }), () => new Response(JSON.stringify({ code: 'LAST_SIGN_IN', message: 'This is your only sign-in method. Add another before removing it.' }), { status: 409 }));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderIt();
    await userEvent.click(await screen.findByRole('button', { name: 'Remove Google' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('only sign-in method');
  });
});

describe('SignInMethods passkeys', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    unstubWebAuthn();
    vi.restoreAllMocks();
  });

  const PK = { issuer: 'sigil:passkey', subject: 'cred-1', provider: 'passkey', label: 'Passkey (Laptop)', added_at: '2029-03-01T00:00:00Z', current: false };
  const regOptions = { publicKey: { challenge: 'AQID', rp: { id: 'r', name: 'Sigil rooms' }, user: { id: 'BQY', name: 'Ada', displayName: 'Ada' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }], timeout: 1, attestation: 'none', authenticatorSelection: {}, excludeCredentials: [] } };
  const loginOptions = { publicKey: { challenge: 'AQID', rpId: 'r', timeout: 1, userVerification: 'required', allowCredentials: [] } };

  function routes(map: Record<string, (init: RequestInit) => unknown>) {
    const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => (map[url] ? new Response(JSON.stringify(map[url]!(init)), { status: 200 }) : new Response('{}', { status: 404 })));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('after a fresh sign-in, adds a passkey on this device with an optional name and lists it', async () => {
    stubWebAuthn({ create: async () => ({ id: 'cred-1', type: 'public-key', response: { clientDataJSON: new ArrayBuffer(1), attestationObject: new ArrayBuffer(1) } }) });
    let current: unknown[] = [GH];
    const fetchMock = routes({
      '/v1/auth/identities': () => ({ identities: current, providers: PROVIDERS, reauth_until: inFive(), passkeys: true }),
      '/v1/auth/passkeys/register/options': () => regOptions,
      '/v1/auth/passkeys/register': () => { current = [GH, PK]; return { registered: true }; },
    });
    renderIt();
    await userEvent.type(await screen.findByLabelText('Passkey name (optional)'), 'Laptop');
    await userEvent.click(screen.getByRole('button', { name: 'Add a passkey' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Passkey added');
    expect(await screen.findByText('Passkey (Laptop)', { selector: '.sign-in-name' })).toBeInTheDocument();
    const register = fetchMock.mock.calls.find(([url]) => url === '/v1/auth/passkeys/register')!;
    expect(JSON.parse(String(register[1]!.body)).label).toBe('Laptop');
  });

  it('offers no passkey button when the relay or the browser lacks passkeys', async () => {
    routes({ '/v1/auth/identities': () => ({ identities: [GH], providers: PROVIDERS, reauth_until: inFive(), passkeys: true }) });
    renderIt();
    await screen.findByRole('button', { name: 'Add GitHub' });
    expect(screen.queryByRole('button', { name: 'Add a passkey' })).toBeNull();
    cleanup();
    stubWebAuthn();
    routes({ '/v1/auth/identities': () => ({ identities: [GH], providers: PROVIDERS, reauth_until: inFive() }) });
    renderIt();
    await screen.findByRole('button', { name: 'Add GitHub' });
    expect(screen.queryByRole('button', { name: 'Add a passkey' })).toBeNull();
  });

  it('with an older sign-in, confirms with a passkey in place and reopens changes', async () => {
    stubWebAuthn({ get: async () => ({ id: 'cred-1', type: 'public-key', response: { clientDataJSON: new ArrayBuffer(1), authenticatorData: new ArrayBuffer(1), signature: new ArrayBuffer(1), userHandle: null } }) });
    let until: string | null = null;
    routes({
      '/v1/auth/identities': () => ({ identities: [GH, PK], providers: PROVIDERS, reauth_until: until, passkeys: true }),
      '/v1/auth/passkey/options': () => loginOptions,
      '/v1/auth/passkey/verify': () => { until = inFive(); return { ok: true }; },
    });
    renderIt();
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm with a passkey' }));
    expect(await screen.findByRole('button', { name: 'Add a passkey' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm with a passkey' })).toBeNull();
  });

  it('says nothing when the person closes the passkey prompt', async () => {
    stubWebAuthn({ create: async () => { throw Object.assign(new Error('closed'), { name: 'NotAllowedError' }); } });
    routes({
      '/v1/auth/identities': () => ({ identities: [GH], providers: PROVIDERS, reauth_until: inFive(), passkeys: true }),
      '/v1/auth/passkeys/register/options': () => regOptions,
    });
    renderIt();
    await userEvent.click(await screen.findByRole('button', { name: 'Add a passkey' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add a passkey' })).toBeEnabled());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
