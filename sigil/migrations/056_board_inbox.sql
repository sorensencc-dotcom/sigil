-- Per-member board inbox: assignment and mention receipts, per-item acks, and
-- a monotonic read position. Modeled on cookout's Inbox / Ack / Read position
-- pattern (github.com/mattpocock/cookout, MIT), reimplemented for Sigil.
--
-- comment_id is BIGINT to match board_card_comments (migration 051).
-- Existing board_wakes rows are copied in with a deterministic inbox_item_id
-- so a re-run cannot duplicate them.

CREATE TABLE board_inbox_items (
  inbox_item_id TEXT PRIMARY KEY CHECK (inbox_item_id ~ '^binb_[0-9a-f]{32}$'),
  seq BIGSERIAL NOT NULL UNIQUE,
  board_id TEXT NOT NULL REFERENCES boards (board_id),
  card_id TEXT NOT NULL REFERENCES board_cards (card_id),
  comment_id BIGINT REFERENCES board_card_comments (comment_id),
  wake_id TEXT REFERENCES board_wakes (wake_id),
  target_endpoint_id TEXT NOT NULL REFERENCES endpoints (endpoint_id),
  actor_endpoint_id TEXT NOT NULL REFERENCES endpoints (endpoint_id),
  reason TEXT NOT NULL CHECK (reason IN ('assignment', 'mention')),
  created_at TIMESTAMPTZ NOT NULL,
  acked_at TIMESTAMPTZ,
  acked_by_endpoint_id TEXT REFERENCES endpoints (endpoint_id)
);
CREATE INDEX board_inbox_items_target_idx ON board_inbox_items (board_id, target_endpoint_id, seq);
CREATE INDEX board_inbox_items_unread_idx ON board_inbox_items (board_id, target_endpoint_id, seq) WHERE acked_at IS NULL;
CREATE INDEX board_inbox_items_card_idx ON board_inbox_items (card_id, created_at);
CREATE UNIQUE INDEX board_inbox_items_wake_idx ON board_inbox_items (wake_id) WHERE wake_id IS NOT NULL;

CREATE TABLE board_read_positions (
  board_id TEXT NOT NULL REFERENCES boards (board_id),
  endpoint_id TEXT NOT NULL REFERENCES endpoints (endpoint_id),
  last_acked_seq BIGINT NOT NULL DEFAULT 0 CHECK (last_acked_seq >= 0),
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (board_id, endpoint_id)
);

INSERT INTO board_inbox_items (
  inbox_item_id, board_id, card_id, comment_id, wake_id,
  target_endpoint_id, actor_endpoint_id, reason, created_at
)
SELECT
  'binb_' || md5(wake_id),
  board_id,
  card_id,
  NULL,
  wake_id,
  target_endpoint_id,
  actor_endpoint_id,
  trigger,
  created_at
FROM board_wakes
ON CONFLICT DO NOTHING;
