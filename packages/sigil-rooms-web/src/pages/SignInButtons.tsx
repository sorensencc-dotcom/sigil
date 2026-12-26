import { useEffect, useState } from 'react';
import { parseAccessRequests, parsePasskeys, parseProviders, startUrl, FALLBACK_PROVIDERS, type SignInProvider } from './startUrl';
import { PasskeyError, passkeysAvailable, signInWithPasskey } from '../auth/passkey';

export interface SignInOptions {
  providers: SignInProvider[];
  /** The relay takes passkeys. The page still checks the browser can use them. */
  passkeys: boolean;
  /** The relay takes access requests from signed-out visitors. */
  accessRequests: boolean;
}

/** Reads which sign-in methods the relay offers. Null until known. */
export function useSignInProviders(): SignInOptions | null {
  const [options, setOptions] = useState<SignInOptions | null>(null);
  useEffect(() => {
    let live = true;
    (async () => {
      let next: SignInOptions = { providers: FALLBACK_PROVIDERS, passkeys: false, accessRequests: false };
      try {
        const response = await fetch('/v1/auth/providers', { credentials: 'same-origin', headers: { accept: 'application/json' } });
        if (response.ok) {
          const body: unknown = await response.json();
          next = { providers: parseProviders(body), passkeys: parsePasskeys(body), accessRequests: parseAccessRequests(body) };
        }
      } catch {
        // An older relay, or the relay is unreachable: offer GitHub as before.
      }
      if (live) setOptions(next);
    })();
    return () => { live = false; };
  }, []);
  return options;
}

function PasskeyIcon() {
  return (
    <svg className="provider-icon" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="15" r="4" />
      <path d="M10.85 12.15 19 4" />
      <path d="m18 5 2 2" />
      <path d="m15 8 2 2" />
    </svg>
  );
}

/**
 * Signs in with a passkey already added in Settings. It needs no invite: a
 * passkey only ever signs in the person who added it.
 */
function PasskeyButton() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        className="provider-button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await signInWithPasskey();
            window.location.assign('/');
          } catch (e) {
            const err = e instanceof PasskeyError ? e : new PasskeyError('failed', 'Something went wrong. Try again.');
            if (err.code !== 'cancelled') setError(err.code === 'PASSKEY_DENIED' ? 'That passkey isn’t set up for this site. Sign in another way, then add it in Settings.' : err.message);
            setBusy(false);
          }
        }}
      >
        <PasskeyIcon />
        <span>Sign in with a passkey</span>
      </button>
      {error ? <p role="alert" className="error">{error}</p> : null}
    </>
  );
}

function ProviderIcon({ name }: { name: string }) {
  if (name === 'google') {
    return (
      <svg className="provider-icon" width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
        <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
        <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
        <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
        <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
      </svg>
    );
  }
  if (name === 'github') {
    return (
      <svg className="provider-icon" width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
        <path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
      </svg>
    );
  }
  return null;
}

/**
 * One form per provider: a plain form POST, so the browser sends the public
 * Origin the relay's start check needs. An invite token, when present, rides
 * along as a hidden field and never touches the URL.
 */
export function SignInButtons({ invite }: { invite?: string }) {
  return <SignInList options={useSignInProviders()} invite={invite} />;
}

/** The same buttons for a page that has already read the sign-in options. */
export function SignInList({ options, invite }: { options: SignInOptions | null; invite?: string }) {
  if (!options) return <div className="provider-list" aria-busy="true" />;
  // An invite is redeemed through a provider; a passkey belongs to someone already in.
  const showPasskey = options.passkeys && invite === undefined && passkeysAvailable();
  return (
    <div className="provider-list">
      {options.providers.map((provider) => (
        <form key={provider.name} method="post" action={startUrl(provider.name)}>
          {invite !== undefined ? <input type="hidden" name="invite" value={invite} /> : null}
          <button type="submit" className="provider-button">
            <ProviderIcon name={provider.name} />
            <span>Continue with {provider.label}</span>
          </button>
        </form>
      ))}
      {showPasskey ? <PasskeyButton /> : null}
    </div>
  );
}
