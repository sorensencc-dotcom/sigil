import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayServer } from './http-server.mjs';
import { createMemoryRepository } from '../../cli/memory-repository.mjs';

test('pending approval cap applies with a repository and frees up when a challenge is no longer live', async () => {
  const repository = createMemoryRepository();
  const server = createRelayServer({ registry: new Map(), repository, authenticate: async () => ({ endpoint_id: 'ep_1' }), relayOrigin: 'https://relay.example.test', maxPendingApprovals: 1 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const create = () => fetch(`http://127.0.0.1:${server.address().port}/v1/approval-challenges`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action_hash: 'a'.repeat(64), callback_url: 'http://127.0.0.1:9/done' }),
  });
  try {
    const first = await create();
    assert.equal(first.status, 201, await first.clone().text());
    assert.equal((await create()).status, 429);
    const { challenge_id: challengeId } = await first.json();
    await repository.cancelApprovalChallenge({ challengeId, endpointId: 'ep_1' });
    const third = await create();
    assert.equal(third.status, 201, await third.clone().text());
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});
