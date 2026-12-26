/** A sign-in provider the relay has turned on, as GET /v1/auth/providers lists it. */
export interface SignInProvider {
  name: string;
  label: string;
}

/** The form action that starts sign-in with one provider. */
export function startUrl(provider: string): string {
  return `/v1/auth/oauth/${encodeURIComponent(provider)}/start`;
}

/** A relay that predates the provider list offers GitHub only. */
export const FALLBACK_PROVIDERS: SignInProvider[] = [{ name: 'github', label: 'GitHub' }];

const NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** Keeps well-formed entries only; anything unexpected means the fallback. */
export function parseProviders(body: unknown): SignInProvider[] {
  const list = (body as { providers?: unknown } | null)?.providers;
  if (!Array.isArray(list)) return FALLBACK_PROVIDERS;
  const providers = list.filter((entry: unknown): entry is SignInProvider => {
    const p = entry as Partial<SignInProvider> | null;
    return !!p && typeof p.name === 'string' && NAME.test(p.name) && typeof p.label === 'string' && p.label.length > 0 && p.label.length <= 40;
  });
  return providers.length ? providers : FALLBACK_PROVIDERS;
}

/** True only when the relay says passkey sign-in is on. */
export function parsePasskeys(body: unknown): boolean {
  return (body as { passkeys?: unknown } | null)?.passkeys === true;
}

/** True only when the relay says it takes POST /v1/access-requests. */
export function parseAccessRequests(body: unknown): boolean {
  return (body as { access_requests?: unknown } | null)?.access_requests === true;
}
