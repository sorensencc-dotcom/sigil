import test from 'node:test';
import assert from 'node:assert/strict';
import { createEphemeralWorkerCredential, createTaskBudgetGuard } from '../sigil/cli/worker-security.mjs';

test('ephemeral worker credentials default to a 24-hour, non-billing, non-membership scope set', () => {
  const credential = createEphemeralWorkerCredential({ now: new Date('2026-12-03T12:00:00.000Z') });
  assert.equal(credential.expires_at, '2026-12-04T12:00:00.000Z');
  assert.ok(credential.token.length >= 32);
  assert.ok(credential.scopes.length > 0);
  assert.ok(!credential.scopes.some((scope) => /billing|org(?:-|_)?membership|membership/i.test(scope)));
});

test('task budget guard rejects an MCP or gateway operation before it exceeds its cap', () => {
  const guard = createTaskBudgetGuard({ mcp: { calls: 1, cost_usd: 0.10 }, gateway: { calls: 2, cost_usd: 0.25 } });
  guard.consume('mcp', { calls: 1, cost_usd: 0.10 });
  assert.throws(() => guard.consume('mcp', { calls: 1, cost_usd: 0 }), (error) => error.code === 'TASK_BUDGET_EXCEEDED' && error.fail_closed === true);
  assert.deepEqual(guard.snapshot().gateway, { calls: 0, cost_usd: 0 });
});

test('task budget guard fails closed for unknown operations and malformed usage', () => {
  const guard = createTaskBudgetGuard({ mcp: { calls: 1, cost_usd: 1 } });
  assert.throws(() => guard.consume('filesystem', { calls: 1 }), (error) => error.code === 'TASK_BUDGET_EXCEEDED');
  assert.throws(() => guard.consume('mcp', { calls: -1 }), (error) => error.code === 'TASK_BUDGET_EXCEEDED');
});

