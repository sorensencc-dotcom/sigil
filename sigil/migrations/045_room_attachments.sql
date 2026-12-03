-- Room attachments (#276, design
-- docs/superpowers/specs/2026-12-02-sigil-rooms-attachments-design.md).
-- One row per uploaded file. An upload starts 'pending' and only its
-- uploader's own signed room.message can claim it, which flips it to
-- 'attached' and records that message. Pending rows are never served and a
-- reaper deletes unclaimed ones after an hour. Bytes live as long as the room.
CREATE TABLE room_attachments (
  attachment_id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms (conversation_id) ON DELETE CASCADE,
  uploader_endpoint_id TEXT NOT NULL REFERENCES endpoints (endpoint_id),
  uploader_human_id TEXT NOT NULL REFERENCES humans (human_id),
  media_type TEXT NOT NULL CHECK (media_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf')),
  bytes INTEGER NOT NULL CHECK (bytes BETWEEN 1 AND 5242880),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  content BYTEA NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'attached')),
  message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  attached_at TIMESTAMPTZ,
  CHECK (attachment_id ~ '^att_[0-9a-f]{32}$'),
  CHECK (octet_length(content) = bytes),
  CHECK ((state = 'attached') = (message_id IS NOT NULL)),
  CHECK ((state = 'attached') = (attached_at IS NOT NULL))
);

CREATE INDEX room_attachments_room_idx ON room_attachments (room_id);

CREATE INDEX room_attachments_pending_idx
  ON room_attachments (created_at) WHERE state = 'pending';
