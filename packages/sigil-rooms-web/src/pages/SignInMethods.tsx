import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { startUrl, type SignInProvider } from './startUrl';
import { addPasskey, PasskeyError, passkeysAvailable, signInWithPasskey } from '../auth/passkey';

/** One of the signed-in person's own sign-ins, as GET /v1/auth/identities lists it. */
export interface SignInIdentity {
  issuer: string;
  subject: string;
  provider: string | null;
  label: string;
  added_at: string;
  current: boolean;
}

interface IdentitiesResponse {
  identities: SignInIdentity[];
  providers: SignInProvider[];
  /** Adding or removing works until this time; after it, sign in again. */
  reauth_until: string | null;
  /** The relay takes passkeys. */
  passkeys: boolean;
}

export const identitiesKey = ['auth', 'identities'] as const;

class IdentitiesError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// Anything missing or malformed reads as empty rather than breaking Settings.
function normalize(body: unknown): IdentitiesResponse {
  const raw = (body ?? {}) as Partial<IdentitiesResponse>;
  return {
    identities: Array.isArray(raw.identities) ? raw.identities.filter((i) => i && typeof i.issuer === 'string' && typeof i.subject === 'string') : [],
    providers: Array.isArray(raw.providers) ? raw.providers.filter((p) => p && typeof p.name === 'string' && typeof p.label === 'string') : [],
    reauth_until: typeof raw.reauth_until === 'string' ? raw.reauth_until : null,
    passkeys: raw.passkeys === true,
  };
}

// Cookie mode only: same-origin, and the CSRF header on every write.
async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (method !== 'GET') headers['X-Sigil-CSRF'] = '1';
  const response = await fetch(path, { method, credentials: 'same-origin', headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let json: unknown = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!response.ok) {
    const error = (json ?? {}) as { code?: string; message?: string };
    throw new IdentitiesError(error.code ?? `HTTP_${response.status}`, error.message ?? 'Something went wrong. Try again.');
  }
  return json as T;
}

/** The signed-in person's own sign-ins. Cookie mode only. */
export function useSignInIdentities() {
  return useQuery({ queryKey: identitiesKey, queryFn: async () => normalize(await call<unknown>('GET', '/v1/auth/identities')) });
}

// What came back from a provider round trip (the relay redirects to /settings?accounts=<code>).
const OUTCOMES: Record<string, { text: string; good: boolean }> = {
  linked: { text: 'Sign-in method added.', good: true },
  already_linked: { text: 'That account is already one of your sign-in methods.', good: true },
  link_conflict: { text: 'That account already signs in someone else here, so it can’t be added to yours.', good: false },
  reauth_required: { text: 'For your security, sign in again, then add the method within 5 minutes.', good: false },
  signed_out: { text: 'Your session ended before the account could be added. Sign in and try again.', good: false },
  cancelled: { text: 'Adding a sign-in method was cancelled.', good: false },
  provider_error: { text: 'The sign-in service couldn’t complete that. Try again in a moment.', good: false },
  denied: { text: 'That account can’t be added. Ask the room operator if you need it.', good: false },
};

/** Reads ?accounts= once and clears it from the address bar. */
function useOutcome(): string | null {
  const [code] = useState(() => new URLSearchParams(window.location.search).get('accounts'));
  useEffect(() => {
    if (!code) return;
    const url = new URL(window.location.href);
    url.searchParams.delete('accounts');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  }, [code]);
  return code && Object.prototype.hasOwnProperty.call(OUTCOMES, code) ? code : null;
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

const dateLabel = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
const timeLabel = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/**
 * Settings, "Sign-in methods": the person's linked accounts, with Add and
 * Remove. Both need a sign-in in the last 5 minutes; when it is older, the
 * section offers to sign in again and come straight back here.
 */
export function SignInMethods() {
  const queryClient = useQueryClient();
  const outcome = useOutcome();
  const outcomeInfo = outcome ? OUTCOMES[outcome] : undefined;
  const now = useNow(15_000);
  const identities = useSignInIdentities();
  const [passkeyName, setPasskeyName] = useState('');
  const [passkeyNote, setPasskeyNote] = useState<string | null>(null);
  const passkeyMessage = (error: unknown) => (error instanceof PasskeyError && error.code === 'cancelled' ? null : (error as Error).message);
  const addKey = useMutation({
    mutationFn: () => addPasskey(passkeyName.trim() || undefined),
    onMutate: () => setPasskeyNote(null),
    onSuccess: async () => { setPasskeyName(''); setPasskeyNote('Passkey added. You can use it next time you sign in.'); await queryClient.invalidateQueries({ queryKey: identitiesKey }); },
  });
  // Signing in again with a passkey gives a fresh session without leaving the page.
  const confirmKey = useMutation({
    mutationFn: () => signInWithPasskey(),
    onSuccess: async () => { await queryClient.invalidateQueries({ queryKey: identitiesKey }); },
  });
  const remove = useMutation({
    mutationFn: (identity: SignInIdentity) => call<{ removed: boolean }>('POST', '/v1/auth/identities/remove', { issuer: identity.issuer, subject: identity.subject }),
    onSuccess: async () => { await queryClient.invalidateQueries({ queryKey: identitiesKey }); },
  });

  const data = identities.data;
  const fresh = Boolean(data?.reauth_until && Date.parse(data.reauth_until) > now);
  const onlyOne = (data?.identities.length ?? 0) < 2;
  const linkedProviders = new Set((data?.identities ?? []).map((i) => i.provider).filter(Boolean));
  const reauthProviders = (data?.providers ?? []).filter((p) => linkedProviders.has(p.name));
  const canPasskey = Boolean(data?.passkeys) && passkeysAvailable();
  const passkeyError = addKey.error ? passkeyMessage(addKey.error) : confirmKey.error ? passkeyMessage(confirmKey.error) : null;

  return (
    <section aria-labelledby="sign-in-methods-title" className="settings-content sign-in-methods">
      <h2 id="sign-in-methods-title">Sign-in methods</h2>
      <p className="settings-note">Each of these signs you in to the same account. Accounts are never matched by email address.</p>
      {outcomeInfo ? <p role="status" className={`sign-in-outcome ${outcomeInfo.good ? 'is-good' : 'is-bad'}`}>{outcomeInfo.text}</p> : null}
      {identities.isLoading ? <p>Loading sign-in methods…</p> : null}
      {identities.error ? <p className="settings-note">Sign-in methods could not be loaded.</p> : null}
      {data ? (
        <>
          <ul className="sign-in-list">
            {data.identities.map((identity) => (
              <li key={`${identity.issuer}|${identity.subject}`}>
                <span className="sign-in-name">{identity.label}</span>
                <span className="sign-in-meta">Added {dateLabel(identity.added_at)}</span>
                {identity.current ? <span className="badge">This session</span> : null}
                <button
                  type="button"
                  className="danger"
                  aria-label={`Remove ${identity.label}`}
                  disabled={!fresh || identity.current || onlyOne || remove.isPending}
                  title={identity.current ? 'You are signed in with this one' : onlyOne ? 'Add another method before removing this one' : undefined}
                  onClick={() => {
                    if (window.confirm(`Remove ${identity.label} as a way to sign in? Sessions that used it will end.`)) remove.mutate(identity);
                  }}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
          {remove.error ? <p role="alert">{(remove.error as Error).message}</p> : null}
          {fresh ? (
            <div className="sign-in-add">
              <p className="settings-note">You can add or remove methods until {timeLabel(data.reauth_until!)}.</p>
              {data.providers.map((provider) => (
                <form key={provider.name} method="post" action={startUrl(provider.name)}>
                  <input type="hidden" name="intent" value="link" />
                  <button type="submit">Add {provider.label}</button>
                </form>
              ))}
              {canPasskey ? (
                <form
                  className="passkey-add"
                  onSubmit={(event) => { event.preventDefault(); addKey.mutate(); }}
                >
                  <label htmlFor="passkey-name" className="sr-only">Passkey name (optional)</label>
                  <input id="passkey-name" type="text" maxLength={60} placeholder="Name, e.g. Laptop (optional)" value={passkeyName} onChange={(e) => setPasskeyName(e.target.value)} />
                  <button type="submit" disabled={addKey.isPending}>Add a passkey</button>
                </form>
              ) : null}
            </div>
          ) : (
            <div className="sign-in-add">
              <p className="settings-note">To add or remove a method, confirm it’s you by signing in again. You’ll come straight back here.</p>
              {reauthProviders.map((provider) => (
                <form key={provider.name} method="post" action={startUrl(provider.name)}>
                  <input type="hidden" name="return_to" value="/settings" />
                  <button type="submit">Confirm with {provider.label}</button>
                </form>
              ))}
              {canPasskey && linkedProviders.has('passkey') ? (
                <button type="button" disabled={confirmKey.isPending} onClick={() => confirmKey.mutate()}>Confirm with a passkey</button>
              ) : null}
            </div>
          )}
          {passkeyNote ? <p role="status" className="sign-in-outcome is-good">{passkeyNote}</p> : null}
          {passkeyError ? <p role="alert">{passkeyError}</p> : null}
        </>
      ) : null}
    </section>
  );
}
