-- One inbox item per redelivered event.
-- Before #551, a redelivery (migration 057) added a second inbox item on the
-- new wake and left the first one on the original. The relay now moves the
-- item instead. This repairs rows made before that change: in each
-- redelivery chain the oldest item is kept, keeping its inbox_item_id, seq and
-- ack, and points at the newest wake in the chain. The other items in the
-- chain are deleted. If only a deleted item was acked, its ack moves to the
-- kept item. Read positions hold only a seq, so they need no change.
-- The statements are idempotent: a second run finds nothing to change.

CREATE TEMP TABLE board_inbox_dedupe ON COMMIT DROP AS
WITH RECURSIVE chain (root_wake_id, wake_id, depth) AS (
  SELECT w.wake_id, w.wake_id, 0
    FROM board_wakes w
   WHERE w.redelivered_from IS NULL
     AND EXISTS (SELECT 1 FROM board_wakes r WHERE r.redelivered_from = w.wake_id)
  UNION ALL
  SELECT chain.root_wake_id, w.wake_id, chain.depth + 1
    FROM board_wakes w
    JOIN chain ON w.redelivered_from = chain.wake_id
),
tip AS (
  SELECT DISTINCT ON (root_wake_id) root_wake_id, wake_id AS tip_wake_id
    FROM chain
   ORDER BY root_wake_id, depth DESC
),
items AS (
  SELECT chain.root_wake_id, i.inbox_item_id, i.seq, i.acked_at, i.acked_by_endpoint_id,
         row_number() OVER (PARTITION BY chain.root_wake_id ORDER BY i.seq) AS rank
    FROM chain
    JOIN board_inbox_items i ON i.wake_id = chain.wake_id
)
SELECT items.root_wake_id,
       items.inbox_item_id,
       items.rank = 1 AS keep,
       tip.tip_wake_id,
       first_ack.acked_at AS chain_acked_at,
       first_ack.acked_by_endpoint_id AS chain_acked_by
  FROM items
  JOIN tip ON tip.root_wake_id = items.root_wake_id
  LEFT JOIN LATERAL (
    SELECT a.acked_at, a.acked_by_endpoint_id
      FROM items a
     WHERE a.root_wake_id = items.root_wake_id AND a.acked_at IS NOT NULL
     ORDER BY a.acked_at, a.seq
     LIMIT 1
  ) first_ack ON TRUE;

DELETE FROM board_inbox_items i
 USING board_inbox_dedupe d
 WHERE d.inbox_item_id = i.inbox_item_id
   AND NOT d.keep;

UPDATE board_inbox_items i
   SET wake_id = d.tip_wake_id,
       acked_at = COALESCE(i.acked_at, d.chain_acked_at),
       acked_by_endpoint_id = CASE WHEN i.acked_at IS NULL THEN d.chain_acked_by ELSE i.acked_by_endpoint_id END
  FROM board_inbox_dedupe d
 WHERE d.inbox_item_id = i.inbox_item_id
   AND d.keep
   AND (i.wake_id IS DISTINCT FROM d.tip_wake_id OR (i.acked_at IS NULL AND d.chain_acked_at IS NOT NULL));

DROP TABLE board_inbox_dedupe;
