-- Boards: cards that humans and agents share, with an audit trail.
--
-- A board has one owner, the operator who created it. Only that human answers
-- a card's decision block. An endpoint sees a board only while it is a member.
-- Card text is data: it never wakes anyone and never grants anything.
--
-- `version` is the optimistic concurrency token of a card's own fields.
-- `change_seq` is a per-board counter taken under the board row lock, so a
-- reader that asks for "everything after N" cannot miss a write that
-- committed late, which a timestamp could.

CREATE TABLE boards (
  board_id       TEXT PRIMARY KEY CHECK (board_id ~ '^board_[0-9a-f]{32}$'),
  name           TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  owner_human_id TEXT NOT NULL REFERENCES humans (human_id),
  -- The room that carries wakes for this board. NULL: the board wakes nobody.
  room_id        TEXT REFERENCES rooms (conversation_id),
  change_seq     BIGINT NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX boards_owner_name_idx ON boards (owner_human_id, lower(name));

CREATE TABLE board_members (
  board_id    TEXT NOT NULL REFERENCES boards (board_id),
  endpoint_id TEXT NOT NULL REFERENCES endpoints (endpoint_id),
  -- Agent allowlist for waking other agents. Off unless the owner turns it on.
  may_wake    BOOLEAN NOT NULL DEFAULT false,
  added_by_human_id TEXT NOT NULL REFERENCES humans (human_id),
  added_at    TIMESTAMPTZ NOT NULL,
  removed_at  TIMESTAMPTZ,
  PRIMARY KEY (board_id, endpoint_id)
);
CREATE INDEX board_members_endpoint_idx ON board_members (endpoint_id) WHERE removed_at IS NULL;

CREATE TABLE board_cards (
  card_id           TEXT PRIMARY KEY CHECK (card_id ~ '^card_[0-9a-f]{32}$'),
  board_id          TEXT NOT NULL REFERENCES boards (board_id),
  card_type         TEXT NOT NULL CHECK (card_type IN ('task', 'code', 'decision')),
  title             TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  body              TEXT NOT NULL DEFAULT '' CHECK (char_length(body) <= 16000),
  state             TEXT NOT NULL CHECK (state IN ('inbox', 'needs_human', 'in_progress', 'blocked', 'done')),
  owner_endpoint_id TEXT REFERENCES endpoints (endpoint_id),
  labels            TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(labels) <= 20),
  due_at            TIMESTAMPTZ,
  source            TEXT CHECK (char_length(source) <= 500),

  evidence_url      TEXT CHECK (char_length(evidence_url) <= 2000),
  evidence_note     TEXT CHECK (char_length(evidence_note) <= 1000),

  -- Decision block. The question and options are a proposal; the pick is the
  -- board owner's alone and freezes the options.
  decision_question TEXT CHECK (char_length(decision_question) <= 1000),
  decision_options  JSONB,
  decision_pick     TEXT,
  decided_by_human_id TEXT REFERENCES humans (human_id),
  decided_at        TIMESTAMPTZ,

  -- Watch cards: when it was last checked, how old a check may get, and what
  -- counts as a change worth reporting.
  last_checked_at   TIMESTAMPTZ,
  max_age_seconds   INTEGER CHECK (max_age_seconds BETWEEN 60 AND 31536000),
  material_change   TEXT CHECK (char_length(material_change) <= 500),

  version           INTEGER NOT NULL DEFAULT 1,
  change_seq        BIGINT NOT NULL,
  -- Agent-started wakes since a human last acted on the card.
  agent_wakes       INTEGER NOT NULL DEFAULT 0,
  idempotency_key   TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  created_by_endpoint_id TEXT NOT NULL REFERENCES endpoints (endpoint_id),
  updated_by_endpoint_id TEXT NOT NULL REFERENCES endpoints (endpoint_id),
  created_at        TIMESTAMPTZ NOT NULL,
  updated_at        TIMESTAMPTZ NOT NULL,

  UNIQUE (board_id, created_by_endpoint_id, idempotency_key),
  CONSTRAINT board_cards_done_needs_evidence CHECK (state <> 'done' OR evidence_url IS NOT NULL),
  CONSTRAINT board_cards_decision_shape CHECK ((decision_question IS NULL) = (decision_options IS NULL)),
  CONSTRAINT board_cards_pick_shape CHECK (
    (decision_pick IS NULL AND decided_by_human_id IS NULL AND decided_at IS NULL)
    OR (decision_options IS NOT NULL AND decision_pick IS NOT NULL AND decided_by_human_id IS NOT NULL AND decided_at IS NOT NULL))
);
CREATE INDEX board_cards_change_idx ON board_cards (board_id, change_seq);

CREATE TABLE board_card_links (
  link_id    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  card_id    TEXT NOT NULL REFERENCES board_cards (card_id),
  url        TEXT NOT NULL CHECK (char_length(url) <= 2000),
  label      TEXT CHECK (char_length(label) <= 200),
  created_by_endpoint_id TEXT NOT NULL REFERENCES endpoints (endpoint_id),
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (card_id, url)
);

CREATE TABLE board_card_comments (
  comment_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  card_id    TEXT NOT NULL REFERENCES board_cards (card_id),
  body       TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 16000),
  mentions   TEXT[] NOT NULL DEFAULT '{}',
  created_by_endpoint_id TEXT NOT NULL REFERENCES endpoints (endpoint_id),
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX board_card_comments_card_idx ON board_card_comments (card_id, comment_id);

-- Append-only: the relay has no statement that updates or deletes a row here.
CREATE TABLE board_card_history (
  history_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  card_id    TEXT NOT NULL REFERENCES board_cards (card_id),
  action     TEXT NOT NULL,
  version    INTEGER NOT NULL,
  -- {field: {from, to}}
  changes    JSONB NOT NULL,
  actor_endpoint_id TEXT NOT NULL REFERENCES endpoints (endpoint_id),
  actor_human_id    TEXT REFERENCES humans (human_id),
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX board_card_history_card_idx ON board_card_history (card_id, history_id);

-- One row per wake a card write asked for, including the refused ones.
CREATE TABLE board_wakes (
  wake_id            TEXT PRIMARY KEY CHECK (wake_id ~ '^bwake_[0-9a-f]{32}$'),
  board_id           TEXT NOT NULL REFERENCES boards (board_id),
  card_id            TEXT NOT NULL REFERENCES board_cards (card_id),
  actor_endpoint_id  TEXT NOT NULL REFERENCES endpoints (endpoint_id),
  actor_kind         TEXT NOT NULL CHECK (actor_kind IN ('human', 'agent')),
  target_endpoint_id TEXT NOT NULL REFERENCES endpoints (endpoint_id),
  trigger            TEXT NOT NULL CHECK (trigger IN ('assignment', 'mention')),
  status             TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'refused', 'failed')),
  reason             TEXT,
  message_id         TEXT,
  created_at         TIMESTAMPTZ NOT NULL,
  finished_at        TIMESTAMPTZ
);
CREATE INDEX board_wakes_card_idx ON board_wakes (card_id, created_at);

-- Board calls have their own budget, so polling a board never uses up the
-- replies a room bot may send. This list repeats 047's and adds one entry.
ALTER TABLE quota_usage DROP CONSTRAINT quota_usage_scope_kind_check;
ALTER TABLE quota_usage ADD CONSTRAINT quota_usage_scope_kind_check CHECK (scope_kind IN (
  'endpoint', 'owner', 'conversation',
  'directory_invite_create', 'directory_invite_redeem', 'directory_match_create', 'directory_match_attempt',
  'federation_origin', 'federation_directory_invite_create', 'federation_directory_redeem',
  'federation_directory_redemption_inbound',
  'invite', 'oauth_provider_subject', 'oauth_start', 'floor_warden_reply',
  'connector_oauth_register', 'connector_oauth_token',
  'board_api'));
