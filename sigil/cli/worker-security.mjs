import crypto from 'node:crypto';

// Issue #322: short-lived worker credentials and per-task spend caps.
//
// A worker credential is minted per dispatched task. It lives at most 24 hours,
// and the agent daemon stops the worker when it expires. Its scopes come only
// from WORKER_SCOPE_ALLOWLIST, so billing, org-membership, secret-export,
// admin and wildcard scopes can never be granted, whatever a caller asks for.

export const WORKER_CREDENTIAL_MAX_TTL_MS = 24 * 60 * 60 * 1000;

// Capabilities registered in the seeded capability table that a task worker
// may hold. Anything else is dropped from a requested scope list.
export const WORKER_SCOPE_ALLOWLIST = Object.freeze([
  'sigil.task/read_inbox',
  'sigil.task/read_result',
  'sigil.task/process',
  'sigil.task/submit_result',
  'sigil.core/read_shared_context',
]);

export const DEFAULT_EPHEMERAL_WORKER_SCOPES = Object.freeze([
  'sigil.task/process',
  'sigil.task/submit_result',
]);

// Belt and braces on top of the allowlist: a scope naming any of these is
// refused even if someone later widens WORKER_SCOPE_ALLOWLIST.
const DENIED_SCOPE_PATTERN = /billing|membership|secret|export|admin|\*/i;

function safeDate(value) {
  const date = value instanceof Date ? new Date(value) : new Date(value ?? Date.now());
  if (Number.isNaN(date.getTime())) throw new TypeError('worker credential issued time is invalid');
  return date;
}

export function filterWorkerScopes(scopes) {
  const allowed = new Set(WORKER_SCOPE_ALLOWLIST);
  return [...new Set(Array.isArray(scopes) ? scopes : [])]
    .filter((scope) => typeof scope === 'string' && allowed.has(scope) && !DENIED_SCOPE_PATTERN.test(scope));
}

export function createEphemeralWorkerCredential({
  now = new Date(),
  scopes = DEFAULT_EPHEMERAL_WORKER_SCOPES,
  ttlMs = WORKER_CREDENTIAL_MAX_TTL_MS,
} = {}) {
  const issued = safeDate(now);
  const requestedTtl = Number.isInteger(ttlMs) && ttlMs > 0 ? ttlMs : WORKER_CREDENTIAL_MAX_TTL_MS;
  const ttl = Math.min(requestedTtl, WORKER_CREDENTIAL_MAX_TTL_MS);
  return {
    token: crypto.randomBytes(32).toString('hex'),
    issued_at: issued.toISOString(),
    expires_at: new Date(issued.getTime() + ttl).toISOString(),
    scopes: filterWorkerScopes(scopes),
  };
}

// Verifier for any consumer that accepts a worker credential's token. It checks
// the presented token in constant time, refuses it at or after expires_at, and
// refuses a credential whose stated lifetime is longer than 24 hours.
export function verifyWorkerCredential(credential, presentedToken, { now = new Date() } = {}) {
  if (!credential || typeof credential.token !== 'string' || typeof presentedToken !== 'string') return false;
  const issued = Date.parse(credential.issued_at);
  const expires = Date.parse(credential.expires_at);
  const at = safeDate(now).getTime();
  if (!Number.isFinite(issued) || !Number.isFinite(expires)) return false;
  if (expires - issued > WORKER_CREDENTIAL_MAX_TTL_MS || at < issued || at >= expires) return false;
  const expected = crypto.createHash('sha256').update(credential.token).digest();
  const supplied = crypto.createHash('sha256').update(presentedToken).digest();
  return crypto.timingSafeEqual(expected, supplied);
}

function budgetExceeded(message, details = {}) {
  const error = new Error(message);
  error.code = 'TASK_BUDGET_EXCEEDED';
  error.fail_closed = true;
  Object.assign(error, details);
  return error;
}

// Dollar amounts are kept as whole micro-dollars so a run of decimal charges
// that adds up to the cap is accepted, not rejected by float rounding.
const MICROS_PER_USD = 1_000_000;

function toMicros(usd) {
  return Math.round(usd * MICROS_PER_USD);
}

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function nonNegativeFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function readCap(cap, field, parse) {
  if (cap?.[field] === undefined) return { set: false, value: null };
  const value = parse(cap[field]);
  if (value === null) throw new TypeError(`Invalid task budget cap ${field}`);
  return { set: true, value };
}

// Usage fields left out count as zero. A field that is present but not a
// valid amount fails closed.
function readUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const calls = usage.calls === undefined ? 0 : nonNegativeInteger(usage.calls);
  const tokens = usage.tokens === undefined ? 0 : nonNegativeInteger(usage.tokens);
  const cost = usage.cost_usd === undefined ? 0 : nonNegativeFinite(usage.cost_usd);
  if (calls === null || tokens === null || cost === null) return null;
  return { calls, tokens, costMicros: toMicros(cost) };
}

export const TASK_BUDGET_KINDS = Object.freeze(['mcp', 'gateway']);

// Per-task caps for MCP and gateway operations. Each kind takes any of
// calls, tokens and cost_usd; a kind with none of them set has no budget and
// every operation of that kind fails closed, as does any other kind.
export function createTaskBudgetGuard(budgets = {}) {
  const state = new Map();
  for (const kind of TASK_BUDGET_KINDS) {
    const cap = budgets?.[kind];
    const calls = readCap(cap, 'calls', nonNegativeInteger);
    const tokens = readCap(cap, 'tokens', nonNegativeInteger);
    const cost = readCap(cap, 'cost_usd', nonNegativeFinite);
    state.set(kind, {
      capped: calls.set || tokens.set || cost.set,
      capCalls: calls.value,
      capTokens: tokens.value,
      capCostMicros: cost.set ? toMicros(cost.value) : null,
      calls: 0,
      tokens: 0,
      costMicros: 0,
    });
  }

  function current(kind) {
    const entry = state.get(kind);
    if (!entry || !entry.capped) throw budgetExceeded(`No task budget for ${kind}`, { kind });
    return entry;
  }

  function view(entry) {
    return { calls: entry.calls, tokens: entry.tokens, cost_usd: entry.costMicros / MICROS_PER_USD };
  }

  function over(entry, calls, tokens, costMicros) {
    return (entry.capCalls !== null && calls > entry.capCalls)
      || (entry.capTokens !== null && tokens > entry.capTokens)
      || (entry.capCostMicros !== null && costMicros > entry.capCostMicros);
  }

  function snapshot() {
    return Object.fromEntries([...state].map(([kind, entry]) => [kind, view(entry)]));
  }

  // Charge usage only if it stays within every cap. A refused charge changes nothing.
  function consume(kind, usage = {}) {
    const entry = current(kind);
    const amount = readUsage(usage);
    if (!amount) throw budgetExceeded(`Invalid usage for ${kind}`, { kind });
    if (over(entry, entry.calls + amount.calls, entry.tokens + amount.tokens, entry.costMicros + amount.costMicros)) {
      throw budgetExceeded(`Task budget exceeded for ${kind}`, { kind });
    }
    entry.calls += amount.calls;
    entry.tokens += amount.tokens;
    entry.costMicros += amount.costMicros;
    return view(entry);
  }

  // Before an operation: charge one call, and refuse it when the call cap is
  // used up or the token or dollar cap has no headroom left.
  function admit(kind) {
    const entry = current(kind);
    if ((entry.capTokens !== null && entry.tokens >= entry.capTokens)
      || (entry.capCostMicros !== null && entry.costMicros >= entry.capCostMicros)) {
      throw budgetExceeded(`Task budget exhausted for ${kind}`, { kind });
    }
    return consume(kind, { calls: 1 });
  }

  // After an operation: record what it really used, which has already been
  // spent, then fail closed if that took the task over a cap.
  function settle(kind, usage = {}) {
    const entry = current(kind);
    const amount = readUsage(usage);
    if (!amount) throw budgetExceeded(`Invalid usage for ${kind}`, { kind });
    entry.calls += amount.calls;
    entry.tokens += amount.tokens;
    entry.costMicros += amount.costMicros;
    if (over(entry, entry.calls, entry.tokens, entry.costMicros)) {
      throw budgetExceeded(`Task budget exceeded for ${kind}`, { kind });
    }
    return view(entry);
  }

  return { consume, admit, settle, snapshot };
}

// Parse the SIGIL_TASK_BUDGET value a worker receives. Unset means no
// per-task budget; a value that is set but unreadable fails closed.
export function taskBudgetFromEnv(env = process.env) {
  const raw = env?.SIGIL_TASK_BUDGET;
  if (raw == null || raw === '') return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw budgetExceeded(`Invalid SIGIL_TASK_BUDGET: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw budgetExceeded('Invalid SIGIL_TASK_BUDGET: expected a JSON object');
  }
  try {
    return createTaskBudgetGuard(parsed);
  } catch (err) {
    throw budgetExceeded(`Invalid SIGIL_TASK_BUDGET: ${err.message}`);
  }
}
