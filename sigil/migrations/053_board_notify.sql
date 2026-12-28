-- Board notify channels: track delivery channel per wake and index target wakes
-- for the per-target hourly notification cap.

ALTER TABLE board_wakes
  ADD COLUMN channel TEXT NOT NULL DEFAULT 'bridge'
  CHECK (channel IN ('bridge', 'email', 'webhook', 'none'));

CREATE INDEX board_wakes_target_created_idx
  ON board_wakes (target_endpoint_id, created_at);
