// Room attachments (#276) against live PostgreSQL: migration 045's checks, the
// claim's race safety, the pending reaper, and deletion with the room.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { PostgresRepository } from './postgres-repository.mjs';
import { assertDisposableTestDatabase } from '../../scripts/assert-disposable-test-db.mjs';
import { applyMigrations } from '../../scripts/apply-migrations.mjs';

const connectionString = process.env.SIGIL_TEST_DATABASE_URL;

test('postgres room attachments: checks, one claim per upload, reaper, and room delete cascade', { skip: !connectionString }, async (t) => {
  assertDisposableTestDatabase(connectionString);
  await applyMigrations(connectionString, { reset: true });
  const NOW = new Date();
  const pool = new pg.Pool({ connectionString });
  t.after(() => pool.end());
  const run = crypto.randomUUID().replaceAll('-', '_');
  const human = `usr_att_${run}`;
  const web = `ep_web_${run}`;
  const web2 = `ep_web2_${run}`;
  const roomA = `room_a_${run}`;
  const roomB = `room_b_${run}`;
  await pool.query(`INSERT INTO humans (human_id, status, created_at) VALUES ($1, 'active', NOW())`, [human]);
  for (const endpointId of [web, web2]) {
    await pool.query(
      `INSERT INTO endpoints (endpoint_id, owner_id, runtime, kind, installation_id, display_name, status, created_at)
       VALUES ($1, $2, 'human', 'human', $3, $1, 'active', NOW())`,
      [endpointId, human, `install_${endpointId}`],
    );
  }
  const repository = new PostgresRepository({ pool });
  for (const [roomId, name] of [[roomA, `att_a_${run}`], [roomB, `att_b_${run}`]]) {
    await repository.createRoom({ conversationId: roomId, workspaceId: `ws_${human}`, name, createdByHumanId: human, ownerEndpointId: web, now: NOW });
  }

  const content = Buffer.from('%PDF-1.7 test');
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  const id = (n) => `att_${String(n).padStart(32, '0')}`;
  const row = (n, extra = {}) => ({ attachmentId: id(n), roomId: roomA, uploaderEndpointId: web, uploaderHumanId: human, mediaType: 'application/pdf', bytes: content.length, sha256, content, now: NOW, ...extra });
  const ref = (n) => ({ attachment_id: id(n), media_type: 'application/pdf', bytes: content.length, sha256 });
  const claim = (attachments, extra = {}) => repository.withTransaction((client) => repository.claimRoomAttachments({ roomId: roomA, senderEndpointId: web, messageId: `msg_${crypto.randomUUID()}`, attachments, now: NOW, ...extra }, client));

  // Migration checks.
  await repository.createRoomAttachment(row(1));
  await assert.rejects(repository.createRoomAttachment(row(2, { bytes: content.length + 1 })), /room_attachments/, 'bytes must equal the stored length');
  await assert.rejects(repository.createRoomAttachment(row(3, { mediaType: 'image/svg+xml' })), /room_attachments/);
  await assert.rejects(repository.createRoomAttachment(row(4, { attachmentId: 'att_bad' })), /room_attachments/);
  await assert.rejects(repository.createRoomAttachment(row(5, { roomId: `room_missing_${run}` })), /room_attachments/);
  await assert.rejects(pool.query(`UPDATE room_attachments SET state = 'attached' WHERE attachment_id = $1`, [id(1)]), /room_attachments/, 'attached needs a message');
  assert.deepEqual(await repository.roomAttachmentUsage(roomA, human), { room: content.length, user: content.length, userPending: content.length });
  assert.deepEqual(await repository.roomAttachmentUsage(roomA, 'usr_nobody'), { room: content.length, user: 0, userPending: 0 });

  // Discard: another endpoint cannot, the uploader can once, and a claim racing it wins or loses whole.
  await repository.createRoomAttachment(row(8));
  assert.equal(await repository.discardRoomAttachment({ roomId: roomA, attachmentId: id(8), uploaderEndpointId: web2 }), false);
  assert.equal(await repository.discardRoomAttachment({ roomId: roomA, attachmentId: id(8), uploaderEndpointId: web }), true);
  await repository.createRoomAttachment(row(9));
  const [claimed, discarded] = await Promise.all([claim([ref(9)]), repository.discardRoomAttachment({ roomId: roomA, attachmentId: id(9), uploaderEndpointId: web })]);
  assert.equal(claimed + Number(discarded), 1);
  await pool.query('DELETE FROM room_attachments WHERE attachment_id = $1', [id(9)]);

  // Claims: wrong sender, wrong room, and wrong digest match nothing; a good claim matches once.
  assert.equal(await claim([ref(1)], { senderEndpointId: web2 }), 0);
  assert.equal(await claim([ref(1)], { roomId: roomB }), 0);
  assert.equal(await claim([{ ...ref(1), sha256: 'b'.repeat(64) }]), 0);
  // Two concurrent claims on one upload: exactly one wins.
  const results = await Promise.all([claim([ref(1)]), claim([ref(1)])]);
  assert.deepEqual(results.sort(), [0, 1]);
  const stored = await repository.lookupAttachedRoomAttachment(roomA, id(1));
  assert.deepEqual(Buffer.from(stored.content), content);
  assert.equal(await repository.lookupAttachedRoomAttachment(roomB, id(1)), null);

  // Reaper: only an old pending row goes.
  await repository.createRoomAttachment(row(6, { now: new Date(NOW.getTime() - 2 * 3600_000) }));
  await repository.createRoomAttachment(row(7));
  assert.equal(await repository.deleteStalePendingRoomAttachments({ olderThan: new Date(NOW.getTime() - 3600_000), roomId: roomB }), 0);
  assert.equal(await repository.deleteStalePendingRoomAttachments({ olderThan: new Date(NOW.getTime() - 3600_000) }), 1);
  const left = (await pool.query('SELECT attachment_id FROM room_attachments WHERE room_id = $1 ORDER BY attachment_id', [roomA])).rows.map((r) => r.attachment_id);
  assert.deepEqual(left, [id(1), id(7)]);

  // No room delete route exists yet; deleting the row must take the bytes with it.
  await pool.query('DELETE FROM conversation_members WHERE conversation_id = $1', [roomA]).catch(() => {});
  await pool.query('DELETE FROM rooms WHERE conversation_id = $1', [roomA]);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM room_attachments WHERE room_id = $1', [roomA])).rows[0].n, 0);
});
