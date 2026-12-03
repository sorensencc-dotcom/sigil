import type { ApprovalAssertion, ApprovalChallenge } from '../api/client';

// Same encoding and options as the relay's /approve page (sigil/relay/v1/approval-ui.mjs), so the
// relay verifies an in-room assertion exactly as it verifies one from that page.

export function webAuthnAvailable(): boolean {
  return typeof window !== 'undefined' && 'PublicKeyCredential' in window && typeof navigator.credentials?.get === 'function';
}

function bufferFromBase64Url(base64url: string): ArrayBuffer {
  const base64 = base64url.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '='));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

function base64UrlFromBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

interface AssertionCredential {
  id: string;
  response: { clientDataJSON: ArrayBuffer; authenticatorData: ArrayBuffer; signature: ArrayBuffer };
}

// Call this first thing in a click handler: an await before navigator.credentials.get can cost the
// user activation some browsers require.
export async function signApprovalChallenge(challenge: ApprovalChallenge): Promise<ApprovalAssertion> {
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: bufferFromBase64Url(challenge.webauthn_challenge),
      userVerification: 'required',
      timeout: 60_000,
      ...(challenge.rp_id ? { rpId: challenge.rp_id } : {}),
    },
  })) as AssertionCredential | null;
  if (!credential) throw new Error('Passkey request was cancelled.');
  return {
    credential_id: credential.id,
    client_data_json: base64UrlFromBuffer(credential.response.clientDataJSON),
    authenticator_data: base64UrlFromBuffer(credential.response.authenticatorData),
    signature: base64UrlFromBuffer(credential.response.signature),
  };
}
