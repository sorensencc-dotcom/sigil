-- Board lifecycle: archive and soft-delete, releasing the active board name
-- for reuse while keeping board_card_history and audit rows intact.

ALTER TABLE boards
  ADD COLUMN archived_at TIMESTAMPTZ,
  ADD COLUMN deleted_at TIMESTAMPTZ;

DROP INDEX boards_owner_name_idx;
CREATE UNIQUE INDEX boards_owner_name_idx
  ON boards (owner_human_id, lower(name))
  WHERE archived_at IS NULL AND deleted_at IS NULL;
