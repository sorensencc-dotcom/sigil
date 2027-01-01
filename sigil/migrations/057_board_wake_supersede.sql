-- A wake the board owner delivered again points at the wake that replaced it.
-- The inbox item moves to the new wake, so the recipient keeps one receipt for
-- the event, the old wake leaves the owner's attention list, and an ack that
-- names the old wake id (for example from an earlier email) still finds the item.

ALTER TABLE board_wakes ADD COLUMN superseded_by TEXT REFERENCES board_wakes (wake_id);
