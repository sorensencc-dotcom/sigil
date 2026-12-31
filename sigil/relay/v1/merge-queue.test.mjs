import test from 'node:test';
import assert from 'node:assert/strict';
import {
  InMemoryMergeQueue,
  enqueueCompletedTaskResult,
  promoteApprovedItem,
  runNextMergeQueueItem,
} from './merge-queue.mjs';
import { createRootTraceContext } from '../../contracts/v1/trace-context.mjs';

function makeTaskResultEnvelope({ messageId, taskId, branch, headSha, status = 'completed', trace }) {
  return {
    protocol: 'sigil/1',
    message_id: messageId,
    conversation_id: 'conv_1',
    message_type: 'task.result',
    sender: { owner_id: 'usr_1', endpoint_id: 'ep_codex', kind: 'agent' },
    recipient: { owner_id: 'usr_1', endpoint_id: 'ep_claude' },
    body: {
      task_id: taskId,
      status,
      summary: 'Worktree branch ready.',
      artifacts: [{ kind: 'git_branch', branch, head_sha: headSha }],
    },
    ...(trace ? { trace } : {}),
  };
}

test('enqueueCompletedTaskResult queues FIFO, deduplicates by message_id, and skips non-completed', async () => {
  const queue = new InMemoryMergeQueue();
  const rootTrace = createRootTraceContext();

  const skipped = await enqueueCompletedTaskResult(
    queue,
    makeTaskResultEnvelope({ messageId: 'm0', taskId: 't0', branch: 'feat/0', headSha: 'aaaaaaa', status: 'in_progress' }),
  );
  assert.equal(skipped, null);

  const first = await enqueueCompletedTaskResult(
    queue,
    makeTaskResultEnvelope({ messageId: 'm1', taskId: 't1', branch: 'feat/1', headSha: '1111111', trace: rootTrace }),
  );
  const dup = await enqueueCompletedTaskResult(
    queue,
    makeTaskResultEnvelope({ messageId: 'm1', taskId: 't1', branch: 'feat/1', headSha: '1111111', trace: rootTrace }),
  );
  const second = await enqueueCompletedTaskResult(
    queue,
    makeTaskResultEnvelope({ messageId: 'm2', taskId: 't2', branch: 'feat/2', headSha: '2222222' }),
  );

  assert.equal(first.enqueued, true);
  assert.equal(dup.duplicate, true);
  assert.equal(second.enqueued, true);
  assert.equal(queue.list().length, 2);
  assert.ok(first.item.traceparent);
  assert.ok(first.item.parent_span_id);
});

test('runNextMergeQueueItem enforces serial worktree lock until step-up promoteBranch completes', async () => {
  const queue = new InMemoryMergeQueue();
  await enqueueCompletedTaskResult(
    queue,
    makeTaskResultEnvelope({ messageId: 'm1', taskId: 't1', branch: 'feat/1', headSha: '1111111' }),
  );
  await enqueueCompletedTaskResult(
    queue,
    makeTaskResultEnvelope({ messageId: 'm2', taskId: 't2', branch: 'feat/2', headSha: '2222222' }),
  );

  const gated = await runNextMergeQueueItem(queue, {
    runIronGates: async (item) => ({ passed: true, branch: item.branch_name, checks: ['test', 'lint'] }),
  });
  assert.equal(gated.outcome, 'approved_pending_promote');
  assert.equal(gated.item.task_id, 't1');

  // Second item cannot start while first holds the serial lock awaiting merge.promote
  const blocked = await runNextMergeQueueItem(queue, {
    runIronGates: async () => ({ passed: true }),
  });
  assert.equal(blocked.outcome, 'busy');

  // Missing approval rejects
  await assert.rejects(
    () => promoteApprovedItem(queue, gated.item.queue_id, { promoteBranch: async () => {} }),
    { code: 'APPROVAL_REQUIRED' },
  );

  // Approved promote releases the lock so t2 can run next
  const promotedBranches = [];
  const promoted = await promoteApprovedItem(queue, gated.item.queue_id, {
    approvedBy: 'usr_owner',
    promoteBranch: async (item) => promotedBranches.push(item.branch_name),
  });
  assert.equal(promoted.outcome, 'promoted');
  assert.deepEqual(promotedBranches, ['feat/1']);

  const second = await runNextMergeQueueItem(queue, {
    runIronGates: async () => ({ passed: false, reason: 'lint failed' }),
  });
  assert.equal(second.outcome, 'failed');
  assert.equal(queue.hasActiveLock(), false);
});
