import crypto from 'node:crypto';
import { canonicalJsonBytes } from './jcs.mjs';

// Builds this relay's `.well-known/sigil` discovery document from a single
// designated endpoint identity (the shape `sigil/cli/identity.mjs` produces).
// Pure -- no filesystem, no network. The output shape is fixed by the
// consumer's `validatePeerDocument` in peer-discovery.mjs.
//
// `publicKey` is the base64url encoding of the DER SPKI form of the identity's
// Ed25519 public key. It is byte-identical to the string an operator would
// pass to `sigil peer add --public-key <key>` for a manual static cross-pin,
// and round-trips via
//   crypto.createPublicKey({ key: Buffer.from(s, 'base64url'), format: 'der', type: 'spki' }).
export function buildPeerDocument({
  identity,
  domain,
  endpoint,
  wsEndpoint,
  recoveryKeys,
  now = new Date(),
  ttlSeconds = 86400,
  sign = Boolean(identity?.private_key_pem),
} = {}) {
  if (!domain || typeof domain !== 'string') {
    throw new Error('buildPeerDocument: domain is required');
  }
  if (!endpoint || typeof endpoint !== 'string') {
    throw new Error('buildPeerDocument: endpoint is required');
  }
  if (!identity?.public_key_pem) {
    throw new Error('buildPeerDocument: identity has no public key (public_key_pem)');
  }

  let keyObject;
  try {
    keyObject = crypto.createPublicKey(identity.public_key_pem);
  } catch (error) {
    throw new Error(`buildPeerDocument: identity public key is unreadable: ${error.message}`);
  }
  if (keyObject.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `buildPeerDocument: identity key is ${keyObject.asymmetricKeyType ?? 'unknown'}, expected Ed25519`,
    );
  }

  const publicKey = keyObject.export({ type: 'spki', format: 'der' }).toString('base64url');
  const relay = { endpoint };
  if (wsEndpoint) relay.ws_endpoint = wsEndpoint;

  const doc = {
    domain,
    relay,
    keys: [{ kid: identity.key_id, alg: 'Ed25519', publicKey }],
  };

  if (recoveryKeys !== undefined) {
    if (!Array.isArray(recoveryKeys)) {
      throw new Error('buildPeerDocument: recoveryKeys must be an array');
    }
    for (const rk of recoveryKeys) {
      if (!rk?.kid || rk.alg !== 'Ed25519' || !rk.publicKey) {
        throw new Error('buildPeerDocument: each recoveryKey must have kid, alg "Ed25519", and publicKey');
      }
    }
    if (recoveryKeys.length > 0) {
      doc.recovery_keys = recoveryKeys.map((rk) => ({ kid: rk.kid, alg: rk.alg, publicKey: rk.publicKey }));
    }
  }

  if (!sign) {
    return doc;
  }

  if (!identity.private_key_pem) {
    throw new Error('buildPeerDocument: identity has no private key (private_key_pem) for signing');
  }
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error('buildPeerDocument: ttlSeconds must be a positive number');
  }

  const issuedDate = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(issuedDate.getTime())) {
    throw new Error('buildPeerDocument: invalid now timestamp');
  }
  const expiresDate = new Date(issuedDate.getTime() + ttlSeconds * 1000);

  const payload = {
    ...doc,
    issued_at: issuedDate.toISOString(),
    expires_at: expiresDate.toISOString(),
    signing_kid: identity.key_id,
  };
  const sig = crypto.sign(null, canonicalJsonBytes(payload), identity.private_key_pem).toString('base64url');
  return { ...payload, sig };
}
