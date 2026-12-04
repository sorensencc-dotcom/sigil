import crypto from 'node:crypto';

export const READ_ONLY_SCOPE = 'sigil.delegation/read_only';

// requestApproval stays read: a read-only delegate must be able to ask a human for the step-up it needs.
export const OPERATION_ACCESS = Object.freeze({
  checkInbox: 'read',
  getResult: 'read',
  resolveContext: 'read',
  listRooms: 'read',
  readRoom: 'read',
  myMentions: 'read',
  requestApproval: 'read',
  sendTask: 'mutate',
  ackDelivery: 'mutate',
  postMessage: 'mutate',
  dispatchTask: 'mutate'
});

const DEFAULT_TOKEN_TTL_MS = 60 * 60 * 1000;
const DEFAULT_STEP_UP_TTL_MS = 5 * 60 * 1000;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

// Tool arguments arrive as parsed JSON, so sorting object keys is enough to make
// the hash independent of key order.
function argumentsHash(args) {
  const sortKeys = (value) => {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
    }
    return value;
  };
  return digest(JSON.stringify(sortKeys(args ?? {})));
}

export function operationRequiresStepUp(operation) {
  return !Object.hasOwn(OPERATION_ACCESS, operation) || OPERATION_ACCESS[operation] !== 'read';
}

export function createDelegationGate({ now = Date.now, tokenTtlMs = DEFAULT_TOKEN_TTL_MS, stepUpTtlMs = DEFAULT_STEP_UP_TTL_MS } = {}) {
  const grants = new Map();
  const confirmations = new Map();

  function grantFor(token) {
    if (typeof token !== 'string' || token === '') throw fail('DELEGATION_TOKEN_UNKNOWN', 'Unknown delegation token');
    const grant = grants.get(digest(token));
    if (!grant) throw fail('DELEGATION_TOKEN_UNKNOWN', 'Unknown delegation token');
    return grant;
  }

  function revokeGrant(grant) {
    if (grant.revokedAt) return false;
    grant.revokedAt = new Date(now()).toISOString();
    for (const [id, confirmation] of confirmations) {
      if (confirmation.tokenId === grant.tokenId) confirmations.delete(id);
    }
    return true;
  }

  function verify(token) {
    const grant = grantFor(token);
    if (grant.revokedAt) throw fail('DELEGATION_TOKEN_REVOKED', 'Delegation token has been revoked');
    if (now() >= grant.expiresAtMs) throw fail('DELEGATION_TOKEN_EXPIRED', 'Delegation token has expired');
    return { tokenId: grant.tokenId, subject: grant.subject, scope: grant.scope, expiresAt: new Date(grant.expiresAtMs).toISOString() };
  }

  return {
    issue({ subject, ttlMs = tokenTtlMs } = {}) {
      if (typeof subject !== 'string' || subject === '') throw fail('INVALID_DELEGATION_REQUEST', 'subject is required');
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw fail('INVALID_DELEGATION_REQUEST', 'ttlMs must be a positive number');
      const token = crypto.randomBytes(32).toString('base64url');
      const tokenId = crypto.randomUUID();
      const issuedAtMs = now();
      const grant = { tokenId, subject, scope: READ_ONLY_SCOPE, issuedAtMs, expiresAtMs: issuedAtMs + ttlMs, revokedAt: null };
      grants.set(digest(token), grant);
      return { token, tokenId, subject, scope: READ_ONLY_SCOPE, expiresAt: new Date(grant.expiresAtMs).toISOString() };
    },

    verify,

    revoke(token) {
      return revokeGrant(grantFor(token));
    },

    revokeById(tokenId) {
      for (const grant of grants.values()) {
        if (grant.tokenId === tokenId) return revokeGrant(grant);
      }
      return false;
    },

    confirmStepUp({ token, operation, args = {}, confirmedBy } = {}) {
      const grant = verify(token);
      if (typeof confirmedBy !== 'string' || confirmedBy === '') throw fail('INVALID_STEP_UP_REQUEST', 'confirmedBy is required');
      if (!Object.hasOwn(OPERATION_ACCESS, operation) || !operationRequiresStepUp(operation)) {
        throw fail('INVALID_STEP_UP_REQUEST', `Step-up applies only to mutating operations, not ${operation}`);
      }
      const confirmationId = crypto.randomBytes(24).toString('base64url');
      const expiresAtMs = now() + stepUpTtlMs;
      confirmations.set(confirmationId, { tokenId: grant.tokenId, operation, argsHash: argumentsHash(args), confirmedBy, expiresAtMs });
      return { confirmationId, operation, confirmedBy, expiresAt: new Date(expiresAtMs).toISOString() };
    },

    // Throws DELEGATION_* for a bad token and STEP_UP_REQUIRED for an unconfirmed mutation.
    // A matching confirmation is consumed, so each one authorizes a single call.
    authorize({ token, operation, args = {}, stepUp } = {}) {
      const grant = verify(token);
      if (!operationRequiresStepUp(operation)) return { ...grant, operation, stepUp: null };
      const confirmation = typeof stepUp === 'string' ? confirmations.get(stepUp) : undefined;
      if (!confirmation) throw fail('STEP_UP_REQUIRED', `Step-up confirmation required for mutating operation ${operation}`);
      confirmations.delete(stepUp);
      const matches = confirmation.tokenId === grant.tokenId
        && confirmation.operation === operation
        && confirmation.argsHash === argumentsHash(args)
        && now() < confirmation.expiresAtMs;
      if (!matches) throw fail('STEP_UP_REQUIRED', `Step-up confirmation does not match mutating operation ${operation}`);
      return { ...grant, operation, stepUp: { confirmedBy: confirmation.confirmedBy } };
    }
  };
}
