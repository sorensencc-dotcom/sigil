import crypto from 'node:crypto';
import { newCookieSecret, hashCookie } from './cookies.mjs';

// Process-local, like ticket-store.mjs. A relay restart mid-login costs one retry.
// `visitor` is a key from visitor-key.mjs, or null when visitors are not known.
export function createFlowStore({ now = () => new Date(), ttlMs = 600_000, maxEntries = 10_000, maxPerVisitor = Infinity } = {}) {
  const entries = new Map(); // sha256(cookie) -> { flow, visitor, expiresAt }
  // Drops expired entries, then says whether this visitor may hold one more.
  const hasRoomFor = (visitor) => {
    const t = now().getTime(); let held = 0;
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= t) entries.delete(key);
      else if (visitor && entry.visitor === visitor) held += 1;
    }
    return held < maxPerVisitor;
  };
  return {
    hasRoomFor,
    start({ provider, inviteId = null, returnTo = null, link = null, visitor = null }) {
      if (!hasRoomFor(visitor) || entries.size >= maxEntries) throw Object.assign(new Error('flow store full'), { code: 'FLOW_CAP' });
      const { value, hash } = newCookieSecret();
      const pkceVerifier = crypto.randomBytes(32).toString('base64url');
      const flow = {
        flow_id: `flow_${crypto.randomBytes(8).toString('hex')}`,
        state: crypto.randomBytes(24).toString('base64url'),
        nonce: crypto.randomBytes(24).toString('base64url'),
        pkceVerifier,
        codeChallenge: crypto.createHash('sha256').update(pkceVerifier).digest('base64url'),
        provider,
        inviteId,
        returnTo,
        // Connected accounts: { humanId, endpointId, sessionId } of the session
        // that asked to add this sign-in. The callback links instead of logging in.
        link,
      };
      entries.set(hash, { flow, visitor, expiresAt: now().getTime() + ttlMs });
      return { cookieValue: value, flow };
    },
    take(cookieValue) {
      if (typeof cookieValue !== 'string' || !cookieValue) return null;
      const key = hashCookie(cookieValue);
      const entry = entries.get(key);
      if (!entry) return null;
      entries.delete(key);
      return entry.expiresAt > now().getTime() ? entry.flow : null;
    },
    size: () => entries.size,
  };
}
