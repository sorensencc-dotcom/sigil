import crypto from 'node:crypto';
import { extractGitBranchArtifacts } from '../../contracts/v1/task-result-schema.mjs';
import { deriveChildTraceContext, emitOtelSpan } from '../../contracts/v1/trace-context.mjs';

const ACTIVE_LOCK_STATUSES = new Set(['gating', 'approved_pending_promote']);

export class InMemoryMergeQueue {
  constructor() {
    this._seq = 0;
    this._items = [];
    this._bySourceMessageId = new Map();
  }

  enqueue(entry) {
    if (this._bySourceMessageId.has(entry.source_message_id)) {
      return { enqueued: false, duplicate: true, item: this._bySourceMessageId.get(entry.source_message_id) };
    }
    const nowIso = (entry.now instanceof Date ? entry.now : new Date()).toISOString();
    const item = {
      seq: ++this._seq,
      queue_id: entry.queue_id ?? `mq_${crypto.randomUUID()}`,
      task_id: entry.task_id,
      conversation_id: entry.conversation_id,
      source_message_id: entry.source_message_id,
      sender_endpoint_id: entry.sender_endpoint_id,
      branch_name: entry.branch_name,
      head_sha: entry.head_sha,
      base_branch: entry.base_branch ?? 'main',
      worktree_path: entry.worktree_path ?? null,
      status: 'queued',
      gate_receipt: null,
      traceparent: entry.traceparent ?? null,
      parent_span_id: entry.parent_span_id ?? null,
      created_at: nowIso,
      updated_at: nowIso,
    };
    this._items.push(item);
    this._bySourceMessageId.set(entry.source_message_id, item);
    return { enqueued: true, duplicate: false, item };
  }

  hasActiveLock() {
    return this._items.some((item) => ACTIVE_LOCK_STATUSES.has(item.status));
  }

  claimNextQueued({ worktreePath = null } = {}) {
    if (this.hasActiveLock()) return null;
    const next = this._items.find((item) => item.status === 'queued');
    if (!next) return null;
    next.status = 'gating';
    next.worktree_path = worktreePath ?? next.worktree_path;
    next.updated_at = new Date().toISOString();
    return next;
  }

  getById(queueId) {
    return this._items.find((item) => item.queue_id === queueId) ?? null;
  }

  list() {
    return [...this._items];
  }

  updateStatus(queueId, status, { gateReceipt } = {}) {
    const item = this.getById(queueId);
    if (!item) throw new Error(`Unknown merge_queue item: ${queueId}`);
    item.status = status;
    if (gateReceipt !== undefined) item.gate_receipt = gateReceipt;
    item.updated_at = new Date().toISOString();
    return item;
  }
}

export async function enqueueCompletedTaskResult(queue, envelope, { now = new Date() } = {}) {
  if (!queue || !envelope || envelope.message_type !== 'task.result') return null;
  if (envelope.body?.status !== 'completed') return null;
  const branches = extractGitBranchArtifacts(envelope.body);
  if (!branches.length) return null;

  const primary = branches[0];
  const childTrace = deriveChildTraceContext(envelope.trace);
  const entry = {
    task_id: envelope.body.task_id,
    conversation_id: envelope.conversation_id,
    source_message_id: envelope.message_id,
    sender_endpoint_id: envelope.sender.endpoint_id,
    branch_name: primary.branch,
    head_sha: primary.head_sha,
    base_branch: primary.base_branch ?? 'main',
    traceparent: childTrace?.traceparent ?? envelope.trace?.traceparent ?? null,
    parent_span_id: childTrace?.parent_span_id ?? envelope.trace?.parent_span_id ?? null,
    now,
  };

  if (typeof queue.enqueueMergeQueue === 'function') {
    return queue.enqueueMergeQueue(entry);
  }
  return queue.enqueue(entry);
}

export async function runNextMergeQueueItem(
  queue,
  {
    runIronGates,
    promoteBranch,
    autoPromote = false,
    worktreePathFor = (item) => `.worktrees/iron-${item.queue_id}`,
    otelEndpoint = process.env.SIGIL_OTEL_ENDPOINT,
  } = {},
) {
  if (queue.hasActiveLock()) return { outcome: 'busy', item: null };
  const peek = queue.list().find((i) => i.status === 'queued');
  if (!peek) return { outcome: 'empty', item: null };

  const item = queue.claimNextQueued({ worktreePath: worktreePathFor(peek) });
  if (!item) return { outcome: 'busy', item: null };

  const startTimeMs = Date.now();
  let gateResult;
  try {
    gateResult = await runIronGates(item);
  } catch (err) {
    gateResult = { passed: false, error: err?.message ?? 'Iron gate threw' };
  }

  if (!gateResult?.passed) {
    queue.updateStatus(item.queue_id, 'failed', { gateReceipt: gateResult ?? { passed: false } });
    await emitOtelSpan({
      endpoint: otelEndpoint,
      spanName: 'sigil.merge_queue.iron_gate',
      trace: item.traceparent ? { traceparent: item.traceparent, parent_span_id: item.parent_span_id } : undefined,
      startTimeMs,
      endTimeMs: Date.now(),
      attributes: {
        'sigil.queue_id': item.queue_id,
        'sigil.task_id': item.task_id,
        'sigil.conversation_id': item.conversation_id,
        'sigil.status': 'failed',
      },
    });
    return { outcome: 'failed', item };
  }

  queue.updateStatus(item.queue_id, 'approved_pending_promote', { gateReceipt: gateResult });
  await emitOtelSpan({
    endpoint: otelEndpoint,
    spanName: 'sigil.merge_queue.iron_gate',
    trace: item.traceparent ? { traceparent: item.traceparent, parent_span_id: item.parent_span_id } : undefined,
    startTimeMs,
    endTimeMs: Date.now(),
    attributes: {
      'sigil.queue_id': item.queue_id,
      'sigil.task_id': item.task_id,
      'sigil.conversation_id': item.conversation_id,
      'sigil.status': 'approved_pending_promote',
    },
  });

  if (autoPromote && typeof promoteBranch === 'function') {
    return promoteApprovedItem(queue, item.queue_id, { approvedBy: 'auto', promoteBranch, otelEndpoint });
  }
  return { outcome: 'approved_pending_promote', item };
}

export async function promoteApprovedItem(
  queue,
  queueId,
  { approvedBy, promoteBranch, otelEndpoint = process.env.SIGIL_OTEL_ENDPOINT } = {},
) {
  if (!approvedBy) {
    throw Object.assign(new Error('merge.promote requires explicit step-up approval'), { code: 'APPROVAL_REQUIRED' });
  }
  const item = queue.getById(queueId);
  if (!item) throw new Error(`Unknown merge_queue item: ${queueId}`);
  if (item.status !== 'approved_pending_promote') {
    throw new Error(`Cannot promote item ${queueId} in status ${item.status}`);
  }
  const startTimeMs = Date.now();
  await promoteBranch(item, { approvedBy });
  queue.updateStatus(item.queue_id, 'promoted');
  await emitOtelSpan({
    endpoint: otelEndpoint,
    spanName: 'sigil.merge_queue.promote',
    trace: item.traceparent ? { traceparent: item.traceparent, parent_span_id: item.parent_span_id } : undefined,
    startTimeMs,
    endTimeMs: Date.now(),
    attributes: {
      'sigil.queue_id': item.queue_id,
      'sigil.task_id': item.task_id,
      'sigil.conversation_id': item.conversation_id,
      'sigil.status': 'promoted',
    },
  });
  return { outcome: 'promoted', item };
}
