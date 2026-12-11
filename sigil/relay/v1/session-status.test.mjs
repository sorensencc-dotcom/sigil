import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildSessionStatus } from './session-status.mjs';
import { PostgresRepository } from './postgres-repository.mjs';
import { applyMigrations } from '../../scripts/apply-migrations.mjs';
import { assertDisposableTestDatabase } from '../../scripts/assert-disposable-test-db.mjs';

const connectionString = process.env.SIGIL_TEST_DATABASE_URL;

test('buildSessionStatus returns empty arrays for a conversation with no session activity', () => {
  const status = buildSessionStatus({ conversationId: 'conv_empty' });
  assert.deepEqual(status, {
    conversation_id: 'conv_empty',
    senders: [],
    gaps: [],
    outstanding_resend_requests: [],
    relay_jobs: [],
  });
});

test('buildSessionStatus computes per-sender high-water marks, unrequested sequence holes, and resend jobs', () => {
  const status = buildSessionStatus({
    conversationId: 'conv_1',
    streamSequences: [
      { sender_endpoint_id: 'ep_bob', next_seq: '6', updated_at: '2026-09-09T12:05:00.000Z' },
      { sender_endpoint_id: 'ep_alice', next_seq: '5', updated_at: '2026-09-09T12:04:00.000Z' },
    ],
    envelopeSequences: [
      { sender_endpoint_id: 'ep_alice', stream_seq: '1', created_at: '2026-09-09T12:00:00.000Z' },
      { sender_endpoint_id: 'ep_alice', stream_seq: '4', created_at: '2026-09-09T12:03:00.000Z' },
      { sender_endpoint_id: 'ep_bob', stream_seq: '1', created_at: '2026-09-09T12:01:00.000Z' },
      { sender_endpoint_id: 'ep_bob', stream_seq: '2', created_at: '2026-09-09T12:02:00.000Z' },
      { sender_endpoint_id: 'ep_bob', stream_seq: '4', created_at: '2026-09-09T12:03:00.000Z' },
      { sender_endpoint_id: 'ep_bob', stream_seq: '5', created_at: '2026-09-09T12:04:00.000Z' },
    ],
    relayJobs: [
      {
        id: 'job_pending',
        job_type: 'resend',
        state: 'pending',
        kind: null,
        message_id: null,
        idempotency_key: 'resend:ep_carol:k1',
        recipient_domain: null,
        origin_domain: null,
        payload: {
          requester_endpoint_id: 'ep_carol',
          target_sender_endpoint_id: 'ep_alice',
          conversation_id: 'conv_1',
          begin_seq: 2,
          end_seq: 2,
        },
        attempt_count: 1,
        next_attempt_at: '2026-09-09T12:06:00.000Z',
        claimed_at: null,
        last_reason_code: 'REQUESTER_STREAM_UNAVAILABLE',
        created_at: '2026-09-09T12:04:30.000Z',
        updated_at: '2026-09-09T12:05:00.000Z',
        completed_at: null,
      },
      {
        id: 'job_done',
        job_type: 'resend',
        state: 'done',
        kind: null,
        message_id: null,
        idempotency_key: 'resend:ep_carol:k2',
        recipient_domain: null,
        origin_domain: null,
        payload: {
          requester_endpoint_id: 'ep_carol',
          target_sender_endpoint_id: 'ep_bob',
          conversation_id: 'conv_1',
          begin_seq: 3,
          end_seq: 3,
        },
        attempt_count: 0,
        next_attempt_at: '2026-09-09T12:03:00.000Z',
        claimed_at: null,
        last_reason_code: null,
        created_at: '2026-09-09T12:03:00.000Z',
        updated_at: '2026-09-09T12:03:10.000Z',
        completed_at: '2026-09-09T12:03:10.000Z',
      },
      {
        id: 'job_dead',
        job_type: 'resend',
        state: 'dead_letter',
        kind: null,
        message_id: null,
        idempotency_key: 'resend:ep_dave:k3',
        recipient_domain: null,
        origin_domain: null,
        payload: {
          requester_endpoint_id: 'ep_dave',
          target_sender_endpoint_id: 'ep_bob',
          conversation_id: 'conv_1',
          begin_seq: 4,
          end_seq: 5,
        },
        attempt_count: 4,
        next_attempt_at: '2026-09-09T12:04:00.000Z',
        claimed_at: null,
        last_reason_code: 'REQUESTER_STREAM_UNAVAILABLE',
        created_at: '2026-09-09T12:04:00.000Z',
        updated_at: '2026-09-09T12:05:30.000Z',
        completed_at: '2026-09-09T12:05:30.000Z',
      },
    ],
  });

  assert.deepEqual(status.senders, [
    { sender_endpoint_id: 'ep_alice', high_water: 4, updated_at: '2026-09-09T12:04:00.000Z' },
    { sender_endpoint_id: 'ep_bob', high_water: 5, updated_at: '2026-09-09T12:05:00.000Z' },
  ]);

  // ep_alice missing [2,3]: 2 is covered by job_pending, 3 remains unrequested.
  // ep_bob missing [3,3]: covered by job_done (resolved via reset), plus job_dead [4,5] is unrecovered.
  assert.deepEqual(status.gaps, [
    {
      sender_endpoint_id: 'ep_alice',
      requester_endpoint_id: 'ep_carol',
      begin_seq: 2,
      end_seq: 2,
      source: 'resend_job',
      state: 'pending',
      reason: 'REQUESTER_STREAM_UNAVAILABLE',
      job_id: 'job_pending',
    },
    {
      sender_endpoint_id: 'ep_alice',
      requester_endpoint_id: null,
      begin_seq: 3,
      end_seq: 3,
      source: 'missing_sequence',
      state: 'unrequested',
      reason: null,
      job_id: null,
    },
    {
      sender_endpoint_id: 'ep_bob',
      requester_endpoint_id: 'ep_dave',
      begin_seq: 4,
      end_seq: 5,
      source: 'resend_job',
      state: 'dead_letter',
      reason: 'REQUESTER_STREAM_UNAVAILABLE',
      job_id: 'job_dead',
    },
  ]);

  assert.deepEqual(status.outstanding_resend_requests.map((r) => r.job_id), ['job_pending']);
  assert.deepEqual(status.relay_jobs.map((j) => j.id), ['job_done', 'job_dead', 'job_pending']);
});

test('PostgresRepository.getSessionStatus runs read-only metadata queries without selecting sensitive columns', async () => {
  const queries = [];
  const repo = new PostgresRepository({
    pool: {
      async query(sql, params) {
        queries.push({ sql, params });
        if (sql.includes('FROM stream_sequences')) {
          return { rows: [{ sender_endpoint_id: 'ep_a', next_seq: '4', updated_at: new Date('2026-09-09T12:00:00Z') }] };
        }
        if (sql.includes('FROM envelopes')) {
          return {
            rows: [
              { sender_endpoint_id: 'ep_a', stream_seq: '1', created_at: new Date('2026-09-09T11:58:00Z') },
              { sender_endpoint_id: 'ep_a', stream_seq: '3', created_at: new Date('2026-09-09T11:59:00Z') },
            ],
          };
        }
        return {
          rows: [
            {
              id: 'job_fed_1',
              job_type: 'federation',
              state: 'done',
              kind: 'envelope',
              message_id: 'msg_1',
              idempotency_key: 'idem_1',
              recipient_domain: 'b.example',
              origin_domain: 'a.example',
              payload: null,
              attempt_count: 1,
              next_attempt_at: new Date('2026-09-09T11:59:00Z'),
              claimed_at: null,
              last_reason_code: null,
              created_at: new Date('2026-09-09T11:58:30Z'),
              updated_at: new Date('2026-09-09T11:59:00Z'),
              completed_at: new Date('2026-09-09T11:59:00Z'),
            },
          ],
        };
      },
    },
  });

  const status = await repo.getSessionStatus('conv_pg_mock');
  assert.equal(queries.length, 3);
  for (const q of queries) {
    assert.deepEqual(q.params, ['conv_pg_mock']);
    assert.doesNotMatch(q.sql, /\b(INSERT|UPDATE|DELETE|FOR UPDATE)\b/i);
  }
  const jobSelect = queries.find((q) => q.sql.includes('FROM relay_jobs')).sql.split('FROM relay_jobs')[0];
  assert.doesNotMatch(jobSelect, /\b(envelope|sender_key|claim_token|directory_payload)\b/);

  assert.equal(status.senders[0].high_water, 3);
  assert.deepEqual(status.gaps, [
    {
      sender_endpoint_id: 'ep_a',
      requester_endpoint_id: null,
      begin_seq: 2,
      end_seq: 2,
      source: 'missing_sequence',
      state: 'unrequested',
      reason: null,
      job_id: null,
    },
  ]);
  assert.equal(status.relay_jobs[0].id, 'job_fed_1');
  assert.equal('envelope' in status.relay_jobs[0], false);
});

test('PostgresRepository.getSessionStatus against live Postgres schema', { skip: !connectionString }, async (t) => {
  const pool = new pg.Pool({ connectionString });
  t.after(() => pool.end());
  assertDisposableTestDatabase(connectionString);
  await applyMigrations(connectionString, { reset: true });

  const repository = new PostgresRepository({ pool });
  const suffix = crypto.randomUUID().replaceAll('-', '_');
  const ownerId = `usr_${suffix}`;
  const senderId = `ep_sender_${suffix}`;
  const recipientId = `ep_recipient_${suffix}`;
  const keyId = `key_${suffix}`;
  const conversationId = `conv_${suffix}`;

  await pool.query(`INSERT INTO humans (human_id, status, created_at) VALUES ($1, 'active', now())`, [ownerId]);
  await pool.query(
    `INSERT INTO endpoints (endpoint_id, owner_id, runtime, kind, installation_id, display_name, status, created_at)
     VALUES ($2, $1, 'test', 'agent', $2, 'sender', 'active', now()),
            ($3, $1, 'test', 'agent', $3, 'recipient', 'active', now())`,
    [ownerId, senderId, recipientId],
  );
  await pool.query(`INSERT INTO conversations (conversation_id, kind, created_by, created_at) VALUES ($1, 'direct', $2, now())`, [conversationId, ownerId]);
  await pool.query(`INSERT INTO endpoint_keys (key_id, endpoint_id, algorithm, public_key, status, valid_from) VALUES ($2, $1, 'Ed25519', 'pk', 'active', now())`, [senderId, keyId]);

  const seq1 = await repository.withTransaction((client) => repository.assignStreamSequence(client, senderId, conversationId));
  const seq2 = await repository.withTransaction((client) => repository.assignStreamSequence(client, senderId, conversationId));
  const seq3 = await repository.withTransaction((client) => repository.assignStreamSequence(client, senderId, conversationId));

  const persist = async (messageId, streamSeq) => {
    const now = new Date().toISOString();
    await repository.persistAcceptedEnvelope({
      streamSeq,
      envelope: {
        protocol: 'sigil/1', message_id: messageId, conversation_id: conversationId, message_type: 'chat.message',
        sender: { endpoint_id: senderId, owner_id: ownerId }, recipient: { endpoint_id: recipientId, owner_id: ownerId },
        body: { text: 'SECRET-LIVE-BODY' }, context_refs: [], capabilities: [], correlation_id: null,
        idempotency_key: `idem_${messageId}`, created_at: now, expires_at: new Date(Date.now() + 60_000).toISOString(),
        signature: { algorithm: 'Ed25519', key_id: keyId, value: 'sig' },
      },
      canonical_bytes: Buffer.from(`canon_${messageId}`),
      canonical_hash: `hash_${messageId}`,
    });
  };
  await persist(`msg_1_${suffix}`, seq1);
  await persist(`msg_3_${suffix}`, seq3);
  assert.equal(seq2, 2n);

  await repository.enqueueRelayJob('resend', {
    idempotencyKey: `resend_${suffix}`,
    payload: {
      requester_endpoint_id: recipientId,
      target_sender_endpoint_id: senderId,
      conversation_id: conversationId,
      begin_seq: 2,
      end_seq: 2,
    },
  });
  await repository.enqueueFederationForward({
    kind: 'envelope',
    messageId: `msg_fed_${suffix}`,
    idempotencyKey: `fed_${suffix}`,
    recipientDomain: 'b.example',
    originDomain: 'a.example',
    envelope: { message_id: `msg_fed_${suffix}`, conversation_id: conversationId, body: { text: 'SECRET-FED-BODY' } },
    senderKey: { kid: keyId, alg: 'Ed25519', publicKey: 'AAAA' },
    senderOwnerId: ownerId,
  });

  const status = await repository.getSessionStatus(conversationId);
  assert.equal(status.conversation_id, conversationId);
  assert.equal(status.senders.length, 1);
  assert.equal(status.senders[0].sender_endpoint_id, senderId);
  assert.equal(status.senders[0].high_water, 3);
  assert.equal(status.outstanding_resend_requests.length, 1);
  assert.equal(status.gaps.length, 1);
  assert.equal(status.gaps[0].begin_seq, 2);
  assert.equal(status.gaps[0].state, 'pending');
  assert.equal(status.relay_jobs.length, 2);
  assert.doesNotMatch(JSON.stringify(status), /SECRET-LIVE-BODY|SECRET-FED-BODY/);
});
