import crypto from 'node:crypto';
import { isSocketLive } from './liveness.mjs';

function digest(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function extractBearerToken(request) {
  const authorization = request?.headers?.authorization;
  if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) {
    return authorization.slice(7);
  }
  const protocols = request?.headers?.['sec-websocket-protocol'];
  if (typeof protocols === 'string') {
    const match = protocols.split(',').map((item) => item.trim()).find((item) => item.startsWith('sigil-bearer.'));
    if (match) return match.slice('sigil-bearer.'.length);
  }
  return null;
}

// `registry`, when given, maps endpoint_id -> { owner_id, ... } (the same
// shape registry-store.mjs's toRegistryMap produces). Browser human sessions
// authenticate separately with `human_sessions` cookies (see
// oauth/session-auth.mjs). A bearer token proves control of one endpoint; for
// human-scoped routes (OIDC identities, account links, directory
// invites/matches), only endpoints with kind 'human' receive human_id from
// their registered owner_id. Non-human endpoints (kind 'agent', 'system', or
// missing) keep owner_id when present but receive no human_id, so human-scoped
// routes and capability-grant creation answer them 403 by design.
//
// With `repository` (Postgres mode), the registry is not consulted: owner,
// kind, and liveness come from repository.livenessSnapshot, cached per
// endpoint for `ttlMs`. clear()/clearAll() are driven by sigil_admin NOTIFY.
export function createBearerAuthenticator(tokenHashes, registry, { repository = null, ttlMs = 5000, now = Date.now, isAvailable = () => true } = {}) {
  const hashes = tokenHashes instanceof Map ? tokenHashes : new Map(Object.entries(tokenHashes ?? {}));
  const endpointFor = (request) => {
    const token = extractBearerToken(request);
    if (!token) return null;
    return hashes.get(digest(token)) ?? null;
  };
  // Bearer principals reflect endpoint identity; human_id is set only when
  // the endpoint's kind is 'human' (cookie-backed human sessions carry
  // session_id and authenticate through oauth/session-auth.mjs).
  const principalFor = (endpointId, owner_id, kind) => {
    if (!owner_id) return { endpoint_id: endpointId };
    const principal = { endpoint_id: endpointId, owner_id };
    return kind === 'human' ? { ...principal, human_id: owner_id } : principal;
  };

  if (!repository) {
    const authenticate = async (request) => {
      if (!isAvailable()) return null;
      const endpointId = endpointFor(request);
      if (!endpointId) return null;
      const endpoint = registry?.get(endpointId);
      return principalFor(endpointId, endpoint?.owner_id, endpoint?.kind);
    };
    authenticate.clear = () => {};
    authenticate.clearAll = () => {};
    return authenticate;
  }

  // endpoint_id -> { principal, ownerId, expiresAt }; principal null is cached too.
  const cache = new Map();
  // Bumped by every clear, so a read that started before a clear is neither
  // served nor cached: it may have seen the pre-revocation row. Endpoint-only
  // clears stamp only that endpoint so unrelated endpoints don't retry. Every
  // clear takes the next value of one counter, so an endpoint's generation only
  // ever grows: clearAll can drop the per-endpoint stamps without a later value
  // matching one a read already captured.
  let clearSeq = 0;
  let globalGeneration = 0;
  const endpointGenerations = new Map();
  const generationFor = (endpointId) => Math.max(globalGeneration, endpointGenerations.get(endpointId) ?? 0);
  const MAX_ATTEMPTS = 3;
  const authenticate = async (request) => {
    if (!isAvailable()) return null;
    const token = extractBearerToken(request);
    if (!token) return null;
    const tokenDigest = digest(token);
    const endpointId = hashes.get(tokenDigest) ?? null;
    if (!endpointId) return null;
    const hit = cache.get(endpointId);
    if (hit && hit.expiresAt > now()) return hit.principal;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const started = generationFor(endpointId);
      let snapshot;
      try {
        snapshot = await repository.livenessSnapshot({ endpointId });
      } catch {
        return null;
      }
      if (hashes.get(tokenDigest) !== endpointId) return null;
      if (started !== generationFor(endpointId)) continue;
      const principal = isSocketLive(snapshot) ? principalFor(endpointId, snapshot.owner_id, snapshot.kind) : null;
      cache.set(endpointId, { principal, ownerId: snapshot?.owner_id ?? null, expiresAt: now() + ttlMs });
      return principal;
    }
    return null;
  };
  authenticate.clear = ({ humanId, endpointId } = {}) => {
    clearSeq += 1;
    if (humanId || !endpointId) globalGeneration = clearSeq;
    else endpointGenerations.set(endpointId, clearSeq);
    if (endpointId) cache.delete(endpointId);
    if (humanId) for (const [id, entry] of cache) if (entry.ownerId === humanId) cache.delete(id);
  };
  authenticate.clearAll = () => {
    clearSeq += 1;
    globalGeneration = clearSeq;
    endpointGenerations.clear();
    cache.clear();
  };
  return authenticate;
}

export function hashBearerToken(token) {
  return digest(token);
}
