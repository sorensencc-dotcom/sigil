-- Serial FIFO merge queue for completed task.result branches entering Tier 3 Iron Gates
-- before step-up promotion to main, plus W3C traceparent lineage fields.

CREATE TABLE IF NOT EXISTS merge_queue (
  seq BIGSERIAL PRIMARY KEY,
  queue_id TEXT NOT NULL UNIQUE,
  task_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL UNIQUE,
  sender_endpoint_id TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  base_branch TEXT NOT NULL DEFAULT 'main',
  worktree_path TEXT,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'gating', 'approved_pending_promote', 'promoted', 'failed', 'cancelled')),
  gate_receipt JSONB,
  traceparent TEXT,
  parent_span_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- At most one active worktree/gate lock at a time (serial FIFO).
CREATE UNIQUE INDEX IF NOT EXISTS merge_queue_single_active_idx
  ON merge_queue ((1))
  WHERE status IN ('gating', 'approved_pending_promote');

CREATE INDEX IF NOT EXISTS merge_queue_fifo_queued_idx
  ON merge_queue (seq ASC)
  WHERE status = 'queued';
