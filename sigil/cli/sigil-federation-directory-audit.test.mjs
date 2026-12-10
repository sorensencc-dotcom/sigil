import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';
import { assertDisposableTestDatabase } from '../scripts/assert-disposable-test-db.mjs';
import { applyMigrations } from '../scripts/apply-migrations.mjs';

const execFileAsync = promisify(execFile);
const sigilPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'sigil.mjs');
const connectionString = process.env.SIGIL_TEST_DATABASE_URL;

// The federation directory CLI commands (invite create/revoke/redeem, link
// confirm/revoke) write each state change and its audit event in one
// transaction. These suites prove both halves commit together and that a
// failed audit write rolls the change back (and, for link confirm/revoke,
// the queued federation outbox row too). Like sigil-federation-directory.test.mjs
// they only run against a live Postgres (SIGIL_TEST_DATABASE_URL); the
// helpers below are copied from that file so each file keeps its own
// live-gate time budget.

// SIGIL_DATABASE_URL is forced empty so only an explicit --database-url
// reaches withRepository.
async function run(args, cwd) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [sigilPath, ...args], {
      cwd,
      env: { ...process.env, SIGIL_DATABASE_URL: '' },
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', exitCode: error.code };
  }
}

async function makeWorkdir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sigil-federation-directory-audit-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const alice = await run(['init', 'alice', '--domain', 'local'], dir);
  assert.equal(alice.exitCode, 0, alice.stderr);
  const bob = await run(['init', 'bob', '--domain', 'local'], dir);
  assert.equal(bob.exitCode, 0, bob.stderr);
  return dir;
}

async function startDirectoryStub(t, { status, body }) {
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}` };
}

async function insertDirectoryLink(pool, overrides = {}) {
  const row = {
    linkRef: crypto.randomUUID(),
    localOwnerId: 'usr_alice@local',
    localEndpointId: 'ep_alice@local',
    remoteOwnerId: 'usr_bob@b.example',
    remoteEndpointId: 'ep_bob@b.example',
    remoteDomain: 'b.example',
    role: 'issuer',
    status: 'pending',
    localConfirmedAt: null,
    remoteConfirmedAt: null,
    sourceInviteId: null,
    peerDomain: 'b.example',
    ...overrides,
  };
  await pool.query(
    `INSERT INTO federation_directory_links
       (link_ref, local_owner_id, local_endpoint_id, remote_owner_id, remote_endpoint_id,
        remote_domain, role, status, local_confirmed_at, remote_confirmed_at, source_invite_id,
        peer_domain, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now(), now())`,
    [row.linkRef, row.localOwnerId, row.localEndpointId, row.remoteOwnerId, row.remoteEndpointId,
      row.remoteDomain, row.role, row.status, row.localConfirmedAt, row.remoteConfirmedAt,
      row.sourceInviteId, row.peerDomain],
  );
  return row.linkRef;
}

// Makes every INSERT of one audit event type fail inside Postgres itself, so
// the CLI subprocess hits a real audit-write error mid-transaction. Test-only:
// the trigger lives in the disposable test schema, which the next test's
// applyMigrations({ reset: true }) drops anyway; `t.after` drops it sooner.
async function failAuditEventType(t, pool, eventType) {
  await pool.query(`
    CREATE OR REPLACE FUNCTION sigil_test_fail_audit() RETURNS trigger AS $$
    BEGIN
      IF NEW.event_type = TG_ARGV[0] THEN
        RAISE EXCEPTION 'injected audit failure for %', NEW.event_type;
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await pool.query('DROP TRIGGER IF EXISTS sigil_test_fail_audit ON audit_events');
  await pool.query(
    `CREATE TRIGGER sigil_test_fail_audit BEFORE INSERT ON audit_events
       FOR EACH ROW EXECUTE FUNCTION sigil_test_fail_audit('${eventType.replaceAll("'", "''")}')`,
  );
  const clear = () => pool.query('DROP TRIGGER IF EXISTS sigil_test_fail_audit ON audit_events');
  // Safety net for a test that fails before its own clear() call. after-hooks
  // can run once the pool has ended, so a failure here is ignored.
  t.after(async () => { try { await clear(); } catch {} });
  return clear;
}

async function auditCount(pool, eventType, subjectId) {
  const r = await pool.query('SELECT count(*) FROM audit_events WHERE event_type = $1 AND subject_id = $2', [eventType, subjectId]);
  return Number(r.rows[0].count);
}

test('federation invite create/revoke: the change and its audit event commit together, and a failed audit write rolls the change back', { skip: !connectionString }, async (t) => {
  const pool = new pg.Pool({ connectionString });
  t.after(() => pool.end());
  assertDisposableTestDatabase(connectionString);
  await applyMigrations(connectionString, { reset: true });

  const dir = await makeWorkdir(t);
  const aliceIdentity = '.sigil/alice.identity.json';
  const createArgs = ['federation', 'invite', 'create', '--peer', 'b.example', '--endpoint', 'ep_alice@local', '--identity', aliceIdentity, '--database-url', connectionString];

  // --- create: audit write fails -> no invite row, no audit row -----------
  const clearCreate = await failAuditEventType(t, pool, 'federation_directory.invite_created');
  const failedCreate = await run(createArgs, dir);
  assert.notEqual(failedCreate.exitCode, 0, 'a failed audit write must fail the command');
  assert.doesNotMatch(failedCreate.stdout, /sigil-fed-invite:/, 'no redemption code may be printed for a rolled-back invite');
  const noInvites = await pool.query('SELECT count(*) FROM federation_directory_invites');
  assert.equal(Number(noInvites.rows[0].count), 0, 'the invite row must roll back with its audit event');
  const noCreateAudit = await pool.query("SELECT count(*) FROM audit_events WHERE event_type = 'federation_directory.invite_created'");
  assert.equal(Number(noCreateAudit.rows[0].count), 0);
  await clearCreate();

  // --- create: success -> invite row and its audit row both present -------
  const create = await run(createArgs, dir);
  assert.equal(create.exitCode, 0, create.stderr);
  const lines = create.stdout.trim().split('\n');
  const linkRef = lines[lines.length - 1];
  assert.match(linkRef, /^[0-9a-f-]{36}$/);
  const created = await pool.query('SELECT status FROM federation_directory_invites WHERE link_ref = $1', [linkRef]);
  assert.equal(created.rows[0].status, 'pending');
  assert.equal(await auditCount(pool, 'federation_directory.invite_created', linkRef), 1);

  // --- revoke: audit write fails -> invite stays pending, no audit row -----
  const clearRevoke = await failAuditEventType(t, pool, 'federation_directory.invite_revoked');
  const failedRevoke = await run(['federation', 'invite', 'revoke', linkRef, '--database-url', connectionString], dir);
  assert.notEqual(failedRevoke.exitCode, 0, 'a failed audit write must fail the command');
  assert.doesNotMatch(failedRevoke.stdout, /Revoked invite/);
  const stillPending = await pool.query('SELECT status FROM federation_directory_invites WHERE link_ref = $1', [linkRef]);
  assert.equal(stillPending.rows[0].status, 'pending', 'the revocation must roll back with its audit event');
  assert.equal(await auditCount(pool, 'federation_directory.invite_revoked', linkRef), 0);
  await clearRevoke();

  // --- revoke: success -> revoked and audited ------------------------------
  const revoke = await run(['federation', 'invite', 'revoke', linkRef, '--database-url', connectionString], dir);
  assert.equal(revoke.exitCode, 0, revoke.stderr);
  const revoked = await pool.query('SELECT status FROM federation_directory_invites WHERE link_ref = $1', [linkRef]);
  assert.equal(revoked.rows[0].status, 'revoked');
  assert.equal(await auditCount(pool, 'federation_directory.invite_revoked', linkRef), 1);
});

test('federation invite redeem: the local link row and its audit event commit together, and a failed audit write leaves no link row', { skip: !connectionString }, async (t) => {
  const pool = new pg.Pool({ connectionString });
  t.after(() => pool.end());
  assertDisposableTestDatabase(connectionString);
  await applyMigrations(connectionString, { reset: true });

  const dir = await makeWorkdir(t);
  const bobIdentity = '.sigil/bob.identity.json';
  const stub = await startDirectoryStub(t, {
    status: 202,
    body: { request_id: null, issuer: { owner_id: 'usr_carol@b.example', endpoint_id: 'ep_carol@b.example' } },
  });
  const pin = await run(
    ['peer', 'add', 'b.example', '--relay-url', stub.url, '--public-key', 'AAAAC3NzaC1lZDI1NTE5AAAAITESTKEY', '--kid', 'key_directory_test', '--database-url', connectionString],
    dir,
  );
  assert.equal(pin.exitCode, 0, pin.stderr);
  const codeFor = (linkRef) => `sigil-fed-invite:b.example:${linkRef}:${crypto.randomBytes(24).toString('base64url')}`;

  // --- audit write fails -> no link row, no audit row ----------------------
  const failedRef = crypto.randomUUID();
  const clear = await failAuditEventType(t, pool, 'federation_directory.invite_redeemed');
  const failed = await run(['federation', 'invite', 'redeem', codeFor(failedRef), '--identity', bobIdentity, '--database-url', connectionString], dir);
  assert.notEqual(failed.exitCode, 0, 'a failed audit write must fail the command');
  assert.doesNotMatch(failed.stdout, /waiting for issuer confirmation/);
  const noLink = await pool.query('SELECT count(*) FROM federation_directory_links WHERE link_ref = $1', [failedRef]);
  assert.equal(Number(noLink.rows[0].count), 0, 'the link row must roll back with its audit event');
  assert.equal(await auditCount(pool, 'federation_directory.invite_redeemed', failedRef), 0);
  await clear();

  // --- success -> link row and its audit row both present -------------------
  const okRef = crypto.randomUUID();
  const redeem = await run(['federation', 'invite', 'redeem', codeFor(okRef), '--identity', bobIdentity, '--database-url', connectionString], dir);
  assert.equal(redeem.exitCode, 0, redeem.stderr);
  const link = await pool.query('SELECT status, role FROM federation_directory_links WHERE link_ref = $1', [okRef]);
  assert.equal(link.rows.length, 1);
  assert.equal(link.rows[0].role, 'redeemer');
  assert.equal(await auditCount(pool, 'federation_directory.invite_redeemed', okRef), 1);
});

test('federation link confirm/revoke: the status change, its outbox row and its audit events commit together, and a failed audit write rolls all of them back', { skip: !connectionString }, async (t) => {
  const pool = new pg.Pool({ connectionString });
  t.after(() => pool.end());
  assertDisposableTestDatabase(connectionString);
  await applyMigrations(connectionString, { reset: true });

  const dir = await makeWorkdir(t);
  const aliceIdentity = '.sigil/alice.identity.json';
  const outboxCount = async (linkRef, kind) => {
    const r = await pool.query('SELECT count(*) FROM relay_jobs WHERE message_id = $1 AND kind = $2', [linkRef, kind]);
    return Number(r.rows[0].count);
  };

  // remote side already confirmed, so a local confirm activates the link and
  // writes two audit events (link_confirmed, then link_activated).
  const linkRef = await insertDirectoryLink(pool, { remoteConfirmedAt: new Date() });
  const confirmArgs = ['federation', 'link', 'confirm', linkRef, '--identity', aliceIdentity, '--database-url', connectionString];

  // --- confirm: the second audit write (link_activated) fails -------------
  // The first audit row, the confirmation and the outbox row all roll back.
  const clearConfirm = await failAuditEventType(t, pool, 'federation_directory.link_activated');
  const failedConfirm = await run(confirmArgs, dir);
  assert.notEqual(failedConfirm.exitCode, 0, 'a failed audit write must fail the command');
  assert.doesNotMatch(failedConfirm.stdout, /Confirmed; peer notification enqueued/);
  const unconfirmed = await pool.query('SELECT status, local_confirmed_at FROM federation_directory_links WHERE link_ref = $1', [linkRef]);
  assert.equal(unconfirmed.rows[0].status, 'pending');
  assert.equal(unconfirmed.rows[0].local_confirmed_at, null, 'the confirmation must roll back with its audit events');
  assert.equal(await outboxCount(linkRef, 'directory_confirmation'), 0, 'the queued peer notification must roll back too');
  assert.equal(await auditCount(pool, 'federation_directory.link_confirmed', linkRef), 0, 'the first audit row must roll back too');
  assert.equal(await auditCount(pool, 'federation_directory.link_activated', linkRef), 0);
  await clearConfirm();

  // --- confirm: success -> all four writes present -------------------------
  const confirm = await run(confirmArgs, dir);
  assert.equal(confirm.exitCode, 0, confirm.stderr);
  const active = await pool.query('SELECT status FROM federation_directory_links WHERE link_ref = $1', [linkRef]);
  assert.equal(active.rows[0].status, 'active');
  assert.equal(await outboxCount(linkRef, 'directory_confirmation'), 1);
  assert.equal(await auditCount(pool, 'federation_directory.link_confirmed', linkRef), 1);
  assert.equal(await auditCount(pool, 'federation_directory.link_activated', linkRef), 1);

  const revokeArgs = ['federation', 'link', 'revoke', linkRef, '--identity', aliceIdentity, '--database-url', connectionString];

  // --- revoke: audit write fails -> still active, nothing queued ----------
  const clearRevoke = await failAuditEventType(t, pool, 'federation_directory.link_revoked');
  const failedRevoke = await run(revokeArgs, dir);
  assert.notEqual(failedRevoke.exitCode, 0, 'a failed audit write must fail the command');
  assert.doesNotMatch(failedRevoke.stdout, /Revoked; peer notification enqueued/);
  const stillActive = await pool.query('SELECT status, revoked_at FROM federation_directory_links WHERE link_ref = $1', [linkRef]);
  assert.equal(stillActive.rows[0].status, 'active', 'the revocation must roll back with its audit event');
  assert.equal(stillActive.rows[0].revoked_at, null);
  assert.equal(await outboxCount(linkRef, 'directory_revocation'), 0, 'the queued peer notification must roll back too');
  assert.equal(await auditCount(pool, 'federation_directory.link_revoked', linkRef), 0);
  await clearRevoke();

  // --- revoke: success -> revoked, queued and audited ---------------------
  const revoke = await run(revokeArgs, dir);
  assert.equal(revoke.exitCode, 0, revoke.stderr);
  const revoked = await pool.query('SELECT status FROM federation_directory_links WHERE link_ref = $1', [linkRef]);
  assert.equal(revoked.rows[0].status, 'revoked');
  assert.equal(await outboxCount(linkRef, 'directory_revocation'), 1);
  assert.equal(await auditCount(pool, 'federation_directory.link_revoked', linkRef), 1);
});
