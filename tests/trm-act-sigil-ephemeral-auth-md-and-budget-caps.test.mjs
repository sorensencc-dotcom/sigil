import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createEphemeralWorkerCredential,
  createTaskBudgetGuard,
  DEFAULT_EPHEMERAL_WORKER_SCOPES,
  taskBudgetFromEnv,
  verifyWorkerCredential,
  WORKER_SCOPE_ALLOWLIST,
} from '../sigil/cli/worker-security.mjs';

const budgetError = (error) => error.code === 'TASK_BUDGET_EXCEEDED' && error.fail_closed === true;

test('ephemeral worker credentials default to a 24-hour, non-billing, non-membership scope set', () => {
  const credential = createEphemeralWorkerCredential({ now: new Date('2026-12-03T12:00:00.000Z') });
  assert.equal(credential.expires_at, '2026-12-04T12:00:00.000Z');
  assert.ok(credential.token.length >= 32);
  assert.deepEqual(credential.scopes, [...DEFAULT_EPHEMERAL_WORKER_SCOPES]);
  assert.ok(!credential.scopes.some((scope) => /billing|membership|secret|export/i.test(scope)));
});

test('default worker scopes are capabilities the seeded capability table registers', async () => {
  const { createMemoryRepository } = await import('../sigil/cli/memory-repository.mjs');
  const repository = createMemoryRepository();
  for (const scope of DEFAULT_EPHEMERAL_WORKER_SCOPES) {
    assert.ok(await repository.lookupCapabilityRegistration(scope), `${scope} is not registered`);
  }
});

test('requested scopes are cut to the worker allowlist: secret-export, billing, membership, admin and wildcard are dropped', () => {
  const credential = createEphemeralWorkerCredential({
    scopes: [
      'sigil.task/process',
      'sigil.secrets/export',
      'sigil.vault/export_secret',
      'sigil.billing/update',
      'sigil.org/membership_manage',
      'sigil.admin',
      'sigil.task/*',
      '*',
      'sigil.approval/request',
      'sigil.task/process',
    ],
  });
  assert.deepEqual(credential.scopes, ['sigil.task/process']);
  for (const scope of credential.scopes) assert.ok(WORKER_SCOPE_ALLOWLIST.includes(scope));
});

test('a credential lifetime longer than 24 hours is cut to 24 hours', () => {
  const credential = createEphemeralWorkerCredential({ now: new Date('2026-12-03T12:00:00.000Z'), ttlMs: 7 * 24 * 60 * 60 * 1000 });
  assert.equal(credential.expires_at, '2026-12-04T12:00:00.000Z');
});

test('the verifier accepts the token until expiry and refuses it at and after expires_at', () => {
  const credential = createEphemeralWorkerCredential({ now: new Date('2026-12-03T12:00:00.000Z') });
  assert.equal(verifyWorkerCredential(credential, credential.token, { now: new Date('2026-12-04T11:59:59.999Z') }), true);
  assert.equal(verifyWorkerCredential(credential, credential.token, { now: new Date('2026-12-04T12:00:00.000Z') }), false);
  assert.equal(verifyWorkerCredential(credential, credential.token, { now: new Date('2026-12-05T00:00:00.000Z') }), false);
  assert.equal(verifyWorkerCredential(credential, 'not-the-token', { now: new Date('2026-12-03T13:00:00.000Z') }), false);
});

test('the verifier refuses a credential whose stated lifetime is longer than 24 hours', () => {
  const credential = createEphemeralWorkerCredential({ now: new Date('2026-12-03T12:00:00.000Z') });
  const stretched = { ...credential, expires_at: '2026-12-10T12:00:00.000Z' };
  assert.equal(verifyWorkerCredential(stretched, credential.token, { now: new Date('2026-12-05T00:00:00.000Z') }), false);
});

test('task budget guard rejects an MCP operation past its call cap', () => {
  const guard = createTaskBudgetGuard({ mcp: { calls: 1, cost_usd: 0.10 }, gateway: { calls: 2, cost_usd: 0.25 } });
  guard.consume('mcp', { calls: 1, cost_usd: 0.10 });
  assert.throws(() => guard.consume('mcp', { calls: 1, cost_usd: 0 }), budgetError);
  assert.deepEqual(guard.snapshot().gateway, { calls: 0, tokens: 0, cost_usd: 0 });
});

test('task budget guard rejects a gateway operation within its call cap that would pass its dollar cap', () => {
  const guard = createTaskBudgetGuard({ gateway: { calls: 5, cost_usd: 0.25 } });
  guard.consume('gateway', { calls: 1, cost_usd: 0.20 });
  assert.throws(() => guard.consume('gateway', { calls: 1, cost_usd: 0.06 }), budgetError);
  assert.deepEqual(guard.snapshot().gateway, { calls: 1, tokens: 0, cost_usd: 0.2 });
});

test('task budget guard enforces a token cap', () => {
  const guard = createTaskBudgetGuard({ gateway: { tokens: 1000 } });
  guard.consume('gateway', { calls: 1, tokens: 900 });
  assert.throws(() => guard.consume('gateway', { calls: 1, tokens: 101 }), budgetError);
  guard.consume('gateway', { calls: 1, tokens: 100 });
  assert.throws(() => guard.admit('gateway'), budgetError);
});

test('decimal charges that add up to the dollar cap are accepted', () => {
  const guard = createTaskBudgetGuard({ gateway: { cost_usd: 0.3 } });
  guard.consume('gateway', { cost_usd: 0.1 });
  guard.consume('gateway', { cost_usd: 0.2 });
  assert.equal(guard.snapshot().gateway.cost_usd, 0.3);
  assert.throws(() => guard.consume('gateway', { cost_usd: 0.000001 }), budgetError);
});

test('fractional call counts and call caps are refused', () => {
  const guard = createTaskBudgetGuard({ gateway: { calls: 1, cost_usd: 1 } });
  assert.throws(() => guard.consume('gateway', { calls: 0.5, cost_usd: 0 }), budgetError);
  assert.throws(() => createTaskBudgetGuard({ gateway: { calls: 1.5 } }), TypeError);
});

test('task budget guard fails closed for unknown or unbudgeted operations and malformed usage', () => {
  const guard = createTaskBudgetGuard({ mcp: { calls: 1, cost_usd: 1 } });
  assert.throws(() => guard.consume('filesystem', { calls: 1, cost_usd: 0 }), budgetError);
  assert.throws(() => guard.consume('gateway', { calls: 1, cost_usd: 0 }), budgetError);
  assert.throws(() => guard.consume('mcp', { calls: -1, cost_usd: 0 }), budgetError);
  assert.throws(() => guard.consume('mcp', { calls: 1, cost_usd: -0.01 }), budgetError);
  assert.throws(() => guard.consume('mcp', null), budgetError);
  assert.deepEqual(guard.snapshot().mcp, { calls: 0, tokens: 0, cost_usd: 0 });
});

test('a detached consume still charges once and returns the new totals', () => {
  const guard = createTaskBudgetGuard({ gateway: { calls: 2 } });
  const { consume } = guard;
  assert.deepEqual(consume('gateway', { calls: 1 }), { calls: 1, tokens: 0, cost_usd: 0 });
  assert.equal(guard.snapshot().gateway.calls, 1);
});

test('settle records spend that already happened and then fails closed', () => {
  const guard = createTaskBudgetGuard({ gateway: { calls: 3, cost_usd: 0.10 } });
  guard.admit('gateway');
  assert.throws(() => guard.settle('gateway', { cost_usd: 0.15 }), budgetError);
  assert.equal(guard.snapshot().gateway.cost_usd, 0.15);
  assert.throws(() => guard.admit('gateway'), budgetError);
});

test('SIGIL_TASK_BUDGET: unset means no guard, set but unreadable fails closed', () => {
  assert.equal(taskBudgetFromEnv({}), null);
  assert.ok(taskBudgetFromEnv({ SIGIL_TASK_BUDGET: '{"gateway":{"calls":1}}' }));
  assert.throws(() => taskBudgetFromEnv({ SIGIL_TASK_BUDGET: 'not json' }), budgetError);
  assert.throws(() => taskBudgetFromEnv({ SIGIL_TASK_BUDGET: '[]' }), budgetError);
  assert.throws(() => taskBudgetFromEnv({ SIGIL_TASK_BUDGET: '{"gateway":{"calls":-1}}' }), budgetError);
});
