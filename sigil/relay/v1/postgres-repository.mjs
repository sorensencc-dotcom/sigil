import pg from 'pg';
import crypto from 'node:crypto';
import { canTransition } from './delivery-state.mjs';
import { assertAssurance, boundedDirectoryExpiry } from './auth-policy.mjs';
import { withTransaction } from './with-transaction.mjs';
import { generateInviteCode, hashMatchTarget } from './directory-trust.mjs';
import { identityKeys } from '../../cli/identity.mjs';
import { loadSessionRow } from './oauth/session-auth.mjs';
import { buildSessionStatus } from './session-status.mjs';
import { actionHashCandidates } from './action-hash.mjs';

function rowToPeerRecord(row) {
  return {
    domain: row.domain,
    relayUrl: row.relay_url,
    wsUrl: row.ws_url,
    keys: row.keys,
    trustMode: row.trust_mode,
    discoveredAt: row.discovered_at instanceof Date ? row.discovered_at.toISOString() : row.discovered_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    lastResolvedAt: row.last_resolved_at instanceof Date ? row.last_resolved_at.toISOString() : row.last_resolved_at,
  };
}

// Snake_case passthrough -- the redemption handler and CLI read
// row.code_hash / row.status / row.peer_domain / row.issuer_owner_id /
// row.issuer_endpoint_id / row.redeemed_by_* / row.invite_id / row.link_ref
// directly, so the mapper only normalizes timestamp columns to ISO strings.
function rowToFederationDirectoryInvite(row) {
  const iso = (v) => (v instanceof Date ? v.toISOString() : v);
  return {
    invite_id: row.invite_id,
    link_ref: row.link_ref,
    issuer_endpoint_id: row.issuer_endpoint_id,
    issuer_owner_id: row.issuer_owner_id,
    peer_domain: row.peer_domain,
    code_hash: row.code_hash,
    status: row.status,
    redeemed_by_owner_id: row.redeemed_by_owner_id,
    redeemed_by_endpoint_id: row.redeemed_by_endpoint_id,
    redeemed_at: iso(row.redeemed_at),
    expires_at: iso(row.expires_at),
  };
}

// Snake_case passthrough for federation_directory_links (migration 018).
// The accept-federation-directory handlers (Tasks 8-9), the reaper (Task 11),
// acceptFederatedEnvelope step 8 (Task 12), and the `sigil federation link`
// CLI (Task 14) read row.status / row.link_ref / row.*_confirmed_at /
// row.revoked_* directly, so this only normalizes timestamp columns to ISO
// strings and drops the internal `id` primary key.
function rowToFederationDirectoryLink(row) {
  const iso = (v) => (v instanceof Date ? v.toISOString() : v);
  return {
    link_ref: row.link_ref,
    local_owner_id: row.local_owner_id,
    local_endpoint_id: row.local_endpoint_id,
    remote_owner_id: row.remote_owner_id,
    remote_endpoint_id: row.remote_endpoint_id,
    remote_domain: row.remote_domain,
    role: row.role,
    initiated_via: row.initiated_via,
    status: row.status,
    local_confirmed_at: iso(row.local_confirmed_at),
    remote_confirmed_at: iso(row.remote_confirmed_at),
    source_invite_id: row.source_invite_id,
    peer_domain: row.peer_domain,
    revoked_at: iso(row.revoked_at),
    revoked_by: row.revoked_by,
    last_reason_code: row.last_reason_code,
  };
}

const ENDPOINT_KINDS = new Set(['human', 'agent', 'system']);
const federationStateToJobState = {
  forwarded: 'done',
  forward_rejected: 'rejected',
};

const jobStateToFederationState = {
  done: 'forwarded',
  rejected: 'forward_rejected',
};

function rowToRelayJobRecord(row) {
  const iso = (v) => (v instanceof Date ? v.toISOString() : v);
  return {
    id: row.id,
    jobType: row.job_type,
    messageId: row.message_id,
    idempotencyKey: row.idempotency_key,
    recipientDomain: row.recipient_domain,
    originDomain: row.origin_domain,
    kind: row.job_type === 'federation' ? (row.kind ?? 'envelope') : (row.kind ?? null),
    envelope: row.envelope,
    senderKey: row.sender_key,
    senderOwnerId: row.sender_owner_id,
    directoryPayload: row.directory_payload ?? null,
    payload: row.payload ?? null,
    state: row.state,
    attemptCount: row.attempt_count,
    nextAttemptAt: iso(row.next_attempt_at),
    claimedAt: iso(row.claimed_at),
    claimToken: row.claim_token,
    lastReasonCode: row.last_reason_code,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function rowToFederationOutboxRecord(row) {
  const { jobType: _jobType, state, payload: _payload, ...record } = rowToRelayJobRecord(row);
  return { ...record, state: jobStateToFederationState[state] ?? state };
}

function relayJobToFederationOutboxRecord(row) {
  const { jobType: _jobType, state, payload: _payload, ...record } = row;
  return { ...record, state: jobStateToFederationState[state] ?? state };
}

// The shape approval hooks receive (approval-room-events.mjs).
function approvalHookChallenge(row) {
  return { challengeId: row.challenge_id, endpointId: row.endpoint_id, conversationId: row.conversation_id ?? null, messageId: row.message_id ?? null, capabilities: row.capabilities ?? [] };
}

function roomNameConflict(error) {
  if (error.code !== '23505' || error.constraint !== 'rooms_workspace_id_name_key') return null;
  return Object.assign(new Error('A room with this name already exists in the workspace'), { code: 'ROOM_NAME_TAKEN' });
}

function roomRow(row) {
  return {
    conversation_id: row.conversation_id,
    workspace_id: row.workspace_id,
    name: row.name,
    description: row.description ?? null,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    max_agent_turns: Number(row.max_agent_turns),
  };
}

const INVOCATION_COLUMNS = `invocation_id, room_id, trigger_message_id, thread_root_id, endpoint_id, decided_by, reason, status,
  delivery_id, reply_message_id, created_at, started_at, finished_at, subject_human_id`;

// Member reads return invokable_by and the endpoint's owner_id (invocation
// policy). RETURNING cannot join, so writes use the same owner subquery.
const MEMBER_RETURNING = `endpoint_id, role, response_mode, added_at, invokable_by,
  (SELECT e.owner_id FROM endpoints e WHERE e.endpoint_id = conversation_members.endpoint_id) AS owner_id,
  COALESCE(NULLIF((SELECT e.display_name FROM endpoints e WHERE e.endpoint_id = conversation_members.endpoint_id), ''), endpoint_id) AS display_name`;
const MEMBER_SELECT = `SELECT m.endpoint_id, m.role, m.response_mode, m.added_at, m.invokable_by, e.owner_id,
  COALESCE(NULLIF(e.display_name, ''), m.endpoint_id) AS display_name
  FROM conversation_members m LEFT JOIN endpoints e ON e.endpoint_id = m.endpoint_id`;

function invocationRow(row) {
  const iso = (value) => (value == null ? null : new Date(value).toISOString());
  return { ...row, created_at: iso(row.created_at), started_at: iso(row.started_at), finished_at: iso(row.finished_at) };
}

function roomMessageRow(row) {
  const iso = (value) => (value instanceof Date ? value.toISOString() : value);
  // canonical_bytes is the stored signed byte string (base64url): clients
  // verify signatures against it, not against the envelope rebuilt below
  // from columns (timestamp/JSON re-serialization can change the bytes).
  return {
    room_seq: String(row.room_seq),
    stream_seq: row.streamSeq == null ? null : String(row.streamSeq),
    message_id: row.message_id,
    display_name: row.sender_display_name ?? row.sender_endpoint_id,
    report_post: row.report_post === true,
    canonical_bytes: row.canonical_bytes == null ? null : Buffer.from(row.canonical_bytes).toString('base64url'),
    envelope: {
      protocol: row.protocol,
      message_id: row.message_id,
      conversation_id: row.conversation_id,
      message_type: row.message_type,
      sender: { endpoint_id: row.sender_endpoint_id, owner_id: row.sender_owner_id },
      broadcast_scope: typeof row.broadcast_scope === 'string' ? JSON.parse(row.broadcast_scope) : row.broadcast_scope,
      body: typeof row.body === 'string' ? JSON.parse(row.body) : row.body,
      context_refs: row.context_refs ?? [],
      capabilities: row.capabilities ?? [],
      correlation_id: row.correlation_id,
      idempotency_key: row.idempotency_key,
      created_at: iso(row.created_at),
      expires_at: iso(row.expires_at),
      signature: { algorithm: row.signature_algorithm, key_id: row.signature_key_id, value: row.signature_value },
    },
  };
}

function memberRow(row) {
  return {
    endpoint_id: row.endpoint_id,
    role: row.role,
    response_mode: row.response_mode ?? null,
    added_at: row.added_at instanceof Date ? row.added_at.toISOString() : row.added_at,
    invokable_by: row.invokable_by ?? 'owner',
    owner_id: row.owner_id ?? null,
    display_name: row.display_name ?? row.endpoint_id,
  };
}

export class PostgresRepository {
  constructor({ pool = new pg.Pool(), schema = 'public' } = {}) { this.pool = pool; this.schema = schema; }
  async query(text, values = []) { return this.pool.query(text, values); }
  async assignStreamSequence(client, senderEndpointId, conversationId) {
    const result = await client.query(
      `INSERT INTO stream_sequences (sender_endpoint_id, conversation_id, next_seq, updated_at)
       VALUES ($1, $2, 2, now())
       ON CONFLICT (sender_endpoint_id, conversation_id)
       DO UPDATE SET next_seq = stream_sequences.next_seq + 1, updated_at = now()
       RETURNING next_seq - 1 AS assigned_seq`,
      [senderEndpointId, conversationId],
    );
    return BigInt(result.rows[0].assigned_seq);
  }
  async lookupStreamHighWater(senderEndpointId, conversationId, client = this.pool) {
    const result = await client.query(
      `SELECT next_seq - 1 AS high_water
         FROM stream_sequences
        WHERE sender_endpoint_id = $1 AND conversation_id = $2`,
      [senderEndpointId, conversationId],
    );
    return result.rows[0] ? BigInt(result.rows[0].high_water) : 0n;
  }
  async listResendEnvelopes(senderEndpointId, conversationId, beginSeq, endSeq, now = new Date(), client = this.pool) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const result = await client.query(
      `SELECT stream_seq AS "streamSeq", canonical_bytes, signature_algorithm, signature_key_id, signature_value
         FROM envelopes
        WHERE sender_endpoint_id = $1
          AND conversation_id = $2
          AND stream_seq BETWEEN $3 AND $4
          AND expires_at > $5::timestamptz
          AND envelope_status = 'accepted'
          AND canonical_bytes IS NOT NULL
        ORDER BY stream_seq`,
      [senderEndpointId, conversationId, beginSeq, endSeq, timestamp],
    );
    return result.rows.map((row) => {
      const envelope = JSON.parse(Buffer.from(row.canonical_bytes).toString('utf8'));
      envelope.signature = {
        algorithm: row.signature_algorithm,
        key_id: row.signature_key_id,
        value: row.signature_value,
      };
      return { streamSeq: BigInt(row.streamSeq), envelope };
    });
  }
  async getSessionStatus(conversationId, client = this.pool) {
    const [seqResult, envResult, jobResult] = await Promise.all([
      client.query(
        `SELECT sender_endpoint_id, next_seq, updated_at
           FROM stream_sequences
          WHERE conversation_id = $1
          ORDER BY sender_endpoint_id`,
        [conversationId],
      ),
      client.query(
        `SELECT sender_endpoint_id, stream_seq, created_at
           FROM envelopes
          WHERE conversation_id = $1
            AND stream_seq IS NOT NULL
            AND envelope_status = 'accepted'
          ORDER BY sender_endpoint_id, stream_seq`,
        [conversationId],
      ),
      // Project metadata only: never select envelope, sender_key, claim_token, or directory_payload.
      client.query(
        `SELECT id, job_type, state, kind, message_id, idempotency_key,
                recipient_domain, origin_domain, payload,
                attempt_count, next_attempt_at, claimed_at,
                last_reason_code, created_at, updated_at, completed_at
           FROM relay_jobs
          WHERE payload->>'conversation_id' = $1
             OR (envelope IS NOT NULL AND envelope->>'conversation_id' = $1)
          ORDER BY created_at, id`,
        [conversationId],
      ),
    ]);
    return buildSessionStatus({
      conversationId,
      streamSequences: seqResult.rows,
      envelopeSequences: envResult.rows,
      relayJobs: jobResult.rows,
    });
  }
  async lookupIdempotency(endpointId, idempotencyKey, client = this.pool) {
    const result = await client.query(
      'SELECT message_id, canonical_hash FROM idempotency_keys WHERE endpoint_id = $1 AND idempotency_key = $2 AND expires_at > NOW()',
      [endpointId, idempotencyKey]
    );
    return result.rows[0] ?? null;
  }
  async lookupTaskRequest(taskId, conversationId, client = this.pool) {
    const result = await client.query(
      `SELECT message_id, COALESCE(recipient_endpoint_id, body->>'assignee') AS "recipientEndpointId" FROM envelopes WHERE conversation_id = $1 AND message_type = 'task.request' AND body->>'task_id' = $2 AND envelope_status = 'accepted' LIMIT 1`,
      [conversationId, taskId]
    );
    return result.rows[0] ?? null;
  }
  // Whether the task has an accepted task.result in the room, wherever it sits
  // in history. The AG-UI route reads only the newest window of history.
  async lookupTaskResult(taskId, conversationId, client = this.pool) {
    const result = await client.query(
      `SELECT message_id, room_seq::text AS room_seq FROM envelopes WHERE conversation_id = $1 AND message_type = 'task.result' AND body->>'task_id' = $2 AND envelope_status = 'accepted' AND room_seq IS NOT NULL LIMIT 1`,
      [conversationId, taskId]
    );
    return result.rows[0] ?? null;
  }
  async lookupAcceptedMessageId(senderEndpointId, messageId, client = this.pool) {
    const result = await client.query(
      'SELECT message_id, idempotency_key FROM envelopes WHERE sender_endpoint_id = $1 AND message_id = $2 AND envelope_status = $3',
      [senderEndpointId, messageId, 'accepted']
    );
    return result.rows[0] ?? null;
  }
  async lookupCapabilityRegistration(capability, client = this.pool) {
    const result = await client.query('SELECT capability, namespace, risk_tier FROM capability_registry WHERE capability = $1', [capability]);
    return result.rows[0] ?? null;
  }
  // Resolves the message's sender endpoint so delivery-state transitions can
  // push a delivery.receipt to the sender via stream.notifyReceipt, without
  // the caller needing to carry the sender endpoint id itself (design §10).
  async lookupMessageSender(messageId, client = this.pool) {
    const result = await client.query('SELECT sender_endpoint_id FROM envelopes WHERE message_id = $1', [messageId]);
    return result.rows[0] ? { endpoint_id: result.rows[0].sender_endpoint_id } : null;
  }
  // Deliveries are inserted `queued` and flip to `delivered` when the
  // recipient polls (listInbox). The accept-time receipt frame reads this.
  get initialDeliveryState() { return 'queued'; }
  // One row per delivery for a message. Ordered so two reads of the same
  // message return the same order: `queued_at`, then recipient endpoint.
  async listReceiptsForMessage(messageId, client = this.pool) {
    const result = await client.query(
      'SELECT * FROM deliveries WHERE message_id = $1 ORDER BY queued_at, recipient_endpoint_id',
      [messageId]
    );
    return result.rows;
  }
  async lookupEnvelopeStreamSequence(messageId, client = this.pool) {
    const result = await client.query('SELECT stream_seq AS "streamSeq" FROM envelopes WHERE message_id = $1', [messageId]);
    return result.rows[0]?.streamSeq ?? null;
  }
  async lookupRecipientEndpoint(endpointId, client) {
    if (!client) throw new Error('Recipient lookup requires a transaction client');
    const result = await client.query(
      `SELECT e.endpoint_id, e.owner_id, e.kind, e.status
       FROM endpoints e
       WHERE e.endpoint_id = $1 AND e.status = 'active'
         AND EXISTS (
           SELECT 1 FROM endpoint_keys k
           WHERE k.endpoint_id = e.endpoint_id AND k.status = 'active'
         )`,
      [endpointId]
    );
    return result.rows[0] ?? null;
  }
  async lookupTrustedEndpoint(endpointId, client = this.pool) {
    const e = await client.query(
      `SELECT endpoint_id, owner_id, kind, status FROM endpoints WHERE endpoint_id = $1 AND origin_domain IS NULL`, [endpointId]);
    if (!e.rows[0]) return null;
    const k = await client.query(
      `SELECT key_id, public_key, status, valid_from, valid_until FROM endpoint_keys WHERE endpoint_id = $1`, [endpointId]);
    return {
      ...e.rows[0],
      keys: new Map(k.rows.map((r) => [r.key_id, { ...r, public_key: crypto.createPublicKey({ key: r.public_key, format: 'der', type: 'spki' }) }])),
    };
  }
  // Accept takes FOR SHARE on the sender's endpoints row before any room lock.
  // suspendHuman and revokeEndpoint UPDATE that row, so an accept either holds
  // them off until it commits (suspension's later room scan sees its rows; revoke
  // only orders the commits) or waits for
  // them and then reads the new status. Lock order: humans -> endpoints -> rooms.
  async lockEndpointForShare(client, endpointId) {
    if (client == null) throw new Error('lockEndpointForShare requires transaction client');
    await client.query('SELECT 1 FROM endpoints WHERE endpoint_id = $1 FOR SHARE', [endpointId]);
  }
  async livenessSnapshot({ endpointId }, client = this.pool) {
    const result = await client.query(
      `SELECT e.endpoint_id, e.owner_id, e.kind, e.status AS endpoint_status,
              EXISTS (SELECT 1 FROM endpoint_keys k WHERE k.endpoint_id = e.endpoint_id AND k.status = 'active') AS has_active_key,
              h.status AS human_status
         FROM endpoints e
         LEFT JOIN humans h ON h.human_id = e.owner_id
        WHERE e.endpoint_id = $1 AND e.origin_domain IS NULL`,
      [endpointId]);
    return result.rows[0] ? { ...result.rows[0] } : null;
  }
  // The stream server's per-socket session read (login spec): the same row the
  // cookie authenticator uses, so identity_status and last_seen_at are present.
  async sessionLiveness(sessionId, client = this.pool) {
    return loadSessionRow(this, sessionId, client);
  }
  async loadWrappedSigningKey(keyId, client = this.pool) {
    const result = await client.query('SELECT wrapped_private_key FROM human_signing_keys WHERE key_id = $1', [keyId]);
    return result.rows[0]?.wrapped_private_key ?? null;
  }
  async lookupFloorWardenBot(botId, client = this.pool) {
    const result = await client.query('SELECT bot_id, endpoint_id, display_name, status FROM floor_warden_bots WHERE bot_id = $1', [botId]);
    return result.rows[0] ?? null;
  }
  async insertReplyToken({ tokenId, botId, tokenSha256, status, createdAt, expiresAt }, client = this.pool) {
    await client.query(
      `INSERT INTO floor_warden_reply_tokens (token_id, bot_id, token_sha256, status, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [tokenId, botId, tokenSha256, status, createdAt instanceof Date ? createdAt.toISOString() : new Date(createdAt).toISOString(), expiresAt == null ? null : (expiresAt instanceof Date ? expiresAt.toISOString() : new Date(expiresAt).toISOString())],
    );
  }
  async lookupReplyTokenByHash(tokenSha256, client = this.pool) {
    const result = await client.query('SELECT token_id, bot_id, token_sha256, status, created_at, expires_at, last_used_at, revoked_at FROM floor_warden_reply_tokens WHERE token_sha256 = $1', [tokenSha256]);
    return result.rows[0] ?? null;
  }
  async retireActiveReplyTokens(botId, expiresAt, client = this.pool) {
    const result = await client.query(
      `UPDATE floor_warden_reply_tokens SET status = 'retired', expires_at = $2
       WHERE bot_id = $1 AND status = 'active'`,
      [botId, expiresAt instanceof Date ? expiresAt.toISOString() : new Date(expiresAt).toISOString()],
    );
    return result.rowCount;
  }
  async revokeReplyToken(tokenId, now, client = this.pool) {
    const result = await client.query(
      `UPDATE floor_warden_reply_tokens SET status = 'revoked', revoked_at = $2
       WHERE token_id = $1 AND status <> 'revoked'`,
      [tokenId, now instanceof Date ? now.toISOString() : new Date(now).toISOString()],
    );
    return result.rowCount === 1;
  }
  async listReplyTokens(botId, client = this.pool) {
    const result = await client.query(
      `SELECT token_id, bot_id, status, created_at, expires_at, last_used_at, revoked_at
       FROM floor_warden_reply_tokens WHERE bot_id = $1 ORDER BY created_at, token_id`,
      [botId],
    );
    return result.rows;
  }
  async touchReplyTokenLastUsed(tokenId, now, minIntervalMs, client = this.pool) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const result = await client.query(
      `UPDATE floor_warden_reply_tokens SET last_used_at = $2
       WHERE token_id = $1 AND (last_used_at IS NULL OR last_used_at < $2::timestamptz - ($3 * INTERVAL '1 millisecond'))`,
      [tokenId, timestamp, minIntervalMs],
    );
    return result.rowCount === 1;
  }
  async countAcceptedReplies({ botId, since }, client = this.pool) {
    const result = await client.query(
      `SELECT count(*) FROM audit_events
       WHERE event_type = 'room.floor_warden_reply' AND subject_id = $1
         AND outcome = 'accepted' AND created_at >= $2`,
      [botId, since instanceof Date ? since.toISOString() : new Date(since).toISOString()],
    );
    return Number(result.rows[0].count);
  }
  async insertFloorWardenBot(row, client = this.pool) {
    const createdAt = row.created_at ?? new Date();
    try {
      await client.query(
        'INSERT INTO floor_warden_bots (bot_id, endpoint_id, display_name, status, created_at) VALUES ($1,$2,$3,$4,$5)',
        [row.bot_id, row.endpoint_id, row.display_name, row.status, createdAt instanceof Date ? createdAt.toISOString() : new Date(createdAt).toISOString()],
      );
    } catch (error) {
      if (error.code === '23505') throw Object.assign(new Error('A Floor Warden bot with this bot_id or endpoint_id already exists'), { code: 'BOT_EXISTS' });
      throw error;
    }
  }
  async loadWrappedBotSigningKey(keyId, client = this.pool) {
    const result = await client.query('SELECT wrapped_private_key FROM bot_signing_keys WHERE key_id = $1', [keyId]);
    return result.rows[0]?.wrapped_private_key ?? null;
  }
  async insertBotSigningKey({ keyId, wrapped, now = new Date() }, client = this.pool) {
    await client.query(
      'INSERT INTO bot_signing_keys (key_id, wrapped_private_key, created_at) VALUES ($1,$2,$3)',
      [keyId, wrapped, now instanceof Date ? now.toISOString() : new Date(now).toISOString()],
    );
  }
  async listCapRefusedEndpoints(roomId, threadRootId, client = this.pool) {
    const result = await client.query(
      `SELECT i.endpoint_id FROM room_invocations i
         LEFT JOIN room_threads t ON t.room_id = i.room_id AND t.thread_root_id = i.thread_root_id
        WHERE i.room_id = $1 AND i.thread_root_id = $2 AND i.status = 'refused' AND i.reason = 'hop_budget'
          AND (t.last_reset_at IS NULL OR i.created_at > t.last_reset_at)
        GROUP BY i.endpoint_id ORDER BY MIN(i.created_at), i.endpoint_id`,
      [roomId, threadRootId],
    );
    return result.rows.map((r) => r.endpoint_id);
  }
  // No `client = this.pool` default here, unlike the other lookups above --
  // design §3 requires this one to always run on the transaction's client
  // since it takes a row lock; a lock taken on a throwaway pool connection
  // outside the transaction would be meaningless and immediately released.
  async lookupActiveCapabilityGrants(endpointId, now, client) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const result = await client.query(
      'SELECT capability, scope FROM capability_grants WHERE granted_to = $1 AND expires_at > $2 AND revoked_at IS NULL FOR UPDATE',
      [endpointId, timestamp]
    );
    return result.rows;
  }
  async registerHumanCredential({ humanId, endpointId, credentialId, type = 'webauthn', publicKey, algorithm, coseKey, now = new Date() } = {}) {
    if (type !== 'webauthn' || !humanId || !endpointId || !credentialId || !publicKey) throw Object.assign(new Error('Endpoint-bound WebAuthn credential is required'), { code: 'INVALID_ATTESTATION' });
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const result = await this.pool.query(
      `INSERT INTO human_credentials (credential_id, human_id, endpoint_id, type, public_key, status, valid_from, created_at)
       SELECT $1, h.human_id, $6, $2, $3, 'active', $4, $4
       FROM humans h JOIN endpoints e ON e.owner_id = h.human_id
       WHERE h.human_id = $5 AND e.endpoint_id = $6 AND h.status = 'active' AND e.status = 'active'
       RETURNING credential_id, human_id, type, status, valid_from, created_at`,
      [credentialId, type, publicKey, timestamp, humanId, endpointId]
    );
    if (!result.rows[0]) throw Object.assign(new Error('Human is not active or credential already exists'), { code: 'CREDENTIAL_UNAVAILABLE' });
    return { ...result.rows[0], algorithm: algorithm ?? null, coseKey: coseKey ?? null };
  }
  async lookupHumanCredential(credentialId, endpointId) {
    const result = await this.pool.query(
      `SELECT c.credential_id, c.human_id, c.type, c.public_key, c.status,
              c.valid_from, c.valid_until, c.endpoint_id, h.status AS human_status
       FROM human_credentials c JOIN humans h ON h.human_id = c.human_id
       WHERE c.credential_id = $1 AND c.endpoint_id = $2`, [credentialId, endpointId]
    );
    const row = result.rows[0];
    return row ? { credentialId: row.credential_id, humanId: row.human_id, endpointId: row.endpoint_id, type: row.type, publicKey: row.public_key, status: row.status, humanStatus: row.human_status, validFrom: row.valid_from, validUntil: row.valid_until } : null;
  }

  // onChange(client, challenge) runs inside the insert's transaction, before
  // commit; a throw rolls the insert back (rooms #269 signed hold events).
  async createApprovalChallenge(challenge, { onChange = null, now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const insert = async (client) => {
      const result = await client.query(
        `INSERT INTO approval_challenges (challenge_id, endpoint_id, action_hash, webauthn_challenge, callback_url, token_hash, status, created_at, expires_at, conversation_id, message_id, capabilities, envelope)
         VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8, $9, $10, $11, $12)
         RETURNING challenge_id, endpoint_id, action_hash, webauthn_challenge, callback_url, status, created_at, expires_at, conversation_id, message_id, capabilities`,
        [challenge.id, challenge.endpointId, challenge.actionHash, challenge.webauthnChallenge, challenge.callbackUrl, crypto.createHash('sha256').update(challenge.token).digest('hex'), timestamp, challenge.expiresAt,
          challenge.envelope ? challenge.conversationId : null, challenge.envelope ? challenge.messageId : null, challenge.envelope ? challenge.capabilities : null, challenge.envelope ? JSON.stringify(challenge.envelope) : null]
      );
      if (onChange) await onChange(client, approvalHookChallenge(result.rows[0]));
      return result.rows[0];
    };
    return onChange ? this.withTransaction(insert) : insert(this.pool);
  }

  async countPendingApprovalChallenges({ now = new Date() } = {}) {
    const result = await this.pool.query(
      "SELECT count(*)::int AS pending FROM approval_challenges WHERE status IN ('pending', 'consuming') AND expires_at > $1",
      [new Date(now).toISOString()]
    );
    return result.rows[0].pending;
  }

  async getApprovalChallenge(challengeId) {
    const result = await this.pool.query('SELECT * FROM approval_challenges WHERE challenge_id = $1', [challengeId]);
    const row = result.rows[0];
    return row ? { id: row.challenge_id, endpointId: row.endpoint_id, actionHash: row.action_hash, webauthnChallenge: row.webauthn_challenge, callbackUrl: row.callback_url, expiresAt: row.expires_at, used: row.status === 'consumed' || row.status === 'cancelled', consuming: row.status === 'consuming', status: row.status, ...(row.envelope ? { conversationId: row.conversation_id, messageId: row.message_id, capabilities: row.capabilities, envelope: row.envelope } : {}) } : null;
  }

  async listApprovalChallengesForConversation(conversationId) {
    const result = await this.pool.query(
      `SELECT ac.challenge_id, ac.endpoint_id, ac.action_hash, ac.expires_at, ac.capabilities, ac.envelope,
              ac.status, ac.created_at, ad.status AS decision_status, ad.expires_at AS decision_expires_at
         FROM approval_challenges ac
         LEFT JOIN LATERAL (
           SELECT status, expires_at FROM approval_decisions WHERE nonce = ac.challenge_id
           ORDER BY created_at DESC LIMIT 1
         ) ad ON true
        WHERE ac.conversation_id = $1 AND ac.envelope IS NOT NULL
        ORDER BY ac.created_at, ac.challenge_id`, [conversationId]);
    return result.rows.map((row) => ({
      id: row.challenge_id, endpointId: row.endpoint_id, actionHash: row.action_hash,
      expiresAt: row.expires_at, capabilities: row.capabilities,
      envelope: typeof row.envelope === 'string' ? JSON.parse(row.envelope) : row.envelope,
      status: row.status, decisionStatus: row.decision_status ?? null,
      decisionExpiresAt: row.decision_expires_at ?? null, createdAt: row.created_at,
    }));
  }

  async listPendingRoomApprovals(conversationId, now) {
    const result = await this.pool.query(
      `SELECT ac.challenge_id, ac.message_id, ac.capabilities, ac.created_at, ac.expires_at,
              ac.endpoint_id AS sender_endpoint_id,
              COALESCE(NULLIF(e.display_name, ''), e.endpoint_id) AS sender_name,
              e.owner_id AS approver_id,
              COALESCE((
                SELECT NULLIF(human_endpoint.display_name, '') FROM endpoints human_endpoint
                WHERE human_endpoint.owner_id = e.owner_id AND human_endpoint.kind = 'human'
                  AND human_endpoint.status = 'active' AND human_endpoint.display_name <> ''
                ORDER BY human_endpoint.created_at, human_endpoint.endpoint_id LIMIT 1
              ), e.owner_id) AS approver_name
         FROM approval_challenges ac
         JOIN endpoints e ON e.endpoint_id = ac.endpoint_id AND e.status = 'active'
         JOIN humans h ON h.human_id = e.owner_id AND h.status = 'active'
         JOIN conversation_members m ON m.conversation_id = ac.conversation_id
           AND m.endpoint_id = ac.endpoint_id AND m.removed_at IS NULL
        WHERE ac.conversation_id = $1 AND ac.status = 'pending' AND ac.expires_at > $2
          AND ac.envelope IS NOT NULL
        ORDER BY ac.created_at, ac.challenge_id`, [conversationId, now]);
    return result.rows;
  }

  async getApprovalChallengeForMessage(conversationId, messageId) {
    const result = await this.pool.query(
      `SELECT challenge_id, endpoint_id, action_hash, expires_at, capabilities, envelope
         FROM approval_challenges WHERE conversation_id = $1 AND message_id = $2 AND envelope IS NOT NULL
        ORDER BY created_at DESC LIMIT 1`, [conversationId, messageId]);
    const row = result.rows[0];
    return row ? { id: row.challenge_id, endpointId: row.endpoint_id, actionHash: row.action_hash, expiresAt: row.expires_at, capabilities: row.capabilities, envelope: typeof row.envelope === 'string' ? JSON.parse(row.envelope) : row.envelope } : null;
  }

  async cancelApprovalChallenge({ challengeId, endpointId, now = new Date(), onChange = null } = {}) {
    return this.withTransaction(async (client) => {
      const locked = await client.query('SELECT * FROM approval_challenges WHERE challenge_id = $1 FOR UPDATE', [challengeId]);
      const challenge = locked.rows[0];
      if (!challenge || challenge.endpoint_id !== endpointId) {
        throw Object.assign(new Error('Approval challenge not found'), { code: 'APPROVAL_CHALLENGE_NOT_FOUND' });
      }
      if (challenge.status === 'consumed') {
        const stored = await client.query(
          `SELECT decision_id, action_hash, status, created_at, expires_at
             FROM approval_decisions
            WHERE nonce = $1
            LIMIT 1`,
          [challengeId],
        );
        if (stored.rows[0]?.status === 'consumed') {
          throw Object.assign(new Error('Approval decision was already consumed by envelope acceptance'), {
            code: 'APPROVAL_ALREADY_CONSUMED',
            storedResult: stored.rows[0],
          });
        }
        await client.query(`UPDATE approval_challenges SET status = 'cancelled' WHERE challenge_id = $1`, [challengeId]);
        const revoked = await client.query(
          `UPDATE approval_decisions
              SET status = 'revoked'
            WHERE endpoint_id = $1
              AND action_hash = ANY($2::text[])
              AND status = 'approved'
            RETURNING decision_id`,
          [endpointId, actionHashCandidates(challenge.action_hash)],
        );
        if (onChange) await onChange(client, approvalHookChallenge(challenge));
        return { challengeId, status: 'cancelled', revokedDecisionCount: revoked.rowCount, duplicate: false };
      }
      if (challenge.status === 'cancelled') {
        return { challengeId, status: 'cancelled', revokedDecisionCount: 0, duplicate: true };
      }
      if (challenge.status !== 'pending') {
        throw Object.assign(new Error('Approval challenge is no longer pending'), { code: 'APPROVAL_EXPIRED' });
      }
      await client.query(`UPDATE approval_challenges SET status = 'cancelled' WHERE challenge_id = $1`, [challengeId]);
      const revoked = await client.query(
        `UPDATE approval_decisions
            SET status = 'revoked'
          WHERE endpoint_id = $1
            AND action_hash = ANY($2::text[])
            AND status = 'approved'
          RETURNING decision_id`,
        [endpointId, actionHashCandidates(challenge.action_hash)],
      );
      if (onChange) await onChange(client, approvalHookChallenge(challenge));
      return { challengeId, status: 'cancelled', revokedDecisionCount: revoked.rowCount, duplicate: false };
    });
  }

  async finalizeApprovalDecision({ challengeId, humanId, credentialId, endpointId, now = new Date(), onChange = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const locked = await client.query('SELECT * FROM approval_challenges WHERE challenge_id = $1 FOR UPDATE', [challengeId]);
      const challenge = locked.rows[0];
      if (!challenge || challenge.status !== 'pending' || challenge.endpoint_id !== endpointId || new Date(challenge.expires_at) <= new Date(timestamp)) {
        if (challenge?.status === 'cancelled') throw Object.assign(new Error('Approval challenge was cancelled'), { code: 'APPROVAL_CANCELLED' });
        throw Object.assign(new Error('Approval challenge expired or already consumed'), { code: 'APPROVAL_EXPIRED' });
      }
      await client.query(`UPDATE approval_challenges SET status = 'consumed', consumed_at = $2 WHERE challenge_id = $1`, [challengeId, timestamp]);
      const decision = await client.query(
        `INSERT INTO approval_decisions (decision_id, human_id, credential_id, endpoint_id, action_hash, action_hash_algorithm, target, context_refs, scope, contract_version, nonce, status, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, 'sha256', '{}', '[]', 'approval', 'sigil/1', $6, 'approved', $7, $8)
         RETURNING decision_id, action_hash, status, created_at, expires_at`,
        [`decision_${crypto.randomUUID()}`, humanId, credentialId, endpointId, challenge.action_hash, challenge.challenge_id, timestamp, challenge.expires_at]
      );
      if (onChange) await onChange(client, approvalHookChallenge(challenge));
      return decision.rows[0];
    });
  }

  // Rooms #269 expiry sweep: moves due room challenges from 'pending' to
  // 'expired', one row per transaction, and runs onChange before each commit.
  // The status change is the once-only marker; SKIP LOCKED lets concurrent
  // passes split the work instead of both handling one row. A row whose hook
  // throws is rolled back, skipped for the rest of this pass and retried on
  // the next one.
  async expireRoomApprovalChallenges({ now = new Date(), limit = 100, onChange = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const skipped = [];
    let expired = 0;
    let failed = 0;
    while (expired + failed < limit) {
      let claimed = null;
      try {
        claimed = await this.withTransaction(async (client) => {
          const due = await client.query(
            `SELECT * FROM approval_challenges
              WHERE status = 'pending' AND expires_at <= $1 AND envelope IS NOT NULL
                AND NOT (challenge_id = ANY($2::text[]))
              ORDER BY expires_at, challenge_id
              LIMIT 1
              FOR UPDATE SKIP LOCKED`, [timestamp, skipped]);
          const row = due.rows[0];
          if (!row) return null;
          await client.query(`UPDATE approval_challenges SET status = 'expired' WHERE challenge_id = $1`, [row.challenge_id]);
          if (onChange) {
            try { await onChange(client, approvalHookChallenge(row)); } catch (error) { throw Object.assign(error, { expiryChallengeId: row.challenge_id }); }
          }
          return row;
        });
      } catch (error) {
        if (!error.expiryChallengeId) throw error;
        skipped.push(error.expiryChallengeId);
        failed += 1;
        continue;
      }
      if (!claimed) break;
      expired += 1;
    }
    return { expired, failed };
  }
  // Atomically claims a decision for use in the accept-envelope transaction
  // (design §9): a 'high'-risk-capability envelope may be accepted only if
  // an 'approved', unexpired decision exists for this exact
  // (endpoint_id, action_hash) pair, and the UPDATE...RETURNING here both
  // checks and consumes it in one statement -- single-use, matching the
  // approval_decisions schema comment (003_plugin_connector_auth.sql) and
  // closing the race two concurrent envelopes reusing the same decision
  // would otherwise have. Returns null (never throws) on no match, so the
  // caller fails closed with APPROVAL_REQUIRED rather than distinguishing
  // "never approved" from "already consumed" -- both mean the same thing to
  // this specific delivery attempt.
  // Devin review, PR #6: (endpoint_id, action_hash) is not unique -- separate
  // completed ceremonies can leave multiple 'approved' rows matching the same
  // envelope -- so a bare UPDATE...WHERE...RETURNING would mark every one of
  // them 'consumed' for a single envelope instead of exactly one. The CTE
  // picks one deterministic row (oldest first) with FOR UPDATE SKIP LOCKED --
  // two concurrent callers racing the same candidate set each land on a
  // different unlocked row instead of blocking or double-claiming one -- and
  // the outer UPDATE touches only that row. The candidate set also excludes
  // a decision whose approving human or credential has since been revoked,
  // so a revocation takes effect immediately even against a not-yet-expired,
  // still-'approved' decision.
  async consumeApprovalDecision({ endpointId, actionHash, now = new Date(), client = this.pool } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const candidates = actionHashCandidates(actionHash);
    await client.query(
      `SELECT challenge_id
         FROM approval_challenges
        WHERE endpoint_id = $1
          AND action_hash = ANY($2::text[])
        FOR UPDATE`,
      [endpointId, candidates],
    );
    const cancelled = await client.query(
      `SELECT challenge_id
         FROM approval_challenges
        WHERE endpoint_id = $1
          AND action_hash = ANY($2::text[])
          AND status = 'cancelled'
        LIMIT 1`,
      [endpointId, candidates],
    );
    if (cancelled.rows[0]) return null;
    // Accepts both representations validateEnvelope's own (unused-in-practice)
    // requiresApproval/approvedActionHashes hook has always tolerated -- the
    // bare hex digest and the 'sha256:'-prefixed form -- so a decision
    // recorded either way still matches (Devin review, PR #6).
    const result = await client.query(
      `WITH candidate AS (
         SELECT ad.decision_id
           FROM approval_decisions ad
           JOIN humans h ON h.human_id = ad.human_id
           JOIN human_credentials hc ON hc.human_id = ad.human_id AND hc.credential_id = ad.credential_id
          WHERE ad.endpoint_id = $1 AND ad.action_hash = ANY($2::text[]) AND ad.status = 'approved' AND ad.expires_at > $3
            AND h.status = 'active' AND hc.status = 'active'
            AND (hc.valid_until IS NULL OR hc.valid_until > $3)
          ORDER BY ad.created_at ASC, ad.decision_id ASC
          LIMIT 1
          FOR UPDATE OF ad SKIP LOCKED
       )
       UPDATE approval_decisions
          SET status = 'consumed'
        WHERE decision_id = (SELECT decision_id FROM candidate)
        RETURNING decision_id, action_hash, status`,
      [endpointId, candidates, timestamp]
    );
    return result.rows[0] ?? null;
  }

  async listInbox(endpointId, since = '', viewerOwnerId = null) {
    // The final SELECT deliberately never re-reads `deliveries` by id: a data-modifying
    // CTE in the same statement is not visible to sibling scans of the same table (they
    // run against the pre-update snapshot), so every column the caller needs is carried
    // straight out of `candidate` instead of joined back in post-update.
    const result = await this.pool.query(
      `WITH candidate AS (
         SELECT delivery_id, message_id, recipient_endpoint_id, queued_at FROM deliveries
         WHERE recipient_endpoint_id = $1 AND state IN ('queued', 'delivered') AND ($2 = '' OR queued_at > $2::timestamptz)
         ORDER BY queued_at, delivery_id
         FOR UPDATE SKIP LOCKED
       ),
       advanced AS (
         UPDATE deliveries SET state = 'delivered', delivered_at = NOW(), updated_at = NOW()
         WHERE delivery_id IN (SELECT delivery_id FROM candidate) AND state = 'queued'
         RETURNING delivery_id
       )
       SELECT c.delivery_id, c.message_id, c.recipient_endpoint_id, c.queued_at,
              e.protocol, e.message_type, e.body, e.context_refs, e.capabilities, e.correlation_id,
              e.sender_endpoint_id, e.sender_owner_id, e.recipient_endpoint_id AS env_recipient,
              e.conversation_id, e.idempotency_key, e.signature_algorithm, e.signature_key_id,
              e.signature_value, e.expires_at, e.created_at, e.stream_seq AS "streamSeq",
              (ea.acknowledged_endpoint_id IS NULL) AS sender_unverified,
              (c.delivery_id IN (SELECT delivery_id FROM advanced)) AS flipped
       FROM candidate c
       JOIN envelopes e ON e.message_id = c.message_id
       LEFT JOIN endpoint_acknowledgements ea ON ea.acknowledged_endpoint_id = e.sender_endpoint_id AND ea.viewer_owner_id = $3
       ORDER BY c.queued_at, c.delivery_id`, [endpointId, since, viewerOwnerId]
    );
    return result.rows.map((row) => ({
      delivery_id: row.delivery_id,
      flipped: row.flipped === true,
      message_id: row.message_id,
      queued_at: row.queued_at instanceof Date ? row.queued_at.toISOString() : row.queued_at,
      streamSeq: row.streamSeq,
      sender_unverified: row.sender_unverified,
      envelope: {
        protocol: row.protocol,
        message_id: row.message_id,
        conversation_id: row.conversation_id,
        message_type: row.message_type,
        sender: {
          endpoint_id: row.sender_endpoint_id,
          owner_id: row.sender_owner_id,
        },
        recipient: row.env_recipient ? {
          endpoint_id: row.env_recipient,
        } : undefined,
        body: typeof row.body === 'string' ? JSON.parse(row.body) : row.body,
        context_refs: row.context_refs ?? [],
        capabilities: row.capabilities ?? [],
        correlation_id: row.correlation_id,
        idempotency_key: row.idempotency_key,
        created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
        expires_at: row.expires_at instanceof Date ? row.expires_at.toISOString() : row.expires_at,
        signature: {
          algorithm: row.signature_algorithm,
          key_id: row.signature_key_id,
          value: row.signature_value,
        },
      }
    }));
  }
  async acknowledgeEndpoint({ viewerOwnerId, acknowledgedEndpointId, now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const result = await client.query(`INSERT INTO endpoint_acknowledgements (viewer_owner_id, acknowledged_endpoint_id, acknowledged_at) VALUES ($1,$2,$3) ON CONFLICT (viewer_owner_id, acknowledged_endpoint_id) DO UPDATE SET acknowledged_at = $3 RETURNING *`, [viewerOwnerId, acknowledgedEndpointId, timestamp]);
      await client.query(`INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, object_type, object_id, outcome, created_at) VALUES ($1,'endpoint_acknowledgement.created',$2,$3,'endpoint',$2,'success',$4)`, [`audit_${crypto.randomUUID()}`, acknowledgedEndpointId, viewerOwnerId, timestamp]);
      return result.rows[0];
    });
  }
  async createEndpointWithAudit({ endpointId, ownerId, installationId, runtime, displayName, keyId, publicKey, kind, now = new Date() } = {}) {
    if (!ENDPOINT_KINDS.has(kind)) throw Object.assign(new Error('kind must be human, agent, or system'), { code: 'INVALID_KIND' });
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => { try {
      const endpoint = await client.query(`INSERT INTO endpoints (endpoint_id, owner_id, runtime, kind, installation_id, display_name, status, created_at) VALUES ($1,$2,$3,$4,$5,$6,'active',$7) RETURNING *`, [endpointId, ownerId, runtime, kind, installationId, displayName, timestamp]);
      await client.query(`INSERT INTO endpoint_keys (key_id, endpoint_id, algorithm, public_key, status, valid_from) VALUES ($1,$2,'Ed25519',$3,'active',$4)`, [keyId, endpointId, publicKey, timestamp]);
      await client.query(`INSERT INTO audit_events (event_id,event_type,subject_id,actor_id,object_type,object_id,outcome,created_at) VALUES ($1,'endpoint.created',$2,$3,'endpoint',$2,'success',$4)`, [`audit_${crypto.randomUUID()}`, endpointId, ownerId, timestamp]);
      return endpoint.rows[0];
    } catch (error) { if (error.code === '23505' && error.constraint === 'endpoints_owner_display_name_idx') throw Object.assign(new Error('An endpoint with this display name already exists for this owner'), { code: 'DISPLAY_NAME_COLLISION' }); throw error; } });
  }
  // Idempotent: registers the relay's room-event signing identity. public_key is
  // SPKI DER, the same encoding createEndpointWithAudit and `sigil init` store.
  async ensureRoomSystemEndpoint({ identity, now = new Date() }) {
    const timestamp = (now instanceof Date ? now : new Date(now)).toISOString();
    const publicKey = identityKeys(identity).publicKey.export({ type: 'spki', format: 'der' });
    await this.withTransaction(async (client) => {
      await client.query(`INSERT INTO humans (human_id, status, created_at) VALUES ($1, 'active', $2) ON CONFLICT (human_id) DO NOTHING`, [identity.owner_id, timestamp]);
      await client.query(
        `INSERT INTO endpoints (endpoint_id, owner_id, runtime, kind, installation_id, display_name, status, created_at)
         VALUES ($1, $2, 'relay', 'system', 'relay_system', 'Relay system', 'active', $3) ON CONFLICT (endpoint_id) DO NOTHING`,
        [identity.endpoint_id, identity.owner_id, timestamp],
      );
      // Same reason as the key check below: a pre-existing endpoint row owned by
      // someone else must not be adopted as the relay system endpoint.
      const ownerRow = await client.query(`SELECT owner_id FROM endpoints WHERE endpoint_id = $1`, [identity.endpoint_id]);
      if (ownerRow.rows[0]?.owner_id !== identity.owner_id) {
        throw Object.assign(new Error(`endpoint "${identity.endpoint_id}" is already registered to a different owner`), { code: 'ROOM_SYSTEM_OWNER_MISMATCH' });
      }
      // One active key per endpoint (endpoint_keys_one_active_idx): a different
      // active key is rejected here, before any insert, so the mismatch code wins
      // over the index's 23505. Rotation is a deliberate later operation.
      const otherActive = await client.query(`SELECT key_id FROM endpoint_keys WHERE endpoint_id = $1 AND status = 'active' AND key_id <> $2`, [identity.endpoint_id, identity.key_id]);
      if (otherActive.rows.length > 0) {
        throw Object.assign(new Error(`endpoint "${identity.endpoint_id}" already has a different active key`), { code: 'ROOM_SYSTEM_KEY_MISMATCH' });
      }
      await client.query(
        `INSERT INTO endpoint_keys (key_id, endpoint_id, algorithm, public_key, status, valid_from)
         VALUES ($1, $2, 'Ed25519', $3, 'active', $4) ON CONFLICT (key_id) DO NOTHING`,
        [identity.key_id, identity.endpoint_id, publicKey, timestamp],
      );
      // ON CONFLICT DO NOTHING hides a pre-existing row that differs from the
      // identity, which would leave the relay signing under an unregistered key.
      const stored = await client.query(`SELECT endpoint_id, public_key FROM endpoint_keys WHERE key_id = $1`, [identity.key_id]);
      const row = stored.rows[0];
      if (!row || row.endpoint_id !== identity.endpoint_id || !Buffer.from(row.public_key).equals(Buffer.from(publicKey))) {
        throw Object.assign(new Error(`room system key "${identity.key_id}" is already registered with a different endpoint or key`), { code: 'ROOM_SYSTEM_KEY_MISMATCH' });
      }
    });
  }
  async createDirectoryInvite({ issuerEndpointId, issuerHumanId, expiresAt, homeRelay, now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const { code, codeHash } = generateInviteCode();
    const inviteId = `invite_${crypto.randomUUID()}`;
    // expiresAt is optional at the repository layer -- boundedDirectoryExpiry
    // (Task 2, auth-policy.mjs) supplies and validates the spec §7 [1h, 7d]
    // default/bound so callers (this test, and the HTTP route in Task 7)
    // don't have to compute it themselves.
    const expiry = boundedDirectoryExpiry({ now, expiresAt });
    const result = await this.pool.query(
      `INSERT INTO directory_invites (invite_id, issuer_endpoint_id, issuer_human_id, code_hash, status, expires_at, home_relay, created_at)
       VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7)
       RETURNING invite_id, expires_at`,
      [inviteId, issuerEndpointId, issuerHumanId, codeHash, expiry.toISOString(), homeRelay, timestamp]
    );
    return { invite_id: result.rows[0].invite_id, code, expires_at: result.rows[0].expires_at };
  }
  // Spec §3.1 step 3/4: single generic error for wrong/expired/revoked/
  // unknown code, and an explicit endpoint-ownership check (round 1 review
  // finding) before any code check is treated as successful.
  async redeemDirectoryInvite({ code, redeemerEndpointId, redeemerHumanId, homeRelay, now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    return this.withTransaction(async (client) => {
      const ownership = await client.query('SELECT owner_id FROM endpoints WHERE endpoint_id = $1', [redeemerEndpointId]);
      if (!ownership.rows[0] || ownership.rows[0].owner_id !== redeemerHumanId) {
        throw Object.assign(new Error('Invite code is invalid or expired'), { code: 'INVITE_UNAVAILABLE' });
      }
      const invite = await client.query(
        `SELECT * FROM directory_invites WHERE code_hash = $1 AND status = 'pending' AND expires_at > $2 FOR UPDATE`,
        [codeHash, timestamp]
      );
      if (!invite.rows[0]) throw Object.assign(new Error('Invite code is invalid or expired'), { code: 'INVITE_UNAVAILABLE' });
      const row = invite.rows[0];
      // A human can't link to their own other endpoint via their own invite
      // (directory_links' human_a <> human_b CHECK enforces this at the DB
      // layer too) -- reject before mutating the invite so a self-redeem
      // attempt doesn't burn a code the issuer could otherwise still use.
      if (row.issuer_human_id === redeemerHumanId) {
        throw Object.assign(new Error('Invite code is invalid or expired'), { code: 'INVITE_UNAVAILABLE' });
      }
      await client.query(`UPDATE directory_invites SET status = 'redeemed', redeemed_by_human_id = $1, redeemed_at = $2 WHERE invite_id = $3`, [redeemerHumanId, timestamp, row.invite_id]);
      const [endpointA, endpointB] = [row.issuer_endpoint_id, redeemerEndpointId].sort();
      const [humanA, humanB] = endpointA === row.issuer_endpoint_id ? [row.issuer_human_id, redeemerHumanId] : [redeemerHumanId, row.issuer_human_id];
      const aConfirmedAt = endpointA === row.issuer_endpoint_id ? null : timestamp;
      const bConfirmedAt = endpointA === row.issuer_endpoint_id ? timestamp : null;
      const bConfirmedBy = endpointA === row.issuer_endpoint_id ? redeemerHumanId : null;
      const aConfirmedBy = endpointA === row.issuer_endpoint_id ? null : redeemerHumanId;
      let link;
      try {
        link = await client.query(
          `INSERT INTO directory_links (link_id, endpoint_a, endpoint_b, human_a, human_b, status, initiated_via, source_invite_id, a_confirmed_at, b_confirmed_at, a_confirmed_by, b_confirmed_by, home_relay, created_at)
           VALUES ($1, $2, $3, $4, $5, 'pending', 'invite', $6, $7, $8, $9, $10, $11, $12)
           RETURNING link_id, status`,
          [`link_${crypto.randomUUID()}`, endpointA, endpointB, humanA, humanB, row.invite_id, aConfirmedAt, bConfirmedAt, aConfirmedBy, bConfirmedBy, homeRelay, timestamp]
        );
      } catch (error) {
        if (error.code === '23505') throw Object.assign(new Error('A directory link already exists or is pending between these endpoints'), { code: 'DIRECTORY_LINK_CONFLICT' });
        throw error;
      }
      return { link_id: link.rows[0].link_id, status: link.rows[0].status };
    });
  }
  async createDirectoryMatchRequest({ issuerEndpointId, issuerHumanId, issuer, matchTarget, expiresAt, homeRelay, now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const requestId = `dreq_${crypto.randomUUID()}`;
    // Same [1h, 7d] bound and Date-coercion as createDirectoryInvite's
    // expiresAt handling (boundedDirectoryExpiry's own error message names
    // both invite and match expiry) -- the brief's literal snippet called
    // expiresAt.toISOString() directly, which throws on an undefined/string
    // expiresAt and skips the spec §7 bound entirely.
    const expiry = boundedDirectoryExpiry({ now, expiresAt });
    await this.pool.query(
      `INSERT INTO directory_match_requests (request_id, issuer_endpoint_id, issuer_human_id, issuer, match_target_hash, status, expires_at, home_relay, created_at)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8)`,
      [requestId, issuerEndpointId, issuerHumanId, issuer, hashMatchTarget(matchTarget), expiry.toISOString(), homeRelay, timestamp]
    );
    return { request_id: requestId };
  }
  // Spec §3.2 step 2: single-client row-locking claim, same pattern as
  // lookupActiveCapabilityGrants's FOR UPDATE. SKIP LOCKED (not plain FOR
  // UPDATE) is required here: with plain FOR UPDATE a second concurrent
  // caller would block on the first caller's lock, then -- once the first
  // caller commits and flips the row to 'matched' -- re-evaluate the WHERE
  // clause and see zero pending rows, which is correct but only after an
  // unnecessary wait. SKIP LOCKED instead lets the second caller skip the
  // locked-but-still-pending row immediately and see "no pending row" (and
  // return null) without blocking at all. Only the first caller to reach
  // this transaction for a given pending row wins; a second caller for the
  // same (issuer, target) sees no pending row and gets null, never an
  // error -- the caller maps null to the same generic non-match failure as
  // an invalid invite (spec §3.2 step 4).
  async claimDirectoryMatch({ issuer, matchTarget, matchedHumanId, now = new Date(), client } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const targetHash = hashMatchTarget(matchTarget);
    const run = async (txClient) => {
      const candidate = await txClient.query(
        `SELECT request_id FROM directory_match_requests
         WHERE issuer = $1 AND match_target_hash = $2 AND status = 'pending' AND expires_at > $3
         FOR UPDATE SKIP LOCKED LIMIT 1`,
        [issuer, targetHash, timestamp]
      );
      if (!candidate.rows[0]) return null;
      await txClient.query(`UPDATE directory_match_requests SET status = 'matched', matched_human_id = $1, matched_at = $2 WHERE request_id = $3`, [matchedHumanId, timestamp, candidate.rows[0].request_id]);
      return { request_id: candidate.rows[0].request_id };
    };
    return client ? run(client) : this.withTransaction(run);
  }
  async nominateDirectoryLinkEndpoint({ requestId, nominatedEndpointId, nominatedHumanId, homeRelay, now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const ownership = await client.query('SELECT owner_id FROM endpoints WHERE endpoint_id = $1', [nominatedEndpointId]);
      if (!ownership.rows[0] || ownership.rows[0].owner_id !== nominatedHumanId) {
        throw Object.assign(new Error('Match request is invalid or already consumed'), { code: 'MATCH_UNAVAILABLE' });
      }
      const request = await client.query(`SELECT * FROM directory_match_requests WHERE request_id = $1 AND status = 'matched' AND matched_human_id = $2 FOR UPDATE`, [requestId, nominatedHumanId]);
      if (!request.rows[0]) throw Object.assign(new Error('Match request is invalid or already consumed'), { code: 'MATCH_UNAVAILABLE' });
      const row = request.rows[0];
      // Mirrors redeemDirectoryInvite's human_a <> human_b guard: without
      // this check, a human who matched their own request from a second
      // endpoint they own would hit directory_links' CHECK (human_a <>
      // human_b) constraint on INSERT below and get a raw, unhandled
      // Postgres error instead of the generic application error code.
      // Checked before the request is marked consumed, same as the invite
      // path checks before marking the invite redeemed.
      if (row.issuer_human_id === nominatedHumanId) {
        throw Object.assign(new Error('Match request is invalid or already consumed'), { code: 'MATCH_UNAVAILABLE' });
      }
      await client.query(`UPDATE directory_match_requests SET status = 'consumed', consumed_at = $1 WHERE request_id = $2`, [timestamp, requestId]);
      const [endpointA, endpointB] = [row.issuer_endpoint_id, nominatedEndpointId].sort();
      const [humanA, humanB] = endpointA === row.issuer_endpoint_id ? [row.issuer_human_id, nominatedHumanId] : [nominatedHumanId, row.issuer_human_id];
      let link;
      try {
        link = await client.query(
          `INSERT INTO directory_links (link_id, endpoint_a, endpoint_b, human_a, human_b, status, initiated_via, source_request_id, a_confirmed_at, b_confirmed_at, a_confirmed_by, b_confirmed_by, home_relay, created_at)
           VALUES ($1, $2, $3, $4, $5, 'pending', 'oidc_match', $6, $7, $8, $9, $10, $11, $12)
           RETURNING link_id, status`,
          [`link_${crypto.randomUUID()}`, endpointA, endpointB, humanA, humanB, row.request_id,
            endpointA === row.issuer_endpoint_id ? null : timestamp,
            endpointA === row.issuer_endpoint_id ? timestamp : null,
            endpointA === row.issuer_endpoint_id ? null : nominatedHumanId,
            endpointA === row.issuer_endpoint_id ? nominatedHumanId : null,
            homeRelay, timestamp]
        );
      } catch (error) {
        if (error.code === '23505') throw Object.assign(new Error('A directory link already exists or is pending between these endpoints'), { code: 'DIRECTORY_LINK_CONFLICT' });
        throw error;
      }
      return { link_id: link.rows[0].link_id, status: link.rows[0].status };
    });
  }
  // Confirmation is actor-bound (spec §5): confirmingHumanId must equal
  // human_a or human_b of the row, never inferred from endpoint-key auth.
  async confirmDirectoryLink({ linkId, confirmingHumanId, now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const current = await client.query('SELECT * FROM directory_links WHERE link_id = $1 FOR UPDATE', [linkId]);
      if (!current.rows[0]) throw Object.assign(new Error('Directory link not found'), { code: 'LINK_UNAVAILABLE' });
      const row = current.rows[0];
      if (row.status !== 'pending') return { link_id: linkId, status: row.status };
      if (confirmingHumanId !== row.human_a && confirmingHumanId !== row.human_b) {
        throw Object.assign(new Error('Confirming human is not a party to this link'), { code: 'CONFIRMATION_ACTOR_MISMATCH' });
      }
      const isA = confirmingHumanId === row.human_a;
      if (isA && row.a_confirmed_at) return { link_id: linkId, status: row.status };
      if (!isA && row.b_confirmed_at) return { link_id: linkId, status: row.status };
      const otherConfirmed = isA ? row.b_confirmed_at : row.a_confirmed_at;
      const nextStatus = otherConfirmed ? 'active' : 'pending';
      const result = await client.query(
        isA
          ? `UPDATE directory_links SET a_confirmed_at = $1, a_confirmed_by = $2, status = $3 WHERE link_id = $4 RETURNING link_id, status`
          : `UPDATE directory_links SET b_confirmed_at = $1, b_confirmed_by = $2, status = $3 WHERE link_id = $4 RETURNING link_id, status`,
        [timestamp, confirmingHumanId, nextStatus, linkId]
      );
      return result.rows[0];
    });
  }
  // Unilateral (spec §5): either party revokes without the other's consent.
  async revokeDirectoryLink({ linkId, revokingHumanId, now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const current = await client.query('SELECT * FROM directory_links WHERE link_id = $1 FOR UPDATE', [linkId]);
      if (!current.rows[0]) throw Object.assign(new Error('Directory link not found'), { code: 'LINK_UNAVAILABLE' });
      const row = current.rows[0];
      if (row.status === 'revoked') return { link_id: linkId, status: 'revoked', duplicate: true };
      if (revokingHumanId !== row.human_a && revokingHumanId !== row.human_b) {
        throw Object.assign(new Error('Revoking human is not a party to this link'), { code: 'CONFIRMATION_ACTOR_MISMATCH' });
      }
      const result = await client.query(`UPDATE directory_links SET status = 'revoked', revoked_at = $1, revoked_by = $2 WHERE link_id = $3 RETURNING link_id, status`, [timestamp, revokingHumanId, linkId]);
      return { ...result.rows[0], duplicate: false };
    });
  }
  // No `client = this.pool` default -- same reasoning as
  // lookupActiveCapabilityGrants: this participates in accept-envelope's
  // transaction (Task 6) and must run on that transaction's client.
  async lookupActiveDirectoryLink(endpointIdA, endpointIdB, client) {
    const result = await client.query(
      `SELECT link_id, status FROM directory_links
       WHERE status = 'active' AND ((endpoint_a = $1 AND endpoint_b = $2) OR (endpoint_a = $2 AND endpoint_b = $1))`,
      [endpointIdA, endpointIdB]
    );
    return result.rows[0] ?? null;
  }
  async getDelivery(deliveryId, endpointId) {
    const result = await this.pool.query('SELECT * FROM deliveries WHERE delivery_id = $1 AND recipient_endpoint_id = $2', [deliveryId, endpointId]);
    if (!result.rows[0]) throw Object.assign(new Error('Delivery not found'), { code: 'DELIVERY_UNAVAILABLE' });
    return result.rows[0];
  }
  async claimDelivery({ workerId, leaseSeconds = 30, now = new Date() } = {}) {
    return this.withTransaction(async (client) => {
      const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
      const result = await client.query(
        `WITH candidate AS (
           SELECT delivery_id FROM deliveries
           WHERE state = 'queued' AND next_attempt_at <= $1 AND (lease_until IS NULL OR lease_until <= $1)
           ORDER BY next_attempt_at, queued_at, delivery_id
           FOR UPDATE SKIP LOCKED LIMIT 1
         )
         UPDATE deliveries d SET lease_until = $2, lease_owner = $3, updated_at = $1
         FROM candidate c WHERE d.delivery_id = c.delivery_id
         RETURNING d.*`,
        [timestamp, new Date(new Date(timestamp).getTime() + leaseSeconds * 1000).toISOString(), workerId]
      );
      return result.rows[0] ? { ...result.rows[0], worker_id: workerId ?? null } : null;
    });
  }
  async saveDeliveryTransition(deliveryId, next, { workerId, now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const result = await this.pool.query(
      `UPDATE deliveries SET state = $1, attempts = $2, updated_at = $3, next_attempt_at = $4,
       lease_until = NULL, lease_owner = NULL, delivered_at = $5, acknowledged_at = $6, processing_at = $7,
       processed_at = $8, failure_reason = $9 WHERE delivery_id = $10 AND lease_owner = $11 AND lease_until > $12 RETURNING *`,
      [next.state, next.attempts ?? 0, next.updated_at, next.next_attempt_at ?? next.updated_at,
        next.delivered_at ?? null, next.acknowledged_at ?? null, next.processing_at ?? null,
        next.processed_at ?? null, next.failure_reason ?? null, deliveryId, workerId, timestamp]
    );
    if (!result.rows[0]) throw Object.assign(new Error('Delivery lease lost or expired'), { code: 'DELIVERY_LEASE_LOST' });
    return result.rows[0];
  }
  async transitionDelivery(deliveryId, endpointId, state, fields = {}) {
    return this.withTransaction(async (client) => {
      const current = await client.query(
        'SELECT * FROM deliveries WHERE delivery_id = $1 AND recipient_endpoint_id = $2 FOR UPDATE', [deliveryId, endpointId]
      );
      if (!current.rows[0]) throw Object.assign(new Error('Delivery not found'), { code: 'DELIVERY_UNAVAILABLE' });
      const next = fields.next ?? { ...current.rows[0], state };
      const result = await client.query(
        `UPDATE deliveries SET state = $1, attempts = $2, updated_at = $3, delivered_at = $4,
         acknowledged_at = $5, processing_at = $6, processed_at = $7, failure_reason = $8
         WHERE delivery_id = $9 RETURNING *`,
        [next.state, next.attempts ?? current.rows[0].attempts, next.updated_at ?? new Date().toISOString(), next.delivered_at ?? null, next.acknowledged_at ?? null, next.processing_at ?? null, next.processed_at ?? null, next.failure_reason ?? null, deliveryId]
      );
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, endpoint_id, conversation_id, payload, reason, created_at)
         SELECT $1, $2, $3, $4, e.conversation_id, '{}', $5, $6
         FROM deliveries d JOIN envelopes e ON e.message_id = d.message_id WHERE d.delivery_id = $3`,
        [`audit_${crypto.randomUUID()}`, `delivery.${next.state}`, deliveryId, endpointId, next.failure_reason ?? null, next.updated_at ?? new Date().toISOString()]
      );
      return result.rows[0];
    });
  }
  async withTransaction(work) {
    return withTransaction(this.pool, work);
  }
  // Recipient inbox-depth limit (design §18 #23): derived live from
  // non-terminal deliveries rows rather than a separate counter, so it
  // never drifts from the actual outstanding queue.
  async countOpenDeliveries(recipientEndpointId, client) {
    const result = await client.query(
      `SELECT count(*) FROM deliveries WHERE recipient_endpoint_id = $1
       AND state NOT IN ('acknowledged', 'processed', 'delivery_rejected', 'dead_letter')`,
      [recipientEndpointId]
    );
    return Number(result.rows[0].count);
  }
  async reserveRateLimit(scopeKind, scopeId, windowStart, limit, client = this.pool) {
    const result = await client.query(
      `INSERT INTO quota_usage (scope_kind, scope_id, window_start, count) VALUES ($1, $2, $3, 1)
       ON CONFLICT (scope_kind, scope_id, window_start) DO UPDATE SET count = quota_usage.count + 1
       RETURNING count`,
      [scopeKind, scopeId, windowStart]
    );
    const count = result.rows[0].count;
    return { count, allowed: count <= limit };
  }
  async deleteQuotaUsageBefore(cutoff) {
    const result = await this.pool.query('DELETE FROM quota_usage WHERE window_start < $1', [cutoff.toISOString()]);
    return result.rowCount;
  }
  // Federated-inbound shadow registration (design R10). The foreign sender of
  // an accepted federated envelope is not in this relay's humans / endpoints /
  // endpoint_keys, so #insertAcceptedEnvelope's first INSERT
  // (conversations.created_by = sender owner) would raise 23503. Upsert a
  // minimal active shadow identity so the accept transaction completes.
  // endpoints.origin_domain is set only on these rows (NULL for every
  // locally-registered endpoint) so shadow rows stay identifiable and
  // sweepable. The endpoints row's (endpoint_id, owner_id) matches what the
  // envelope INSERT uses for (sender_endpoint_id, sender_owner_id).
  async registerFederatedSender({ endpoint_id, owner_id, key_id, public_key, origin_domain }, client = this.pool) {
    if (client === this.pool) {
      return this.withTransaction((txClient) => this.registerFederatedSender({ endpoint_id, owner_id, key_id, public_key, origin_domain }, txClient));
    }
    const now = new Date().toISOString();
    await client.query(
      `INSERT INTO humans (human_id, status, created_at) VALUES ($1, 'active', $2)
       ON CONFLICT (human_id) DO NOTHING`,
      [owner_id, now]
    );
    await client.query(
      `INSERT INTO endpoints (endpoint_id, owner_id, runtime, kind, installation_id, display_name, status, origin_domain, created_at)
       VALUES ($1, $2, 'federated', 'agent', $3, $1, 'active', $3, $4)
       ON CONFLICT (endpoint_id) DO NOTHING`,
      [endpoint_id, owner_id, origin_domain, now]
    );
    // Fail closed on a cross-endpoint key_id collision. The key_id here is
    // peer-chosen (envelope.signature.key_id). `ON CONFLICT (key_id) DO NOTHING`
    // would silently keep an existing row that belongs to a DIFFERENT
    // endpoint, after which the accepted envelope's signature_key_id FK
    // resolves to the wrong endpoint's key. If a row already exists for this
    // key_id and it is not this shadow sender's own endpoint, reject the
    // whole federated request (outer acceptFederatedEnvelope catch maps an
    // unrecognised code to INVALID_FEDERATION_REQUEST / 400).
    const existingKey = await client.query(
      `SELECT endpoint_id FROM endpoint_keys WHERE key_id = $1`,
      [key_id]
    );
    if (existingKey.rows.length > 0 && existingKey.rows[0].endpoint_id !== endpoint_id) {
      throw Object.assign(
        new Error(`federated sender key_id "${key_id}" already bound to a different endpoint on this relay`),
        { code: 'FEDERATED_KEY_ID_COLLISION' }
      );
    }
    // A key_id already on file for this endpoint (active or retired) is never
    // re-activated, and never retires the endpoint's current key: replaying an
    // old key_id must not displace the newer one.
    if (existingKey.rows.length > 0) return;
    await client.query(
      `UPDATE endpoint_keys SET status = 'retired', valid_until = GREATEST($2::timestamptz, valid_from)
        WHERE endpoint_id = $1 AND status = 'active' AND key_id <> $3`,
      [endpoint_id, now, key_id]
    );
    await client.query(
      `INSERT INTO endpoint_keys (key_id, endpoint_id, algorithm, public_key, status, valid_from)
       VALUES ($1, $2, 'Ed25519', $3, 'active', $4)`,
      [key_id, endpoint_id, public_key, now]
    );
  }
  async rotateEndpointKey({ endpointId, newKey }, client = null) {
    const run = async (tx) => {
      const now = new Date().toISOString();
      await tx.query(
        `UPDATE endpoint_keys SET status = 'retired', valid_until = GREATEST($2::timestamptz, valid_from)
          WHERE endpoint_id = $1 AND status = 'active'`,
        [endpointId, now]
      );
      await tx.query(
        `INSERT INTO endpoint_keys (key_id, endpoint_id, algorithm, public_key, status, valid_from)
         VALUES ($1, $2, 'Ed25519', $3, 'active', $4)`,
        [newKey.key_id, endpointId, newKey.public_key, now]
      );
      return { key_id: newKey.key_id };
    };
    return client ? run(client) : this.withTransaction(run);
  }
  async revokeEndpoint({ endpointId, actorHumanId = null }, client = null) {
    const run = async (tx) => {
      const now = new Date().toISOString();
      const endpoint = await tx.query(
        `UPDATE endpoints SET status = 'revoked', revoked_at = COALESCE(revoked_at, $2) WHERE endpoint_id = $1 RETURNING owner_id`,
        [endpointId, now]
      );
      if (!endpoint.rows[0]) throw Object.assign(new Error(`endpoint "${endpointId}" not found`), { code: 'ENDPOINT_NOT_FOUND' });
      await tx.query(
        `UPDATE endpoint_keys SET status = 'retired', valid_until = GREATEST(COALESCE(valid_until, $2::timestamptz), valid_from)
          WHERE endpoint_id = $1 AND (status <> 'retired' OR valid_until IS NULL)`,
        [endpointId, now]
      );
      await this.recordAuditEvent({
        eventType: 'endpoint.revoked', subjectId: endpointId, actorId: actorHumanId, actorHumanId, endpointId,
        objectType: 'endpoint', objectId: endpointId, outcome: 'success', now, client: tx,
      });
      return { owner_id: endpoint.rows[0].owner_id };
    };
    return client ? run(client) : this.withTransaction(run);
  }
  // Foundation spec, "Suspension". The humans row is the first write: a
  // returning login takes FOR SHARE on it, so a login in flight either commits
  // its session before the sweep below (and is revoked by it) or reads
  // 'suspended'. Only endpoints that are 'active' now are suspended, and they
  // are marked so unsuspend restores exactly those.
  async suspendHuman({ humanId, actorHumanId = null }, client = null) {
    const run = async (tx) => {
      const now = new Date().toISOString();
      const human = await tx.query(
        `UPDATE humans SET status = 'suspended' WHERE human_id = $1 AND status IN ('active', 'suspended') RETURNING human_id`,
        [humanId]
      );
      if (!human.rows[0]) throw await this.#humanStatusError(humanId, tx);
      const endpoints = await tx.query(
        `UPDATE endpoints SET status = 'suspended', suspended_by_human_id = $1
          WHERE owner_id = $1 AND status = 'active' RETURNING endpoint_id`,
        [humanId]
      );
      await tx.query('UPDATE human_sessions SET revoked_at = $2 WHERE human_id = $1 AND revoked_at IS NULL', [humanId, now]);
      // Cancel in-flight work the human started, room by room, through the
      // same subject-scoped path as Stop. Rooms are locked in id order, the
      // rooms row first as on accept.
      const rooms = await tx.query(
        `SELECT DISTINCT room_id FROM room_invocations WHERE subject_human_id = $1 AND status IN ('queued', 'running') ORDER BY room_id`,
        [humanId]
      );
      const invocationIds = [];
      for (const { room_id: roomId } of rooms.rows) {
        await this.lockRoom(tx, roomId);
        const cancelled = await this.cancelRoomInvocations(roomId, { subjectHumanId: humanId, now }, tx);
        invocationIds.push(...cancelled.map((row) => row.invocation_id));
      }
      const endpointIds = endpoints.rows.map((row) => row.endpoint_id);
      await this.recordAuditEvent({
        eventType: 'human.suspended', subjectId: humanId, actorId: actorHumanId, actorHumanId,
        objectType: 'human', objectId: humanId, outcome: 'success',
        payload: { endpoint_ids: endpointIds, invocation_ids: invocationIds }, now, client: tx,
      });
      return { endpoint_ids: endpointIds, invocation_ids: invocationIds };
    };
    return client ? run(client) : this.withTransaction(run);
  }
  // Restores only endpoints this human's suspension flipped and that are
  // still 'suspended'. Revoked sessions stay revoked.
  async unsuspendHuman({ humanId, actorHumanId = null }, client = null) {
    const run = async (tx) => {
      const now = new Date().toISOString();
      const human = await tx.query(
        `UPDATE humans SET status = 'active' WHERE human_id = $1 AND status IN ('active', 'suspended') RETURNING human_id`,
        [humanId]
      );
      if (!human.rows[0]) throw await this.#humanStatusError(humanId, tx);
      const endpoints = await tx.query(
        `UPDATE endpoints SET status = CASE WHEN status = 'suspended' THEN 'active' ELSE status END, suspended_by_human_id = NULL
          WHERE owner_id = $1 AND suspended_by_human_id = $1
          RETURNING endpoint_id, status`,
        [humanId]
      );
      const endpointIds = endpoints.rows.filter((row) => row.status === 'active').map((row) => row.endpoint_id);
      await this.recordAuditEvent({
        eventType: 'human.unsuspended', subjectId: humanId, actorId: actorHumanId, actorHumanId,
        objectType: 'human', objectId: humanId, outcome: 'success', payload: { endpoint_ids: endpointIds }, now, client: tx,
      });
      return { endpoint_ids: endpointIds };
    };
    return client ? run(client) : this.withTransaction(run);
  }
  async #humanStatusError(humanId, client) {
    const { rows } = await client.query('SELECT status FROM humans WHERE human_id = $1', [humanId]);
    return rows[0]
      ? Object.assign(new Error(`human "${humanId}" is ${rows[0].status}`), { code: 'HUMAN_REVOKED' })
      : Object.assign(new Error(`human "${humanId}" not found`), { code: 'HUMAN_NOT_FOUND' });
  }
  async persistAcceptedEnvelope(row, client) {
    if (client) return this.#insertAcceptedEnvelope(row, client);
    try {
      return await this.withTransaction((txClient) => this.#insertAcceptedEnvelope(row, txClient));
    } catch (error) {
      if (error.code === '23505') {
        const existing = await this.lookupIdempotency(row.envelope.sender.endpoint_id, row.envelope.idempotency_key);
        if (existing) return { message_id: existing.message_id, duplicate: true };
      }
      throw error;
    }
  }
  async #insertAcceptedEnvelope(row, client) {
    if (row.roomSeq == null) {
      await client.query(
        `INSERT INTO conversations (conversation_id, kind, created_by, created_at)
         VALUES ($1, 'direct', $2, $3)
         ON CONFLICT (conversation_id) DO NOTHING`,
        [row.envelope.conversation_id, row.envelope.sender.owner_id, row.envelope.created_at]
      );
      // Direct-path auto-membership never applies to a room: a room roster
      // changes only through owner-authorized addRoomMember (defense in
      // depth behind the accept paths' room refusals).
      await client.query(
        `INSERT INTO conversation_members (conversation_id, endpoint_id, role, added_by, added_at)
         SELECT $1, $2, 'member', $3, $4
          WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE conversation_id = $1)
         ON CONFLICT (conversation_id, endpoint_id) DO NOTHING`,
        [row.envelope.conversation_id, row.envelope.sender.endpoint_id, row.envelope.sender.owner_id, row.envelope.created_at]
      );
      if (row.envelope.recipient?.endpoint_id) {
        await client.query(
          `INSERT INTO conversation_members (conversation_id, endpoint_id, role, added_by, added_at)
           SELECT $1, $2, 'member', $3, $4
            WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE conversation_id = $1)
           ON CONFLICT (conversation_id, endpoint_id) DO NOTHING`,
          [row.envelope.conversation_id, row.envelope.recipient.endpoint_id, row.envelope.sender.owner_id, row.envelope.created_at]
        );
      }
    }
    const result = await client.query(
      `INSERT INTO envelopes (message_id, conversation_id, protocol, message_type, sender_endpoint_id, sender_owner_id, recipient_endpoint_id, broadcast_scope, body, context_refs, capabilities, correlation_id, idempotency_key, expires_at, created_at, signature_algorithm, signature_key_id, signature_value, canonical_bytes, action_hash, federation_hop, stream_seq, room_seq, report_post, envelope_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,'accepted') RETURNING message_id`,
      [row.envelope.message_id, row.envelope.conversation_id, row.envelope.protocol, row.envelope.message_type, row.envelope.sender.endpoint_id, row.envelope.sender.owner_id, row.envelope.recipient?.endpoint_id ?? null, row.envelope.broadcast_scope ? JSON.stringify(row.envelope.broadcast_scope) : null, JSON.stringify(row.envelope.body), JSON.stringify(row.envelope.context_refs ?? []), row.envelope.capabilities, row.envelope.correlation_id, row.envelope.idempotency_key, row.envelope.expires_at, row.envelope.created_at, row.envelope.signature.algorithm, row.envelope.signature.key_id, row.envelope.signature.value, row.canonical_bytes ?? null, row.action_hash ?? null, row.federation_hop === true, row.streamSeq ?? null, row.roomSeq ?? null, row.reportPost === true]
    );
    const deliveryId = row.delivery_id ?? `del_${crypto.randomUUID()}`;
    if (row.envelope.recipient?.endpoint_id) {
      await client.query(
        `INSERT INTO deliveries (delivery_id, message_id, recipient_endpoint_id, state, attempts, queued_at, updated_at, next_attempt_at, federation_hop)
         VALUES ($1,$2,$3,'queued',0,$4,$4,$4,$5)`,
        [deliveryId, row.envelope.message_id, row.envelope.recipient.endpoint_id, row.envelope.created_at, row.federation_hop === true]
      );
    }
    let fanout = null;
    if (Array.isArray(row.roomFanout)) {
      fanout = [];
      for (const endpointId of row.roomFanout) {
        const fanoutDeliveryId = `del_${crypto.randomUUID()}`;
        await client.query(
          `INSERT INTO deliveries (delivery_id, message_id, recipient_endpoint_id, state, attempts, queued_at, updated_at, next_attempt_at, federation_hop)
           VALUES ($1,$2,$3,'queued',0,$4,$4,$4,false)`,
          [fanoutDeliveryId, row.envelope.message_id, endpointId, row.envelope.created_at],
        );
        fanout.push({ endpoint_id: endpointId, delivery_id: fanoutDeliveryId });
      }
    }
    await client.query(
      `INSERT INTO idempotency_keys (idempotency_key, endpoint_id, message_id, canonical_hash, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [row.envelope.idempotency_key, row.envelope.sender.endpoint_id, row.envelope.message_id, row.canonical_hash ?? row.action_hash ?? '', row.envelope.created_at, row.envelope.expires_at]
    );
    await client.query(
      `INSERT INTO audit_events (event_id, event_type, subject_id, actor_id, conversation_id, payload, created_at)
       VALUES ($1, 'envelope.accepted', $2, $3, $4, $5, $6)`,
      [`audit_${crypto.randomUUID()}`, row.envelope.message_id, row.envelope.sender.endpoint_id, row.envelope.conversation_id, JSON.stringify({ recipient_endpoint_id: row.envelope.recipient?.endpoint_id ?? null }), row.envelope.created_at]
    );
    return { message_id: result.rows[0].message_id, duplicate: false, delivery_id: row.envelope.recipient?.endpoint_id ? deliveryId : null, ...(fanout ? { fanout } : {}) };
  }
  // Moves every queued or delivered delivery for `endpointId` on a room's
  // messages with room_seq <= upToRoomSeq to acknowledged, writing the same
  // delivery_acknowledgements row and audit event as acknowledgeDelivery.
  // Returns only the rows it moved.
  async acknowledgeRoomDeliveries({ conversationId, endpointId, upToRoomSeq, now = new Date() }) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const { rows } = await client.query(
        `UPDATE deliveries d
            SET state = 'acknowledged', acknowledged_at = $4, updated_at = $4
           FROM envelopes e
          WHERE d.message_id = e.message_id
            AND d.recipient_endpoint_id = $1
            AND e.conversation_id = $2
            AND e.room_seq IS NOT NULL AND e.room_seq <= $3
            AND d.state IN ('queued', 'delivered')
        RETURNING d.delivery_id, d.message_id, e.sender_endpoint_id, e.stream_seq`,
        [endpointId, conversationId, String(upToRoomSeq), timestamp]
      );
      // Set-based on purpose: one ack can move a whole inbox (up to the depth
      // limit), and a statement per row costs a round trip per row.
      if (rows.length > 0) {
        const deliveryIds = rows.map((row) => row.delivery_id);
        await client.query(
          `INSERT INTO delivery_acknowledgements (delivery_id, endpoint_id, acknowledged_at)
           SELECT delivery_id, $2, $3 FROM unnest($1::text[]) AS t(delivery_id)
           ON CONFLICT (delivery_id) DO NOTHING`,
          [deliveryIds, endpointId, timestamp]
        );
        await client.query(
          `INSERT INTO audit_events (event_id, event_type, subject_id, endpoint_id, conversation_id, payload, created_at)
           SELECT event_id, 'delivery.acknowledged', delivery_id, $3, $4, '{}', $5
             FROM unnest($1::text[], $2::text[]) AS t(event_id, delivery_id)`,
          [deliveryIds.map(() => `audit_${crypto.randomUUID()}`), deliveryIds, endpointId, conversationId, timestamp]
        );
      }
      // sender_endpoint_id and streamSeq let the route send receipts without
      // looking each message up again.
      return rows.map((row) => ({ delivery_id: row.delivery_id, message_id: row.message_id, sender_endpoint_id: row.sender_endpoint_id, streamSeq: row.stream_seq, state: 'acknowledged' }));
    });
  }
  // The caller's read cursor: the highest room_seq among its acknowledged deliveries in
  // the room, or 0 when none. It under-reports (never over-reports) when the top rows are
  // the caller's own messages or deliveries skipped for inbox depth, so a row it covers is
  // always one the caller read.
  async getRoomReadCursor({ conversationId, endpointId }) {
    const { rows } = await this.pool.query(
      `SELECT COALESCE(MAX(e.room_seq), 0) AS up_to_room_seq
         FROM deliveries d
         JOIN envelopes e ON e.message_id = d.message_id
        WHERE d.recipient_endpoint_id = $1
          AND e.conversation_id = $2
          AND e.room_seq IS NOT NULL
          AND d.acknowledged_at IS NOT NULL`,
      [endpointId, conversationId]
    );
    return BigInt(rows[0]?.up_to_room_seq ?? 0);
  }
  async acknowledgeDelivery({ deliveryId, endpointId, now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const inserted = await client.query(
        `INSERT INTO delivery_acknowledgements (delivery_id, endpoint_id, acknowledged_at)
         VALUES ($1, $2, $3) ON CONFLICT (delivery_id) DO NOTHING RETURNING delivery_id`,
        [deliveryId, endpointId, timestamp]
      );
      if (!inserted.rows[0]) {
        const existing = await client.query(
          'SELECT delivery_id, endpoint_id, acknowledged_at FROM delivery_acknowledgements WHERE delivery_id = $1',
          [deliveryId]
        );
        const receipt = existing.rows[0];
        if (!receipt) throw Object.assign(new Error('Delivery not found'), { code: 'DELIVERY_UNAVAILABLE' });
        if (receipt.endpoint_id !== endpointId) throw Object.assign(new Error('Delivery already acknowledged by a different endpoint'), { code: 'DELIVERY_UNAVAILABLE' });
        return { delivery_id: deliveryId, duplicate: true, acknowledged_at: receipt.acknowledged_at };
      }
      const current = await client.query('SELECT * FROM deliveries WHERE delivery_id = $1 AND recipient_endpoint_id = $2 FOR UPDATE', [deliveryId, endpointId]);
      if (!current.rows[0]) throw Object.assign(new Error('Delivery not found'), { code: 'DELIVERY_UNAVAILABLE' });
      if (current.rows[0].state !== 'acknowledged' && !canTransition(current.rows[0].state, 'acknowledged')) {
        throw Object.assign(new Error(`Invalid delivery transition: ${current.rows[0].state} -> acknowledged`), { code: 'INVALID_STATE_TRANSITION' });
      }
      const result = await client.query(
        `UPDATE deliveries SET state = 'acknowledged', updated_at = $1, acknowledged_at = $1 WHERE delivery_id = $2 RETURNING *`,
        [timestamp, deliveryId]
      );
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, endpoint_id, conversation_id, payload, created_at)
         SELECT $1, $2, $3, $4, e.conversation_id, '{}', $5
         FROM deliveries d JOIN envelopes e ON e.message_id = d.message_id WHERE d.delivery_id = $3`,
        [`audit_${crypto.randomUUID()}`, 'delivery.acknowledged', deliveryId, endpointId, timestamp]
      );
      return { delivery_id: deliveryId, duplicate: false, delivery: result.rows[0] };
    });
  }
  async createOidcIdentity({ issuer, subject, humanId, status = 'active', now = new Date(), client = this.pool, verifiedVia = null, endpointId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const result = await client.query(
      `INSERT INTO oidc_identities (issuer, subject, human_id, status, created_at, verified_via, endpoint_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING issuer, subject, human_id, status, created_at, verified_via, endpoint_id`,
      [issuer, subject, humanId, status, timestamp, verifiedVia, endpointId]
    );
    return result.rows[0];
  }
  async lookupOidcIdentity(issuer, subject) {
    const result = await this.pool.query(
      'SELECT issuer, subject, human_id, status, created_at FROM oidc_identities WHERE issuer = $1 AND subject = $2',
      [issuer, subject]
    );
    return result.rows[0] ?? null;
  }
  async revokeOidcIdentity(issuer, subject, { now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const updated = await this.pool.query(
      `UPDATE oidc_identities SET status = 'revoked' WHERE issuer = $1 AND subject = $2 AND status <> 'revoked'
       RETURNING issuer, subject, human_id, status, created_at`,
      [issuer, subject]
    );
    if (updated.rows[0]) return { ...updated.rows[0], duplicate: false };
    const existing = await this.lookupOidcIdentity(issuer, subject);
    if (!existing) throw Object.assign(new Error('OIDC identity not found'), { code: 'IDENTITY_UNAVAILABLE' });
    return { ...existing, duplicate: true };
  }
  async linkAccount({ linkId, humanId, issuer, subject, nonceHash = null, stateHash = null, issuedAt = null, expiresAt = null, now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    if (!nonceHash || !stateHash || !issuedAt || !expiresAt) throw Object.assign(new Error('Account-link ceremony is required'), { code: 'ACCOUNT_LINK_CEREMONY_REQUIRED' });
    const result = await this.pool.query(
      `INSERT INTO account_links (link_id, human_id, issuer, subject, nonce_hash, state_hash, issued_at, expires_at, consumed_at, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', $9) RETURNING link_id, human_id, issuer, subject, nonce_hash, state_hash, issued_at, expires_at, consumed_at, status, created_at`,
      [linkId, humanId, issuer, subject, nonceHash, stateHash, new Date(issuedAt).toISOString(), new Date(expiresAt).toISOString(), timestamp]
    );
    return result.rows[0];
  }
  async unlinkAccount(linkId, { now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const current = await client.query('SELECT * FROM account_links WHERE link_id = $1 FOR UPDATE', [linkId]);
      const link = current.rows[0];
      if (!link) throw Object.assign(new Error('Account link not found'), { code: 'LINK_UNAVAILABLE' });
      if (link.status === 'unlinked') return { ...link, duplicate: true };
      const remaining = await client.query(
        `SELECT
           (SELECT count(*) FROM account_links WHERE human_id = $1 AND status = 'active' AND link_id <> $2) AS other_links,
           (SELECT count(*) FROM human_credentials WHERE human_id = $1 AND status = 'active') AS credentials`,
        [link.human_id, linkId]
      );
      const { other_links: otherLinks, credentials } = remaining.rows[0];
      if (Number(otherLinks) === 0 && Number(credentials) === 0) {
        throw Object.assign(new Error('Unlinking would leave no recoverable authentication method'), { code: 'LOCKOUT_REFUSED' });
      }
      const updated = await client.query(
        `UPDATE account_links SET status = 'unlinked' WHERE link_id = $1 RETURNING link_id, human_id, issuer, subject, status, created_at`,
        [linkId]
      );
      return { ...updated.rows[0], duplicate: false };
    });
  }
  async createHumanSession({ sessionId, humanId, authenticationMethod, assurance, deviceContext = {}, issuedAt = new Date(), expiresAt, now = new Date(), client = this.pool, endpointId = null, lastSeenAt = null, identityIssuer = null, identitySubject = null } = {}) {
    assertAssurance(assurance);
    const issued = issuedAt instanceof Date ? issuedAt.toISOString() : new Date(issuedAt).toISOString();
    const expires = expiresAt instanceof Date ? expiresAt.toISOString() : new Date(expiresAt).toISOString();
    const result = await client.query(
      `INSERT INTO human_sessions (session_id, human_id, authentication_method, assurance, device_context, issued_at, expires_at, endpoint_id, last_seen_at, identity_issuer, identity_subject)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING session_id, human_id, authentication_method, assurance, device_context, issued_at, version, expires_at, revoked_at, endpoint_id, last_seen_at, identity_issuer, identity_subject`,
      [sessionId, humanId, authenticationMethod, assurance, JSON.stringify(deviceContext), issued, expires, endpointId, lastSeenAt ? new Date(lastSeenAt).toISOString() : null, identityIssuer, identitySubject]
    );
    return result.rows[0];
  }
  async revokeHumanSession(sessionId, { now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const updated = await this.pool.query(
      `UPDATE human_sessions SET revoked_at = $1 WHERE session_id = $2 AND revoked_at IS NULL
       RETURNING session_id, human_id, authentication_method, assurance, device_context, issued_at, version, expires_at, revoked_at`,
      [timestamp, sessionId]
    );
    if (updated.rows[0]) return { ...updated.rows[0], duplicate: false };
    const existing = await this.pool.query('SELECT * FROM human_sessions WHERE session_id = $1', [sessionId]);
    if (!existing.rows[0]) throw Object.assign(new Error('Session not found'), { code: 'SESSION_UNAVAILABLE' });
    return { ...existing.rows[0], duplicate: true };
  }
  async issueEndpointToken({ tokenId, endpointId, now = new Date(), expiresAt } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const expires = expiresAt instanceof Date ? expiresAt.toISOString() : new Date(expiresAt ?? new Date(timestamp).getTime() + 24 * 60 * 60 * 1000).toISOString();
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const result = await this.pool.query(
      `INSERT INTO endpoint_tokens (token_id, endpoint_id, token_hash, status, created_at, expires_at)
       VALUES ($1, $2, $3, 'active', $4, $5) RETURNING token_id, endpoint_id, status, created_at, expires_at`,
      [tokenId, endpointId, tokenHash, timestamp, expires]
    );
    return { ...result.rows[0], token };
  }
  async rotateEndpointToken({ oldTokenId, newTokenId, endpointId, now = new Date(), expiresAt } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const expires = expiresAt instanceof Date ? expiresAt.toISOString() : new Date(expiresAt ?? new Date(timestamp).getTime() + 24 * 60 * 60 * 1000).toISOString();
    return this.withTransaction(async (client) => {
      const current = await client.query(
        `UPDATE endpoint_tokens SET status = 'revoked', revoked_at = $1
         WHERE token_id = $2 AND endpoint_id = $3 AND status = 'active' RETURNING token_id`,
        [timestamp, oldTokenId, endpointId]
      );
      if (!current.rows[0]) throw Object.assign(new Error('Token to rotate is not active for this endpoint'), { code: 'TOKEN_UNAVAILABLE' });
      const token = crypto.randomBytes(32).toString('base64url');
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      const inserted = await client.query(
        `INSERT INTO endpoint_tokens (token_id, endpoint_id, token_hash, status, created_at, expires_at)
         VALUES ($1, $2, $3, 'active', $4, $5) RETURNING token_id, endpoint_id, status, created_at, expires_at`,
        [newTokenId, endpointId, tokenHash, timestamp, expires]
      );
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_id, endpoint_id, payload, created_at)
         VALUES ($1, 'endpoint_token.rotated', $2, $3, $4, $5, $6)`,
        [`audit_${crypto.randomUUID()}`, newTokenId, endpointId, endpointId, JSON.stringify({ old_token_id: oldTokenId, new_token_id: newTokenId }), timestamp]
      );
      return { ...inserted.rows[0], token };
    });
  }
  async revokeEndpointToken(tokenId, { endpointId, now = new Date(), reason = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const updated = await client.query(
        `UPDATE endpoint_tokens SET status = 'revoked', revoked_at = $1
         WHERE token_id = $2 AND ($3::text IS NULL OR endpoint_id = $3) AND status = 'active'
         RETURNING token_id, endpoint_id, status, created_at, expires_at, revoked_at`,
        [timestamp, tokenId, endpointId ?? null]
      );
      if (!updated.rows[0]) throw Object.assign(new Error('Token not found or already revoked'), { code: 'TOKEN_UNAVAILABLE' });
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_id, endpoint_id, reason, payload, created_at)
         VALUES ($1, 'endpoint_token.revoked', $2, $3, $3, $4, '{}', $5)`,
        [`audit_${crypto.randomUUID()}`, tokenId, updated.rows[0].endpoint_id, reason, timestamp]
      );
      return updated.rows[0];
    });
  }
  async createCapabilityGrant({ grantId, subject, capability, scope, purpose, provenance, issuer, grantedTo, grantedBy, now = new Date(), expiresAt } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const expires = expiresAt instanceof Date ? expiresAt.toISOString() : new Date(expiresAt).toISOString();
    const result = await this.pool.query(
      `INSERT INTO capability_grants (grant_id, capability, scope, granted_to, granted_by, granted_at, expires_at, subject, purpose, provenance, issuer, issued_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $6)
       RETURNING grant_id, capability, scope, granted_to, granted_by, granted_at, expires_at, subject, purpose, provenance, issuer, issued_at, revoked_at`,
      [grantId, capability, scope, grantedTo, grantedBy, timestamp, expires, subject ?? grantedTo, purpose ?? null, provenance ?? null, issuer ?? null]
    );
    return result.rows[0];
  }
  async revokeCapabilityGrant(grantId, { revokedBy = null, revokedByEndpoint = null, reason, now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const updated = await client.query(
        `UPDATE capability_grants SET revoked_at = $1 WHERE grant_id = $2 AND revoked_at IS NULL
         RETURNING grant_id, capability, scope, granted_to, granted_by, granted_at, expires_at, subject, purpose, provenance, issuer, issued_at, revoked_at`,
        [timestamp, grantId]
      );
      if (!updated.rows[0]) {
        const existing = await client.query('SELECT * FROM capability_grants WHERE grant_id = $1', [grantId]);
        if (!existing.rows[0]) throw Object.assign(new Error('Capability grant not found'), { code: 'GRANT_UNAVAILABLE' });
        return { ...existing.rows[0], duplicate: true };
      }
      await client.query(
        `INSERT INTO capability_revocations (revocation_id, capability_grant_id, revoked_by, revoked_by_endpoint, reason, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [`revocation_${crypto.randomUUID()}`, grantId, revokedBy, revokedByEndpoint, reason ?? '', timestamp]
      );
      return { ...updated.rows[0], duplicate: false };
    });
  }
  // --- Audit-atomic variants -----------------------------------------
  // Each of these wraps its mutation and its audit_events insert in the
  // same withTransaction() call, using the same client for both, so a
  // failure writing the audit row rolls back the mutation instead of
  // leaving an unaudited state change committed. Idempotent-replay
  // detection is unchanged from the standalone method: a replay never
  // performs the mutation and never writes a second audit row, so it
  // doesn't need the transaction at all beyond the read-modify check.
  async revokeOidcIdentityWithAudit(issuer, subject, { now = new Date(), actorHumanId = null, endpointId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const updated = await client.query(
        `UPDATE oidc_identities SET status = 'revoked' WHERE issuer = $1 AND subject = $2 AND status <> 'revoked'
         RETURNING issuer, subject, human_id, status, created_at`,
        [issuer, subject]
      );
      if (!updated.rows[0]) {
        const existing = await client.query('SELECT issuer, subject, human_id, status, created_at FROM oidc_identities WHERE issuer = $1 AND subject = $2', [issuer, subject]);
        if (!existing.rows[0]) throw Object.assign(new Error('OIDC identity not found'), { code: 'IDENTITY_UNAVAILABLE' });
        return { ...existing.rows[0], duplicate: true };
      }
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, endpoint_id, object_type, object_id, outcome, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [`audit_${crypto.randomUUID()}`, 'oidc_identity.revoked', `${issuer}|${subject}`, actorHumanId, endpointId, 'oidc_identity', subject, 'success', timestamp]
      );
      return { ...updated.rows[0], duplicate: false };
    });
  }
  async unlinkAccountWithAudit(linkId, { now = new Date(), actorHumanId = null, endpointId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const current = await client.query('SELECT * FROM account_links WHERE link_id = $1 FOR UPDATE', [linkId]);
      const link = current.rows[0];
      if (!link) throw Object.assign(new Error('Account link not found'), { code: 'LINK_UNAVAILABLE' });
      if (link.status === 'unlinked') return { ...link, duplicate: true };
      const remaining = await client.query(
        `SELECT
           (SELECT count(*) FROM account_links WHERE human_id = $1 AND status = 'active' AND link_id <> $2) AS other_links,
           (SELECT count(*) FROM human_credentials WHERE human_id = $1 AND status = 'active') AS credentials`,
        [link.human_id, linkId]
      );
      const { other_links: otherLinks, credentials } = remaining.rows[0];
      if (Number(otherLinks) === 0 && Number(credentials) === 0) {
        throw Object.assign(new Error('Unlinking would leave no recoverable authentication method'), { code: 'LOCKOUT_REFUSED' });
      }
      const updated = await client.query(
        `UPDATE account_links SET status = 'unlinked' WHERE link_id = $1 RETURNING link_id, human_id, issuer, subject, status, created_at`,
        [linkId]
      );
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, endpoint_id, object_type, object_id, outcome, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [`audit_${crypto.randomUUID()}`, 'account_link.unlinked', linkId, actorHumanId, endpointId, 'account_link', linkId, 'success', timestamp]
      );
      return { ...updated.rows[0], duplicate: false };
    });
  }
  async revokeHumanSessionWithAudit(sessionId, { now = new Date(), actorHumanId = null, endpointId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const updated = await client.query(
        `UPDATE human_sessions SET revoked_at = $1 WHERE session_id = $2 AND revoked_at IS NULL
         RETURNING session_id, human_id, authentication_method, assurance, device_context, issued_at, version, expires_at, revoked_at`,
        [timestamp, sessionId]
      );
      if (!updated.rows[0]) {
        const existing = await client.query('SELECT * FROM human_sessions WHERE session_id = $1', [sessionId]);
        if (!existing.rows[0]) throw Object.assign(new Error('Session not found'), { code: 'SESSION_UNAVAILABLE' });
        return { ...existing.rows[0], duplicate: true };
      }
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, endpoint_id, object_type, object_id, outcome, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [`audit_${crypto.randomUUID()}`, 'human_session.revoked', sessionId, actorHumanId, endpointId, 'human_session', sessionId, 'success', timestamp]
      );
      return { ...updated.rows[0], duplicate: false };
    });
  }
  async createCapabilityGrantWithAudit({ grantId, subject, capability, scope, purpose, provenance, issuer, grantedTo, grantedBy, now = new Date(), expiresAt, actorHumanId = null, endpointId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const expires = expiresAt instanceof Date ? expiresAt.toISOString() : new Date(expiresAt).toISOString();
    return this.withTransaction(async (client) => {
      const result = await client.query(
        `INSERT INTO capability_grants (grant_id, capability, scope, granted_to, granted_by, granted_at, expires_at, subject, purpose, provenance, issuer, issued_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $6)
         RETURNING grant_id, capability, scope, granted_to, granted_by, granted_at, expires_at, subject, purpose, provenance, issuer, issued_at, revoked_at`,
        [grantId, capability, scope, grantedTo, grantedBy, timestamp, expires, subject ?? grantedTo, purpose ?? null, provenance ?? null, issuer ?? null]
      );
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, endpoint_id, object_type, object_id, outcome, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [`audit_${crypto.randomUUID()}`, 'capability_grant.created', grantId, actorHumanId, endpointId ?? grantedTo, 'capability_grant', grantId, 'success', timestamp]
      );
      return result.rows[0];
    });
  }
  async revokeCapabilityGrantWithAudit(grantId, { revokedBy = null, revokedByEndpoint = null, reason, now = new Date(), actorHumanId = null, endpointId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const updated = await client.query(
        `UPDATE capability_grants SET revoked_at = $1 WHERE grant_id = $2 AND revoked_at IS NULL
         RETURNING grant_id, capability, scope, granted_to, granted_by, granted_at, expires_at, subject, purpose, provenance, issuer, issued_at, revoked_at`,
        [timestamp, grantId]
      );
      if (!updated.rows[0]) {
        const existing = await client.query('SELECT * FROM capability_grants WHERE grant_id = $1', [grantId]);
        if (!existing.rows[0]) throw Object.assign(new Error('Capability grant not found'), { code: 'GRANT_UNAVAILABLE' });
        return { ...existing.rows[0], duplicate: true };
      }
      await client.query(
        `INSERT INTO capability_revocations (revocation_id, capability_grant_id, revoked_by, revoked_by_endpoint, reason, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [`revocation_${crypto.randomUUID()}`, grantId, revokedBy, revokedByEndpoint, reason ?? '', timestamp]
      );
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, endpoint_id, object_type, object_id, outcome, reason, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [`audit_${crypto.randomUUID()}`, 'capability_grant.revoked', grantId, actorHumanId, endpointId, 'capability_grant', grantId, 'success', reason ?? null, timestamp]
      );
      return { ...updated.rows[0], duplicate: false };
    });
  }
  async createOidcIdentityWithAudit({ issuer, subject, humanId, status = 'active', now = new Date(), actorHumanId = null, endpointId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const result = await client.query(
        `INSERT INTO oidc_identities (issuer, subject, human_id, status, created_at)
         VALUES ($1, $2, $3, $4, $5) RETURNING issuer, subject, human_id, status, created_at`,
        [issuer, subject, humanId, status, timestamp]
      );
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, endpoint_id, object_type, object_id, outcome, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [`audit_${crypto.randomUUID()}`, 'oidc_identity.created', `${issuer}|${subject}`, actorHumanId, endpointId, 'oidc_identity', subject, 'success', timestamp]
      );
      return result.rows[0];
    });
  }
  async linkAccountWithAudit({ linkId, humanId, issuer, subject, nonceHash = null, stateHash = null, issuedAt = null, expiresAt = null, now = new Date(), actorHumanId = null, endpointId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    if (!nonceHash || !stateHash || !issuedAt || !expiresAt) throw Object.assign(new Error('Account-link ceremony is required'), { code: 'ACCOUNT_LINK_CEREMONY_REQUIRED' });
    return this.withTransaction(async (client) => {
      const result = await client.query(
        `INSERT INTO account_links (link_id, human_id, issuer, subject, nonce_hash, state_hash, issued_at, expires_at, consumed_at, status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', $9) RETURNING link_id, human_id, issuer, subject, nonce_hash, state_hash, issued_at, expires_at, consumed_at, status, created_at`,
        [linkId, humanId, issuer, subject, nonceHash, stateHash, new Date(issuedAt).toISOString(), new Date(expiresAt).toISOString(), timestamp]
      );
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, endpoint_id, object_type, object_id, outcome, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [`audit_${crypto.randomUUID()}`, 'account_link.created', linkId, actorHumanId, endpointId, 'account_link', linkId, 'success', timestamp]
      );
      return result.rows[0];
    });
  }
  async issueEndpointTokenWithAudit({ tokenId, endpointId, now = new Date(), expiresAt, actorHumanId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const expires = expiresAt instanceof Date ? expiresAt.toISOString() : new Date(expiresAt ?? new Date(timestamp).getTime() + 24 * 60 * 60 * 1000).toISOString();
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    return this.withTransaction(async (client) => {
      const result = await client.query(
        `INSERT INTO endpoint_tokens (token_id, endpoint_id, token_hash, status, created_at, expires_at)
         VALUES ($1, $2, $3, 'active', $4, $5) RETURNING token_id, endpoint_id, status, created_at, expires_at`,
        [tokenId, endpointId, tokenHash, timestamp, expires]
      );
      // Audit payload deliberately excludes `token` -- only the return value
      // carries the plaintext secret, matching the pre-existing route comment
      // this method's call site (http-server.mjs) replaces.
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, endpoint_id, object_type, object_id, outcome, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [`audit_${crypto.randomUUID()}`, 'endpoint_token.issued', tokenId, endpointId, 'endpoint_token', tokenId, 'success', timestamp]
      );
      return { ...result.rows[0], token };
    });
  }
  async createDirectoryInviteWithAudit({ issuerEndpointId, issuerHumanId, expiresAt, homeRelay, now = new Date(), actorHumanId = null, endpointId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const { code, codeHash } = generateInviteCode();
    const inviteId = `invite_${crypto.randomUUID()}`;
    const expiry = boundedDirectoryExpiry({ now, expiresAt });
    return this.withTransaction(async (client) => {
      const result = await client.query(
        `INSERT INTO directory_invites (invite_id, issuer_endpoint_id, issuer_human_id, code_hash, status, expires_at, home_relay, created_at)
         VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7)
         RETURNING invite_id, expires_at`,
        [inviteId, issuerEndpointId, issuerHumanId, codeHash, expiry.toISOString(), homeRelay, timestamp]
      );
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, endpoint_id, object_type, object_id, outcome, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [`audit_${crypto.randomUUID()}`, 'directory_invite.created', inviteId, actorHumanId, endpointId, 'directory_invite', inviteId, 'success', timestamp]
      );
      return { invite_id: result.rows[0].invite_id, code, expires_at: result.rows[0].expires_at };
    });
  }
  async redeemDirectoryInviteWithAudit({ code, redeemerEndpointId, redeemerHumanId, homeRelay, now = new Date(), actorHumanId = null, endpointId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    return this.withTransaction(async (client) => {
      const ownership = await client.query('SELECT owner_id FROM endpoints WHERE endpoint_id = $1', [redeemerEndpointId]);
      if (!ownership.rows[0] || ownership.rows[0].owner_id !== redeemerHumanId) {
        throw Object.assign(new Error('Invite code is invalid or expired'), { code: 'INVITE_UNAVAILABLE' });
      }
      const invite = await client.query(
        `SELECT * FROM directory_invites WHERE code_hash = $1 AND status = 'pending' AND expires_at > $2 FOR UPDATE`,
        [codeHash, timestamp]
      );
      if (!invite.rows[0]) throw Object.assign(new Error('Invite code is invalid or expired'), { code: 'INVITE_UNAVAILABLE' });
      const row = invite.rows[0];
      if (row.issuer_human_id === redeemerHumanId) {
        throw Object.assign(new Error('Invite code is invalid or expired'), { code: 'INVITE_UNAVAILABLE' });
      }
      await client.query(`UPDATE directory_invites SET status = 'redeemed', redeemed_by_human_id = $1, redeemed_at = $2 WHERE invite_id = $3`, [redeemerHumanId, timestamp, row.invite_id]);
      const [endpointA, endpointB] = [row.issuer_endpoint_id, redeemerEndpointId].sort();
      const [humanA, humanB] = endpointA === row.issuer_endpoint_id ? [row.issuer_human_id, redeemerHumanId] : [redeemerHumanId, row.issuer_human_id];
      const aConfirmedAt = endpointA === row.issuer_endpoint_id ? null : timestamp;
      const bConfirmedAt = endpointA === row.issuer_endpoint_id ? timestamp : null;
      const bConfirmedBy = endpointA === row.issuer_endpoint_id ? redeemerHumanId : null;
      const aConfirmedBy = endpointA === row.issuer_endpoint_id ? null : redeemerHumanId;
      let link;
      try {
        link = await client.query(
          `INSERT INTO directory_links (link_id, endpoint_a, endpoint_b, human_a, human_b, status, initiated_via, source_invite_id, a_confirmed_at, b_confirmed_at, a_confirmed_by, b_confirmed_by, home_relay, created_at)
           VALUES ($1, $2, $3, $4, $5, 'pending', 'invite', $6, $7, $8, $9, $10, $11, $12)
           RETURNING link_id, status`,
          [`link_${crypto.randomUUID()}`, endpointA, endpointB, humanA, humanB, row.invite_id, aConfirmedAt, bConfirmedAt, aConfirmedBy, bConfirmedBy, homeRelay, timestamp]
        );
      } catch (error) {
        if (error.code === '23505') throw Object.assign(new Error('A directory link already exists or is pending between these endpoints'), { code: 'DIRECTORY_LINK_CONFLICT' });
        throw error;
      }
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, endpoint_id, object_type, object_id, outcome, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [`audit_${crypto.randomUUID()}`, 'directory_link.created', link.rows[0].link_id, actorHumanId, endpointId, 'directory_link', link.rows[0].link_id, 'success', timestamp]
      );
      return { link_id: link.rows[0].link_id, status: link.rows[0].status };
    });
  }
  async createDirectoryMatchRequestWithAudit({ issuerEndpointId, issuerHumanId, issuer, matchTarget, expiresAt, homeRelay, now = new Date(), actorHumanId = null, endpointId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const requestId = `dreq_${crypto.randomUUID()}`;
    const expiry = boundedDirectoryExpiry({ now, expiresAt });
    return this.withTransaction(async (client) => {
      await client.query(
        `INSERT INTO directory_match_requests (request_id, issuer_endpoint_id, issuer_human_id, issuer, match_target_hash, status, expires_at, home_relay, created_at)
         VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8)`,
        [requestId, issuerEndpointId, issuerHumanId, issuer, hashMatchTarget(matchTarget), expiry.toISOString(), homeRelay, timestamp]
      );
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, endpoint_id, object_type, object_id, outcome, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [`audit_${crypto.randomUUID()}`, 'directory_match_request.created', requestId, actorHumanId, endpointId, 'directory_match_request', requestId, 'success', timestamp]
      );
      return { request_id: requestId };
    });
  }
  async nominateDirectoryLinkEndpointWithAudit({ requestId, nominatedEndpointId, nominatedHumanId, homeRelay, now = new Date(), actorHumanId = null, endpointId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const ownership = await client.query('SELECT owner_id FROM endpoints WHERE endpoint_id = $1', [nominatedEndpointId]);
      if (!ownership.rows[0] || ownership.rows[0].owner_id !== nominatedHumanId) {
        throw Object.assign(new Error('Match request is invalid or already consumed'), { code: 'MATCH_UNAVAILABLE' });
      }
      const request = await client.query(`SELECT * FROM directory_match_requests WHERE request_id = $1 AND status = 'matched' AND matched_human_id = $2 FOR UPDATE`, [requestId, nominatedHumanId]);
      if (!request.rows[0]) throw Object.assign(new Error('Match request is invalid or already consumed'), { code: 'MATCH_UNAVAILABLE' });
      const row = request.rows[0];
      if (row.issuer_human_id === nominatedHumanId) {
        throw Object.assign(new Error('Match request is invalid or already consumed'), { code: 'MATCH_UNAVAILABLE' });
      }
      await client.query(`UPDATE directory_match_requests SET status = 'consumed', consumed_at = $1 WHERE request_id = $2`, [timestamp, requestId]);
      const [endpointA, endpointB] = [row.issuer_endpoint_id, nominatedEndpointId].sort();
      const [humanA, humanB] = endpointA === row.issuer_endpoint_id ? [row.issuer_human_id, nominatedHumanId] : [nominatedHumanId, row.issuer_human_id];
      let link;
      try {
        link = await client.query(
          `INSERT INTO directory_links (link_id, endpoint_a, endpoint_b, human_a, human_b, status, initiated_via, source_request_id, a_confirmed_at, b_confirmed_at, a_confirmed_by, b_confirmed_by, home_relay, created_at)
           VALUES ($1, $2, $3, $4, $5, 'pending', 'oidc_match', $6, $7, $8, $9, $10, $11, $12)
           RETURNING link_id, status`,
          [`link_${crypto.randomUUID()}`, endpointA, endpointB, humanA, humanB, row.request_id,
            endpointA === row.issuer_endpoint_id ? null : timestamp,
            endpointA === row.issuer_endpoint_id ? timestamp : null,
            endpointA === row.issuer_endpoint_id ? null : nominatedHumanId,
            endpointA === row.issuer_endpoint_id ? nominatedHumanId : null,
            homeRelay, timestamp]
        );
      } catch (error) {
        if (error.code === '23505') throw Object.assign(new Error('A directory link already exists or is pending between these endpoints'), { code: 'DIRECTORY_LINK_CONFLICT' });
        throw error;
      }
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, endpoint_id, object_type, object_id, outcome, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [`audit_${crypto.randomUUID()}`, 'directory_link.created', link.rows[0].link_id, actorHumanId, endpointId, 'directory_link', link.rows[0].link_id, 'success', timestamp]
      );
      return { link_id: link.rows[0].link_id, status: link.rows[0].status };
    });
  }
  async confirmDirectoryLinkWithAudit({ linkId, confirmingHumanId, now = new Date(), actorHumanId = null, endpointId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const current = await client.query('SELECT * FROM directory_links WHERE link_id = $1 FOR UPDATE', [linkId]);
      if (!current.rows[0]) throw Object.assign(new Error('Directory link not found'), { code: 'LINK_UNAVAILABLE' });
      const row = current.rows[0];
      if (row.status !== 'pending') return { link_id: linkId, status: row.status };
      if (confirmingHumanId !== row.human_a && confirmingHumanId !== row.human_b) {
        throw Object.assign(new Error('Confirming human is not a party to this link'), { code: 'CONFIRMATION_ACTOR_MISMATCH' });
      }
      const isA = confirmingHumanId === row.human_a;
      if (isA && row.a_confirmed_at) return { link_id: linkId, status: row.status };
      if (!isA && row.b_confirmed_at) return { link_id: linkId, status: row.status };
      const otherConfirmed = isA ? row.b_confirmed_at : row.a_confirmed_at;
      const nextStatus = otherConfirmed ? 'active' : 'pending';
      const result = await client.query(
        isA
          ? `UPDATE directory_links SET a_confirmed_at = $1, a_confirmed_by = $2, status = $3 WHERE link_id = $4 RETURNING link_id, status`
          : `UPDATE directory_links SET b_confirmed_at = $1, b_confirmed_by = $2, status = $3 WHERE link_id = $4 RETURNING link_id, status`,
        [timestamp, confirmingHumanId, nextStatus, linkId]
      );
      const row2 = result.rows[0];
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, endpoint_id, object_type, object_id, outcome, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [`audit_${crypto.randomUUID()}`, row2.status === 'active' ? 'directory_link.activated' : 'directory_link.confirmed', linkId, actorHumanId, endpointId, 'directory_link', linkId, 'success', timestamp]
      );
      return row2;
    });
  }
  async revokeDirectoryLinkWithAudit({ linkId, revokingHumanId, now = new Date(), actorHumanId = null, endpointId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const current = await client.query('SELECT * FROM directory_links WHERE link_id = $1 FOR UPDATE', [linkId]);
      if (!current.rows[0]) throw Object.assign(new Error('Directory link not found'), { code: 'LINK_UNAVAILABLE' });
      const row = current.rows[0];
      if (row.status === 'revoked') return { link_id: linkId, status: 'revoked', duplicate: true };
      if (revokingHumanId !== row.human_a && revokingHumanId !== row.human_b) {
        throw Object.assign(new Error('Revoking human is not a party to this link'), { code: 'CONFIRMATION_ACTOR_MISMATCH' });
      }
      const result = await client.query(`UPDATE directory_links SET status = 'revoked', revoked_at = $1, revoked_by = $2 WHERE link_id = $3 RETURNING link_id, status`, [timestamp, revokingHumanId, linkId]);
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, endpoint_id, object_type, object_id, outcome, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [`audit_${crypto.randomUUID()}`, 'directory_link.revoked', linkId, actorHumanId, endpointId, 'directory_link', linkId, 'success', timestamp]
      );
      return { ...result.rows[0], duplicate: false };
    });
  }
  async recordAuditEvent({ eventId = `audit_${crypto.randomUUID()}`, eventType, subjectId, actorId = null, actorHumanId = null, endpointId = null, conversationId = null, objectType = null, objectId = null, actionHash = null, outcome = null, reason = null, payload = {}, metadataRedacted = null, now = new Date(), client = this.pool } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const result = await client.query(
      `INSERT INTO audit_events (event_id, event_type, subject_id, actor_id, actor_human_id, endpoint_id, conversation_id, object_type, object_id, action_hash, outcome, reason, payload, metadata_redacted, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING event_id, event_type, subject_id, actor_id, actor_human_id, endpoint_id, conversation_id, object_type, object_id, action_hash, outcome, reason, created_at`,
      [eventId, eventType, subjectId, actorId, actorHumanId, endpointId, conversationId, objectType, objectId, actionHash, outcome, reason, JSON.stringify(payload), metadataRedacted ? JSON.stringify(metadataRedacted) : null, timestamp]
    );
    return result.rows[0];
  }
  // Replay guard shared by POST /v1/auth/mock-login and POST /v1/auth/login:
  // the primary-key uniqueness constraint on login_jti_replays.jti makes a
  // second insert of the same jti fail with 23505, mapped here to
  // TOKEN_REPLAYED.
  async consumeLoginJti(jti, { now = new Date(), expiresAt, client = this.pool } = {}) {
    const expires = expiresAt instanceof Date ? expiresAt.toISOString() : new Date(expiresAt).toISOString();
    try {
      await client.query('INSERT INTO login_jti_replays (jti, expires_at) VALUES ($1, $2)', [jti, expires]);
    } catch (error) {
      if (error.code === '23505') throw Object.assign(new Error('ID token has already been used'), { code: 'TOKEN_REPLAYED' });
      throw error;
    }
  }
  // Relay-to-relay replay guard (migration 019). The PRIMARY KEY uniqueness
  // constraint on federation_relay_nonces.nonce makes a second insert fail
  // 23505, mapped here to RELAY_REPLAYED. Callers pass the transaction `client`
  // so a handler that rolls back does not burn the nonce. There is deliberately
  // no `now` option: the row's only timestamp is `expires_at`, which the caller
  // already computes as signed_at + freshnessMs, so a second clock here would
  // be dead weight and would drift from the memory repository's signature.
  async consumeRelayNonce(nonce, { expiresAt, client = this.pool } = {}) {
    const expires = expiresAt instanceof Date ? expiresAt.toISOString() : new Date(expiresAt).toISOString();
    try {
      await client.query('INSERT INTO federation_relay_nonces (nonce, expires_at) VALUES ($1, $2)', [nonce, expires]);
    } catch (error) {
      if (error.code === '23505') throw Object.assign(new Error('relay request nonce already seen'), { code: 'RELAY_REPLAYED' });
      throw error;
    }
  }
  async pruneRelayNonces(now = new Date()) {
    const cutoff = (now instanceof Date ? now : new Date(now)).toISOString();
    const r = await this.pool.query('DELETE FROM federation_relay_nonces WHERE expires_at < $1', [cutoff]);
    return { deleted: r.rowCount };
  }
  // Scoped strictly to enableMockOidc's opt-in startup path (Task 7) -- a
  // production relay that never sets --enable-mock-oidc never touches this
  // table for the fixture issuer.
  async upsertMockOidcIssuerAllowlist({ issuer, now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    await this.pool.query(
      `INSERT INTO oidc_issuer_allowlist (issuer, display_label, enabled, assurance_level, added_at)
       VALUES ($1, 'Mock OIDC (dev/test only)', TRUE, 'standard', $2)
       ON CONFLICT (issuer) DO UPDATE SET enabled = TRUE, assurance_level = 'standard'`,
      [issuer, timestamp]
    );
  }
  async getOidcIssuerAllowlistEntry(issuer) {
    const result = await this.pool.query('SELECT issuer, client_id, enabled FROM oidc_issuer_allowlist WHERE issuer = $1', [issuer]);
    const row = result.rows[0];
    if (!row) return null;
    return { issuer: row.issuer, clientId: row.client_id, enabled: row.enabled };
  }
  async listOidcIssuerAllowlist({ includeDisabled = false } = {}) {
    const result = await this.pool.query(
      `SELECT issuer, client_id, enabled, assurance_level FROM oidc_issuer_allowlist WHERE $1 OR enabled = TRUE`,
      [includeDisabled]
    );
    return result.rows.map((row) => ({ issuer: row.issuer, clientId: row.client_id, enabled: row.enabled, assuranceLevel: row.assurance_level }));
  }
  async upsertOidcIssuerAllowlist({ issuer, clientId, displayLabel = issuer, assuranceLevel = 'standard', enabled = true, now = new Date() } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    await this.pool.query(
      `INSERT INTO oidc_issuer_allowlist (issuer, display_label, enabled, assurance_level, client_id, added_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (issuer) DO UPDATE SET display_label = $2, enabled = $3, assurance_level = $4, client_id = $5`,
      [issuer, displayLabel, enabled, assuranceLevel, clientId, timestamp]
    );
  }
  // User explicitly chose soft-disable over hard delete -- re-adding goes
  // back through upsertOidcIssuerAllowlist's existing upsert.
  async disableOidcIssuerAllowlist(issuer) {
    await this.pool.query('UPDATE oidc_issuer_allowlist SET enabled = FALSE WHERE issuer = $1', [issuer]);
  }
  async assertNoRevokedPeerKeys(keys, domain, client = this.pool) {
    if (!Array.isArray(keys) || keys.length === 0) return;
    const kids = keys.map((k) => k?.kid).filter((v) => typeof v === 'string' && v.length > 0);
    const pubKeys = keys.map((k) => k?.publicKey).filter((v) => typeof v === 'string' && v.length > 0);
    if (kids.length === 0 && pubKeys.length === 0) return;
    const result = await client.query(
      `SELECT kid, public_key FROM peer_key_tombstones
       WHERE kid = ANY($1::text[]) OR public_key = ANY($2::text[])
       LIMIT 1`,
      [kids, pubKeys]
    );
    if (result.rows[0]) {
      const hit = result.rows[0];
      throw Object.assign(
        new Error(`Peer key "${hit.kid}" for "${domain}" has been revoked`),
        { code: 'PEER_KEY_REVOKED', domain, kid: hit.kid, publicKey: hit.public_key }
      );
    }
  }
  async recordPeerKeyTombstone({ kid, domain, publicKey, revokedAt = new Date(), revokedByKid, revocationSig }, client = this.pool) {
    const timestamp = revokedAt instanceof Date ? revokedAt.toISOString() : new Date(revokedAt).toISOString();
    const result = await client.query(
      `INSERT INTO peer_key_tombstones (kid, domain, public_key, revoked_at, revoked_by_kid, revocation_sig)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (kid) DO NOTHING
       RETURNING kid, domain, public_key, revoked_at, revoked_by_kid, revocation_sig`,
      [kid, domain, publicKey, timestamp, revokedByKid, revocationSig]
    );
    if (!result.rows[0]) return null;
    const row = result.rows[0];
    return {
      kid: row.kid,
      domain: row.domain,
      publicKey: row.public_key,
      revokedAt: row.revoked_at instanceof Date ? row.revoked_at.toISOString() : row.revoked_at,
      revokedByKid: row.revoked_by_kid,
      revocationSig: row.revocation_sig,
    };
  }
  async isPeerKeyRevoked({ kid = null, publicKey = null } = {}, client = this.pool) {
    if (!kid && !publicKey) return false;
    const result = await client.query(
      `SELECT 1 FROM peer_key_tombstones
       WHERE ($1::text IS NOT NULL AND kid = $1)
          OR ($2::text IS NOT NULL AND public_key = $2)
       LIMIT 1`,
      [kid, publicKey]
    );
    return result.rowCount > 0;
  }
  async upsertPeer({ domain, relayUrl, wsUrl = null, keys, trustMode, now = new Date() } = {}) {
    await this.assertNoRevokedPeerKeys(keys, domain, this.pool);
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const result = await this.pool.query(
      `INSERT INTO peer_relays (domain, relay_url, ws_url, keys, trust_mode, discovered_at, updated_at, last_resolved_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $6)
       ON CONFLICT (domain) DO UPDATE SET relay_url = $2, ws_url = $3, keys = $4, trust_mode = $5, updated_at = $6, last_resolved_at = $6
       RETURNING domain, relay_url, ws_url, keys, trust_mode, discovered_at, updated_at, last_resolved_at`,
      [domain, relayUrl, wsUrl, JSON.stringify(keys), trustMode, timestamp]
    );
    return rowToPeerRecord(result.rows[0]);
  }
  async getPeerByDomain(domain) {
    const result = await this.pool.query(
      'SELECT domain, relay_url, ws_url, keys, trust_mode, discovered_at, updated_at, last_resolved_at FROM peer_relays WHERE domain = $1',
      [domain]
    );
    return result.rows[0] ? rowToPeerRecord(result.rows[0]) : null;
  }
  async getPeerByKid(kid, client = this.pool) {
    const result = await client.query(
      `SELECT * FROM peer_relays
        WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(keys) AS k WHERE k->>'kid' = $1)
        LIMIT 1`,
      [kid]
    );
    return result.rows[0] ? rowToPeerRecord(result.rows[0]) : null;
  }
  async listPeers() {
    const result = await this.pool.query(
      'SELECT domain, relay_url, ws_url, keys, trust_mode, discovered_at, updated_at, last_resolved_at FROM peer_relays ORDER BY domain'
    );
    return result.rows.map(rowToPeerRecord);
  }
  async removePeer(domain) {
    const result = await this.pool.query('DELETE FROM peer_relays WHERE domain = $1', [domain]);
    return result.rowCount > 0;
  }
  async upsertPeerWithAudit({ domain, relayUrl, wsUrl = null, keys, trustMode, now = new Date(), eventType, actorHumanId = null, endpointId = null, payload = {} } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      await this.assertNoRevokedPeerKeys(keys, domain, client);
      const result = await client.query(
        `INSERT INTO peer_relays (domain, relay_url, ws_url, keys, trust_mode, discovered_at, updated_at, last_resolved_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6, $6)
         ON CONFLICT (domain) DO UPDATE SET relay_url = $2, ws_url = $3, keys = $4, trust_mode = $5, updated_at = $6, last_resolved_at = $6
         RETURNING domain, relay_url, ws_url, keys, trust_mode, discovered_at, updated_at, last_resolved_at`,
        [domain, relayUrl, wsUrl, JSON.stringify(keys), trustMode, timestamp]
      );
      await client.query(
        `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, endpoint_id, object_type, object_id, outcome, payload, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [`audit_${crypto.randomUUID()}`, eventType, domain, actorHumanId, endpointId, 'peer_relay', domain, 'accepted', JSON.stringify(payload), timestamp]
      );
      return rowToPeerRecord(result.rows[0]);
    });
  }
  async removePeerWithAudit(domain, { now = new Date(), actorHumanId = null, endpointId = null } = {}) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    return this.withTransaction(async (client) => {
      const result = await client.query('DELETE FROM peer_relays WHERE domain = $1', [domain]);
      const removed = result.rowCount > 0;
      if (removed) {
        await client.query(
          `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, endpoint_id, object_type, object_id, outcome, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [`audit_${crypto.randomUUID()}`, 'peer.removed', domain, actorHumanId, endpointId, 'peer_relay', domain, 'accepted', timestamp]
        );
      }
      return removed;
    });
  }
  async createRoom({ conversationId, workspaceId, name, description = null, createdByHumanId, ownerEndpointId, now = new Date() }) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    try {
      return await this.withTransaction(async (client) => {
        await client.query(
          `INSERT INTO workspaces (workspace_id, name, created_by, created_at) VALUES ($1, $1, $2, $3)
           ON CONFLICT (workspace_id) DO NOTHING`,
          [workspaceId, createdByHumanId, timestamp],
        );
        await client.query(
          `INSERT INTO conversations (conversation_id, kind, created_by, created_at) VALUES ($1, 'room', $2, $3)`,
          [conversationId, createdByHumanId, timestamp],
        );
        const result = await client.query(
          `INSERT INTO rooms (conversation_id, workspace_id, name, description, created_at) VALUES ($1, $2, $3, $4, $5)
           RETURNING conversation_id, workspace_id, name, description, created_at, max_agent_turns`,
          [conversationId, workspaceId, name, description, timestamp],
        );
        await client.query(
          `INSERT INTO conversation_members (conversation_id, endpoint_id, role, added_by, added_at, response_mode)
           VALUES ($1, $2, 'owner', $3, $4, NULL)`,
          [conversationId, ownerEndpointId, createdByHumanId, timestamp],
        );
        return roomRow(result.rows[0]);
      });
    } catch (error) {
      throw roomNameConflict(error) ?? error;
    }
  }
  async lookupRoom(conversationId, client = this.pool) {
    const result = await client.query(
      'SELECT conversation_id, workspace_id, name, description, created_at, max_agent_turns FROM rooms WHERE conversation_id = $1',
      [conversationId],
    );
    return result.rows[0] ? roomRow(result.rows[0]) : null;
  }
  async listRoomsForEndpoint(endpointId, client = this.pool) {
    const result = await client.query(
      `SELECT r.conversation_id, r.workspace_id, r.name, r.description, r.created_at, r.max_agent_turns
         FROM rooms r JOIN conversation_members m ON m.conversation_id = r.conversation_id
        WHERE m.endpoint_id = $1 AND m.removed_at IS NULL
        ORDER BY r.created_at, r.conversation_id`,
      [endpointId],
    );
    return result.rows.map(roomRow);
  }
  async createRoomAgentInvite(row, client = this.pool) {
    const createdAt = new Date(row.now).toISOString();
    const expiresAt = new Date(row.expiresAt).toISOString();
    await client.query(
      `UPDATE room_agent_invites SET revoked_at = $3
        WHERE room_id = $1 AND endpoint_id = $2 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at <= $3`,
      [row.roomId, row.endpointId, createdAt],
    );
    try {
      const result = await client.query(
        `INSERT INTO room_agent_invites
           (invite_id, room_id, endpoint_id, owner_id, token_hash, created_by_human_id, created_at, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING invite_id, endpoint_id, created_at, expires_at`,
        [row.inviteId, row.roomId, row.endpointId, row.ownerId, row.tokenHash, row.createdByHumanId, createdAt, expiresAt],
      );
      return { ...result.rows[0], state: 'pending' };
    } catch (error) {
      if (error.code === '23505') throw Object.assign(new Error('An invite is already pending for this endpoint'), { code: 'ROOM_AGENT_INVITE_EXISTS' });
      throw error;
    }
  }
  async listRoomAgentInvites(roomId, now = new Date(), client = this.pool) {
    const result = await client.query(
      `SELECT invite_id, endpoint_id, created_at, expires_at,
              CASE WHEN consumed_at IS NOT NULL THEN 'connected'
                   WHEN expires_at <= $2 THEN 'expired'
                   WHEN revoked_at IS NOT NULL THEN 'revoked' ELSE 'pending' END AS state
         FROM room_agent_invites WHERE room_id = $1 ORDER BY created_at DESC`,
      [roomId, new Date(now).toISOString()],
    );
    return result.rows;
  }
  async lockRoomAgentInvite(tokenHash, now = new Date(), client = this.pool) {
    const result = await client.query(
      `SELECT invite_id, room_id, endpoint_id, owner_id, created_by_human_id
         FROM room_agent_invites
        WHERE token_hash = $1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > $2
        FOR UPDATE`,
      [tokenHash, new Date(now).toISOString()],
    );
    return result.rows[0] ?? null;
  }
  async consumeRoomAgentInvite(inviteId, now = new Date(), client = this.pool) {
    const result = await client.query(
      `UPDATE room_agent_invites SET consumed_at = $2
        WHERE invite_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > $2`,
      [inviteId, new Date(now).toISOString()],
    );
    return result.rowCount === 1;
  }
  async revokeRoomAgentInvite(roomId, inviteId, now = new Date(), client = this.pool) {
    const result = await client.query(
      `UPDATE room_agent_invites SET revoked_at = $3
        WHERE room_id = $1 AND invite_id = $2 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > $3`,
      [roomId, inviteId, new Date(now).toISOString()],
    );
    return result.rowCount === 1;
  }
  async addRoomMember({ conversationId, endpointId, role, responseMode = null, addedByHumanId, now = new Date() }, client = this.pool) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const result = await client.query(
      `INSERT INTO conversation_members (conversation_id, endpoint_id, role, added_by, added_at, response_mode)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (conversation_id, endpoint_id) DO UPDATE
         SET role = EXCLUDED.role, added_by = EXCLUDED.added_by, added_at = EXCLUDED.added_at,
             response_mode = EXCLUDED.response_mode, removed_at = NULL, invokable_by = 'owner'
         WHERE conversation_members.removed_at IS NOT NULL
       RETURNING ${MEMBER_RETURNING}`,
      [conversationId, endpointId, role, addedByHumanId, timestamp, responseMode],
    );
    if (!result.rows[0]) throw Object.assign(new Error('Endpoint is already a room member'), { code: 'ROOM_MEMBER_EXISTS' });
    return memberRow(result.rows[0]);
  }
  async removeRoomMember({ conversationId, endpointId, now = new Date() }, client = this.pool) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const result = await client.query(
      `UPDATE conversation_members SET removed_at = $3
        WHERE conversation_id = $1 AND endpoint_id = $2 AND removed_at IS NULL`,
      [conversationId, endpointId, timestamp],
    );
    return result.rowCount > 0;
  }
  async renameRoom({ conversationId, name }, client = this.pool) {
    try {
      const result = await client.query(
        `UPDATE rooms SET name = $2 WHERE conversation_id = $1
         RETURNING conversation_id, workspace_id, name, description, created_at, max_agent_turns`,
        [conversationId, name],
      );
      if (!result.rows[0]) throw Object.assign(new Error('Room not found'), { code: 'ROOM_NOT_FOUND' });
      return roomRow(result.rows[0]);
    } catch (error) {
      throw roomNameConflict(error) ?? error;
    }
  }
  async setRoomMemberResponseMode({ conversationId, endpointId, responseMode }, client = this.pool) {
    const result = await client.query(
      `UPDATE conversation_members SET response_mode = $3
        WHERE conversation_id = $1 AND endpoint_id = $2 AND removed_at IS NULL
       RETURNING ${MEMBER_RETURNING}`,
      [conversationId, endpointId, responseMode],
    );
    return result.rows[0] ? memberRow(result.rows[0]) : null;
  }
  async setRoomMemberInvokableBy({ conversationId, endpointId, invokableBy }, client = this.pool) {
    const result = await client.query(
      `UPDATE conversation_members SET invokable_by = $3
        WHERE conversation_id = $1 AND endpoint_id = $2 AND removed_at IS NULL
       RETURNING ${MEMBER_RETURNING}`,
      [conversationId, endpointId, invokableBy],
    );
    return result.rows[0] ? memberRow(result.rows[0]) : null;
  }
  async lookupRoomMember(conversationId, endpointId, client = this.pool) {
    const result = await client.query(
      `${MEMBER_SELECT}
        WHERE m.conversation_id = $1 AND m.endpoint_id = $2 AND m.removed_at IS NULL`,
      [conversationId, endpointId],
    );
    return result.rows[0] ? memberRow(result.rows[0]) : null;
  }
  async listRoomMembers(conversationId, client = this.pool) {
    const result = await client.query(
      `${MEMBER_SELECT}
        WHERE m.conversation_id = $1 AND m.removed_at IS NULL ORDER BY m.added_at, m.endpoint_id`,
      [conversationId],
    );
    return result.rows.map(memberRow);
  }
  // Whether the human an invocation runs under may still start it: their
  // humans.status, and whether one of their active endpoints is still an
  // active member of the room. null when the human does not exist.
  async lookupInvocationSubject(roomId, humanId, client = this.pool) {
    const result = await client.query(
      `SELECT h.status,
              EXISTS (SELECT 1 FROM conversation_members m JOIN endpoints e ON e.endpoint_id = m.endpoint_id
                       WHERE m.conversation_id = $1 AND m.removed_at IS NULL AND e.owner_id = h.human_id AND e.status = 'active') AS is_member
         FROM humans h WHERE h.human_id = $2`,
      [roomId, humanId],
    );
    return result.rows[0] ? { status: result.rows[0].status, is_member: result.rows[0].is_member } : null;
  }
  // Distinct subjects of the queued and running invocations in one thread.
  async listActiveThreadSubjects(roomId, threadRootId, client = this.pool) {
    const result = await client.query(
      `SELECT DISTINCT subject_human_id FROM room_invocations
        WHERE room_id = $1 AND thread_root_id = $2 AND status IN ('queued', 'running') ORDER BY subject_human_id`,
      [roomId, threadRootId],
    );
    return result.rows.map((row) => row.subject_human_id);
  }
  async createRoomInvocation({ invocationId, roomId, workspaceId, triggerMessageId, threadRootId, endpointId, decidedBy, reason = null, status, deliveryId = null, subjectHumanId, now = new Date() }, client = this.pool) {
    if (!subjectHumanId) throw Object.assign(new Error('createRoomInvocation requires subjectHumanId'), { code: 'MISSING_SUBJECT' });
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    try {
      const result = await client.query(
        `INSERT INTO room_invocations (invocation_id, room_id, workspace_id, trigger_message_id, thread_root_id, endpoint_id, decided_by, reason, status, delivery_id, created_at, started_at, finished_at, subject_human_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
                 CASE WHEN $9 = 'running' THEN $11::timestamptz END,
                 CASE WHEN $9 = 'refused' THEN $11::timestamptz END,
                 $12)
         RETURNING ${INVOCATION_COLUMNS}`,
        [invocationId, roomId, workspaceId, triggerMessageId, threadRootId, endpointId, decidedBy, reason, status, deliveryId, timestamp, subjectHumanId],
      );
      return invocationRow(result.rows[0]);
    } catch (error) {
      if (error.code === '23505' && error.constraint === 'room_invocations_one_running_idx') throw Object.assign(new Error('The agent already has a running invocation in this room'), { code: 'ROOM_INVOCATION_RUNNING' });
      if (error.code === '23505' && error.constraint === 'room_invocations_trigger_message_id_endpoint_id_key') throw Object.assign(new Error('This message already invoked this agent'), { code: 'ROOM_INVOCATION_EXISTS' });
      throw error;
    }
  }
  async lookupRunningInvocation(roomId, endpointId, client = this.pool) {
    const result = await client.query(`SELECT ${INVOCATION_COLUMNS} FROM room_invocations WHERE room_id = $1 AND endpoint_id = $2 AND status = 'running'`, [roomId, endpointId]);
    return result.rows[0] ? invocationRow(result.rows[0]) : null;
  }
  async lookupRoomInvocation(roomId, invocationId, client = this.pool) {
    const result = await client.query(`SELECT ${INVOCATION_COLUMNS} FROM room_invocations WHERE room_id = $1 AND invocation_id = $2`, [roomId, invocationId]);
    return result.rows[0] ? invocationRow(result.rows[0]) : null;
  }
  async nextQueuedInvocation(roomId, endpointId, client = this.pool) {
    const result = await client.query(
      `SELECT ${INVOCATION_COLUMNS} FROM room_invocations
        WHERE room_id = $1 AND endpoint_id = $2 AND status = 'queued'
        ORDER BY created_at, invocation_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [roomId, endpointId],
    );
    return result.rows[0] ? invocationRow(result.rows[0]) : null;
  }
  async startInvocation(invocationId, { deliveryId, now = new Date() }, client = this.pool) {
    const result = await client.query(
      `UPDATE room_invocations SET status = 'running', delivery_id = $2, started_at = $3
        WHERE invocation_id = $1 AND status = 'queued' RETURNING ${INVOCATION_COLUMNS}`,
      [invocationId, deliveryId, now instanceof Date ? now.toISOString() : new Date(now).toISOString()],
    );
    return result.rows[0] ? invocationRow(result.rows[0]) : null;
  }
  async finishInvocation(invocationId, { status, reason = null, replyMessageId = null, now = new Date() }, client = this.pool) {
    const result = await client.query(
      `UPDATE room_invocations SET status = $2, reason = COALESCE($3, reason), reply_message_id = $4, finished_at = $5
        WHERE invocation_id = $1 AND status IN ('queued', 'running') RETURNING ${INVOCATION_COLUMNS}`,
      [invocationId, status, reason, replyMessageId, now instanceof Date ? now.toISOString() : new Date(now).toISOString()],
    );
    return result.rows[0] ? invocationRow(result.rows[0]) : null;
  }
  // With ownerHumanId and/or subjectHumanId, cancels only rows on agents that
  // human owns or rows whose subject is that human (room Stop). With neither,
  // cancels every active row in the room.
  async cancelRoomInvocations(roomId, { ownerHumanId = null, subjectHumanId = null, now = new Date() } = {}, client = this.pool) {
    const result = await client.query(
      `UPDATE room_invocations SET status = 'cancelled', reason = 'stopped', finished_at = $2
        WHERE room_id = $1 AND status IN ('queued', 'running')
          AND (($3::text IS NULL AND $4::text IS NULL)
            OR endpoint_id IN (SELECT endpoint_id FROM endpoints WHERE owner_id = $3)
            OR subject_human_id = $4)
        RETURNING ${INVOCATION_COLUMNS}`,
      [roomId, now instanceof Date ? now.toISOString() : new Date(now).toISOString(), ownerHumanId, subjectHumanId],
    );
    return result.rows.map(invocationRow);
  }
  async listRoomInvocations(roomId, { endpointId = null, status = null, limit = 100 } = {}, client = this.pool) {
    const result = await client.query(
      `SELECT ${INVOCATION_COLUMNS} FROM room_invocations
        WHERE room_id = $1 AND ($2::text IS NULL OR endpoint_id = $2) AND ($3::text IS NULL OR status = $3)
        ORDER BY created_at DESC, invocation_id DESC LIMIT $4`,
      [roomId, endpointId, status, limit],
    );
    return result.rows.map(invocationRow);
  }
  async reserveAgentTurn(roomId, threadRootId, maxTurns, { now = new Date() } = {}, client = this.pool) {
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const reserved = await client.query(
      `INSERT INTO room_threads (room_id, thread_root_id, agent_turns, updated_at) VALUES ($1, $2, 1, $4)
       ON CONFLICT (room_id, thread_root_id) DO UPDATE SET agent_turns = room_threads.agent_turns + 1, updated_at = $4
         WHERE room_threads.agent_turns < $3
       RETURNING agent_turns`,
      [roomId, threadRootId, maxTurns, timestamp],
    );
    if (reserved.rows[0]) return { allowed: true, agent_turns: reserved.rows[0].agent_turns };
    const current = await client.query('SELECT agent_turns FROM room_threads WHERE room_id = $1 AND thread_root_id = $2', [roomId, threadRootId]);
    return { allowed: false, agent_turns: current.rows[0]?.agent_turns ?? 0 };
  }
  async lookupAgentTurns(roomId, threadRootId, client = this.pool) {
    const result = await client.query('SELECT agent_turns FROM room_threads WHERE room_id = $1 AND thread_root_id = $2', [roomId, threadRootId]);
    return result.rows[0]?.agent_turns ?? 0;
  }
  async lookupCapEpoch(roomId, threadRootId, client = this.pool) {
    const result = await client.query('SELECT cap_epoch FROM room_threads WHERE room_id = $1 AND thread_root_id = $2', [roomId, threadRootId]);
    return result.rows[0]?.cap_epoch ?? 0;
  }
  async resetAgentTurns(roomId, threadRootId, { now = new Date() } = {}, client = this.pool) {
    const result = await client.query(
      `INSERT INTO room_threads (room_id, thread_root_id, agent_turns, updated_at, cap_epoch, last_reset_at) VALUES ($1, $2, 0, $3, 1, $3)
       ON CONFLICT (room_id, thread_root_id) DO UPDATE SET agent_turns = 0, updated_at = $3, cap_epoch = room_threads.cap_epoch + 1, last_reset_at = $3
       RETURNING cap_epoch`,
      [roomId, threadRootId, now instanceof Date ? now.toISOString() : new Date(now).toISOString()],
    );
    return result.rows[0].cap_epoch;
  }
  async createRoomDelivery({ messageId, endpointId, now = new Date() }, client = this.pool) {
    const deliveryId = `del_${crypto.randomUUID()}`;
    const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    await client.query(
      `INSERT INTO deliveries (delivery_id, message_id, recipient_endpoint_id, state, attempts, queued_at, updated_at, next_attempt_at, federation_hop)
       VALUES ($1,$2,$3,'queued',0,$4,$4,$4,false)`,
      [deliveryId, messageId, endpointId, timestamp],
    );
    return deliveryId;
  }
  async assignRoomSequence(client, conversationId) {
    const result = await client.query(
      `UPDATE rooms SET next_room_seq = next_room_seq + 1 WHERE conversation_id = $1
       RETURNING next_room_seq - 1 AS assigned_seq`,
      [conversationId],
    );
    return BigInt(result.rows[0].assigned_seq);
  }
  // Takes the same row lock assignRoomSequence takes, so concurrent room.event
  // emitters for one room serialize before their idempotency check.
  async lockRoom(client, conversationId) {
    if (client == null) throw new Error('lockRoom requires transaction client');
    await client.query('SELECT 1 FROM rooms WHERE conversation_id = $1 FOR UPDATE', [conversationId]);
  }
  // Room attachments (#276, migration 045).
  async createRoomAttachment({ attachmentId, roomId, uploaderEndpointId, uploaderHumanId, mediaType, bytes, sha256, content, now }, client = this.pool) {
    await client.query(
      `INSERT INTO room_attachments (attachment_id, room_id, uploader_endpoint_id, uploader_human_id, media_type, bytes, sha256, content, state, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9)`,
      [attachmentId, roomId, uploaderEndpointId, uploaderHumanId, mediaType, bytes, sha256, content, now],
    );
  }
  async roomAttachmentUsage(roomId, humanId, client = this.pool) {
    const result = await client.query(
      `SELECT COALESCE(SUM(bytes), 0)::bigint AS room,
              COALESCE(SUM(bytes) FILTER (WHERE uploader_human_id = $2), 0)::bigint AS "user",
              COALESCE(SUM(bytes) FILTER (WHERE uploader_human_id = $2 AND state = 'pending'), 0)::bigint AS pending
         FROM room_attachments WHERE room_id = $1`,
      [roomId, humanId],
    );
    const row = result.rows[0];
    return { room: Number(row.room), user: Number(row.user), userPending: Number(row.pending) };
  }
  // Only the uploading endpoint, and only while unsent. One conditional DELETE,
  // so it cannot remove a file a concurrent send has claimed.
  async discardRoomAttachment({ roomId, attachmentId, uploaderEndpointId }, client = this.pool) {
    const result = await client.query(
      "DELETE FROM room_attachments WHERE attachment_id = $2 AND room_id = $1 AND uploader_endpoint_id = $3 AND state = 'pending'",
      [roomId, attachmentId, uploaderEndpointId],
    );
    return result.rowCount === 1;
  }
  // One conditional UPDATE, so two sends racing for one upload cannot both
  // claim it. Returns how many rows matched; the caller requires all of them.
  async claimRoomAttachments({ roomId, senderEndpointId, messageId, attachments, now }, client) {
    if (client == null) throw new Error('claimRoomAttachments requires transaction client');
    const result = await client.query(
      `UPDATE room_attachments a
          SET state = 'attached', message_id = $3, attached_at = $4
         FROM unnest($5::text[], $6::text[], $7::int[], $8::text[]) AS c(attachment_id, media_type, bytes, sha256)
        WHERE a.attachment_id = c.attachment_id AND a.media_type = c.media_type AND a.bytes = c.bytes AND a.sha256 = c.sha256
          AND a.state = 'pending' AND a.room_id = $1 AND a.uploader_endpoint_id = $2
       RETURNING a.attachment_id`,
      [roomId, senderEndpointId, messageId, now,
        attachments.map((a) => a.attachment_id), attachments.map((a) => a.media_type), attachments.map((a) => a.bytes), attachments.map((a) => a.sha256)],
    );
    return result.rowCount;
  }
  async lookupAttachedRoomAttachment(roomId, attachmentId, client = this.pool) {
    const result = await client.query(
      `SELECT attachment_id, media_type, bytes, sha256, content FROM room_attachments
        WHERE room_id = $1 AND attachment_id = $2 AND state = 'attached'`,
      [roomId, attachmentId],
    );
    return result.rows[0] ?? null;
  }
  async deleteStalePendingRoomAttachments({ olderThan, roomId = null }, client = this.pool) {
    const result = await client.query("DELETE FROM room_attachments WHERE state = 'pending' AND created_at < $1 AND ($2::text IS NULL OR room_id = $2)", [olderThan, roomId]);
    return result.rowCount;
  }
  // Window column is envelopes.created_at (Task 9). Can be off by up to 5 minutes vs relay clock.
  // No join to conversation_members: removed reporters still occupy the cap until the window passes.
  async countRecentReports({ conversationId, sinceMs, now }, client = this.pool) {
    const endMs = (now instanceof Date ? now : new Date(now)).getTime();
    const startMs = typeof sinceMs === 'number' ? sinceMs : endMs - 60 * 60 * 1000;
    const result = await client.query(
      `SELECT COUNT(*)::int AS n FROM envelopes
        WHERE conversation_id = $1
          AND report_post = true
          AND created_at >= to_timestamp($2 / 1000.0)
          AND created_at <= to_timestamp($3 / 1000.0)`,
      [conversationId, startMs, endMs],
    );
    return result.rows[0]?.n ?? 0;
  }
  async lookupRoomEventByKey(conversationId, idempotencyKey, client) {
    if (client == null) throw new Error('lookupRoomEventByKey requires a transaction client');
    const result = await client.query(
      `SELECT message_id FROM envelopes WHERE conversation_id = $1 AND message_type = 'room.event' AND idempotency_key = $2 LIMIT 1`,
      [conversationId, idempotencyKey],
    );
    return result.rows[0] ? { message_id: result.rows[0].message_id } : null;
  }
  async listRoomMessages(conversationId, afterSeq = 0n, limit = 100, client = this.pool) {
    const result = await client.query(
      `SELECT room_seq, stream_seq AS "streamSeq", message_id, protocol, message_type, body, context_refs, capabilities, correlation_id,
              sender_endpoint_id, sender_owner_id, broadcast_scope, conversation_id, idempotency_key,
              signature_algorithm, signature_key_id, signature_value, expires_at, created_at, canonical_bytes,
              report_post,
              COALESCE(NULLIF((SELECT e.display_name FROM endpoints e WHERE e.endpoint_id = envelopes.sender_endpoint_id), ''), sender_endpoint_id) AS sender_display_name
         FROM envelopes
        WHERE conversation_id = $1 AND room_seq > $2
        ORDER BY room_seq
        LIMIT $3`,
      [conversationId, String(afterSeq), limit],
    );
    return result.rows.map(roomMessageRow);
  }
  // The newest `limit` room.message rows of one thread, root included, oldest first.
  async listThreadMessages(conversationId, threadRootId, limit, client = this.pool) {
    const result = await client.query(
      `SELECT room_seq, stream_seq AS "streamSeq", message_id, protocol, message_type, body, context_refs, capabilities, correlation_id,
              sender_endpoint_id, sender_owner_id, broadcast_scope, conversation_id, idempotency_key,
              signature_algorithm, signature_key_id, signature_value, expires_at, created_at, canonical_bytes,
              report_post,
              COALESCE(NULLIF((SELECT e.display_name FROM endpoints e WHERE e.endpoint_id = envelopes.sender_endpoint_id), ''), sender_endpoint_id) AS sender_display_name
         FROM envelopes
        WHERE conversation_id = $1 AND message_type = 'room.message' AND room_seq IS NOT NULL
          AND (message_id = $2 OR body->>'thread_root_id' = $2)
        ORDER BY room_seq DESC
        LIMIT $3`,
      [conversationId, threadRootId, limit],
    );
    return result.rows.map(roomMessageRow).reverse();
  }
  async getRoomMessage(conversationId, messageId, client = this.pool) {
    const result = await client.query(
      `SELECT room_seq, stream_seq AS "streamSeq", message_id, protocol, message_type, body, context_refs, capabilities, correlation_id,
              sender_endpoint_id, sender_owner_id, broadcast_scope, conversation_id, idempotency_key,
              signature_algorithm, signature_key_id, signature_value, expires_at, created_at, canonical_bytes,
              report_post,
              COALESCE(NULLIF((SELECT e.display_name FROM endpoints e WHERE e.endpoint_id = envelopes.sender_endpoint_id), ''), sender_endpoint_id) AS sender_display_name
         FROM envelopes WHERE conversation_id = $1 AND message_id = $2 AND room_seq IS NOT NULL LIMIT 1`,
      [conversationId, messageId],
    );
    return result.rows[0] ? roomMessageRow(result.rows[0]) : null;
  }
  async listRoomMessagesBefore(conversationId, beforeSeq = null, limit = 100, queryClient = this.pool) {
    const result = await queryClient.query(
      `SELECT room_seq, stream_seq AS "streamSeq", message_id, protocol, message_type, body, context_refs, capabilities, correlation_id,
              sender_endpoint_id, sender_owner_id, broadcast_scope, conversation_id, idempotency_key,
              signature_algorithm, signature_key_id, signature_value, expires_at, created_at, canonical_bytes,
              report_post,
              COALESCE(NULLIF((SELECT e.display_name FROM endpoints e WHERE e.endpoint_id = envelopes.sender_endpoint_id), ''), sender_endpoint_id) AS sender_display_name
         FROM envelopes
        WHERE conversation_id = $1 AND room_seq IS NOT NULL AND ($2::bigint IS NULL OR room_seq < $2)
        ORDER BY room_seq DESC
        LIMIT $3`,
      [conversationId, beforeSeq == null ? null : String(beforeSeq), limit],
    );
    return result.rows.map(roomMessageRow).reverse();
  }
  async searchRoomMessages(conversationId, query, beforeSeq = null, limit = 50, queryClient = this.pool) {
    const pattern = `%${query.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
    const result = await queryClient.query(
      `SELECT room_seq, message_id, protocol, message_type, body, context_refs, capabilities, correlation_id,
              sender_endpoint_id, sender_owner_id, broadcast_scope, conversation_id, idempotency_key,
              signature_algorithm, signature_key_id, signature_value, expires_at, created_at, canonical_bytes,
              report_post,
              COALESCE(NULLIF((SELECT e.display_name FROM endpoints e WHERE e.endpoint_id = envelopes.sender_endpoint_id), ''), sender_endpoint_id) AS sender_display_name
         FROM envelopes
        WHERE conversation_id = $1 AND message_type = 'room.message'
          AND room_seq IS NOT NULL AND ($3::bigint IS NULL OR room_seq < $3)
          AND body->>'text' ILIKE $2 ESCAPE E'\\\\'
        ORDER BY room_seq DESC
        LIMIT $4`,
      [conversationId, pattern, beforeSeq == null ? null : String(beforeSeq), limit],
    );
    return result.rows.map(roomMessageRow);
  }
  // Per-viewer contacts (/v1/me/contacts). endpoint_ids: an endpoint contact
  // resolves to its login as typed; a human contact to that human's endpoints
  // the viewer can already see (their own, or ones sharing an active room with
  // one of the viewer's endpoints); an email contact to nothing yet.
  async listContacts(ownerHumanId, client = this.pool) {
    const result = await client.query(
      `SELECT c.contact_id, c.kind, c.login, c.display_name, c.created_at, c.updated_at,
              CASE c.kind
                WHEN 'endpoint' THEN ARRAY[c.login]
                WHEN 'human' THEN COALESCE((
                  SELECT array_agg(e.endpoint_id ORDER BY e.endpoint_id) FROM endpoints e
                   WHERE e.owner_id = c.login AND e.status = 'active'
                     AND (e.owner_id = c.owner_human_id OR EXISTS (
                       SELECT 1 FROM conversation_members theirs
                         JOIN conversation_members mine ON mine.conversation_id = theirs.conversation_id AND mine.removed_at IS NULL
                         JOIN endpoints me ON me.endpoint_id = mine.endpoint_id AND me.owner_id = c.owner_human_id
                        WHERE theirs.endpoint_id = e.endpoint_id AND theirs.removed_at IS NULL))
                ), ARRAY[]::text[])
                ELSE ARRAY[]::text[]
              END AS endpoint_ids
         FROM contacts c WHERE c.owner_human_id = $1
        ORDER BY lower(c.display_name), c.contact_id`,
      [ownerHumanId]);
    return result.rows.map(contactRow);
  }

  async createContact({ contactId, ownerHumanId, kind, login, displayName, now = new Date() }, client = this.pool) {
    try {
      const result = await client.query(
        `INSERT INTO contacts (contact_id, owner_human_id, kind, login, display_name, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6)
         RETURNING contact_id, kind, login, display_name, created_at, updated_at`,
        [contactId, ownerHumanId, kind, login, displayName, now]);
      return contactRow(result.rows[0]);
    } catch (error) {
      if (error.code === '23505' && error.constraint === 'contacts_owner_login_unique') throw Object.assign(new Error('Contact login already exists'), { code: 'CONTACT_LOGIN_EXISTS' });
      throw error;
    }
  }

  async updateContact({ contactId, ownerHumanId, displayName, now = new Date() }, client = this.pool) {
    const result = await client.query(
      `UPDATE contacts SET display_name = $3, updated_at = $4
        WHERE contact_id = $1 AND owner_human_id = $2
       RETURNING contact_id, kind, login, display_name, created_at, updated_at`,
      [contactId, ownerHumanId, displayName, now]);
    return result.rows[0] ? contactRow(result.rows[0]) : null;
  }

  async deleteContact({ contactId, ownerHumanId }, client = this.pool) {
    const result = await client.query('DELETE FROM contacts WHERE contact_id = $1 AND owner_human_id = $2', [contactId, ownerHumanId]);
    return result.rowCount > 0;
  }

  async listMentionsForEndpoint(endpointId, limit = 50, cursor = null, client = this.pool) {
    const cap = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const cursorWhere = cursor
      ? `AND (e.room_seq < $2::bigint
          OR (e.room_seq = $2::bigint AND e.conversation_id COLLATE "C" < $3::text COLLATE "C")
          OR (e.room_seq = $2::bigint AND e.conversation_id COLLATE "C" = $3::text COLLATE "C" AND e.message_id COLLATE "C" < $4::text COLLATE "C"))`
      : '';
    const values = cursor
      ? [endpointId, cursor.room_seq, cursor.conversation_id, cursor.message_id, cap + 1]
      : [endpointId, cap + 1];
    const result = await client.query(
      `SELECT e.conversation_id, e.message_id, e.room_seq::text AS room_seq, e.sender_endpoint_id, e.body->>'text' AS text
         FROM envelopes e
         JOIN conversation_members m
           ON m.conversation_id = e.conversation_id AND m.endpoint_id = $1 AND m.removed_at IS NULL
        WHERE e.envelope_status = 'accepted' AND e.message_type = 'room.message' AND e.body->'mentions' ? $1
          ${cursorWhere}
        ORDER BY e.room_seq DESC, e.conversation_id COLLATE "C" DESC, e.message_id COLLATE "C" DESC
        LIMIT $${values.length}`,
      values,
    );
    return { items: result.rows.slice(0, cap), hasMore: result.rows.length > cap };
  }
  async lookupRoomMessage(conversationId, messageId, client = this.pool) {
    const result = await client.query(
      `SELECT room_seq, message_id, protocol, message_type, body, context_refs, capabilities, correlation_id,
              sender_endpoint_id, sender_owner_id, broadcast_scope, conversation_id, idempotency_key,
              signature_algorithm, signature_key_id, signature_value, expires_at, created_at, canonical_bytes,
              report_post,
              COALESCE(NULLIF((SELECT e.display_name FROM endpoints e WHERE e.endpoint_id = envelopes.sender_endpoint_id), ''), sender_endpoint_id) AS sender_display_name
         FROM envelopes
        WHERE conversation_id = $1 AND message_id = $2`,
      [conversationId, messageId],
    );
    return result.rows[0] ? roomMessageRow(result.rows[0]) : null;
  }
  async lookupRouterDecision(triggerMessageId, client = this.pool) {
    const result = await client.query(`SELECT ${INVOCATION_COLUMNS} FROM room_invocations WHERE trigger_message_id = $1 AND decided_by = 'router' ORDER BY created_at, invocation_id`, [triggerMessageId]);
    return result.rows.map(invocationRow);
  }
  async isConversationMember(endpointId, conversationId, client = this.pool) {
    const result = await client.query(
      'SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND endpoint_id = $2 AND removed_at IS NULL',
      [conversationId, endpointId]
    );
    return result.rows.length > 0;
  }
  async listAuditEventsForConversation(conversationId, client = this.pool) {
    const result = await client.query(
      'SELECT event_id, event_type, subject_id, actor_id, actor_human_id, endpoint_id, object_type, object_id, outcome, reason, created_at FROM audit_events WHERE conversation_id = $1 ORDER BY created_at',
      [conversationId]
    );
    return result.rows;
  }
  // --- relay_jobs (typed durable work, migration 021) ----------------------
  // Queue-mode federation work remains a compatibility wrapper over the typed
  // lifecycle methods below. `queue` mode is rejected
  // at relay startup before an in-memory repo could reach them. Methods that
  // take an optional `client` run on it when passed (so they can join a
  // caller's transaction), else on `this.pool` / a fresh `this.withTransaction`.
  async enqueueRelayJob(jobType, row, client = this.pool) {
    const ts = row.now == null
      ? new Date().toISOString()
      : (row.now instanceof Date ? row.now.toISOString() : new Date(row.now).toISOString());
    const federationJob = jobType === 'federation';
    if (!federationJob && (typeof row.idempotencyKey !== 'string' || row.idempotencyKey.trim() === '')) {
      throw Object.assign(new Error('Non-federation relay jobs require a non-empty idempotencyKey'), {
        code: 'RELAY_JOB_IDEMPOTENCY_KEY_REQUIRED',
      });
    }
    const kind = federationJob ? (row.kind ?? 'envelope') : (row.kind ?? null);
    const conflictTarget = federationJob
      ? 'ON CONFLICT (job_type, message_id, idempotency_key) DO NOTHING'
      : "ON CONFLICT (job_type, idempotency_key) WHERE job_type <> 'federation' DO NOTHING";
    const inserted = await client.query(
      `INSERT INTO relay_jobs
         (job_type, message_id, idempotency_key, recipient_domain, origin_domain, kind,
          envelope, sender_key, sender_owner_id, directory_payload, payload, next_attempt_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, $12)
       ${conflictTarget}
       RETURNING *`,
      [jobType, row.messageId, row.idempotencyKey, row.recipientDomain, row.originDomain, kind,
        row.envelope == null ? null : JSON.stringify(row.envelope),
        row.senderKey == null ? null : JSON.stringify(row.senderKey),
        row.senderOwnerId ?? null,
        row.directoryPayload == null ? null : JSON.stringify(row.directoryPayload),
        row.payload == null ? null : JSON.stringify(row.payload),
        ts]
    );
    if (inserted.rows[0]) return { row: rowToRelayJobRecord(inserted.rows[0]), inserted: true };
    const existing = await client.query(
      federationJob
        ? 'SELECT * FROM relay_jobs WHERE job_type = $1 AND message_id = $2 AND idempotency_key = $3'
        : 'SELECT * FROM relay_jobs WHERE job_type = $1 AND idempotency_key = $2',
      federationJob
        ? [jobType, row.messageId, row.idempotencyKey]
        : [jobType, row.idempotencyKey]
    );
    return { row: rowToRelayJobRecord(existing.rows[0]), inserted: false };
  }
  async claimDueRelayJobs(jobType, now = new Date(), limit = 10, leaseSeconds = 30, client) {
    const ts = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const run = (c) => c.query(
      `UPDATE relay_jobs SET
         state = 'processing',
         claimed_at = now(),
         claim_token = gen_random_uuid(),
         attempt_count = attempt_count + CASE WHEN state = 'processing' THEN 1 ELSE 0 END
       WHERE id IN (
         SELECT id FROM relay_jobs
         WHERE job_type = $1
           AND ((state = 'pending' AND next_attempt_at <= $2::timestamptz)
            OR (state = 'processing' AND claimed_at < $2::timestamptz - make_interval(secs => $3::double precision)))
         ORDER BY next_attempt_at
         LIMIT $4
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [jobType, ts, leaseSeconds, limit]
    );
    const result = client ? await run(client) : await this.withTransaction(run);
    return result.rows.map(rowToRelayJobRecord);
  }
  async relayJobHealth(jobType = 'resend', now = new Date(), client = this.pool) {
    const result = await client.query(
      `SELECT count(*)::int AS depth,
              COALESCE(EXTRACT(EPOCH FROM ($2::timestamptz - min(created_at))), 0) AS oldest_age
         FROM relay_jobs WHERE job_type = $1 AND state IN ('pending', 'processing')`,
      [jobType, now instanceof Date ? now.toISOString() : new Date(now).toISOString()],
    );
    return { depth: result.rows[0].depth, oldestAgeSeconds: Math.max(0, Number(result.rows[0].oldest_age)) };
  }
  async finalizeRelayJob(jobType, id, claimToken, state, { attemptCount = null, nextAttemptAt = null, reasonCode = null } = {}, client = this.pool) {
    const nextTs = nextAttemptAt == null
      ? null
      : (nextAttemptAt instanceof Date ? nextAttemptAt.toISOString() : new Date(nextAttemptAt).toISOString());
    const result = await client.query(
      `UPDATE relay_jobs SET
         state = $4,
         claim_token = NULL,
         claimed_at = NULL,
         attempt_count = COALESCE($5, attempt_count),
         next_attempt_at = COALESCE($6, next_attempt_at),
         last_reason_code = $7,
         completed_at = CASE WHEN $4 IN ('done', 'rejected', 'dead_letter') THEN now() ELSE NULL END,
         updated_at = now()
       WHERE id = $2 AND job_type = $1 AND claim_token = $3`,
      [jobType, id, claimToken, state, attemptCount, nextTs, reasonCode]
    );
    return { updated: result.rowCount > 0 };
  }
  async renewRelayJobLease(jobType, id, claimToken, now = new Date(), client = this.pool) {
    const ts = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const result = await client.query(
      `UPDATE relay_jobs SET claimed_at = $4::timestamptz, updated_at = now()
       WHERE id = $2 AND job_type = $1 AND claim_token = $3 AND state = 'processing'`,
      [jobType, id, claimToken, ts]
    );
    return { renewed: result.rowCount > 0 };
  }
  async retryRelayJob(jobType, id, now = new Date(), { terminalStates } = {}, client) {
    const ts = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const allowed = terminalStates ?? ['dead_letter'];
    const run = async (c) => {
      const current = await c.query('SELECT state FROM relay_jobs WHERE id = $1 AND job_type = $2 FOR UPDATE', [id, jobType]);
      if (!current.rows[0] || !allowed.includes(current.rows[0].state)) return { retried: false };
      const updated = await c.query(
        `UPDATE relay_jobs SET
           state = 'pending', attempt_count = 0, claim_token = NULL, claimed_at = NULL,
           next_attempt_at = $3, last_reason_code = NULL, completed_at = NULL, updated_at = now()
         WHERE id = $1 AND job_type = $2 AND state = ANY($4::text[])`,
        [id, jobType, ts, allowed]
      );
      return { retried: updated.rowCount > 0 };
    };
    return client ? run(client) : this.withTransaction(run);
  }
  async enqueueFederationForward(row, client = this.pool) {
    const result = await this.enqueueRelayJob('federation', row, client);
    return { ...result, row: relayJobToFederationOutboxRecord(result.row) };
  }
  async claimDueFederationForwards(now = new Date(), limit = 10, leaseSeconds = 30, client) {
    const rows = await this.claimDueRelayJobs('federation', now, limit, leaseSeconds, client);
    return rows.map(relayJobToFederationOutboxRecord);
  }
  async finalizeFederationForward(id, claimToken, state, patch = {}, client = this.pool) {
    return this.finalizeRelayJob('federation', id, claimToken, federationStateToJobState[state] ?? state, patch, client);
  }
  async listFederationOutbox({ states } = {}) {
    const counts = { pending: 0, processing: 0, forwarded: 0, forward_rejected: 0, dead_letter: 0 };
    const countResult = await this.pool.query('SELECT state, count(*)::int AS n FROM relay_jobs WHERE job_type = $1 GROUP BY state', ['federation']);
    for (const r of countResult.rows) counts[jobStateToFederationState[r.state] ?? r.state] = r.n;
    const params = ['federation'];
    let where = 'WHERE job_type = $1';
    if (Array.isArray(states) && states.length > 0) {
      params.push(states.map((state) => federationStateToJobState[state] ?? state));
      where += ' AND state = ANY($2::text[])';
    }
    const rowResult = await this.pool.query(
      `SELECT id, message_id, idempotency_key, recipient_domain, origin_domain, kind, sender_owner_id,
              state, attempt_count, next_attempt_at, claimed_at, claim_token, last_reason_code, created_at, updated_at
       FROM relay_jobs ${where} ORDER BY created_at, id`,
      params
    );
    const rows = rowResult.rows.map((r) => {
      const { envelope, senderKey, directoryPayload, ...rest } = rowToFederationOutboxRecord(r);
      return rest;
    });
    return { counts, rows };
  }
  async getFederationOutboxRow(id) {
    const result = await this.pool.query('SELECT * FROM relay_jobs WHERE id = $1 AND job_type = $2', [id, 'federation']);
    return result.rows[0] ? rowToFederationOutboxRecord(result.rows[0]) : null;
  }
  async retryFederationForward(id, now = new Date(), client) {
    const ts = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const run = async (c) => {
      const current = await c.query('SELECT state, envelope FROM relay_jobs WHERE id = $1 AND job_type = $2 FOR UPDATE', [id, 'federation']);
      const row = current.rows[0];
      if (!row) return { retried: false };
      if (row.state !== 'rejected' && row.state !== 'dead_letter') return { retried: false };
      const expiresAt = row.envelope ? row.envelope.expires_at : null;
      if (expiresAt != null && Date.parse(expiresAt) <= Date.parse(ts)) {
        return { retried: false, reason: 'MESSAGE_EXPIRED' };
      }
      return this.retryRelayJob('federation', id, now, { terminalStates: ['rejected', 'dead_letter'] }, c);
    };
    return client ? run(client) : this.withTransaction(run);
  }
  // --- federation_directory_invites (cross-federation directory, migration 018) ---
  // Consumed by acceptDirectoryRedemption (redemption handler) and the
  // `sigil federation invite` CLI. Methods that take an optional `client`
  // run on it when passed (joining the caller's transaction), else on
  // `this.pool`.
  async createFederationDirectoryInvite(row, client = this.pool) {
    const ts = (v) => (v == null
      ? new Date().toISOString()
      : (v instanceof Date ? v.toISOString() : new Date(v).toISOString()));
    const inserted = await client.query(
      `INSERT INTO federation_directory_invites
         (link_ref, issuer_endpoint_id, issuer_owner_id, peer_domain, code_hash, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING invite_id, link_ref`,
      [row.linkRef, row.issuerEndpointId, row.issuerOwnerId, row.peerDomain, row.codeHash,
        ts(row.expiresAt), ts(row.now)]
    );
    return { invite_id: inserted.rows[0].invite_id, link_ref: inserted.rows[0].link_ref };
  }
  async getFederationDirectoryInviteByRef(linkRef, client = this.pool, { forUpdate = false } = {}) {
    const lock = forUpdate ? ' FOR UPDATE' : '';
    const r = await client.query(`SELECT * FROM federation_directory_invites WHERE link_ref = $1${lock}`, [linkRef]);
    if (!r.rows[0]) return null;
    let row = r.rows[0];
    if (row.status === 'pending' && new Date(row.expires_at).getTime() <= Date.now()) {
      const upd = await client.query(
        `UPDATE federation_directory_invites SET status = 'expired' WHERE link_ref = $1 AND status = 'pending' RETURNING *`,
        [linkRef]
      );
      if (upd.rows[0]) row = upd.rows[0];
    }
    return rowToFederationDirectoryInvite(row);
  }
  async markFederationDirectoryInviteRedeemed(inviteId, redeemer, now = new Date(), client = this.pool) {
    const ts = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const result = await client.query(
      `UPDATE federation_directory_invites SET
         status = 'redeemed',
         redeemed_by_owner_id = $2,
         redeemed_by_endpoint_id = $3,
         redeemed_at = $4
       WHERE invite_id = $1 AND status = 'pending'`,
      [inviteId, redeemer.owner_id, redeemer.endpoint_id, ts]
    );
    return { updated: result.rowCount };
  }
  async revokeFederationDirectoryInvite(linkRef, _now = new Date(), client = this.pool) {
    // `_now` is part of the signature for memory-repo parity; the invites
    // table has no updated_at column, so only `status` changes here.
    const result = await client.query(
      `UPDATE federation_directory_invites SET status = 'revoked'
       WHERE link_ref = $1 AND status = 'pending'`,
      [linkRef]
    );
    return { updated: result.rowCount };
  }
  async listFederationDirectoryInvites(filter = {}) {
    const params = [];
    const clauses = [];
    if (filter.issuerOwnerId != null) { params.push(filter.issuerOwnerId); clauses.push(`issuer_owner_id = $${params.length}`); }
    if (filter.status != null) { params.push(filter.status); clauses.push(`status = $${params.length}`); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const result = await this.pool.query(
      `SELECT link_ref, peer_domain, status, expires_at
       FROM federation_directory_invites ${where}
       ORDER BY created_at, invite_id`,
      params
    );
    return result.rows.map((r) => ({
      link_ref: r.link_ref,
      peer_domain: r.peer_domain,
      status: r.status,
      expires_at: r.expires_at instanceof Date ? r.expires_at.toISOString() : r.expires_at,
    }));
  }
  // --- federation_directory_links (cross-federation directory, migration 018) ---
  // Consumed by the accept-federation-directory handlers (Tasks 8-9),
  // acceptFederatedEnvelope step 8 (Task 12), the reaper (Task 11), and the
  // `sigil federation link` CLI (Task 14). An optional `client` joins the
  // caller's transaction, else the method runs on `this.pool`.
  async createFederationDirectoryLink(row, client = this.pool) {
    try {
      const r = await client.query(
        `INSERT INTO federation_directory_links
           (link_ref, local_owner_id, local_endpoint_id, remote_owner_id, remote_endpoint_id,
            remote_domain, role, initiated_via, status, local_confirmed_at, remote_confirmed_at, source_invite_id,
            peer_domain, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now(), now())
         RETURNING *`,
        [row.linkRef, row.localOwnerId, row.localEndpointId, row.remoteOwnerId, row.remoteEndpointId,
          row.remoteDomain, row.role, row.initiatedVia ?? 'invite', row.status, row.localConfirmedAt, row.remoteConfirmedAt,
          row.sourceInviteId, row.peerDomain],
      );
      return rowToFederationDirectoryLink(r.rows[0]);
    } catch (error) {
      if (error?.code === '23505') {
        // A 23505 inside a transaction aborts it, so the lookup that populates
        // `existingLinkRef` must run on a fresh pool connection. The conflicting
        // live row is always committed and visible by the time the partial
        // unique index raises (a concurrent inserter that later rolls back
        // would instead let this INSERT through).
        const existing = await this.pool.query(
          `SELECT link_ref FROM federation_directory_links
            WHERE local_owner_id = $1 AND remote_owner_id = $2 AND remote_domain = $3
              AND status IN ('pending','active') LIMIT 1`,
          [row.localOwnerId, row.remoteOwnerId, row.remoteDomain],
        );
        throw Object.assign(new Error('A pending or active federation directory link already exists for this owner pair'), {
          code: 'FEDERATION_LINK_EXISTS',
          existingLinkRef: existing.rows[0]?.link_ref ?? null,
        });
      }
      throw error;
    }
  }
  async getFederationDirectoryLinkByRef(linkRef, client = this.pool, { forUpdate = false } = {}) {
    const lock = forUpdate ? ' FOR UPDATE' : '';
    const r = await client.query(
      `SELECT * FROM federation_directory_links WHERE link_ref = $1${lock}`, [linkRef],
    );
    return r.rows[0] ? rowToFederationDirectoryLink(r.rows[0]) : null;
  }
  async setFederationDirectoryLinkConfirmation(linkRef, side, now, client = this.pool) {
    const other = side === 'local' ? 'remote' : 'local';
    const r = await client.query(
      `UPDATE federation_directory_links
          SET ${side}_confirmed_at = $2,
              status = CASE WHEN ${other}_confirmed_at IS NOT NULL THEN 'active' ELSE 'pending' END,
              updated_at = $2
        WHERE link_ref = $1 AND status = 'pending' AND ${side}_confirmed_at IS NULL
        RETURNING status`,
      [linkRef, (now instanceof Date ? now : new Date(now)).toISOString()],
    );
    return { updated: r.rowCount, activated: r.rows[0]?.status === 'active' };
  }
  async revokeFederationDirectoryLink(linkRef, by, now, client = this.pool) {
    const ts = (now instanceof Date ? now : new Date(now)).toISOString();
    const r = await client.query(
      `UPDATE federation_directory_links
          SET status = 'revoked', revoked_at = $2, revoked_by = $3, updated_at = $2
        WHERE link_ref = $1 AND status IN ('pending','active')`,
      [linkRef, ts, by],
    );
    return { updated: r.rowCount };
  }
  async markFederationDirectoryLinkExpired(linkRef, reasonCode, now, client = this.pool) {
    const ts = (now instanceof Date ? now : new Date(now)).toISOString();
    const r = await client.query(
      `UPDATE federation_directory_links
          SET status = 'expired', last_reason_code = $2, updated_at = $3
        WHERE link_ref = $1 AND status = 'pending'`,
      [linkRef, reasonCode, ts],
    );
    return { updated: r.rowCount };
  }
  async listFederationDirectoryLinks(filter = {}) {
    const params = [];
    const clauses = [];
    if (filter.status != null) { params.push(filter.status); clauses.push(`status = $${params.length}`); }
    if (filter.role != null) { params.push(filter.role); clauses.push(`role = $${params.length}`); }
    if (filter.ownerId != null) { params.push(filter.ownerId); clauses.push(`local_owner_id = $${params.length}`); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const result = await this.pool.query(
      `SELECT link_ref, role, local_owner_id, remote_owner_id, remote_domain, status,
              local_confirmed_at, remote_confirmed_at
       FROM federation_directory_links ${where}
       ORDER BY created_at, id`,
      params,
    );
    return result.rows.map((r) => ({
      link_ref: r.link_ref,
      role: r.role,
      local_owner_id: r.local_owner_id,
      remote_owner_id: r.remote_owner_id,
      remote_domain: r.remote_domain,
      status: r.status,
      local_confirmed_at: r.local_confirmed_at instanceof Date ? r.local_confirmed_at.toISOString() : r.local_confirmed_at,
      remote_confirmed_at: r.remote_confirmed_at instanceof Date ? r.remote_confirmed_at.toISOString() : r.remote_confirmed_at,
    }));
  }
  async getActiveFederationDirectoryLink(localOwnerId, remoteOwnerId, remoteDomain, client = this.pool) {
    const r = await client.query(
      `SELECT * FROM federation_directory_links
        WHERE status = 'active' AND local_owner_id = $1 AND remote_owner_id = $2 AND remote_domain = $3
        LIMIT 1`,
      [localOwnerId, remoteOwnerId, remoteDomain],
    );
    return r.rows[0] ? rowToFederationDirectoryLink(r.rows[0]) : null;
  }
  // Owner-pair collision probe for acceptDirectoryRedemption (Task 8): any
  // `status IN ('pending','active')` row for this triple, or null. Matches the
  // partial unique index `federation_directory_links_live_pair_uidx`; the
  // handler runs it BEFORE markFederationDirectoryInviteRedeemed so a colliding
  // invite is left `pending`.
  async findLiveFederationDirectoryLinkForPair(localOwnerId, remoteOwnerId, remoteDomain, client = this.pool) {
    const r = await client.query(
      `SELECT * FROM federation_directory_links
        WHERE local_owner_id = $1 AND remote_owner_id = $2 AND remote_domain = $3
          AND status IN ('pending','active')
        LIMIT 1`,
      [localOwnerId, remoteOwnerId, remoteDomain],
    );
    return r.rows[0] ? rowToFederationDirectoryLink(r.rows[0]) : null;
  }
  async close() { await this.pool.end(); }
}

function contactRow(row) {
  const out = { contact_id: row.contact_id, kind: row.kind, login: row.login, display_name: row.display_name, created_at: new Date(row.created_at).toISOString(), updated_at: new Date(row.updated_at).toISOString() };
  if (row.endpoint_ids !== undefined) out.endpoint_ids = row.endpoint_ids ?? [];
  return out;
}
