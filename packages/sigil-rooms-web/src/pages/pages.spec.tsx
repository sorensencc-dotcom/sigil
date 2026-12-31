import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InvitePage } from './InvitePage';
import { LoginPage } from './LoginPage';
import { stubWebAuthn, unstubWebAuthn } from '../testUtils';

function stubProviders(body: unknown, status = 200) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (url === '/v1/auth/providers' ? new Response(JSON.stringify(body), { status }) : new Response('{}', { status: 404 }))));
}

describe('InvitePage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it('posts the token as a form field, keeps it out of the URL, and clears the fragment', async () => {
    stubProviders({ providers: [{ name: 'github', label: 'GitHub' }] });
    window.history.replaceState(null, '', '/invite#tok_secret');
    const replace = vi.spyOn(window.history, 'replaceState');
    const { container } = render(<InvitePage />);
    await screen.findByRole('button', { name: 'Continue with GitHub' });
    const form = container.querySelector('form')!;
    expect(form.getAttribute('method')?.toLowerCase()).toBe('post');
    expect(form.getAttribute('action')).toBe('/v1/auth/oauth/github/start');
    expect((form.querySelector('input[name="invite"]') as HTMLInputElement).value).toBe('tok_secret');
    expect(replace).toHaveBeenCalled();
    expect(window.location.hash).toBe('');
    expect(window.location.search).toBe('');
    expect(window.location.href).not.toContain('tok_secret');
    expect(localStorage.length + sessionStorage.length).toBe(0);
    replace.mockRestore();
  });

  it('carries the invite token in every provider form', async () => {
    stubProviders({ providers: [{ name: 'google', label: 'Google' }, { name: 'github', label: 'GitHub' }] });
    window.history.replaceState(null, '', '/invite#tok_two');
    const { container } = render(<InvitePage />);
    await screen.findByRole('button', { name: 'Continue with Google' });
    const forms = [...container.querySelectorAll('form')];
    expect(forms.map((f) => f.getAttribute('action'))).toEqual(['/v1/auth/oauth/google/start', '/v1/auth/oauth/github/start']);
    for (const form of forms) expect((form.querySelector('input[name="invite"]') as HTMLInputElement).value).toBe('tok_two');
  });
});

describe('LoginPage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it('posts to start with no invite field', async () => {
    stubProviders({ providers: [{ name: 'github', label: 'GitHub' }] });
    const { container } = render(<LoginPage />);
    await screen.findByRole('button', { name: 'Continue with GitHub' });
    const form = container.querySelector('form')!;
    expect(form.getAttribute('method')?.toLowerCase()).toBe('post');
    expect(form.getAttribute('action')).toBe('/v1/auth/oauth/github/start');
    expect(form.querySelector('input[name="invite"]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Continue with GitHub' })).toBeInTheDocument();
  });

  it('shows neutral copy per error code and never says whether an identity is linked', async () => {
    stubProviders({ providers: [{ name: 'github', label: 'GitHub' }] });
    const seen = new Map<string, string>();
    for (const code of ['denied', 'invite_required', 'invite_expired', 'provider_error']) {
      window.history.replaceState(null, '', `/login?error=${code}`);
      const { container, unmount } = render(<LoginPage />);
      const alert = container.querySelector('[role="alert"]');
      expect(alert, code).not.toBeNull();
      seen.set(code, alert!.textContent ?? '');
      expect(alert!.textContent).not.toMatch(/not linked|unknown|no account|not found|linked/i);
      unmount();
    }
    expect(new Set(seen.values()).size).toBe(4);
    // provider_error names no single provider: several can be on.
    expect(seen.get('provider_error')).not.toMatch(/GitHub|Google/);
    window.history.replaceState(null, '', '/login?error=bogus');
    const { container } = render(<LoginPage />);
    await screen.findByRole('button', { name: 'Continue with GitHub' });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});

describe('LoginPage providers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it('shows one button per provider the relay lists, in its order', async () => {
    stubProviders({ providers: [{ name: 'google', label: 'Google' }, { name: 'github', label: 'GitHub' }] });
    const { container } = render(<LoginPage />);
    await screen.findByRole('button', { name: 'Continue with Google' });
    expect(screen.getAllByRole('button', { name: /^Continue with / }).map((b) => b.textContent)).toEqual(['Continue with Google', 'Continue with GitHub']);
    expect([...container.querySelectorAll('form')].map((f) => f.getAttribute('action'))).toEqual(['/v1/auth/oauth/google/start', '/v1/auth/oauth/github/start']);
  });

  it('falls back to GitHub when the relay does not list providers', async () => {
    stubProviders({ code: 'NOT_FOUND' }, 404);
    render(<LoginPage />);
    expect(await screen.findByRole('button', { name: 'Continue with GitHub' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Continue with Google' })).toBeNull();
  });
});

describe('passkey sign-in button', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    unstubWebAuthn();
    window.history.replaceState(null, '', '/');
  });

  it('shows after the providers when the relay takes passkeys and the browser can use them', async () => {
    stubWebAuthn();
    stubProviders({ providers: [{ name: 'github', label: 'GitHub' }], passkeys: true });
    render(<LoginPage />);
    await screen.findByRole('button', { name: 'Sign in with a passkey' });
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Continue with GitHub', 'Sign in with a passkey']);
  });

  it('stays hidden when the relay or the browser lacks passkeys, and on an invite link', async () => {
    stubProviders({ providers: [{ name: 'github', label: 'GitHub' }], passkeys: true });
    const first = render(<LoginPage />);
    await screen.findByRole('button', { name: 'Continue with GitHub' });
    expect(screen.queryByRole('button', { name: 'Sign in with a passkey' })).toBeNull();
    first.unmount();

    stubWebAuthn();
    stubProviders({ providers: [{ name: 'github', label: 'GitHub' }] });
    const second = render(<LoginPage />);
    await screen.findByRole('button', { name: 'Continue with GitHub' });
    expect(screen.queryByRole('button', { name: 'Sign in with a passkey' })).toBeNull();
    second.unmount();

    stubProviders({ providers: [{ name: 'github', label: 'GitHub' }], passkeys: true });
    window.history.replaceState(null, '', '/invite#tok_secret');
    render(<InvitePage />);
    await screen.findByRole('button', { name: 'Continue with GitHub' });
    expect(screen.queryByRole('button', { name: 'Sign in with a passkey' })).toBeNull();
  });

  it('explains a passkey the relay does not know, and says nothing when the person closes the prompt', async () => {
    const credentials = stubWebAuthn({ get: async () => ({ id: 'c', type: 'public-key', response: { clientDataJSON: new ArrayBuffer(1), authenticatorData: new ArrayBuffer(1), signature: new ArrayBuffer(1), userHandle: null } }) });
    const options = { publicKey: { challenge: 'AQID', rpId: 'r', timeout: 1, userVerification: 'required', allowCredentials: [] } };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/v1/auth/providers') return new Response(JSON.stringify({ providers: [{ name: 'github', label: 'GitHub' }], passkeys: true }), { status: 200 });
      if (url === '/v1/auth/passkey/options') return new Response(JSON.stringify(options), { status: 200 });
      if (url === '/v1/auth/passkey/verify') return new Response(JSON.stringify({ code: 'PASSKEY_DENIED', message: 'x' }), { status: 401 });
      return new Response('{}', { status: 404 });
    }));
    render(<LoginPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in with a passkey' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('isn’t set up for this site');

    credentials.get.mockImplementationOnce(async () => { throw Object.assign(new Error('closed'), { name: 'NotAllowedError' }); });
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with a passkey' }));
    await vi.waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});

describe.each([
  ['LoginPage', LoginPage],
  ['InvitePage', InvitePage],
])('%s gate header', (_name, Page) => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it('renders the branded title inside .gate-header', async () => {
    stubProviders({ providers: [{ name: 'github', label: 'GitHub' }] });
    const { container } = render(<Page />);
    await screen.findByRole('button', { name: 'Continue with GitHub' });
    expect(container.querySelector('.gate-header h1')).toHaveTextContent('Sigil rooms');
  });

  it('omits the theme toggle when no theme handler is given', async () => {
    stubProviders({ providers: [{ name: 'github', label: 'GitHub' }] });
    render(<Page />);
    await screen.findByRole('button', { name: 'Continue with GitHub' });
    expect(screen.queryByRole('button', { name: /theme/i })).toBeNull();
  });

  it('shows the theme toggle and reports the opposite theme on click', async () => {
    const onThemeChange = vi.fn();
    render(<Page theme="dark" onThemeChange={onThemeChange} />);
    await userEvent.click(screen.getByRole('button', { name: 'Switch to light theme' }));
    expect(onThemeChange).toHaveBeenCalledWith('light');
  });

  it('reads a theme saved by the retired picker as dark or light', async () => {
    const onThemeChange = vi.fn();
    render(<Page theme="cast-iron-charlie-light" onThemeChange={onThemeChange} />);
    await userEvent.click(screen.getByRole('button', { name: 'Switch to dark theme' }));
    expect(onThemeChange).toHaveBeenCalledWith('dark');
  });
});
