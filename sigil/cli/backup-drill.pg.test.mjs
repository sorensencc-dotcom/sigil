// Issue #435: a real backup and restore drill against the live test database.
// Needs pg_dump, pg_restore and psql on PATH (or SIGIL_PG_BIN) no older than
// the server. Creates and drops a scratch database named <test db>_drill.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { assertDisposableTestDatabase } from '../scripts/assert-disposable-test-db.mjs';
import { applyMigrations } from '../scripts/apply-migrations.mjs';
import { PostgresRepository } from '../relay/v1/postgres-repository.mjs';
import { ROOM_SYSTEM_ENDPOINT_ID, ROOM_SYSTEM_OWNER_ID } from '../relay/v1/room-system-identity.mjs';
import { emitRoomEvent } from '../relay/v1/room-events.mjs';
import { createIdentity } from './identity.mjs';
import { compareRooms, createBackup, runDrill, verifyRestoredRooms } from './backup-command.mjs';

const connectionString = process.env.SIGIL_TEST_DATABASE_URL;

// Tools must match the server's major version (see matchToolsToServer): from
// SIGIL_PG_BIN, from PATH, or from the Debian/Ubuntu per-version folder.
function toolMajor(tool, dir) {
  const exe = dir ? path.join(dir, tool) : tool;
  const res = spawnSync(exe, ['--version'], { encoding: 'utf8' });
  const match = res.status === 0 && /(\d+)(?:\.\d+)?/.exec(res.stdout);
  return match ? Number(match[1]) : null;
}

function hasMatchingTools(major) {
  const dirs = [process.env.SIGIL_PG_BIN, undefined, `/usr/lib/postgresql/${major}/bin`];
  return dirs.some((dir) => ['pg_dump', 'pg_restore'].every((tool) => toolMajor(tool, dir) === major));
}

// Without matching tools on the host (CI runners carry newer ones), use the
// Postgres container that publishes the test database's port: the same docker
// mode an operator uses with SIGIL_BACKUP_DOCKER_CONTAINER.
function containerPublishing(port) {
  const res = spawnSync('docker', ['ps', '--format', '{{.Names}}\t{{.Ports}}'], { encoding: 'utf8' });
  if (res.status !== 0) return null;
  for (const line of res.stdout.split('\n')) {
    const [name, ports = ''] = line.split('\t');
    if (name && new RegExp(`:${port}->5432/tcp`).test(ports)) return name;
  }
  return null;
}

test('backup create and backup drill round-trip a real room through an encrypted backup', { skip: !connectionString }, async (t) => {
  assertDisposableTestDatabase(connectionString);
  await applyMigrations(connectionString, { reset: true });
  const pool = new pg.Pool({ connectionString });
  t.after(() => pool.end());
  const serverMajor = Math.floor(Number((await pool.query('SHOW server_version_num')).rows[0].server_version_num) / 10000);
  const container = hasMatchingTools(serverMajor) && toolMajor('psql') !== null ? null : containerPublishing(new URL(connectionString).port || '5432');
  if (!container && (toolMajor('psql') === null || !hasMatchingTools(serverMajor))) {
    t.skip(`needs psql, pg_dump and pg_restore version ${serverMajor}, or the database's Postgres container`);
    return;
  }

  const run = crypto.randomUUID().replaceAll('-', '_');
  const human = `usr_bk_${run}`;
  const web = `ep_web_${run}`;
  const roomId = `room_bk_${run}`;
  await pool.query(`INSERT INTO humans (human_id, status, created_at) VALUES ($1, 'active', NOW())`, [human]);
  await pool.query(
    `INSERT INTO endpoints (endpoint_id, owner_id, runtime, kind, installation_id, display_name, status, created_at)
     VALUES ($1, $2, 'web', 'human', $3, 'web', 'active', NOW())`,
    [web, human, `install_${web}`],
  );
  await pool.query(`INSERT INTO endpoint_keys (key_id, endpoint_id, algorithm, public_key, status, valid_from) VALUES ($1, $2, 'Ed25519', $3, 'active', NOW())`, [`key_${web}`, web, Buffer.alloc(32, 1)]);
  const repository = new PostgresRepository({ pool });
  const now = new Date();
  const system = createIdentity({ ownerId: ROOM_SYSTEM_OWNER_ID, endpointId: ROOM_SYSTEM_ENDPOINT_ID, kind: 'system' });
  await repository.ensureRoomSystemEndpoint({ identity: system, now });
  await repository.createRoom({ conversationId: roomId, workspaceId: `ws_${human}`, name: `bk_${run}`, createdByHumanId: human, ownerEndpointId: web, now });
  const room = await repository.lookupRoom(roomId);
  const registered = new Map([[web, { owner_id: human, status: 'active', kind: 'human' }]]);
  for (const [i, reason] of ['first', 'second'].entries()) {
    await repository.withTransaction((client) => emitRoomEvent({ identity: system, repository, room, client, body: { kind: 'router_decision', endpoint_ids: [], reason }, idempotencyKey: `bk_${run}_${i}`, now, inboxDepthLimit: 100, registered }));
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-bk-live-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    SIGIL_BACKUP_KEY: crypto.randomBytes(32).toString('base64'),
    SIGIL_BACKUP_TARGET: `dir:${path.join(dir, 'off-host')}`,
    SIGIL_DATABASE_URL: connectionString,
    ...(container ? { SIGIL_BACKUP_DOCKER_CONTAINER: container } : {}),
  };
  // A live entry that already fails to verify must not fail the drill: the
  // backup records it, and the restore has to show the same problem.
  await pool.query(`UPDATE envelopes SET signature_value = reverse(signature_value) WHERE conversation_id = $1 AND room_seq = 2`, [roomId]);
  const created = await createBackup({ 'status-file': path.join(dir, 'status.json') }, { env, out: () => {} });
  assert.ok(created.bytes > 0);

  const scratch = new URL(connectionString);
  scratch.pathname = `${scratch.pathname}_drill`;
  const scratchUrl = scratch.toString();
  const record = path.join(dir, 'drills.jsonl');
  const result = await runDrill({ 'scratch-database-url': scratchUrl, record, 'keep-db': true }, { env, out: () => {} });
  t.after(async () => {
    const admin = new URL(connectionString);
    admin.pathname = '/postgres';
    const adminPool = new pg.Pool({ connectionString: admin.toString() });
    await adminPool.query(`DROP DATABASE IF EXISTS "${scratch.pathname.slice(1)}" WITH (FORCE)`);
    await adminPool.end();
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.compared_with_live, true);
  assert.equal(result.known_problems, 1);
  assert.ok(result.tables > 10);
  assert.ok(result.rooms >= 1);
  assert.ok(result.entries >= 2);
  assert.ok(result.migrations > 0);
  assert.equal(JSON.parse(fs.readFileSync(record, 'utf8').trim()).ok, true);

  // The comparison catches a changed signature and a lost entry in the restored data.
  const live = await verifyRestoredRooms(connectionString);
  const differs = async (sql) => {
    const drillPool = new pg.Pool({ connectionString: scratchUrl });
    await drillPool.query(sql, [roomId]);
    await drillPool.end();
    return compareRooms(live.details, (await verifyRestoredRooms(scratchUrl)).details).failed.map((f) => f.room_id);
  };
  assert.deepEqual(await differs('SELECT $1::text'), []);
  assert.deepEqual(await differs('UPDATE envelopes SET signature_value = reverse(signature_value) WHERE conversation_id = $1 AND room_seq = 1'), [roomId]);
  assert.deepEqual(await differs('UPDATE envelopes SET signature_value = reverse(signature_value) WHERE conversation_id = $1 AND room_seq = 1'), []);
  assert.deepEqual(await differs('UPDATE envelopes SET room_seq = NULL WHERE conversation_id = $1 AND room_seq = 2'), [roomId]);
});
