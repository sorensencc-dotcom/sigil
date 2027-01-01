-- One redelivery per original wake, and a keyset index for the owner wake list.
-- redelivered_from points at the wake this row replaces. It is null on a wake
-- that was not itself a redelivery.

ALTER TABLE board_wakes
  ADD COLUMN redelivered_from TEXT NULL REFERENCES board_wakes (wake_id);

CREATE UNIQUE INDEX board_wakes_redelivered_from_idx
  ON board_wakes (redelivered_from)
  WHERE redelivered_from IS NOT NULL;

CREATE INDEX board_wakes_board_created_idx
  ON board_wakes (board_id, created_at DESC, wake_id DESC);
