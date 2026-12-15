// /sigil/control/1.0.0 protocol handler: heartbeat (ping/pong) only.
// Spec §8 also lists peer-state and revocation gossip for this protocol;
// those are deferred (need a gossip-topology/trust-model design decision
// this plan hasn't made) -- flagged as a follow-up in Task 9's STATUS.md.
//
// Follows the exact `node.handle`/`node.dialProtocol` call pattern
// established in p2p-data-protocol.mjs (Task 5), for the same installed
// libp2p@3.3.11 API:
//  - `node.handle(protocol, handler)`'s handler receives positional
//    `(stream, connection)` args, not a destructured `{ stream, connection }`
//    object.
//  - Raw libp2p streams (both the `node.handle` callback's stream and
//    `node.dialProtocol()`'s returned stream) are the newer MessageStream
//    type and do not expose `.source`/`.sink` directly -- wrap with
//    `@libp2p/utils#messageStreamToDuplex` first.
//  - `frame-codec.mjs`'s `readFrames`/`encodeFrame` are used as-is; its
//    `Uint8ArrayList` chunk handling was already fixed in Task 5.
import crypto from 'node:crypto';
import { pipe } from 'it-pipe';
import { messageStreamToDuplex } from '@libp2p/utils';
import { canonicalJsonBytes } from '../jcs.mjs';
import { encodeFrame, readOneFrameWithTimeout } from './frame-codec.mjs';

export const CONTROL_PROTOCOL = '/sigil/control/1.0.0';
const MAX_FRAME_SIZE = 4096; // control frames are small by design
const DEFAULT_RATE_WINDOW_MS = 60_000;
const DEFAULT_MAX_REVOCATIONS_PER_WINDOW = 10;

export function signRevocationTombstone({
  domain,
  revokedKid,
  revokedPublicKey,
  revokedByKid,
  revokedAt = new Date().toISOString(),
  privateKeyPem,
}) {
  const payload = {
    domain,
    revoked_kid: revokedKid,
    revoked_public_key: revokedPublicKey,
    revoked_by_kid: revokedByKid,
    revoked_at: revokedAt instanceof Date ? revokedAt.toISOString() : revokedAt,
  };
  const revocation_sig = crypto.sign(null, canonicalJsonBytes(payload), privateKeyPem).toString('base64url');
  return { type: 'revoke_key', ...payload, revocation_sig };
}

export function verifyRevocationTombstone(frame, signerPublicKeyBase64Url) {
  if (!frame || typeof frame !== 'object') return false;
  const { domain, revoked_kid, revoked_public_key, revoked_by_kid, revoked_at, revocation_sig } = frame;
  if (![domain, revoked_kid, revoked_public_key, revoked_by_kid, revoked_at, revocation_sig].every((v) => typeof v === 'string' && v.length > 0)) {
    return false;
  }
  try {
    const publicKey = crypto.createPublicKey({
      key: Buffer.from(signerPublicKeyBase64Url, 'base64url'),
      format: 'der',
      type: 'spki',
    });
    const payload = { domain, revoked_kid, revoked_public_key, revoked_by_kid, revoked_at };
    return crypto.verify(null, canonicalJsonBytes(payload), publicKey, Buffer.from(revocation_sig, 'base64url'));
  } catch {
    return false;
  }
}

function createPeerRateLimiter({ windowMs = DEFAULT_RATE_WINDOW_MS, maxPerWindow = DEFAULT_MAX_REVOCATIONS_PER_WINDOW } = {}) {
  const buckets = new Map();
  return function allow(peerKey, nowMs = Date.now()) {
    if (buckets.size > 1000) {
      for (const [k, v] of buckets.entries()) {
        if (v.expiresAt <= nowMs) buckets.delete(k);
      }
    }
    const entry = buckets.get(peerKey);
    if (!entry || entry.expiresAt <= nowMs) {
      buckets.set(peerKey, { count: 1, expiresAt: nowMs + windowMs });
      return true;
    }
    if (entry.count >= maxPerWindow) return false;
    entry.count += 1;
    return true;
  };
}

async function handleRevokeKey(node, frame, connection, options, allowRate) {
  const repository = options?.repository;
  if (!repository) return;

  const remotePeerId = connection?.remotePeer?.toString?.() ?? 'unknown';
  if (!allowRate(remotePeerId)) return;

  const { domain, revoked_kid, revoked_public_key, revoked_by_kid, revoked_at, revocation_sig } = frame;
  if (![domain, revoked_kid, revoked_public_key, revoked_by_kid, revoked_at, revocation_sig].every((v) => typeof v === 'string' && v.length > 0)) {
    return;
  }

  // Idempotency guard: ignore already-tombstoned kids before verifying or re-gossiping.
  if (await repository.isPeerKeyRevoked({ kid: revoked_kid })) return;

  const peer = await repository.getPeerByDomain(domain);
  if (!peer || (peer.trustMode !== 'tofu' && peer.trustMode !== 'static')) return;

  const targetKey = (peer.keys ?? []).find((k) => k.kid === revoked_kid && k.publicKey === revoked_public_key);
  if (!targetKey) return;

  const recoveryKeys = options?.recoveryKeysByDomain?.get?.(domain) ?? peer.recoveryKeys ?? [];
  const signerKey =
    (peer.keys ?? []).find((k) => k.kid === revoked_by_kid) ??
    recoveryKeys.find((k) => k.kid === revoked_by_kid);
  if (!signerKey || !verifyRevocationTombstone(frame, signerKey.publicKey)) return;

  const inserted = await repository.recordPeerKeyTombstone({
    kid: revoked_kid,
    domain,
    publicKey: revoked_public_key,
    revokedAt: revoked_at,
    revokedByKid: revoked_by_kid,
    revocationSig: revocation_sig,
  });
  if (!inserted) return;

  if (repository.recordAuditEvent) {
    await repository.recordAuditEvent({
      eventType: 'peer.key_revoked',
      subjectId: domain,
      objectType: 'peer_relay',
      objectId: revoked_kid,
      outcome: 'accepted',
      payload: { revokedKid: revoked_kid, revokedByKid: revoked_by_kid, remotePeerId },
    });
  }

  const targets = typeof options?.gossipPeers === 'function'
    ? await options.gossipPeers()
    : (options?.gossipPeers ?? []);
  if (!Array.isArray(targets) || targets.length === 0) return;

  const pinnedDomains = new Set(
    (await repository.listPeers())
      .filter((p) => p.trustMode === 'tofu' || p.trustMode === 'static')
      .map((p) => p.domain)
  );

  for (const target of targets) {
    const addr = typeof target === 'object' && target !== null && 'peerIdOrMultiaddr' in target ? target.peerIdOrMultiaddr : target;
    const targetDomain = typeof target === 'object' && target !== null ? target.domain : undefined;
    const targetPeerId = typeof target === 'object' && target !== null ? target.peerId : undefined;
    if (targetPeerId && targetPeerId === remotePeerId) continue;
    if (targetDomain && !pinnedDomains.has(targetDomain)) continue;
    await sendRevokeKey(node, addr, frame).catch(() => {});
  }
}

export function wireControlProtocol(node, options) {
  const allowRate = createPeerRateLimiter({
    windowMs: options?.rateWindowMs,
    maxPerWindow: options?.maxRevocationsPerWindow,
  });
  node.handle(CONTROL_PROTOCOL, async (rawStream, connection) => {
    const stream = messageStreamToDuplex(rawStream);
    try {
      // one message per stream, matching /sigil/data/1.0.0's framing
      const frame = await readOneFrameWithTimeout(rawStream, stream.source, { maxFrameSize: MAX_FRAME_SIZE, timeoutMs: options?.readTimeoutMs });
      if (frame?.type === 'ping') {
        await pipe([encodeFrame({ pong: true, peer_id: node.peerId.toString(), now: new Date().toISOString() })], stream.sink);
      } else if (frame?.type === 'revoke_key') {
        await handleRevokeKey(node, frame, connection, options, allowRate);
      }
    } catch {
      // m4: unlike the data protocol, control has no structured error
      // response to send back -- libp2p's own connection layer already
      // aborts a thrown stream, so swallowing here (after readOneFrameWithTimeout
      // has already aborted the stream on timeout) just avoids an unhandled
      // rejection surfacing as a crash-shaped log line for a routine
      // idle/malformed peer.
    } finally {
      await rawStream.close().catch(() => rawStream.abort(new Error('control protocol handler stream close failed')));
    }
  });
}

export async function sendRevokeKey(node, peerIdOrMultiaddr, tombstoneFrame) {
  const encoded = encodeFrame(tombstoneFrame);
  if (encoded.byteLength > MAX_FRAME_SIZE) {
    throw new Error(`revoke_key frame exceeds MAX_FRAME_SIZE (${MAX_FRAME_SIZE} bytes)`);
  }
  const rawStream = await node.dialProtocol(peerIdOrMultiaddr, CONTROL_PROTOCOL);
  try {
    const stream = messageStreamToDuplex(rawStream);
    await pipe([encoded], stream.sink);
  } finally {
    await rawStream.close().catch(() => rawStream.abort(new Error('revoke_key stream close failed')));
  }
}

export async function ping(node, peerIdOrMultiaddr) {
  const rawStream = await node.dialProtocol(peerIdOrMultiaddr, CONTROL_PROTOCOL);
  try {
    const stream = messageStreamToDuplex(rawStream);
    await pipe([encodeFrame({ type: 'ping' })], stream.sink);
    return await readOneFrameWithTimeout(rawStream, stream.source, { maxFrameSize: MAX_FRAME_SIZE });
  } finally {
    await rawStream.close().catch(() => rawStream.abort(new Error('ping stream close failed')));
  }
}
