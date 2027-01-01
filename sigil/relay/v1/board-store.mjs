// Postgres storage for boards (migration 051). Every method takes the caller's
// transaction client, so a card write, its history, its wakes and its audit row
// commit together. Rules live in boards.mjs; this file only reads and writes.
import crypto from 'node:crypto';
const iso = (value) => (value == null ? null : (value instanceof Date ? value : new Date(value)).toISOString());
// A bridge send may still be in flight while the wake is already old enough
// to redeliver. The claim expires after this many minutes so a crash can recover.
// The timestamp is only the attention signal. The send itself holds a session
// advisory lock on this key until it finishes, and a crash drops that lock.
const DISPATCH_CLAIM_MINUTES = 30;

function wakeDispatchLockKey(wakeId) {
  return crypto.createHash('sha256').update(`board_wake_dispatch:${wakeId}`).digest().readBigInt64BE(0).toString();
}

const CARD_FIELDS = ['card_type', 'title', 'body', 'state', 'owner_endpoint_id', 'labels', 'due_at', 'source', 'evidence_url', 'evidence_note',
  'decision_question', 'decision_options', 'decision_pick', 'decided_by_human_id', 'decided_at',
  'last_checked_at', 'max_age_seconds', 'material_change'];
const JSON_FIELDS = new Set(['decision_options']);
const dbValue = (field, value) => (JSON_FIELDS.has(field) && value != null ? JSON.stringify(value) : value);

function boardRow(row) {
  return row && {
    board_id: row.board_id,
    name: row.name,
    owner_human_id: row.owner_human_id,
    room_id: row.room_id,
    change_seq: Number(row.change_seq),
    created_at: iso(row.created_at),
    archived_at: iso(row.archived_at),
  };
}

function cardRow(row) {
  if (!row) return null;
  const { idempotency_key: _key, ...card } = row;
  for (const field of ['due_at', 'decided_at', 'last_checked_at', 'created_at', 'updated_at']) card[field] = iso(card[field]);
  card.change_seq = Number(card.change_seq);
  return card;
}

const withIso = (idField) => (row) => ({ ...row, [idField]: Number(row[idField]), created_at: iso(row.created_at) });

export const boardStore = {
  async createBoard(client, { boardId, name, ownerHumanId, roomId, now }) {
    const { rows } = await client.query(
      `INSERT INTO boards (board_id, name, owner_human_id, room_id, created_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (owner_human_id, lower(name)) WHERE archived_at IS NULL AND deleted_at IS NULL DO NOTHING RETURNING *`,
      [boardId, name, ownerHumanId, roomId, iso(now)]);
    return boardRow(rows[0]);
  },
  async updateBoard(client, { boardId, name, roomId, hasName, hasRoomId }) {
    const sets = [];
    const values = [boardId];
    if (hasName) { values.push(name); sets.push(`name = $${values.length}`); }
    if (hasRoomId) { values.push(roomId); sets.push(`room_id = $${values.length}`); }
    if (sets.length === 0) {
      return boardRow((await client.query(`SELECT * FROM boards WHERE board_id = $1 AND deleted_at IS NULL`, [boardId])).rows[0]);
    }
    try {
      const { rows } = await client.query(
        `UPDATE boards SET ${sets.join(', ')} WHERE board_id = $1 AND deleted_at IS NULL RETURNING *`,
        values);
      return boardRow(rows[0]);
    } catch (error) {
      if (error?.code === '23505') return null;
      throw error;
    }
  },
  async archiveBoard(client, { boardId, now }) {
    const { rows } = await client.query(
      `UPDATE boards SET archived_at = COALESCE(archived_at, $2) WHERE board_id = $1 AND deleted_at IS NULL RETURNING *`,
      [boardId, iso(now)]);
    return boardRow(rows[0]);
  },
  async deleteBoard(client, { boardId, now }) {
    const { rows } = await client.query(
      `UPDATE boards SET deleted_at = COALESCE(deleted_at, $2) WHERE board_id = $1 AND deleted_at IS NULL RETURNING *`,
      [boardId, iso(now)]);
    return boardRow(rows[0]);
  },
  // A human is a member through any of their human endpoints, because each
  // sign-in method can carry its own endpoint. An agent is a member only as itself.
  async listBoards(client, { endpointId, humanId }) {
    const { rows } = await client.query(
      `SELECT * FROM boards b WHERE b.archived_at IS NULL AND b.deleted_at IS NULL AND EXISTS (
         SELECT 1 FROM board_members m JOIN endpoints e ON e.endpoint_id = m.endpoint_id
          WHERE m.board_id = b.board_id AND m.removed_at IS NULL
            AND (m.endpoint_id = $1 OR (e.kind = 'human' AND e.owner_id = $2)))
       ORDER BY b.created_at, b.board_id`, [endpointId, humanId]);
    return rows.map(boardRow);
  },
  // `lock` serializes the board's writers. change_seq depends on it.
  async memberBoard(client, { boardId, endpointId, humanId, lock = false }) {
    const board = boardRow((await client.query(`SELECT * FROM boards WHERE board_id = $1 AND deleted_at IS NULL${lock ? ' FOR UPDATE' : ''}`, [boardId])).rows[0]);
    if (!board) return null;
    const { rows } = await client.query(
      `SELECT bool_or(m.may_wake) AS may_wake FROM board_members m JOIN endpoints e ON e.endpoint_id = m.endpoint_id
        WHERE m.board_id = $1 AND m.removed_at IS NULL AND (m.endpoint_id = $2 OR (e.kind = 'human' AND e.owner_id = $3))
       HAVING count(*) > 0`, [boardId, endpointId, humanId]);
    return rows[0] ? { board, mayWake: rows[0].may_wake } : null;
  },
  // False once the board is archived or deleted, so queued work for it stops.
  async boardIsOpen(client, boardId) {
    const { rows } = await client.query(
      `SELECT 1 FROM boards WHERE board_id = $1 AND archived_at IS NULL AND deleted_at IS NULL`, [boardId]);
    return rows.length > 0;
  },
  async lookupMember(client, boardId, endpointId) {
    const { rows } = await client.query(
      `SELECT m.endpoint_id, m.may_wake, e.kind, e.status, e.display_name FROM board_members m JOIN endpoints e ON e.endpoint_id = m.endpoint_id
        WHERE m.board_id = $1 AND m.endpoint_id = $2 AND m.removed_at IS NULL`, [boardId, endpointId]);
    return rows[0] ?? null;
  },
  async listMembers(client, boardId) {
    const { rows } = await client.query(
      `SELECT m.endpoint_id, m.may_wake, e.kind, e.display_name FROM board_members m JOIN endpoints e ON e.endpoint_id = m.endpoint_id
        WHERE m.board_id = $1 AND m.removed_at IS NULL ORDER BY m.added_at, m.endpoint_id`, [boardId]);
    return rows;
  },
  async putMember(client, { boardId, endpointId, mayWake, humanId, now }) {
    await client.query(
      `INSERT INTO board_members (board_id, endpoint_id, may_wake, added_by_human_id, added_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (board_id, endpoint_id) DO UPDATE SET may_wake = $3, added_by_human_id = $4, added_at = $5, removed_at = NULL`,
      [boardId, endpointId, mayWake, humanId, iso(now)]);
  },
  async removeMember(client, { boardId, endpointId, now }) {
    const { rowCount } = await client.query(
      `UPDATE board_members SET removed_at = $3 WHERE board_id = $1 AND endpoint_id = $2 AND removed_at IS NULL`, [boardId, endpointId, iso(now)]);
    return rowCount === 1;
  },
  async nextChange(client, boardId) {
    const { rows } = await client.query(`UPDATE boards SET change_seq = change_seq + 1 WHERE board_id = $1 RETURNING change_seq`, [boardId]);
    return Number(rows[0].change_seq);
  },
  async listCards(client, { boardId, state, owner, label, changedSince, limit }) {
    const { rows } = await client.query(
      `SELECT * FROM board_cards
        WHERE board_id = $1 AND change_seq > $2 AND ($3::text IS NULL OR state = $3)
          AND ($4::text IS NULL OR owner_endpoint_id = $4) AND ($5::text IS NULL OR $5 = ANY (labels))
        ORDER BY change_seq LIMIT $6`, [boardId, changedSince, state, owner, label, limit]);
    return rows.map(cardRow);
  },
  async lookupCard(client, boardId, cardId) {
    const { rows } = await client.query(`SELECT * FROM board_cards WHERE board_id = $1 AND card_id = $2`, [boardId, cardId]);
    return cardRow(rows[0]);
  },
  async lookupCardByKey(client, boardId, endpointId, key) {
    const { rows } = await client.query(
      `SELECT * FROM board_cards WHERE board_id = $1 AND created_by_endpoint_id = $2 AND idempotency_key = $3`, [boardId, endpointId, key]);
    return cardRow(rows[0]);
  },
  async insertCard(client, { boardId, cardId, fields, key, endpointId, changeSeq, now }) {
    const names = CARD_FIELDS.filter((field) => field in fields);
    const values = [cardId, boardId, key, endpointId, changeSeq, iso(now), ...names.map((field) => dbValue(field, fields[field]))];
    const { rows } = await client.query(
      `INSERT INTO board_cards (card_id, board_id, idempotency_key, created_by_endpoint_id, updated_by_endpoint_id, change_seq, created_at, updated_at, ${names.join(', ')})
       VALUES ($1, $2, $3, $4, $4, $5, $6, $6, ${names.map((_, i) => `$${i + 7}`).join(', ')}) RETURNING *`, values);
    return cardRow(rows[0]);
  },
  // Only names in CARD_FIELDS reach the statement. The caller holds the board
  // lock and has compared the version.
  async updateCard(client, { cardId, fields, endpointId, changeSeq, now }) {
    const names = CARD_FIELDS.filter((field) => field in fields);
    const { rows } = await client.query(
      `UPDATE board_cards SET version = version + 1, change_seq = $2, updated_by_endpoint_id = $3, updated_at = $4${names.map((field, i) => `, ${field} = $${i + 5}`).join('')}
        WHERE card_id = $1 RETURNING *`,
      [cardId, changeSeq, endpointId, iso(now), ...names.map((field) => dbValue(field, fields[field]))]);
    return cardRow(rows[0]);
  },
  // Comments and links leave `version` alone, so a comment never makes someone
  // else's pending move stale. Pollers still see the card change.
  async touchCard(client, { cardId, changeSeq }) {
    const { rows } = await client.query(`UPDATE board_cards SET change_seq = $2 WHERE card_id = $1 RETURNING *`, [cardId, changeSeq]);
    return cardRow(rows[0]);
  },
  async setAgentWakes(client, cardId, count) {
    await client.query(`UPDATE board_cards SET agent_wakes = $2 WHERE card_id = $1`, [cardId, count]);
  },
  async insertHistory(client, { cardId, action, version, changes, actor, now }) {
    await client.query(
      `INSERT INTO board_card_history (card_id, action, version, changes, actor_endpoint_id, actor_human_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [cardId, action, version, JSON.stringify(changes), actor.endpointId, actor.humanId, iso(now)]);
  },
  async insertComment(client, { cardId, body, mentions, endpointId, now }) {
    const { rows } = await client.query(
      `INSERT INTO board_card_comments (card_id, body, mentions, created_by_endpoint_id, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [cardId, body, mentions, endpointId, iso(now)]);
    return withIso('comment_id')(rows[0]);
  },
  // null when the card already has this URL.
  async insertLink(client, { cardId, url, label, endpointId, now }) {
    const { rows } = await client.query(
      `INSERT INTO board_card_links (card_id, url, label, created_by_endpoint_id, created_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (card_id, url) DO NOTHING RETURNING *`, [cardId, url, label, endpointId, iso(now)]);
    return rows[0] ? withIso('link_id')(rows[0]) : null;
  },
  async listLinks(client, cardId) {
    const { rows } = await client.query(`SELECT * FROM board_card_links WHERE card_id = $1 ORDER BY link_id`, [cardId]);
    return rows.map(withIso('link_id'));
  },
  // Newest first. `before` pages back.
  async listComments(client, cardId, { before = null, limit }) {
    const { rows } = await client.query(
      `SELECT * FROM board_card_comments WHERE card_id = $1 AND ($2::bigint IS NULL OR comment_id < $2) ORDER BY comment_id DESC LIMIT $3`, [cardId, before, limit]);
    return rows.map(withIso('comment_id'));
  },
  async listHistory(client, cardId, { before = null, limit }) {
    const { rows } = await client.query(
      `SELECT * FROM board_card_history WHERE card_id = $1 AND ($2::bigint IS NULL OR history_id < $2) ORDER BY history_id DESC LIMIT $3`, [cardId, before, limit]);
    return rows.map(withIso('history_id'));
  },
  async insertWake(client, { wakeId, boardId, cardId, actor, targetEndpointId, trigger, channel = 'bridge', status, reason, now, redeliveredFrom = null }) {
    await client.query(
      `INSERT INTO board_wakes (wake_id, board_id, card_id, actor_endpoint_id, actor_kind, target_endpoint_id, trigger, channel, status, reason, created_at, finished_at, redelivered_from)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CASE WHEN $9 = 'pending' THEN NULL ELSE $11::timestamptz END, $12)`,
      [wakeId, boardId, cardId, actor.endpointId, actor.kind, targetEndpointId, trigger, channel, status, reason, iso(now), redeliveredFrom]);
  },
  async lockNotifyTargets(client, targetEndpointIds) {
    for (const id of [...new Set(targetEndpointIds)].sort()) {
      const hash = crypto.createHash('sha256').update(String(id)).digest();
      await client.query(`SELECT pg_advisory_xact_lock($1, $2)`, [hash.readInt32BE(0), hash.readInt32BE(4)]);
    }
  },
  async countRecentNotifyWakes(client, targetEndpointId, now) {
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM board_wakes
        WHERE target_endpoint_id = $1
          AND channel IN ('email', 'webhook')
          AND status IN ('pending', 'sent')
          AND created_at >= $2::timestamptz - interval '1 hour'`,
      [targetEndpointId, iso(now)]);
    return rows[0]?.n ?? 0;
  },
  async finishWake(client, { wakeId, status, reason = null, messageId = null, now }) {
    await client.query(
      `UPDATE board_wakes SET status = $2, reason = $3, message_id = $4, finished_at = $5, dispatch_claimed_at = NULL
        WHERE wake_id = $1 AND status = 'pending'`,
      [wakeId, status, reason, messageId, iso(now)]);
  },
  // Lock the row first. The next statements each take a new snapshot, so a
  // replacement or a membership change that committed while this waited is visible.
  // 'refused' means the target is gone and the wake was recorded that way.
  // False means do not send and do not change the wake.
  async claimBridgeDispatch(client, { wakeId, now }) {
    const { rows } = await client.query(
      `SELECT status, channel, dispatch_claimed_at, board_id, target_endpoint_id
         FROM board_wakes WHERE wake_id = $1 FOR UPDATE /* wake_dispatch_claim */`,
      [wakeId]);
    const row = rows[0];
    if (!row || row.status !== 'pending' || row.channel !== 'bridge') return false;
    const claimedAt = row.dispatch_claimed_at == null ? null : new Date(row.dispatch_claimed_at).getTime();
    if (claimedAt !== null && claimedAt > new Date(now).getTime() - DISPATCH_CLAIM_MINUTES * 60_000) return false;
    const { rows: replacedRows } = await client.query(
      `SELECT EXISTS (SELECT 1 FROM board_wakes child WHERE child.redelivered_from = $1) AS replaced`,
      [wakeId]);
    if (replacedRows[0]?.replaced === true) return false;
    const target = await this.lookupMember(client, row.board_id, row.target_endpoint_id);
    if (!target || target.status !== 'active') {
      await this.finishWake(client, { wakeId, status: 'refused', reason: 'target_not_board_member', now });
      return 'refused';
    }
    if (target.kind !== 'agent') return false;
    await client.query(`UPDATE board_wakes SET dispatch_claimed_at = clock_timestamp() WHERE wake_id = $1`, [wakeId]);
    return true;
  },
  // One bigint key for this wake. Session and transaction locks share it.
  async tryWakeDispatchLock(client, wakeId) {
    const { rows } = await client.query(`SELECT pg_try_advisory_lock($1::bigint) AS locked`, [wakeDispatchLockKey(wakeId)]);
    return rows[0]?.locked === true;
  },
  async unlockWakeDispatch(client, wakeId) {
    await client.query(`SELECT pg_advisory_unlock($1::bigint)`, [wakeDispatchLockKey(wakeId)]);
  },
  // The room message for a bridge wake, stored under that wake's own idempotency key.
  async findBridgeWakeMessage(client, { endpointId, roomId, wakeId }) {
    const key = `room:${roomId}:board_wake:${wakeId}`;
    const { rows } = await client.query(
      `SELECT message_id FROM idempotency_keys WHERE endpoint_id = $1 AND idempotency_key = $2 AND expires_at > NOW()`,
      [endpointId, key]);
    return rows[0]?.message_id ?? null;
  },
  async clearDispatchClaim(client, wakeId) {
    await client.query(`UPDATE board_wakes SET dispatch_claimed_at = NULL WHERE wake_id = $1`, [wakeId]);
  },
  async insertInboxItem(client, { inboxItemId, boardId, cardId, commentId = null, wakeId = null, targetEndpointId, actorEndpointId, reason, now }) {
    const id = inboxItemId ?? `binb_${crypto.randomBytes(16).toString('hex')}`;
    const { rows } = await client.query(
      `INSERT INTO board_inbox_items (inbox_item_id, board_id, card_id, comment_id, wake_id, target_endpoint_id, actor_endpoint_id, reason, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT DO NOTHING RETURNING *`,
      [id, boardId, cardId, commentId, wakeId, targetEndpointId, actorEndpointId, reason, iso(now)]);
    return rows[0] ? inboxRow(rows[0]) : null;
  },
  async listInboxItems(client, args) {
    const { items } = await this.listInboxSnapshot(client, { ...args, includePosition: false });
    return items;
  },
  // Items and read position from one statement, so a concurrent ack cannot mix the two.
  // Returns up to limit + 1 items (seq ascending, after afterSeq) so the caller can see a further page.
  async listInboxSnapshot(client, {
    boardId, targetEndpointId = null, humanId = null, matchHuman = false, includeAcked = false,
    cardId = null, reason = null, afterSeq = null, limit, positionEndpointId = null, includePosition = true,
  }) {
    const { rows } = await client.query(
      `SELECT
         COALESCE((
           SELECT json_agg(json_build_object(
             'inbox_item_id', t.inbox_item_id,
             'seq', t.seq,
             'board_id', t.board_id,
             'card_id', t.card_id,
             'comment_id', t.comment_id,
             'wake_id', t.wake_id,
             'target_endpoint_id', t.target_endpoint_id,
             'actor_endpoint_id', t.actor_endpoint_id,
             'reason', t.reason,
             'created_at', t.created_at,
             'acked_at', t.acked_at,
             'acked_by_endpoint_id', t.acked_by_endpoint_id,
             'card_state', t.card_state,
             'card_title', t.card_title,
             'wake_status', t.wake_status,
             'wake_reason', t.wake_reason,
             'wake_channel', t.wake_channel
           ) ORDER BY t.seq)
           FROM (
             SELECT i.inbox_item_id, i.seq, i.board_id, i.card_id, i.comment_id, i.wake_id,
                    i.target_endpoint_id, i.actor_endpoint_id, i.reason, i.created_at, i.acked_at, i.acked_by_endpoint_id,
                    c.state AS card_state, c.title AS card_title,
                    w.status AS wake_status, w.reason AS wake_reason, w.channel AS wake_channel
               FROM board_inbox_items i
               JOIN board_cards c ON c.card_id = i.card_id
               JOIN endpoints e ON e.endpoint_id = i.target_endpoint_id
               LEFT JOIN board_wakes w ON w.wake_id = i.wake_id
              WHERE i.board_id = $1
                AND (
                  ($2::text IS NULL AND NOT $3::boolean)
                  OR ($2::text IS NOT NULL AND i.target_endpoint_id = $2)
                  OR ($3::boolean AND e.kind = 'human' AND e.owner_id = $4)
                )
                AND ($5::boolean OR i.acked_at IS NULL)
                AND ($6::text IS NULL OR i.card_id = $6)
                AND ($7::text IS NULL OR i.reason = $7)
                AND ($8::bigint IS NULL OR i.seq > $8)
              ORDER BY i.seq ASC
              LIMIT $9
           ) t
         ), '[]'::json) AS items,
         CASE WHEN $10::boolean THEN (
           SELECT json_build_object('last_acked_seq', p.last_acked_seq, 'updated_at', p.updated_at)
             FROM board_read_positions p
            WHERE p.board_id = $1 AND p.endpoint_id = $11
         ) ELSE NULL END AS read_position`,
      [boardId, targetEndpointId, matchHuman, humanId, includeAcked, cardId, reason, afterSeq, limit + 1, Boolean(includePosition && positionEndpointId), positionEndpointId]);
    const row = rows[0];
    const readPosition = row.read_position
      ? { last_acked_seq: Number(row.read_position.last_acked_seq), updated_at: iso(row.read_position.updated_at) }
      : (includePosition && positionEndpointId ? { last_acked_seq: 0, updated_at: null } : null);
    return { items: row.items.map(inboxRow), read_position: readPosition };
  },
  async getReadPosition(client, { boardId, endpointId }) {
    const { rows } = await client.query(
      `SELECT last_acked_seq, updated_at FROM board_read_positions WHERE board_id = $1 AND endpoint_id = $2`,
      [boardId, endpointId]);
    return rows[0]
      ? { last_acked_seq: Number(rows[0].last_acked_seq), updated_at: iso(rows[0].updated_at) }
      : { last_acked_seq: 0, updated_at: null };
  },
  // An item is found by its own id or by a wake id. A redelivery hands the
  // event's one item to the new wake, so an older wake id (for example from the
  // first email) follows redelivered_from forward to the item.
  async lookupInboxItem(client, { boardId, itemId }) {
    const { rows } = await client.query(
      `WITH RECURSIVE chain (wake_id) AS (
         SELECT $2::text
         UNION
         SELECT w.wake_id FROM board_wakes w JOIN chain ON w.redelivered_from = chain.wake_id
          WHERE w.board_id = $1
       )
       SELECT i.*, c.state AS card_state, c.title AS card_title,
              w.status AS wake_status, w.reason AS wake_reason, w.channel AS wake_channel
         FROM board_inbox_items i
         JOIN board_cards c ON c.card_id = i.card_id
         LEFT JOIN board_wakes w ON w.wake_id = i.wake_id
        WHERE i.board_id = $1 AND (i.inbox_item_id = $2 OR i.wake_id IN (SELECT wake_id FROM chain))
        LIMIT 1`,
      [boardId, itemId]);
    return rows[0] ? inboxRow(rows[0]) : null;
  },
  async ackInboxItem(client, { boardId, itemId, endpointId, humanId = null, now }) {
    const found = await this.lookupInboxItem(client, { boardId, itemId });
    if (!found) return { missing: true };
    if (!(await humanRecipient(client, { targetEndpointId: found.target_endpoint_id, endpointId, humanId }))) return { forbidden: true, item: found };
    const alreadyAcked = found.acked_at !== null;
    const { rows } = await client.query(
      `UPDATE board_inbox_items
          SET acked_at = COALESCE(acked_at, $3), acked_by_endpoint_id = COALESCE(acked_by_endpoint_id, $4)
        WHERE inbox_item_id = $1 AND board_id = $2
        RETURNING *`,
      [found.inbox_item_id, boardId, iso(now), endpointId]);
    const item = await this.lookupInboxItem(client, { boardId, itemId: rows[0].inbox_item_id });
    const readPosition = await bumpReadPosition(client, { boardId, endpointId, seq: item.seq, now });
    return { item, already_acked: alreadyAcked, read_position: readPosition };
  },
  async ackInboxThrough(client, { boardId, endpointId, humanId = null, seq, now }) {
    const matchHuman = humanId != null;
    const { rows } = await client.query(
      `WITH bounds AS (
         SELECT CASE
                  WHEN MAX(i.seq) FILTER (WHERE i.seq <= $3::bigint) IS NULL THEN NULL
                  ELSE LEAST($3::bigint, MAX(i.seq))
                END AS clamped
           FROM board_inbox_items i
           JOIN endpoints e ON e.endpoint_id = i.target_endpoint_id
          WHERE i.board_id = $1
            AND (i.target_endpoint_id = $2 OR ($5::boolean AND e.kind = 'human' AND e.owner_id = $6))
       ),
       updated AS (
         UPDATE board_inbox_items i
            SET acked_at = $4, acked_by_endpoint_id = $2
           FROM endpoints e
          WHERE e.endpoint_id = i.target_endpoint_id
            AND i.board_id = $1
            AND i.acked_at IS NULL
            AND i.seq <= $3
            AND (i.target_endpoint_id = $2 OR ($5::boolean AND e.kind = 'human' AND e.owner_id = $6))
          RETURNING i.inbox_item_id
       )
       SELECT (SELECT count(*)::int FROM updated) AS acked_count,
              (SELECT clamped FROM bounds) AS clamped`,
      [boardId, endpointId, seq, iso(now), matchHuman, humanId]);
    const clamped = rows[0].clamped == null ? null : Number(rows[0].clamped);
    const readPosition = clamped == null
      ? await this.getReadPosition(client, { boardId, endpointId })
      : await bumpReadPosition(client, { boardId, endpointId, seq: clamped, now });
    return { acked_count: rows[0].acked_count, read_position: readPosition };
  },
  async listCardInboxReceipts(client, cardId, { limit }) {
    const { rows } = await client.query(
      `SELECT i.inbox_item_id, i.seq, i.wake_id, i.target_endpoint_id, i.actor_endpoint_id, i.reason,
              i.created_at, i.acked_at, i.acked_by_endpoint_id,
              w.status AS wake_status, w.reason AS wake_reason, w.channel AS wake_channel
         FROM board_inbox_items i
         LEFT JOIN board_wakes w ON w.wake_id = i.wake_id
        WHERE i.card_id = $1
        ORDER BY i.seq ASC
        LIMIT $2`,
      [cardId, limit]);
    return rows.map((row) => ({
      inbox_item_id: row.inbox_item_id,
      seq: Number(row.seq),
      wake_id: row.wake_id,
      target_endpoint_id: row.target_endpoint_id,
      actor_endpoint_id: row.actor_endpoint_id,
      reason: row.reason,
      created_at: iso(row.created_at),
      acked_at: iso(row.acked_at),
      acked_by_endpoint_id: row.acked_by_endpoint_id,
      wake_status: row.wake_status ?? null,
      wake_reason: row.wake_reason ?? null,
      wake_channel: row.wake_channel ?? null,
    }));
  },
  async listBoardWakes(client, { boardId, attentionOnly = false, status = null, cardId = null, staleBefore, beforeWakeId = null, limit, now }) {
    const inFlight = inFlightSql(8, 9);
    const { rows } = await client.query(
      `SELECT ${attentionColumns(5, 8, 9)}
         ${ATTENTION_FROM}
        WHERE w.board_id = $1
          AND ($2::text IS NULL OR w.status = $2)
          AND ($3::text IS NULL OR w.card_id = $3)
          AND (
            NOT $4::boolean OR (
              NOT EXISTS (SELECT 1 FROM board_wakes newer WHERE newer.redelivered_from = w.wake_id)
              AND ${targetOkSql()}
              AND NOT ${inFlight}
              AND (
                (w.status IN ('refused', 'failed') AND i.acked_at IS NULL)
                OR (i.acked_at IS NULL AND w.status IN ('pending', 'sent') AND w.created_at <= $5::timestamptz)
              )
            )
          )
          AND (
            $6::text IS NULL
            OR (w.created_at, w.wake_id) < (
              SELECT cur.created_at, cur.wake_id FROM board_wakes cur WHERE cur.board_id = w.board_id AND cur.wake_id = $6
            )
          )
        ORDER BY w.created_at DESC, w.wake_id DESC
        LIMIT $7`,
      [boardId, status, cardId, attentionOnly, iso(staleBefore), beforeWakeId, limit, iso(now), DISPATCH_CLAIM_MINUTES]);
    return rows.map(wakeRow);
  },
  async getAttentionWake(client, { boardId, wakeId, staleBefore, now }) {
    const { rows } = await client.query(
      `SELECT ${attentionColumns(3, 4, 5)}
         ${ATTENTION_FROM}
        WHERE w.board_id = $1 AND w.wake_id = $2`,
      [boardId, wakeId, iso(staleBefore), iso(now), DISPATCH_CLAIM_MINUTES]);
    return rows[0] ? wakeRow(rows[0]) : null;
  },
  async boardHasWake(client, { boardId, wakeId }) {
    const { rows } = await client.query(
      `SELECT 1 FROM board_wakes WHERE board_id = $1 AND wake_id = $2`,
      [boardId, wakeId]);
    return rows.length === 1;
  },
  // Redelivery: the event's inbox item moves from the original wake to the new one.
  async moveInboxItemToWake(client, { boardId, fromWakeId, toWakeId }) {
    const { rowCount } = await client.query(
      `UPDATE board_inbox_items SET wake_id = $3 WHERE board_id = $1 AND wake_id = $2`,
      [boardId, fromWakeId, toWakeId]);
    return rowCount > 0;
  },
  async isHumanEndpointOf(client, { endpointId, humanId }) {
    if (!humanId) return false;
    const { rows } = await client.query(
      `SELECT 1 FROM endpoints WHERE endpoint_id = $1 AND kind = 'human' AND owner_id = $2`, [endpointId, humanId]);
    return rows.length > 0;
  },
  async findRedelivery(client, wakeId) {
    const { rows } = await client.query(
      `SELECT wake_id FROM board_wakes WHERE redelivered_from = $1`,
      [wakeId]);
    return rows[0]?.wake_id ?? null;
  },
  // The board row is already locked. This holds the inbox row so an ack cannot commit between the check and the new wake.
  async lockWakeInbox(client, wakeId) {
    const { rows } = await client.query(
      `SELECT inbox_item_id, acked_at FROM board_inbox_items WHERE wake_id = $1 FOR UPDATE`,
      [wakeId]);
    return rows[0] ?? null;
  },
  // Board, then inbox, then this row. dispatch_in_flight is a claim younger than the lease.
  async lockWake(client, { wakeId, now }) {
    const { rows } = await client.query(
      `SELECT status, created_at,
              (channel = 'bridge' AND dispatch_claimed_at IS NOT NULL
                AND dispatch_claimed_at > $2::timestamptz - ($3::int * interval '1 minute')) AS dispatch_in_flight
         FROM board_wakes WHERE wake_id = $1 FOR UPDATE`,
      [wakeId, iso(now), DISPATCH_CLAIM_MINUTES]);
    if (!rows[0]) return null;
    return {
      status: rows[0].status,
      created_at: iso(rows[0].created_at),
      dispatch_in_flight: rows[0].dispatch_in_flight === true,
    };
  },
  async getBoardWake(client, { boardId, wakeId }) {
    const { rows } = await client.query(
      `SELECT w.*, i.comment_id, i.inbox_item_id
         FROM board_wakes w
         LEFT JOIN board_inbox_items i ON i.wake_id = w.wake_id
        WHERE w.board_id = $1 AND w.wake_id = $2`,
      [boardId, wakeId]);
    return rows[0] ? { ...wakeRow(rows[0]), comment_id: rows[0].comment_id == null ? null : Number(rows[0].comment_id) } : null;
  },
};

const ATTENTION_FROM = `FROM board_wakes w
         JOIN board_cards c ON c.card_id = w.card_id
         LEFT JOIN board_inbox_items i ON i.wake_id = w.wake_id
         LEFT JOIN board_members tm ON tm.board_id = w.board_id AND tm.endpoint_id = w.target_endpoint_id AND tm.removed_at IS NULL
         LEFT JOIN endpoints te ON te.endpoint_id = w.target_endpoint_id`;

function inFlightSql(nowParam, claimParam) {
  return `(w.channel = 'bridge' AND w.dispatch_claimed_at IS NOT NULL AND w.dispatch_claimed_at > $${nowParam}::timestamptz - ($${claimParam}::int * interval '1 minute'))`;
}

function targetOkSql() {
  return `(tm.endpoint_id IS NOT NULL AND te.kind = 'agent' AND te.status = 'active')`;
}

function attentionColumns(staleParam, nowParam, claimParam) {
  const inFlight = inFlightSql(nowParam, claimParam);
  return `w.wake_id, w.board_id, w.card_id, w.actor_endpoint_id, w.actor_kind, w.target_endpoint_id,
              w.trigger, w.channel, w.status, w.reason, w.message_id, w.created_at, w.finished_at,
              c.title AS card_title, c.state AS card_state,
              i.inbox_item_id, i.acked_at, i.acked_by_endpoint_id,
              CASE
                WHEN ${inFlight} THEN NULL
                WHEN i.acked_at IS NULL AND w.status = 'refused' THEN 'refused'
                WHEN i.acked_at IS NULL AND w.status = 'failed' THEN 'failed'
                WHEN i.acked_at IS NULL AND w.status IN ('pending', 'sent') AND w.created_at <= $${staleParam}::timestamptz THEN 'unacked'
                ELSE NULL
              END AS attention_reason`;
}

function wakeRow(row) {
  return {
    wake_id: row.wake_id,
    board_id: row.board_id,
    card_id: row.card_id,
    actor_endpoint_id: row.actor_endpoint_id,
    actor_kind: row.actor_kind,
    target_endpoint_id: row.target_endpoint_id,
    trigger: row.trigger,
    channel: row.channel,
    status: row.status,
    reason: row.reason ?? null,
    message_id: row.message_id ?? null,
    created_at: iso(row.created_at),
    finished_at: iso(row.finished_at),
    ...(row.card_title !== undefined ? { card_title: row.card_title, card_state: row.card_state } : {}),
    ...(row.inbox_item_id !== undefined || row.acked_at !== undefined ? {
      inbox_item_id: row.inbox_item_id ?? null,
      acked_at: iso(row.acked_at),
      acked_by_endpoint_id: row.acked_by_endpoint_id ?? null,
    } : {}),
    ...(row.attention_reason !== undefined ? { attention_reason: row.attention_reason } : {}),
  };
}

function inboxRow(row) {
  return {
    inbox_item_id: row.inbox_item_id,
    seq: Number(row.seq),
    board_id: row.board_id,
    card_id: row.card_id,
    comment_id: row.comment_id == null ? null : Number(row.comment_id),
    wake_id: row.wake_id,
    target_endpoint_id: row.target_endpoint_id,
    actor_endpoint_id: row.actor_endpoint_id,
    reason: row.reason,
    created_at: iso(row.created_at),
    acked_at: iso(row.acked_at),
    acked_by_endpoint_id: row.acked_by_endpoint_id ?? null,
    ...(row.card_state !== undefined ? { card_state: row.card_state, card_title: row.card_title } : {}),
    ...(row.wake_status !== undefined || row.wake_id !== undefined ? {
      wake_status: row.wake_status ?? null,
      wake_reason: row.wake_reason ?? null,
      wake_channel: row.wake_channel ?? null,
    } : {}),
  };
}

async function humanRecipient(client, { targetEndpointId, endpointId, humanId }) {
  if (targetEndpointId === endpointId) return true;
  if (!humanId) return false;
  const { rows } = await client.query(
    `SELECT 1 FROM endpoints WHERE endpoint_id = $1 AND kind = 'human' AND owner_id = $2`,
    [targetEndpointId, humanId]);
  return rows.length > 0;
}

async function bumpReadPosition(client, { boardId, endpointId, seq, now }) {
  const { rows } = await client.query(
    `INSERT INTO board_read_positions (board_id, endpoint_id, last_acked_seq, updated_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (board_id, endpoint_id) DO UPDATE
       SET last_acked_seq = GREATEST(board_read_positions.last_acked_seq, EXCLUDED.last_acked_seq),
           updated_at = CASE
             WHEN EXCLUDED.last_acked_seq > board_read_positions.last_acked_seq THEN EXCLUDED.updated_at
             ELSE board_read_positions.updated_at
           END
     RETURNING last_acked_seq, updated_at`,
    [boardId, endpointId, seq, iso(now)]);
  return { last_acked_seq: Number(rows[0].last_acked_seq), updated_at: iso(rows[0].updated_at) };
}
