// Passkey sign-in for rooms (#434). A signed-in person adds a passkey from
// Settings; later the passkey signs them in with no provider round trip.
//
// Kept apart from approvals on purpose: approval keys live in
// human_credentials and are checked by approval-ceremony.mjs. A sign-in
// passkey lives in sign_in_passkeys, is never read by the approval path, and
// grants only an ordinary cookie session.
//
// Each passkey is also an identity row (issuer PASSKEY_ISSUER, subject = the
// credential id, verified_via 'passkey'), so sessions, Connected accounts and
// removal work exactly as they do for Google and GitHub.
import crypto from 'node:crypto';

export const PASSKEY_ISSUER = 'sigil:passkey';
export const CHALLENGE_TTL_MS = 5 * 60_000;
// ES256, EdDSA, RS256 (Windows Hello still offers RS256 on some machines).
export const PUB_KEY_CRED_PARAMS = [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }, { type: 'public-key', alg: -257 }];

const fail = (message) => Object.assign(new Error(message), { code: 'PASSKEY_INVALID' });
const b64u = (value) => Buffer.from(value).toString('base64url');
const fromB64u = (value) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) throw fail('expected base64url');
  return Buffer.from(value, 'base64url');
};

// Minimal CBOR (RFC 8949) reader: the subset WebAuthn attestation objects and
// COSE keys use. Definite lengths only.
function readCbor(data, offset = 0, depth = 0) {
  if (depth > 8) throw fail('CBOR nested too deep');
  if (offset >= data.length) throw fail('CBOR read out of bounds');
  const first = data[offset++];
  const major = first >> 5; let length = first & 31;
  if (length >= 28) throw fail('unsupported CBOR length');
  if (length === 24) { if (offset + 1 > data.length) throw fail('CBOR read out of bounds'); length = data[offset]; offset += 1; }
  else if (length === 25) { if (offset + 2 > data.length) throw fail('CBOR read out of bounds'); length = data.readUInt16BE(offset); offset += 2; }
  else if (length === 26) { if (offset + 4 > data.length) throw fail('CBOR read out of bounds'); length = data.readUInt32BE(offset); offset += 4; }
  else if (length === 27) throw fail('unsupported CBOR length');
  if (major === 0) return { value: length, offset };
  if (major === 1) return { value: -1 - length, offset };
  if (major === 2 || major === 3) {
    if (offset + length > data.length) throw fail('CBOR read out of bounds');
    const bytes = data.subarray(offset, offset + length);
    return { value: major === 2 ? Buffer.from(bytes) : bytes.toString('utf8'), offset: offset + length };
  }
  if (major === 4) {
    if (length > 64) throw fail('CBOR array too long');
    const value = [];
    for (let i = 0; i < length; i++) { const item = readCbor(data, offset, depth + 1); value.push(item.value); offset = item.offset; }
    return { value, offset };
  }
  if (major === 5) {
    if (length > 64) throw fail('CBOR map too long');
    const value = new Map();
    for (let i = 0; i < length; i++) { const key = readCbor(data, offset, depth + 1); const item = readCbor(data, key.offset, depth + 1); value.set(key.value, item.value); offset = item.offset; }
    return { value, offset };
  }
  if (major === 7 && (length === 20 || length === 21 || length === 22)) return { value: length === 21 ? true : length === 20 ? false : null, offset };
  throw fail('unsupported CBOR type');
}

// COSE_Key -> { algorithm, publicKey (KeyObject), spki (DER Buffer) }.
export function coseToKey(cose) {
  if (!(cose instanceof Map)) throw fail('COSE key is not a map');
  const kty = cose.get(1); const alg = cose.get(3);
  let key;
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) {
    const x = cose.get(-2); const y = cose.get(-3);
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw fail('bad EC key');
    key = { algorithm: 'ES256', publicKey: crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(x), y: b64u(y) }, format: 'jwk' }) };
  } else if (kty === 1 && alg === -8 && cose.get(-1) === 6) {
    const x = cose.get(-2);
    if (!Buffer.isBuffer(x) || x.length !== 32) throw fail('bad OKP key');
    key = { algorithm: 'EdDSA', publicKey: crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64u(x) }, format: 'jwk' }) };
  } else if (kty === 3 && alg === -257) {
    const n = cose.get(-1); const e = cose.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256) throw fail('bad RSA key');
    key = { algorithm: 'RS256', publicKey: crypto.createPublicKey({ key: { kty: 'RSA', n: b64u(n), e: b64u(e) }, format: 'jwk' }) };
  } else {
    throw fail('unsupported key type or algorithm');
  }
  return { ...key, spki: key.publicKey.export({ format: 'der', type: 'spki' }) };
}

export const keyFromStored = ({ public_key: spki }) => crypto.createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' });

// The WebAuthn user handle for a human: stable, opaque, and not the id itself.
export const userHandleFor = (humanId) => b64u(crypto.createHash('sha256').update(`sigil-passkey-user:${humanId}`).digest());

const rpIdHash = (rpId) => crypto.createHash('sha256').update(rpId).digest();

function checkClientData(clientDataJSON, { type, challenge, origin }) {
  const raw = fromB64u(clientDataJSON);
  let data;
  try { data = JSON.parse(raw.toString('utf8')); } catch { throw fail('clientDataJSON is not JSON'); }
  if (data?.type !== type) throw fail('wrong ceremony type');
  if (typeof data.challenge !== 'string' || typeof challenge !== 'string' || !challenge) throw fail('challenge mismatch');
  const a = Buffer.from(data.challenge); const b = Buffer.from(challenge);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw fail('challenge mismatch');
  if (data.origin !== origin) throw fail('origin mismatch');
  if (data.crossOrigin === true) throw fail('cross-origin ceremony');
  return raw;
}

// Flags: UP (0x01) and UV (0x04) are both required; a passkey is a full sign-in.
function checkAuthData(authData, rpId) {
  if (authData.length < 37) throw fail('authenticator data too short');
  if (!crypto.timingSafeEqual(authData.subarray(0, 32), rpIdHash(rpId))) throw fail('rpId mismatch');
  const flags = authData[32];
  if (!(flags & 0x01)) throw fail('user not present');
  if (!(flags & 0x04)) throw fail('user not verified');
  return { flags, signCount: authData.readUInt32BE(33) };
}

// Registration (navigator.credentials.create). Attestation is not verified:
// the relay asks for attestation 'none' and only needs the key.
export function verifyRegistration({ credential, challenge, origin, rpId }) {
  const response = credential?.response;
  if (!response || typeof credential.id !== 'string') throw fail('missing credential');
  if (credential.type !== undefined && credential.type !== 'public-key') throw fail('wrong credential type');
  checkClientData(response.clientDataJSON, { type: 'webauthn.create', challenge, origin });
  const decoded = readCbor(fromB64u(response.attestationObject));
  const root = decoded.value;
  if (!(root instanceof Map) || !Buffer.isBuffer(root.get('authData'))) throw fail('bad attestation object');
  const authData = root.get('authData');
  const { flags, signCount } = checkAuthData(authData, rpId);
  if (!(flags & 0x40)) throw fail('no attested credential data');
  if (authData.length < 55) throw fail('authenticator data too short');
  const idLength = authData.readUInt16BE(53);
  if (idLength < 16 || idLength > 1023 || 55 + idLength > authData.length) throw fail('bad credential id length');
  const credentialId = authData.subarray(55, 55 + idLength);
  if (b64u(credentialId) !== credential.id) throw fail('credential id mismatch');
  const cose = readCbor(authData, 55 + idLength).value;
  const key = coseToKey(cose);
  return { credentialId: b64u(credentialId), algorithm: key.algorithm, spki: key.spki, signCount };
}

// Assertion (navigator.credentials.get) against a stored passkey row.
export function verifyAssertion({ credential, challenge, origin, rpId, stored }) {
  const response = credential?.response;
  if (!response || credential.id !== stored.credential_id) throw fail('credential mismatch');
  const clientData = checkClientData(response.clientDataJSON, { type: 'webauthn.get', challenge, origin });
  const authData = fromB64u(response.authenticatorData);
  const { signCount } = checkAuthData(authData, rpId);
  const signed = Buffer.concat([authData, crypto.createHash('sha256').update(clientData).digest()]);
  const algorithm = stored.algorithm === 'EdDSA' ? null : 'sha256';
  let ok = false;
  try { ok = crypto.verify(algorithm, signed, keyFromStored(stored), fromB64u(response.signature)); } catch { ok = false; }
  if (!ok) throw fail('signature invalid');
  // A counter that does not move forward means a cloned authenticator. Many
  // passkeys always report 0, which is allowed. Those passkeys give no clone
  // signal, and two sign-ins that each hold a valid one-use challenge can both
  // succeed; the challenge, not the counter, is the replay guard.
  const previous = Number(stored.sign_count ?? 0);
  if ((signCount !== 0 || previous !== 0) && signCount <= previous) throw fail('sign counter did not advance');
  if (response.userHandle != null && response.userHandle !== '' && response.userHandle !== userHandleFor(stored.human_id)) throw fail('user handle mismatch');
  return { signCount };
}

// One-use challenges, process-local like the OAuth flow store. They are not
// shared between relay instances: run a single relay, or pin a person's
// sign-in to one instance, until this moves to the database. Keyed by the
// session (registration) or by a short-lived cookie (sign-in). `visitor` is a
// key from visitor-key.mjs, or null when visitors are not known.
export function createChallengeStore({ now = () => Date.now(), ttlMs = CHALLENGE_TTL_MS, maxEntries = 10_000, maxPerVisitor = Infinity } = {}) {
  const entries = new Map();
  // Drops expired entries, then says whether this visitor may hold one more.
  const hasRoomFor = (visitor) => {
    const t = now(); let held = 0;
    for (const [k, v] of entries) {
      if (v.expiresAt <= t) entries.delete(k);
      else if (visitor && v.visitor === visitor) held += 1;
    }
    return held < maxPerVisitor;
  };
  return {
    hasRoomFor,
    issue(key, visitor = null) {
      if (!hasRoomFor(visitor) || entries.size >= maxEntries) throw Object.assign(new Error('challenge store full'), { code: 'FLOW_CAP' });
      const challenge = crypto.randomBytes(32).toString('base64url');
      entries.set(key, { challenge, visitor, expiresAt: now() + ttlMs });
      return challenge;
    },
    take(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      entries.delete(key);
      return entry.expiresAt > now() ? entry.challenge : null;
    },
    size: () => entries.size,
  };
}
