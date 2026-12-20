// A software WebAuthn authenticator for tests: it builds the same attestation
// objects and assertions a platform passkey would, so passkey sign-in can be
// tested end to end without a browser. Test-only: no relay code imports it.
import crypto from 'node:crypto';

// Minimal CBOR encoder for maps, byte strings, text, small ints and arrays.
function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
}
export function cbor(value) {
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === 'string') { const s = Buffer.from(value, 'utf8'); return Buffer.concat([head(3, s.length), s]); }
  if (Number.isInteger(value)) return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
  throw new Error(`cannot encode ${typeof value}`);
}

const b64u = (b) => Buffer.from(b).toString('base64url');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

function coseFor(alg, publicKey) {
  const jwk = publicKey.export({ format: 'jwk' });
  if (alg === -7) return new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]);
  if (alg === -8) return new Map([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(jwk.x, 'base64url')]]);
  if (alg === -257) return new Map([[1, 3], [3, -257], [-1, Buffer.from(jwk.n, 'base64url')], [-2, Buffer.from(jwk.e, 'base64url')]]);
  throw new Error('alg');
}

export function createSoftAuthenticator({ alg = -7, rpId, origin, userVerified = true, userHandle = null } = {}) {
  const pair = alg === -7 ? crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    : alg === -8 ? crypto.generateKeyPairSync('ed25519')
      : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const credentialId = crypto.randomBytes(32);
  let counter = 0;
  const flags = (attested) => 0x01 | (userVerified ? 0x04 : 0) | (attested ? 0x40 : 0);
  const authData = ({ attested, count, rp = rpId }) => {
    const parts = [sha256(rp), Buffer.from([flags(attested)]), Buffer.alloc(4)];
    parts[2].writeUInt32BE(count, 0);
    if (attested) {
      const len = Buffer.alloc(2); len.writeUInt16BE(credentialId.length, 0);
      parts.push(Buffer.alloc(16), len, credentialId, cbor(coseFor(alg, pair.publicKey)));
    }
    return Buffer.concat(parts);
  };
  const clientData = (type, challenge, over = {}) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...over }));
  return {
    id: b64u(credentialId),
    create({ challenge, clientOverrides = {}, rp } = {}) {
      const cd = clientData('webauthn.create', challenge, clientOverrides);
      const attestationObject = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData({ attested: true, count: 0, rp })]]));
      return { id: b64u(credentialId), rawId: b64u(credentialId), type: 'public-key', response: { clientDataJSON: b64u(cd), attestationObject: b64u(attestationObject) } };
    },
    get({ challenge, clientOverrides = {}, rp, count, tamper = false } = {}) {
      counter = count ?? counter + 1;
      const cd = clientData('webauthn.get', challenge, clientOverrides);
      const ad = authData({ attested: false, count: counter, rp });
      const signed = Buffer.concat([ad, sha256(cd)]);
      let signature = crypto.sign(alg === -8 ? null : 'sha256', signed, pair.privateKey);
      if (tamper) { signature = Buffer.from(signature); signature[signature.length - 1] ^= 0xff; }
      return { id: b64u(credentialId), rawId: b64u(credentialId), type: 'public-key', response: { clientDataJSON: b64u(cd), authenticatorData: b64u(ad), signature: b64u(signature), userHandle } };
    },
  };
}
