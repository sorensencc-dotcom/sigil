import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const sql = fs.readFileSync(new URL('./056_board_inbox.sql', import.meta.url), 'utf8');

test('056 stores per-member inbox items with assignment and mention reasons', () => {
  assert.match(sql, /CREATE TABLE board_inbox_items \(/);
  assert.match(sql, /inbox_item_id TEXT PRIMARY KEY CHECK \(inbox_item_id ~ '\^binb_\[0-9a-f\]\{32\}\$'\)/);
  assert.match(sql, /seq BIGSERIAL NOT NULL UNIQUE/);
  assert.match(sql, /board_id TEXT NOT NULL REFERENCES boards \(board_id\)/);
  assert.match(sql, /card_id TEXT NOT NULL REFERENCES board_cards \(card_id\)/);
  // 051 stores comment_id as BIGINT, so the inbox FK matches that type.
  assert.match(sql, /comment_id BIGINT REFERENCES board_card_comments \(comment_id\)/);
  assert.match(sql, /wake_id TEXT REFERENCES board_wakes \(wake_id\)/);
  assert.match(sql, /target_endpoint_id TEXT NOT NULL REFERENCES endpoints \(endpoint_id\)/);
  assert.match(sql, /actor_endpoint_id TEXT NOT NULL REFERENCES endpoints \(endpoint_id\)/);
  assert.match(sql, /reason TEXT NOT NULL CHECK \(reason IN \('assignment', 'mention'\)\)/);
  assert.match(sql, /created_at TIMESTAMPTZ NOT NULL/);
  assert.match(sql, /acked_at TIMESTAMPTZ/);
  assert.match(sql, /acked_by_endpoint_id TEXT REFERENCES endpoints \(endpoint_id\)/);
});

test('056 indexes inbox reads, unread items, card receipts, and one row per wake', () => {
  assert.match(sql, /CREATE INDEX board_inbox_items_target_idx ON board_inbox_items \(board_id, target_endpoint_id, seq\)/);
  assert.match(sql, /CREATE INDEX board_inbox_items_unread_idx ON board_inbox_items \(board_id, target_endpoint_id, seq\) WHERE acked_at IS NULL/);
  assert.match(sql, /CREATE INDEX board_inbox_items_card_idx ON board_inbox_items \(card_id, created_at\)/);
  assert.match(sql, /CREATE UNIQUE INDEX board_inbox_items_wake_idx ON board_inbox_items \(wake_id\) WHERE wake_id IS NOT NULL/);
});

test('056 stores a monotonic read position per board member', () => {
  assert.match(sql, /CREATE TABLE board_read_positions \(/);
  assert.match(sql, /last_acked_seq BIGINT NOT NULL DEFAULT 0 CHECK \(last_acked_seq >= 0\)/);
  assert.match(sql, /PRIMARY KEY \(board_id, endpoint_id\)/);
});

test('056 backfills existing wakes into inbox items without duplicating them', () => {
  assert.match(sql, /'binb_' \|\| md5\(wake_id\)/);
  assert.match(sql, /FROM board_wakes/);
  assert.match(sql, /ON CONFLICT DO NOTHING/);
  assert.match(sql, /INSERT INTO board_inbox_items \(\s*inbox_item_id, board_id, card_id, comment_id, wake_id,\s*target_endpoint_id, actor_endpoint_id, reason, created_at\s*\)\s*SELECT\s*'binb_' \|\| md5\(wake_id\),\s*board_id,\s*card_id,\s*NULL,\s*wake_id,\s*target_endpoint_id,\s*actor_endpoint_id,\s*trigger,\s*created_at\s*FROM board_wakes/);
});
