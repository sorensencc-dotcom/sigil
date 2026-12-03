import crypto from 'node:crypto';

export const DEFAULT_EPHEMERAL_WORKER_SCOPES = Object.freeze([
  'sigil.task/execute',
  'sigil.mcp/call',
  'sigil.gateway/call',
]);

function safeDate(value) {
  const date = value instanceof Date ? new Date(value) : new Date(value ?? Date.now());
  if (Number.isNaN(date.getTime())) throw new TypeError('worker credential issued time is invalid');
  return date;
}

export function createEphemeralWorkerCredential({ now = new Date(), scopes = DEFAULT_EPHEMERAL_WORKER_SCOPES } = {}) {
  const issued = safeDate(now);
  const allowed = [...new Set(Array.isArray(scopes) ? scopes : [])]
    .filter((scope) => typeof scope === 'string' && scope.length > 0)
    .filter((scope) => !/billing|org(?:[-_ ])?membership|membership/i.test(scope));
  return {
    token: crypto.randomBytes(32).toString('hex'),
    issued_at: issued.toISOString(),
    expires_at: new Date(issued.getTime() + 24 * 60 * 60 * 1000).toISOString(),
    scopes: allowed,
  };
}

function invalidBudget(message) {
  const error = new Error(message);
  error.code = 'TASK_BUDGET_EXCEEDED';
  error.fail_closed = true;
  return error;
}

function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function createTaskBudgetGuard(budgets = {}) {
  const state = new Map();
  for (const kind of ['mcp', 'gateway']) {
    const cap = budgets?.[kind] ?? {};
    state.set(kind, {
      capCalls: finiteNonNegative(cap.calls),
      capCost: finiteNonNegative(cap.cost_usd),
      calls: 0,
      cost_usd: 0,
    });
  }
  return {
    consume(kind, usage = {}) {
      const current = state.get(kind);
      const calls = finiteNonNegative(usage.calls);
      const cost = finiteNonNegative(usage.cost_usd);
      if (!current || calls === null || cost === null
        || current.capCalls === null || current.capCost === null
        || current.calls + calls > current.capCalls
        || current.cost_usd + cost > current.capCost) {
        throw invalidBudget(`Task budget exceeded for ${kind}`);
      }
      current.calls += calls;
      current.cost_usd += cost;
      return this.snapshot()[kind];
    },
    snapshot() {
      return Object.fromEntries([...state].map(([kind, value]) => [kind, {
        calls: value.calls,
        cost_usd: value.cost_usd,
      }]));
    },
  };
}

