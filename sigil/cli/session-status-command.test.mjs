import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';
import { createMemoryRepository } from './memory-repository.mjs';
import { acceptEnvelopeAsync } from '../relay/v1/accept-envelope.mjs';
import { signedBytes } from '../relay/v1/validate-envelope.mjs';
import { entryFromRegistryRow } from '../relay/v1/trusted-endpoint.mjs';
import { runResendWorkerPass } from '../relay/v1/resend-worker.mjs';
import { PostgresRepository } from '../relay/v1/postgres-repository.mjs';
import { applyMigrations } from '../scripts/apply-migrations.mjs';
import { assertDisposableTestDatabase } from '../scripts/assert-disposable-test-db.mjs';
import { cmdSessionStatus, formatSessionStatus, SESSION_STATUS_USAGE } from './session-status-command.mjs';

const execFileAsync = promisify(execFile);
const sigilPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'sigil.mjs');
const connectionString = process.env.SIGIL_TEST_DATABASE_URL;
const withKeys = (row) => ({ ...row, keys: entryFromRegistryRow(row).keys });

function signEnvelope(envelope, privateKey) {
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  return envelope;
}

function makeEnvelope(privateKey, overrides = {}) {
  return signEnvelope({
    protocol: 'sigil/1',
    message_id: `msg_${crypto.randomUUID()}`,
    conversation_id: 'conv_session_cli',
    message_type: 'chat.message',
    sender: { endpoint_id: 'ep_sender', owner_id: 'usr_owner', kind: 'agent' },
    recipient: { endpoint_id: 'ep_receiver', owner_id: 'usr_owner', kind: 'agent' },
    body: { text: 'SECRET-MESSAGE-BODY' },
    context_refs: [],
    capabilities: [],
    correlation_id: null,
    idempotency_key: `idem_${crypto.randomUUID()}`,
    created_at: '2026-09-09T12:00:00.000Z',
    expires_at: '2026-09-09T13:00:00.000Z',
    signature: { algorithm: 'Ed25519', key_id: 'key_sender', value: '' },
    ...overrides,
  }, privateKey);
}

test('createMemoryRepository().getSessionStatus tracks high-water marks, resend lifecycle, and unrecovered gaps', async () => {
  const senderKeys = crypto.generateKeyPairSync('ed25519');
  const receiverKeys = crypto.generateKeyPairSync('ed25519');
  const registered = new Map([
    ['ep_sender', withKeys({ endpoint_id: 'ep_sender', owner_id: 'usr_owner', status: 'active', key_id: 'key_sender', public_key: senderKeys.publicKey })],
    ['ep_receiver', withKeys({ endpoint_id: 'ep_receiver', owner_id: 'usr_owner', status: 'active', key_id: 'key_receiver', public_key: receiverKeys.publicKey })],
  ]);
  const repository = createMemoryRepository({ registry: registered });
  const now = new Date('2026-09-09T12:01:00.000Z');

  for (let i = 0; i < 3; i += 1) {
    const res = await acceptEnvelopeAsync(makeEnvelope(senderKeys.privateKey), {
      repository,
      registered,
      now,
      stream_seq: { enabled: true },
    });
    assert.equal(res.status, 202);
  }

  // Send a session.resend_request for seq 2..3
  const resendReq = makeEnvelope(receiverKeys.privateKey, {
    message_type: 'session.resend_request',
    sender: { endpoint_id: 'ep_receiver', owner_id: 'usr_owner', kind: 'agent' },
    recipient: { endpoint_id: 'ep_receiver', owner_id: 'usr_owner', kind: 'agent' },
    body: {
      target_sender_endpoint_id: 'ep_sender',
      conversation_id: 'conv_session_cli',
      begin_seq: 2,
      end_seq: 0,
    },
    signature: { algorithm: 'Ed25519', key_id: 'key_receiver', value: '' },
  });
  const resendRes = await acceptEnvelopeAsync(resendReq, { repository, registered, now });
  assert.equal(resendRes.status, 202);

  const pendingStatus = await repository.getSessionStatus('conv_session_cli');
  assert.equal(pendingStatus.senders.length, 1);
  assert.equal(pendingStatus.senders[0].sender_endpoint_id, 'ep_sender');
  assert.equal(pendingStatus.senders[0].high_water, 3);
  assert.equal(pendingStatus.outstanding_resend_requests.length, 1);
  assert.equal(pendingStatus.outstanding_resend_requests[0].begin_seq, 2);
  assert.equal(pendingStatus.outstanding_resend_requests[0].end_seq, 3);
  assert.equal(pendingStatus.gaps.length, 1);
  assert.equal(pendingStatus.gaps[0].state, 'pending');
  assert.equal(pendingStatus.relay_jobs.length, 1);

  // Exhaust retries -> dead_letter unrecovered gap, no longer outstanding
  const offlineStream = { notifyResend: () => false, notifySequenceReset: () => false };
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await runResendWorkerPass({
      repository,
      stream: offlineStream,
      now: new Date(now.getTime() + attempt * 2_000_000),
    });
  }

  const deadStatus = await repository.getSessionStatus('conv_session_cli');
  assert.equal(deadStatus.outstanding_resend_requests.length, 0);
  assert.equal(deadStatus.gaps.length, 1);
  assert.equal(deadStatus.gaps[0].state, 'dead_letter');
  assert.equal(deadStatus.gaps[0].reason, 'REQUESTER_STREAM_UNAVAILABLE');
  assert.equal(deadStatus.relay_jobs[0].state, 'dead_letter');
  assert.doesNotMatch(JSON.stringify(deadStatus), /SECRET-MESSAGE-BODY/);
});

test('cmdSessionStatus supports --json, human-readable output, --help, and usage validation', async () => {
  const repository = {
    async getSessionStatus(conversationId) {
      return {
        conversation_id: conversationId,
        senders: [{ sender_endpoint_id: 'ep_alice', high_water: 5, updated_at: '2026-09-09T12:00:00.000Z' }],
        gaps: [
          {
            sender_endpoint_id: 'ep_alice',
            requester_endpoint_id: 'ep_bob',
            begin_seq: 2,
            end_seq: 3,
            source: 'resend_job',
            state: 'dead_letter',
            reason: 'REQUESTER_STREAM_UNAVAILABLE',
            job_id: 'job_1',
          },
        ],
        outstanding_resend_requests: [
          {
            job_id: 'job_2',
            state: 'pending',
            requester_endpoint_id: 'ep_bob',
            target_sender_endpoint_id: 'ep_alice',
            begin_seq: 4,
            end_seq: 4,
            attempt_count: 1,
            next_attempt_at: '2026-09-09T12:02:00.000Z',
            last_reason_code: 'REQUESTER_STREAM_UNAVAILABLE',
            created_at: '2026-09-09T12:01:00.000Z',
            updated_at: '2026-09-09T12:01:00.000Z',
          },
        ],
        relay_jobs: [
          {
            id: 'job_1',
            job_type: 'resend',
            state: 'dead_letter',
            attempt_count: 4,
            next_attempt_at: '2026-09-09T12:00:00.000Z',
            last_reason_code: 'REQUESTER_STREAM_UNAVAILABLE',
            created_at: '2026-09-09T11:50:00.000Z',
          },
        ],
      };
    },
  };

  const jsonLines = [];
  await cmdSessionStatus(['conv_xyz', '--json'], { repository, write: (line) => jsonLines.push(line) });
  assert.equal(jsonLines.length, 1);
  const parsed = JSON.parse(jsonLines[0]);
  assert.equal(parsed.conversation_id, 'conv_xyz');
  assert.equal(parsed.senders[0].high_water, 5);
  assert.equal(parsed.gaps[0].job_id, 'job_1');
  assert.equal(parsed.outstanding_resend_requests[0].job_id, 'job_2');
  assert.equal(parsed.relay_jobs[0].id, 'job_1');

  const humanLines = [];
  await cmdSessionStatus(['conv_xyz'], { repository, write: (line) => humanLines.push(line) });
  const text = humanLines.join('\n');
  assert.match(text, /Conversation: conv_xyz/);
  assert.match(text, /Stream high-water marks \(1\):/);
  assert.match(text, /ep_alice\t5\t2026-09-09T12:00:00\.000Z/);
  assert.match(text, /Unrecovered gaps \(1\):/);
  assert.match(text, /ep_alice\t2-3\tresend_job\tdead_letter\tep_bob\tREQUESTER_STREAM_UNAVAILABLE\tjob_1/);
  assert.match(text, /Outstanding resend requests \(1\):/);
  assert.match(text, /job_2\tpending\tep_bob\tep_alice\t4\t1/);
  assert.match(text, /Relay jobs \(1\):/);
  assert.match(text, /job_1\tresend\tdead_letter\t4/);

  const helpLines = [];
  await cmdSessionStatus(['--help'], { repository, write: (line) => helpLines.push(line) });
  assert.deepEqual(helpLines, [SESSION_STATUS_USAGE]);

  await assert.rejects(cmdSessionStatus([], { repository }), /usage: sigil session-status/);
  await assert.rejects(cmdSessionStatus(['conv_a', 'conv_b'], { repository }), /usage: sigil session-status/);
  await assert.rejects(cmdSessionStatus(['conv_a', '--bogus'], { repository }), /usage: sigil session-status/);
});

test('formatSessionStatus renders empty sections cleanly', () => {
  const rendered = formatSessionStatus({
    conversation_id: 'conv_none',
    senders: [],
    gaps: [],
    outstanding_resend_requests: [],
    relay_jobs: [],
  });
  assert.match(rendered, /Conversation: conv_none/);
  assert.equal((rendered.match(/\(none\)/g) ?? []).length, 4);
});

test('sigil CLI subprocess validates session-status usage and requires database url', async () => {
  const run = async (args) => {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [sigilPath, ...args], {
        env: { ...process.env, SIGIL_DATABASE_URL: '' },
      });
      return { stdout, stderr, exitCode: 0 };
    } catch (error) {
      return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', exitCode: error.code };
    }
  };

  const help = await run(['session-status', '--help']);
  assert.equal(help.exitCode, 0, help.stderr);
  assert.match(help.stdout, /usage: sigil session-status/);

  const missingArg = await run(['session-status']);
  assert.equal(missingArg.exitCode, 1);
  assert.match(missingArg.stderr, /usage: sigil session-status/);

  const missingDb = await run(['session-status', 'conv_test']);
  assert.equal(missingDb.exitCode, 1);
  assert.match(missingDb.stderr, /requires --database-url \(or SIGIL_DATABASE_URL\)/);
});

test('sigil CLI subprocess session-status queries live Postgres in both --json and text modes', { skip: !connectionString }, async (t) => {
  const pool = new pg.Pool({ connectionString });
  t.after(() => pool.end());
  assertDisposableTestDatabase(connectionString);
  await applyMigrations(connectionString, { reset: true });

  const repository = new PostgresRepository({ pool });
  const suffix = crypto.randomUUID().replaceAll('-', '_');
  const ownerId = `usr_cli_${suffix}`;
  const senderId = `ep_cli_sender_${suffix}`;
  const receiverId = `ep_cli_recv_${suffix}`;
  const keyId = `key_cli_${suffix}`;
  const conversationId = `conv_cli_${suffix}`;

  await pool.query(`INSERT INTO humans (human_id, status, created_at) VALUES ($1, 'active', now())`, [ownerId]);
  await pool.query(
    `INSERT INTO endpoints (endpoint_id, owner_id, runtime, kind, installation_id, display_name, status, created_at)
     VALUES ($2, $1, 'test', 'agent', $2, 'sender', 'active', now()),
            ($3, $1, 'test', 'agent', $3, 'receiver', 'active', now())`,
    [ownerId, senderId, receiverId],
  );
  await pool.query(`INSERT INTO conversations (conversation_id, kind, created_by, created_at) VALUES ($1, 'direct', $2, now())`, [conversationId, ownerId]);
  await pool.query(`INSERT INTO endpoint_keys (key_id, endpoint_id, algorithm, public_key, status, valid_from) VALUES ($2, $1, 'Ed25519', 'pk', 'active', now())`, [senderId, keyId]);

  const seq1 = await repository.withTransaction((client) => repository.assignStreamSequence(client, senderId, conversationId));
  await repository.withTransaction((client) => repository.assignStreamSequence(client, senderId, conversationId));
  const now = new Date().toISOString();
  await repository.persistAcceptedEnvelope({
    streamSeq: seq1,
    envelope: {
      protocol: 'sigil/1', message_id: `msg_cli_${suffix}`, conversation_id: conversationId, message_type: 'chat.message',
      sender: { endpoint_id: senderId, owner_id: ownerId }, recipient: { endpoint_id: receiverId, owner_id: ownerId },
      body: { text: 'SECRET-CLI-BODY' }, context_refs: [], capabilities: [], correlation_id: null,
      idempotency_key: `idem_cli_${suffix}`, created_at: now, expires_at: new Date(Date.now() + 60_000).toISOString(),
      signature: { algorithm: 'Ed25519', key_id: keyId, value: 'sig' },
    },
    canonical_bytes: Buffer.from(`canon_cli_${suffix}`),
    canonical_hash: `hash_cli_${suffix}`,
  });

  const run = async (args) => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [sigilPath, ...args], {
      env: { ...process.env, SIGIL_DATABASE_URL: '' },
    });
    return { stdout, stderr };
  };

  const jsonOut = await run(['session-status', conversationId, '--database-url', connectionString, '--json']);
  const parsed = JSON.parse(jsonOut.stdout);
  assert.equal(parsed.conversation_id, conversationId);
  assert.equal(parsed.senders[0].high_water, 2);
  assert.equal(parsed.gaps[0].begin_seq, 2);
  assert.equal(parsed.gaps[0].source, 'missing_sequence');
  assert.doesNotMatch(jsonOut.stdout, /SECRET-CLI-BODY/);

  const textOut = await run(['session-status', conversationId, '--database-url', connectionString]);
  assert.match(textOut.stdout, new RegExp(`Conversation: ${conversationId}`));
  assert.match(textOut.stdout, new RegExp(`${senderId}\\t2\\t`));
  assert.match(textOut.stdout, /missing_sequence\tunrequested/);
  assert.doesNotMatch(textOut.stdout, /SECRET-CLI-BODY/);
});
