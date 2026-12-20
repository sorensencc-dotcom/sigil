import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubWebAuthn, unstubWebAuthn } from '../testUtils';
import { addPasskey, fromBase64Url, PasskeyError, passkeysAvailable, signInWithPasskey, toBase64Url, toCreationOptions, toRequestOptions } from './passkey';

const bytes = (...values: number[]) => new Uint8Array(values).buffer;

const assertion = { id: 'cred-1', type: 'public-key', response: { clientDataJSON: bytes(1), authenticatorData: bytes(2), signature: bytes(3), userHandle: bytes(4) } };
const attestation = { id: 'cred-2', type: 'public-key', response: { clientDataJSON: bytes(5), attestationObject: bytes(6) } };

function stubFetch(routes: Record<string, (init: RequestInit) => Response>) {
  const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => (routes[url] ? routes[url]!(init) : new Response('{}', { status: 404 })));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const ok = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200 });

describe('passkey helpers', () => {
  afterEach(() => { vi.unstubAllGlobals(); unstubWebAuthn(); });

  it('round-trips base64url without padding', () => {
    const buf = bytes(0xfb, 0xff, 0x00, 0x10);
    expect(toBase64Url(buf)).toBe('-_8AEA');
    expect(new Uint8Array(fromBase64Url('-_8AEA'))).toEqual(new Uint8Array(buf));
    expect(toBase64Url(null)).toBe('');
  });

  it('is off unless the browser has WebAuthn', () => {
    expect(passkeysAvailable()).toBe(false);
    stubWebAuthn();
    expect(passkeysAvailable()).toBe(true);
  });

  it('turns the relay\'s JSON options into the browser\'s binary ones', () => {
    const request = toRequestOptions({ publicKey: { challenge: 'AQID', rpId: 'rooms.example.com', timeout: 1000, userVerification: 'required', allowCredentials: [{ type: 'public-key', id: 'BA' }] } });
    expect(new Uint8Array(request.publicKey!.challenge as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
    expect(request.publicKey!.rpId).toBe('rooms.example.com');
    expect(new Uint8Array(request.publicKey!.allowCredentials![0]!.id as ArrayBuffer)).toEqual(new Uint8Array([4]));
    const creation = toCreationOptions({ publicKey: {
      challenge: 'AQID', rp: { id: 'rooms.example.com', name: 'Sigil rooms' }, user: { id: 'BQY', name: 'Ada', displayName: 'Ada' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }], timeout: 1000, attestation: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' }, excludeCredentials: [{ type: 'public-key', id: 'Bw' }],
    } });
    expect(new Uint8Array(creation.publicKey!.user.id as ArrayBuffer)).toEqual(new Uint8Array([5, 6]));
    expect(creation.publicKey!.rp).toEqual({ id: 'rooms.example.com', name: 'Sigil rooms' });
    expect(new Uint8Array(creation.publicKey!.excludeCredentials![0]!.id as ArrayBuffer)).toEqual(new Uint8Array([7]));
  });

  it('signs in: options, the device prompt, then verify with the encoded answer', async () => {
    const credentials = stubWebAuthn({ get: async () => assertion });
    const fetchMock = stubFetch({
      '/v1/auth/passkey/options': ok({ publicKey: { challenge: 'AQID', rpId: 'rooms.example.com', timeout: 1000, userVerification: 'required', allowCredentials: [] } }),
      '/v1/auth/passkey/verify': ok({ ok: true }),
    });
    await signInWithPasskey();
    expect(credentials.get).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[1]!;
    expect(JSON.parse(init!.body as string)).toEqual({ id: 'cred-1', type: 'public-key', response: { clientDataJSON: 'AQ', authenticatorData: 'Ag', signature: 'Aw', userHandle: 'BA' } });
    // The sign-in routes are public: no CSRF header, but same-origin cookies.
    expect((init!.headers as Record<string, string>)['X-Sigil-CSRF']).toBeUndefined();
    expect(init!.credentials).toBe('same-origin');
  });

  it('reports a closed prompt as cancelled and a refusal with the relay\'s code', async () => {
    stubWebAuthn({ get: async () => { throw Object.assign(new Error('closed'), { name: 'NotAllowedError' }); } });
    stubFetch({ '/v1/auth/passkey/options': ok({ publicKey: { challenge: 'AQID', rpId: 'r', timeout: 1, userVerification: 'required', allowCredentials: [] } }) });
    await expect(signInWithPasskey()).rejects.toMatchObject({ code: 'cancelled' });

    stubWebAuthn({ get: async () => assertion });
    stubFetch({
      '/v1/auth/passkey/options': ok({ publicKey: { challenge: 'AQID', rpId: 'r', timeout: 1, userVerification: 'required', allowCredentials: [] } }),
      '/v1/auth/passkey/verify': () => new Response(JSON.stringify({ code: 'PASSKEY_DENIED', message: 'no' }), { status: 401 }),
    });
    const error = await signInWithPasskey().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PasskeyError);
    expect((error as PasskeyError).code).toBe('PASSKEY_DENIED');
  });

  it('adds a passkey with the CSRF header and the optional name', async () => {
    const credentials = stubWebAuthn({ create: async () => attestation });
    const fetchMock = stubFetch({
      '/v1/auth/passkeys/register/options': ok({ publicKey: {
        challenge: 'AQID', rp: { id: 'r', name: 'Sigil rooms' }, user: { id: 'BQY', name: 'Ada', displayName: 'Ada' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }], timeout: 1, attestation: 'none', authenticatorSelection: {}, excludeCredentials: [],
      } }),
      '/v1/auth/passkeys/register': ok({ registered: true }),
    });
    await addPasskey('Laptop');
    expect(credentials.create).toHaveBeenCalledTimes(1);
    for (const [, init] of fetchMock.mock.calls) expect((init!.headers as Record<string, string>)['X-Sigil-CSRF']).toBe('1');
    expect(JSON.parse(fetchMock.mock.calls[1]![1]!.body as string)).toEqual({ credential: { id: 'cred-2', type: 'public-key', response: { clientDataJSON: 'BQ', attestationObject: 'Bg' } }, label: 'Laptop' });
  });
});
