// Passkey sign-in (#434). Separate from rooms/webauthn.ts on purpose: that file
// signs approvals with approval keys; this one only signs people in, and a
// sign-in passkey never approves anything.

export function passkeysAvailable(): boolean {
  return typeof window !== 'undefined'
    && typeof window.PublicKeyCredential === 'function'
    && typeof navigator.credentials?.get === 'function'
    && typeof navigator.credentials?.create === 'function';
}

export function fromBase64Url(value: string): ArrayBuffer {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '='));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

export function toBase64Url(buffer: ArrayBuffer | null | undefined): string {
  if (!buffer) return '';
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

/** A refusal the page can show as is. `cancelled` means the person closed the prompt. */
export class PasskeyError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

async function post<T>(path: string, body: unknown, csrf: boolean): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (csrf) headers['X-Sigil-CSRF'] = '1';
  const response = await fetch(path, { method: 'POST', credentials: 'same-origin', headers, body: JSON.stringify(body ?? {}) });
  let json: unknown = null;
  try { json = await response.json(); } catch { json = null; }
  if (!response.ok) {
    const error = (json ?? {}) as { code?: string; message?: string };
    throw new PasskeyError(error.code ?? `HTTP_${response.status}`, error.message ?? 'Something went wrong. Try again.');
  }
  return json as T;
}

// The browser throws NotAllowedError when the person cancels or the prompt times out.
function fromDomError(error: unknown): PasskeyError {
  if (error instanceof PasskeyError) return error;
  const name = (error as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'AbortError') return new PasskeyError('cancelled', 'The passkey prompt was closed.');
  if (name === 'InvalidStateError') return new PasskeyError('already_registered', 'This device already has a passkey for this account.');
  return new PasskeyError('failed', 'Your device couldn’t use a passkey. Try again.');
}

interface RequestOptionsJson {
  publicKey: { challenge: string; rpId: string; timeout: number; userVerification: UserVerificationRequirement; allowCredentials: { type: 'public-key'; id: string }[] };
}

interface CreationOptionsJson {
  publicKey: {
    challenge: string;
    rp: { id: string; name: string };
    user: { id: string; name: string; displayName: string };
    pubKeyCredParams: { type: 'public-key'; alg: number }[];
    timeout: number;
    attestation: AttestationConveyancePreference;
    authenticatorSelection: AuthenticatorSelectionCriteria;
    excludeCredentials: { type: 'public-key'; id: string }[];
  };
}

export function toRequestOptions(json: RequestOptionsJson): CredentialRequestOptions {
  const p = json.publicKey;
  return {
    publicKey: {
      challenge: fromBase64Url(p.challenge), rpId: p.rpId, timeout: p.timeout, userVerification: p.userVerification,
      allowCredentials: (p.allowCredentials ?? []).map((c) => ({ type: 'public-key' as const, id: fromBase64Url(c.id) })),
    },
  };
}

export function toCreationOptions(json: CreationOptionsJson): CredentialCreationOptions {
  const p = json.publicKey;
  return {
    publicKey: {
      challenge: fromBase64Url(p.challenge), rp: p.rp, timeout: p.timeout, attestation: p.attestation,
      user: { ...p.user, id: fromBase64Url(p.user.id) },
      pubKeyCredParams: p.pubKeyCredParams, authenticatorSelection: p.authenticatorSelection,
      excludeCredentials: (p.excludeCredentials ?? []).map((c) => ({ type: 'public-key' as const, id: fromBase64Url(c.id) })),
    },
  };
}

interface AssertionLike { id: string; type: string; response: { clientDataJSON: ArrayBuffer; authenticatorData: ArrayBuffer; signature: ArrayBuffer; userHandle: ArrayBuffer | null } }
interface AttestationLike { id: string; type: string; response: { clientDataJSON: ArrayBuffer; attestationObject: ArrayBuffer } }

export function assertionToJson(credential: AssertionLike) {
  return {
    id: credential.id, type: credential.type,
    response: {
      clientDataJSON: toBase64Url(credential.response.clientDataJSON),
      authenticatorData: toBase64Url(credential.response.authenticatorData),
      signature: toBase64Url(credential.response.signature),
      userHandle: credential.response.userHandle ? toBase64Url(credential.response.userHandle) : null,
    },
  };
}

export function attestationToJson(credential: AttestationLike) {
  return {
    id: credential.id, type: credential.type,
    response: { clientDataJSON: toBase64Url(credential.response.clientDataJSON), attestationObject: toBase64Url(credential.response.attestationObject) },
  };
}

/**
 * Signs in with any passkey this device holds for the site. On success the
 * relay has set the session cookie; the caller decides where to go next.
 */
export async function signInWithPasskey(): Promise<void> {
  const options = await post<RequestOptionsJson>('/v1/auth/passkey/options', {}, false);
  let credential: Credential | null;
  try { credential = await navigator.credentials.get(toRequestOptions(options)); }
  catch (error) { throw fromDomError(error); }
  if (!credential) throw new PasskeyError('cancelled', 'The passkey prompt was closed.');
  await post('/v1/auth/passkey/verify', assertionToJson(credential as unknown as AssertionLike), false);
}

/** Adds a passkey on this device to the signed-in person's sign-in methods. */
export async function addPasskey(label?: string): Promise<void> {
  const options = await post<CreationOptionsJson>('/v1/auth/passkeys/register/options', {}, true);
  let credential: Credential | null;
  try { credential = await navigator.credentials.create(toCreationOptions(options)); }
  catch (error) { throw fromDomError(error); }
  if (!credential) throw new PasskeyError('cancelled', 'The passkey prompt was closed.');
  await post('/v1/auth/passkeys/register', { credential: attestationToJson(credential as unknown as AttestationLike), ...(label ? { label } : {}) }, true);
}
