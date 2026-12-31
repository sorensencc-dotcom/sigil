import { logHop } from './hop-log.mjs';
import crypto from 'node:crypto';
import { validateEnvelope, reject, signedBytes, checkRecipientLocality } from './validate-envelope.mjs';
import { assertAgentMayPost, applyRoomDispatch } from './room-dispatch.mjs';
import { authorizeRoomEnvelope, assertRoomTypeHasRoom, assertNotRoomConversation } from './room-policy.mjs';
import { resolveRateLimits, resolveStreamSequence, DEFAULT_INBOX_DEPTH_LIMIT } from './relay-config.mjs';
import { notifyRoomHumans } from './room-notify.mjs';
import { writeRejectionAudit } from './rejection-audit.mjs';
import { decideRoute, buildForwardRequest, signForwardRequest, postForward } from './federation-router.mjs';
import { enforceCapabilityRiskGate } from './capability-risk-gate.mjs';
import { entryFromMap, keyVerifies, lookupTrustedEntry } from './trusted-endpoint.mjs';
import { enqueueCompletedTaskResult } from './merge-queue.mjs';
import { emitOtelSpan } from '../../contracts/v1/trace-context.mjs';

// Rejection codes that represent a real, attributable security-relevant
// rejection worth auditing (design §9, round 3 blocker 5). A malformed-JSON
// INVALID_ENVELOPE before signature verification has no meaningful
// sender/conversation_id to audit against, so it's deliberately excluded.
const AUDITED_REJECTION_CODES = new Set(['CAPABILITY_DENIED', 'REPLAY_DETECTED', 'RATE_LIMITED', 'QUOTA_EXCEEDED', 'DIRECTORY_LINK_REQUIRED', 'TASK_ASSIGNEE_MISMATCH', 'DUPLICATE_TASK_ID', 'APPROVAL_REQUIRED', 'ROOM_NOT_INVOKED']);

const statusByCode = Object.freeze({
  INVALID_ENVELOPE: 400,
  VERSION_UNSUPPORTED: 400,
  INVALID_SIGNATURE: 401,
  UNKNOWN_ENDPOINT: 401,
  ENDPOINT_REVOKED: 403,
  ROUTE_NOT_AUTHORIZED: 403,
  ROOM_NOT_INVOKED: 403,
  ROOM_INVOCATION_RUNNING: 409,
  ROOM_INVOCATION_EXISTS: 409,
  CAPABILITY_DENIED: 403,
  APPROVAL_REQUIRED: 403,
  TASK_ASSIGNEE_MISMATCH: 403,
  ATTACHMENT_NOT_FOUND: 400,
  MESSAGE_EXPIRED: 422,
  DUPLICATE_MESSAGE: 409,
  DUPLICATE_TASK_ID: 409,
  REPLAY_DETECTED: 409,
  RATE_LIMITED: 429,
  QUOTA_EXCEEDED: 429,
  REPORT_RATE_LIMITED: 429,
  REPORT_MENTIONS_FORBIDDEN: 400,
  REPORT_THREAD_FORBIDDEN: 400,
  REPORT_MESSAGE_TYPE_FORBIDDEN: 400,
  REPORT_TEXT_TOO_LONG: 400,
  DIRECTORY_LINK_REQUIRED: 403,
  MALFORMED_FEDERATED_ID: 400,
  RECIPIENT_NOT_LOCAL: 400,
  RECIPIENT_NOT_FOUND: 400,
  PEER_NOT_PINNED: 400,
  FEDERATION_HOP_EXCEEDED: 400,
  FORWARD_MISCONFIGURED: 500,
  FORWARD_REJECTED: 502,
  FORWARD_UNAVAILABLE: 504
});

const DEFAULT_RESEND_RANGE_LIMIT = 500;

function resendRangeLimit(options) {
  const value = options.resend?.maxRange ?? DEFAULT_RESEND_RANGE_LIMIT;
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_RESEND_RANGE_LIMIT;
}

async function acceptResendRequest(envelope, options, client) {
  const { repository, now = new Date() } = options;
  const body = envelope.body;
  if (body.conversation_id !== envelope.conversation_id) {
    throw reject('INVALID_ENVELOPE', 'Resend body conversation_id must match the envelope conversation_id', {
      field: 'conversation_id', reason: 'must match envelope conversation_id',
    });
  }
  if (!await repository.isConversationMember(envelope.sender.endpoint_id, body.conversation_id, client)) {
    throw reject('CAPABILITY_DENIED', 'Requester is not an active member of this conversation');
  }

  const limits = resolveRateLimits(options.rateLimits);
  const windowStart = new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();
  for (const [scopeKind, scopeId] of [
    ['endpoint', envelope.sender.endpoint_id],
    ['owner', envelope.sender.owner_id],
    ['conversation', body.conversation_id],
  ]) {
    const reservation = await repository.reserveRateLimit(scopeKind, scopeId, windowStart, limits[scopeKind], client);
    if (!reservation.allowed) throw reject('RATE_LIMITED', `${scopeKind} rate limit exceeded`, { scope_kind: scopeKind, scope_id: scopeId, limit: limits[scopeKind] });
  }

  const highWater = await repository.lookupStreamHighWater(body.target_sender_endpoint_id, body.conversation_id, client);
  const effectiveEnd = body.end_seq === 0 ? Number(highWater ?? 0) : body.end_seq;
  if (!Number.isSafeInteger(effectiveEnd) || effectiveEnd < body.begin_seq) {
    throw reject('INVALID_ENVELOPE', 'Invalid resend range', { field: 'end_seq', reason: 'must resolve to a sequence at or after begin_seq' });
  }
  if (effectiveEnd - body.begin_seq + 1 > resendRangeLimit(options)) {
    throw reject('INVALID_ENVELOPE', 'Resend range too wide', { field: 'end_seq', reason: 'range too wide' });
  }

  const payload = {
    requester_endpoint_id: envelope.sender.endpoint_id,
    target_sender_endpoint_id: body.target_sender_endpoint_id,
    conversation_id: body.conversation_id,
    begin_seq: body.begin_seq,
    end_seq: effectiveEnd,
  };
  const queued = await repository.enqueueRelayJob('resend', {
    payload,
    idempotencyKey: `resend:${envelope.sender.endpoint_id}:${envelope.idempotency_key}`,
    now,
  }, client);
  if (queued.inserted && repository.recordAuditEvent) {
    await repository.recordAuditEvent({
      eventType: 'session.resend_request', subjectId: envelope.message_id,
      actorId: envelope.sender.endpoint_id, endpointId: envelope.sender.endpoint_id,
      conversationId: body.conversation_id, outcome: 'accepted', payload, now, client,
    });
  }
  options.resendMetrics?.increment?.('sigil_resend_request_total', 1, { conversation_kind: 'direct' });
  options.logger?.info?.({ event: 'session.resend_request', ...payload, job_type: 'resend' });
  return {
    status: 202,
    body: {
      request_id: options.request_id ?? null,
      code: 'ACCEPTED',
      message_id: envelope.message_id,
      duplicate: !queued.inserted,
    },
  };
}

function toResponse(options, error) {
  // Only a code this file itself defines (statusByCode) is safe to echo
  // verbatim -- it always came from this module's own reject() calls. Any
  // other thrown error (a raw Postgres exception with its own .code like
  // '23505', a bare TypeError, etc.) is unexpected and may carry internal
  // detail (SQL text, file paths, stack fragments) that must not reach an
  // untrusted caller over the wire. Mirrors the p2p transport's identical
  // known-code-only forwarding rule in p2p-data-protocol.mjs (m5).
  if (!Object.prototype.hasOwnProperty.call(statusByCode, error.code)) {
    options.logger?.error?.({ event: 'accept_envelope.internal_error', message: error.message, stack: error.stack });
    return { status: 500, body: { request_id: options.request_id ?? null, code: 'INTERNAL_ERROR', message: 'Internal error', details: {} } };
  }
  return { status: statusByCode[error.code], body: { request_id: options.request_id ?? null, code: error.code, message: error.message, details: error.details ?? {} } };
}

// validateEnvelope sees exactly one entry: the sender's, in the trusted-entry
// shape (`keys` Map). Never the whole registry.
function senderOnlyMap(envelope, entry) {
  return new Map(entry ? [[envelope.sender.endpoint_id, entry]] : []);
}

export function acceptEnvelope(envelope, options = {}) {
  try {
    const senderId = envelope?.sender?.endpoint_id;
    const result = validateEnvelope(envelope, { ...options, registered: senderOnlyMap(envelope, entryFromMap(options.registered, senderId)) });
    const existing = options.idempotency?.get(`${envelope.sender.endpoint_id}:${envelope.idempotency_key}`);
    if (existing) return { status: 202, body: { request_id: options.request_id ?? null, code: 'ACCEPTED', message_id: existing.message_id, duplicate: true } };
    options.persist?.({ envelope, ...result });
    return { status: 202, body: { request_id: options.request_id ?? null, code: 'ACCEPTED', message_id: result.message_id, duplicate: false } };
  } catch (error) {
    return toResponse(options, error);
  }
}

// Repository-backed accept path (design §3): every repository-backed check
// (task cross-reference here; replay/capability/quota join in later
// workstreams) runs inside ONE transaction on ONE client, loaded before
// validateEnvelope runs and persisted in the same transaction that accepted
// it. validateEnvelope itself stays synchronous/pure -- it only ever sees
// already-resolved snapshots, never the client.
async function acceptWithRepository(envelope, options) {
  const { repository, now = new Date() } = options;

  // ── Phase 1: route decision + sync-only forward ──────────────────────────
  // decideRoute is a read-only peers-table lookup; no transaction is needed.
  // It is computed here so the sync forward path never opens a Postgres
  // connection -- a slow or hung peer would otherwise hold a connection for up
  // to the 5 s postForward timeout (I1).
  //
  // The route decision runs inside one try/catch. decideRoute itself throws
  // for a foreign recipient with no usable route (RECIPIENT_NOT_LOCAL,
  // MALFORMED_FEDERATED_ID from checkRecipientLocality), and the reject /
  // sync-forward branches throw their own reject() codes. Pre-refactor every
  // one of these ran inside withTransaction, whose .catch converted the throw
  // to a response; that conversion is reproduced here now that the decision
  // is lifted out. A 'local' or queue-'forward' route falls through with no
  // throw and is handled by Phase 2.
  let route;
  try {
    route = await decideRoute(envelope, {
      relayDomain: options.relayDomain,
      federationMode: options.federationMode,
      getPeerByDomain: repository.getPeerByDomain ? (d) => repository.getPeerByDomain(d) : async () => null,
    });

    // Only the sync forward path exits before opening a transaction.
    // Queue forward falls through to Phase 2 so enqueueForward's INSERT + audit
    // remain atomic inside the transaction. The explicit 'sync' guard is
    // intentional: a future third mode must opt in here, not fall through
    // silently with a null client.
    if (route.action === 'reject' || (route.action === 'forward' && options.federationMode === 'sync')) {
      if (route.action === 'reject') throw reject(route.code, `${route.code}`, route.details ?? {});
      if (envelope.message_type === 'session.resend_request') {
        throw reject('ROUTE_NOT_AUTHORIZED', 'Session resend requests are local-only');
      }

      // Replay check on the sync forward path: preserves pre-refactor behavior
      // where a forwarded envelope from a local sender that reused a message_id
      // (previously accepted to a local recipient under a different
      // idempotency_key) is rejected with REPLAY_DETECTED.
      // lookupAcceptedMessageId(…, undefined) triggers the `client = this.pool`
      // default -- a regular pool checkout, not a transaction. Safe here:
      // nothing is written locally on the sync forward path, so there is no
      // atomicity requirement.
      const priorMessage = await repository.lookupAcceptedMessageId(
        envelope.sender.endpoint_id, envelope.message_id, undefined
      );
      if (priorMessage && priorMessage.idempotency_key !== envelope.idempotency_key) {
        throw reject('REPLAY_DETECTED', 'message_id was already accepted under a different idempotency_key');
      }

      // Rooms are relay-local (phase 1): refuse a room conversation or a
      // room.* type before anything leaves this relay. No transaction is
      // open here, so the lookup uses the repository's pool default. This
      // path never verifies the envelope signature (the receiving peer
      // does), so the answer reveals only that a room with this
      // conversation_id exists -- never membership -- to a caller that
      // already passed transport authentication.
      // Runs before the approval gate: the gate commits approval consumption immediately on this no-transaction path.
      assertNotRoomConversation(envelope, repository.lookupRoom ? await repository.lookupRoom(envelope.conversation_id) : null);

      // Capability/risk-tier + approval gate (closes Bypass #1: a sync-forwarded
      // envelope previously skipped this check entirely, since it only ran on
      // the route.action === 'local' branch below). Called with no `client`
      // argument so lookupCapabilityRegistration/consumeApprovalDecision fall
      // through to their own pool-default client -- this path must never open
      // a transaction (I1: no held Postgres connection across postForward).
      await enforceCapabilityRiskGate(envelope, repository, { now });

      // client = null: forwardEnvelope's sender lookup (lookupTrustedEntry)
      // turns it into the repository's pool default. buildForwardRequest /
      // signForwardRequest / postForward never touch client. Queue mode is not reached here (gated above), so
      // enqueueForward's client-dependent INSERT is never called with null.
      return await forwardEnvelope(envelope, route, options, null);
    }
    // route.action === 'local', or 'forward' in queue mode: fall through to Phase 2.
  } catch (error) {
    // Covers: throws from decideRoute (RECIPIENT_NOT_LOCAL,
    // MALFORMED_FEDERATED_ID), reject codes from the decideRoute result
    // (PEER_NOT_PINNED, FEDERATION_HOP_EXCEEDED, etc.), REPLAY_DETECTED from
    // the replay check above, and FORWARD_MISCONFIGURED from forwardEnvelope.
    // FORWARD_TRANSPORT_FAILED is caught inside forwardEnvelope and returned
    // as {status:504} before reaching here.
    //
    // This catch mirrors the Phase 2 withTransaction .catch: an attributable
    // rejection whose code is in AUDITED_REJECTION_CODES (e.g. REPLAY_DETECTED)
    // must still emit its envelope.rejected.<code> audit event on this path,
    // exactly as the local and queue paths do.
    const response = toResponse(options, error);
    if (AUDITED_REJECTION_CODES.has(error.code) && repository.recordAuditEvent) {
      await writeRejectionAudit({
        repository,
        event: { eventType: `envelope.rejected.${error.code.toLowerCase()}`, subjectId: envelope.message_id, endpointId: envelope.sender?.endpoint_id, outcome: 'rejected', reason: error.message, now },
        fallbackLog: options.rejectionAuditFallbackLog,
        degradedCounter: options.rejectionAuditDegradedCounter,
      });
    }
    return response;
  }

  // ── Phase 2: queue-forward OR local accept ───────────────────────────────
  // Both paths need a transaction: queue-forward for atomicity of the outbox
  // INSERT + audit; local for replay/idempotency/persist serialisation.
  // route is already decided above -- withTransaction never calls decideRoute.
  return repository.withTransaction(async (client) => {
    // Replay check (design §6, §18 #13): must be serialised with
    // persistAcceptedEnvelope / enqueueFederationForward. A prior accepted
    // record under a *different* idempotency_key is a replay -- classified and
    // rejected immediately, skipping expiry entirely. Same idempotency_key
    // falls through to the ordinary duplicate path (lookupIdempotency below).
    const priorMessage = await repository.lookupAcceptedMessageId(envelope.sender.endpoint_id, envelope.message_id, client);
    if (priorMessage && priorMessage.idempotency_key !== envelope.idempotency_key) {
      throw reject('REPLAY_DETECTED', 'message_id was already accepted under a different idempotency_key');
    }

    // Capability/risk-tier + approval gate (closes Bypass #1: a
    // queue-forwarded envelope previously skipped this check entirely,
    // since it only ran further down on the route.action === 'local'
    // branch, after this function had already returned for a forward).
    // Runs before the forward/local branch so BOTH routes are gated
    // identically, on this transaction's client so approval consumption
    // commits or rolls back atomically with the rest of the accept.
    if (route.action === 'forward') {
      // Rooms are relay-local; refuse before the approval gate (see sync branch).
      assertNotRoomConversation(envelope, repository.lookupRoom ? await repository.lookupRoom(envelope.conversation_id, client) : null);
    }
    // A retry of an envelope this relay already accepted must not consume a second
    // approval: the first acceptance used it, so the gate would reject with
    // APPROVAL_REQUIRED before the duplicate check below could answer 202.
    // Skip the gate only for a local-delivery retry whose idempotency record has the
    // same canonical hash. Signature, expiry, grants and rate checks still run, and
    // the duplicate check at "prior" below returns the original acceptance or throws,
    // so the skip can never accept a new envelope. Forwarded routes keep the gate.
    const acceptedRetry = route.action !== 'forward' && repository.lookupIdempotency
      ? (await repository.lookupIdempotency(envelope.sender.endpoint_id, envelope.idempotency_key, client))?.canonical_hash
        === crypto.createHash('sha256').update(signedBytes(envelope)).digest('hex')
      : false;
    if (!acceptedRetry) await enforceCapabilityRiskGate(envelope, repository, { client, now });

    // Queue-forward: enqueueForward's INSERT + audit are atomic inside this txn.
    if (route.action === 'forward') {
      if (envelope.message_type === 'session.resend_request') {
        throw reject('ROUTE_NOT_AUTHORIZED', 'Session resend requests are local-only');
      }
      return forwardEnvelope(envelope, route, options, client);
    }

    // Rooms (rooms design, phase 1): look up the room here (validateEnvelope's
    // broadcast gate needs it); membership is authorized only after
    // validateEnvelope proves the sender's signature, so an unauthenticated
    // caller cannot probe room membership.
    const room = repository.lookupRoom ? await repository.lookupRoom(envelope.conversation_id, client) : null;

    // The sender's trust state (status, owner, keys) is read now, on this
    // transaction's client, so signature verification sees current Postgres
    // state. validateEnvelope gets a one-entry Map built from it.
    // FOR SHARE first, so a concurrent suspension or revocation cannot commit
    // between this read and the room dispatch below (foundation spec:170).
    if (client && repository.lockEndpointForShare) await repository.lockEndpointForShare(client, envelope.sender.endpoint_id);
    const senderEntry = await lookupTrustedEntry(repository, options.registered, envelope.sender.endpoint_id, client);
    const senderOnly = senderOnlyMap(envelope, senderEntry);

    // route.action === 'local' -> fall through to recipient/persist checks.
    // Every direct recipient must exist in the relay's endpoint directory
    // before any delivery row can be written. Keep this lookup on the
    // acceptance transaction's client so a concurrent endpoint change cannot
    // turn an accepted envelope into a lost dead letter. Federated addresses
    // are checked only after locality validation; non-federated addresses use
    // their exact bare endpoint id.
    // No registered-Map fallback: a stale startup entry must not outvote the
    // endpoints row. A repository without lookupRecipientEndpoint (memory-mode
    // fakes) reads the Map for the owner only.
    let recipientEntry = null;
    if (envelope.recipient?.endpoint_id && repository.lookupRecipientEndpoint) {
      const recipientId = envelope.recipient.endpoint_id;
      recipientEntry = await repository.lookupRecipientEndpoint(recipientId, client);
      if (!recipientEntry || recipientEntry.status !== 'active') {
        throw reject('RECIPIENT_NOT_FOUND', 'The recipient endpoint does not exist in this relay\'s registry.', { recipient_id: recipientId });
      }
    } else if (envelope.recipient?.endpoint_id) {
      recipientEntry = entryFromMap(options.registered, envelope.recipient.endpoint_id);
    }

    // Capability registry fail-closed check (design §7) and the high-risk
    // capability + approval gate are handled once, up-front, by the
    // enforceCapabilityRiskGate(envelope, repository, { client, now }) call
    // above (Phase 2 entry) -- it already covers this local-delivery branch,
    // so no separate inline check runs here.
    const capabilityGrants = await repository.lookupActiveCapabilityGrants(envelope.sender.endpoint_id, now, client);
    if (envelope.message_type === 'session.resend_request') {
      const result = validateEnvelope(envelope, { ...options, registered: senderOnly, idempotency: new Map(), capabilityGrants });
      if (Date.parse(envelope.expires_at) <= now.getTime()) throw reject('MESSAGE_EXPIRED', 'Message has expired');
      const canonicalHash = result.canonical_hash;
      const prior = repository.lookupIdempotency
        ? await repository.lookupIdempotency(envelope.sender.endpoint_id, envelope.idempotency_key, client)
        : null;
      if (prior && prior.canonical_hash !== canonicalHash) throw reject('DUPLICATE_MESSAGE', 'Idempotency key conflicts with an existing body');
      if (prior) return { status: 202, body: { request_id: options.request_id ?? null, code: 'ACCEPTED', message_id: prior.message_id, duplicate: true } };
      return acceptResendRequest(envelope, options, client);
    }
    // Rate-limit reservation (design §8, §18 #23): independent of envelope
    // content validity -- a flooding sender should be capped even if
    // individual envelopes are otherwise well-formed -- so this runs before
    // validateEnvelope. Runs inside the same transaction as everything else:
    // a RATE_LIMITED throw rolls the whole transaction back, including the
    // reserveRateLimit INSERT/UPDATE, so an over-limit request never
    // consumes its reservation.
    const limits = resolveRateLimits(options.rateLimits);
    const windowStart = new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();
    for (const [scopeKind, scopeId] of [
      ['endpoint', envelope.sender.endpoint_id],
      ['owner', envelope.sender.owner_id],
      ['conversation', envelope.conversation_id],
    ]) {
      const reservation = await repository.reserveRateLimit(scopeKind, scopeId, windowStart, limits[scopeKind], client);
      if (!reservation.allowed) throw reject('RATE_LIMITED', `${scopeKind} rate limit exceeded`, { scope_kind: scopeKind, scope_id: scopeId, limit: limits[scopeKind] });
    }
    // Recipient inbox-depth limit (design §18 #23): a DEPTH limit on
    // currently-outstanding deliveries, not a rate limit -- independent of
    // and in addition to the sender-side reservations above. Derived live
    // from countOpenDeliveries rather than a separate counter, so it can
    // never drift from the actual queue. Only checked when there's a
    // concrete recipient; broadcast envelopes have no single inbox to bound.
    if (envelope.recipient?.endpoint_id) {
      const depthLimit = options.inboxDepthLimit ?? DEFAULT_INBOX_DEPTH_LIMIT;
      const openCount = await repository.countOpenDeliveries(envelope.recipient.endpoint_id, client);
      if (openCount >= depthLimit) throw reject('QUOTA_EXCEEDED', 'Recipient inbox depth limit reached', { recipient_endpoint_id: envelope.recipient.endpoint_id, limit: depthLimit });
    }
    // Directory-link gate (spec §8): a direct envelope (recipient.endpoint_id
    // set -- validateEnvelope's hasRecipient/hasBroadcast XOR guarantees a
    // broadcast envelope never reaches here) requires an active
    // directory_links row between sender and recipient. Broadcast delivery
    // is deliberately never checked here -- it's gated by conversation
    // membership instead (spec §8), which validateEnvelope's
    // broadcastAuthorizer already covers.
    //
    // Exception: two endpoints owned by the same human never need a
    // directory_links row -- the spec's own directory_links CHECK
    // (human_a <> human_b) makes one structurally impossible for a
    // same-owner pair, so gating on it here would permanently block a
    // human's own multi-endpoint traffic (e.g. their Codex and Claude
    // agents talking to each other), which is Sigil's primary use case.
    // Both the sender's and recipient's real owners are resolved from the
    // trusted lookups above (lookupTrustedEndpoint / lookupRecipientEndpoint),
    // never from envelope.sender.owner_id or envelope.recipient.owner_id,
    // which are unverified client input.
    if (envelope.recipient?.endpoint_id && repository.lookupActiveDirectoryLink) {
      const recipientOwnerId = recipientEntry?.owner_id;
      const senderOwnerId = senderEntry?.owner_id;
      const sameOwner = recipientOwnerId && senderOwnerId && recipientOwnerId === senderOwnerId;
      if (!sameOwner) {
        const link = await repository.lookupActiveDirectoryLink(envelope.sender.endpoint_id, envelope.recipient.endpoint_id, client);
        if (!link) throw reject('DIRECTORY_LINK_REQUIRED', 'No active directory link between sender and recipient', { sender_endpoint_id: envelope.sender.endpoint_id, recipient_endpoint_id: envelope.recipient.endpoint_id });
      }
    }
    // Attachments (#276) are accepted only for a room on a repository that can
    // claim the uploads below. Set after the spread so no caller can force it.
    const allowRoomAttachments = Boolean(room) && typeof repository.claimRoomAttachments === 'function';
    const result = validateEnvelope(envelope, { ...options, registered: senderOnly, idempotency: new Map(), capabilityGrants, ...(room ? { broadcastAuthorizer: () => true } : {}), allowRoomAttachments });
    assertRoomTypeHasRoom(envelope, room);
    const roomPlan = room
      ? await authorizeRoomEnvelope(envelope, room, repository, client, { inboxDepthLimit: options.inboxDepthLimit ?? DEFAULT_INBOX_DEPTH_LIMIT, registered: options.registered, now })
      : null;
    const roomFanout = roomPlan?.fanout ?? null;
    const prior = await repository.lookupIdempotency(envelope.sender.endpoint_id, envelope.idempotency_key, client);
    if (prior && prior.canonical_hash !== result.canonical_hash) throw reject('DUPLICATE_MESSAGE', 'Idempotency key conflicts with an existing body');
    if (prior) return { status: 202, body: { request_id: options.request_id ?? null, code: 'ACCEPTED', message_id: prior.message_id, duplicate: true } };
    // Serialize report_only rate counts with the room row lock before assertAgentMayPost.
    // assignRoomSequence takes the same lock later; holding it here closes the Task 1 gap.
    if (roomPlan) await repository.lockRoom(client, envelope.conversation_id);
    // Each referenced upload must be the sender's own pending upload in this
    // room with the signed type, size, and digest. The claim is one conditional
    // update, and it rolls back with the transaction if the accept fails later.
    const attachments = envelope.message_type === 'room.message' ? envelope.body?.attachments : undefined;
    if (attachments?.length) {
      if (!roomPlan || !allowRoomAttachments) throw reject('INVALID_ENVELOPE', 'Attachments are not accepted here', { field: 'attachments', reason: 'not accepted' });
      const claimed = await repository.claimRoomAttachments({ roomId: envelope.conversation_id, senderEndpointId: envelope.sender.endpoint_id, messageId: envelope.message_id, attachments, now }, client);
      if (claimed !== attachments.length) throw reject('ATTACHMENT_NOT_FOUND', 'An attachment is not available. Unsent uploads expire; it may also have been removed, already sent, or not match its upload. Attach the file again and resend.', { field: 'attachments' });
    }
    const completing = roomPlan ? await assertAgentMayPost(envelope, roomPlan.senderMember, repository, client, { expectedTriggerMessageId: options.expectedTriggerMessageId ?? null, now }) : null;
    // High-risk capability + approval gate already ran once for this
    // transaction via enforceCapabilityRiskGate above (line 247) -- it uses
    // the same sha256(signedBytes(envelope)) hash as result.canonical_hash,
    // so re-running consumeApprovalDecision here would look up an
    // action_hash already marked 'consumed' and wrongly reject an
    // already-approved envelope with APPROVAL_REQUIRED. No separate check
    // belongs here.
    if (envelope.message_type === 'task.request') {
      // Closes a bypass of the assignee binding below (Devin review, PR #4):
      // without this, an attacker could reuse an existing task_id in a
      // self-addressed task.request, and lookupTaskRequest's unordered
      // LIMIT 1 could resolve to that forged row instead of the legitimate
      // one, letting the attacker's own task.result pass the assignee check.
      // A DB-level unique index (024_task_request_id_uniqueness.sql) backs
      // this up against races; this check exists for a clean, audited
      // rejection instead of a raw constraint violation.
      const duplicate = await repository.lookupTaskRequest(envelope.body.task_id, envelope.conversation_id, client);
      if (duplicate) {
        throw reject('DUPLICATE_TASK_ID', 'task_id is already claimed by another task.request in this conversation', { task_id: envelope.body.task_id });
      }
    }
    if (envelope.message_type === 'task.result') {
      const visible = await repository.lookupTaskRequest(envelope.body.task_id, envelope.conversation_id, client);
      if (!visible) throw reject('INVALID_ENVELOPE', 'task.result references a task_id with no visible task.request', { field: 'task_id', reason: 'no visible task.request' });
      // Binds task.result to the original task.request's assignee. lookupTaskRequest
      // returns the direct recipient, or body.assignee when the request is a
      // broadcast. A broadcast with neither has no fixed assignee, so any
      // conversation member may report a result for it.
      if (visible.recipientEndpointId && visible.recipientEndpointId !== envelope.sender.endpoint_id) {
        throw reject('TASK_ASSIGNEE_MISMATCH', 'task.result sender does not match the task.request recipient', {
          task_id: envelope.body.task_id, expected_endpoint_id: visible.recipientEndpointId, actual_endpoint_id: envelope.sender.endpoint_id,
        });
      }
    }
    const streamSequence = resolveStreamSequence(options.stream_seq);
    const streamSeq = streamSequence.enabled && !envelope.message_type.startsWith('session.') && !envelope.message_type.startsWith('admin.')
      ? await repository.assignStreamSequence(client, envelope.sender.endpoint_id, envelope.conversation_id)
      : null;
    const roomSeq = room ? await repository.assignRoomSequence(client, envelope.conversation_id) : null;
    // canonical_bytes/action_hash mirror what http-server.mjs's now-removed
    // persistAccepted wrapper used to attach before calling the repository
    // directly -- kept here so repository-backed callers (postgres, memory)
    // still see the same row shape regardless of transport.
    const reportPost = Boolean(
      roomPlan
      && envelope.message_type === 'room.message'
      && roomPlan.senderMember?.response_mode === 'report_only'
    );
    const persisted = await repository.persistAcceptedEnvelope({ envelope, ...result, canonical_bytes: signedBytes(envelope), action_hash: result.canonical_hash, streamSeq, roomSeq, roomFanout, reportPost }, client);
    if (envelope.message_type === 'task.result' && !persisted?.duplicate) {
      const mergeTarget = options.mergeQueue ?? (typeof repository.enqueueMergeQueue === 'function' ? repository : null);
      if (mergeTarget) {
        await enqueueCompletedTaskResult(mergeTarget, envelope, { now });
      }
    }
    if (envelope.trace && !persisted?.duplicate) {
      await emitOtelSpan({
        endpoint: options.otelEndpoint,
        spanName: `sigil.relay.accept.${envelope.message_type}`,
        trace: envelope.trace,
        startTimeMs: now instanceof Date ? now.getTime() : Date.now(),
        endTimeMs: Date.now(),
        attributes: {
          'sigil.message_id': envelope.message_id,
          'sigil.conversation_id': envelope.conversation_id,
          'sigil.message_type': envelope.message_type,
          'sigil.task_id': envelope.body?.task_id,
          'sigil.sender_endpoint_id': envelope.sender?.endpoint_id,
          'sigil.recipient_endpoint_id': envelope.recipient?.endpoint_id,
        },
      });
    }
    if (room && envelope.message_type === 'room.message' && !persisted?.duplicate) {
      await notifyRoomHumans({ repository, stream: options.stream, registered: options.registered, client, roomId: envelope.conversation_id, roomSeq, changed: 'messages', logger: options.logger });
    }
    const dispatch = roomPlan
      ? await applyRoomDispatch({ envelope, room, plan: roomPlan, completing, repository, client, now, inboxDepthLimit: options.inboxDepthLimit ?? DEFAULT_INBOX_DEPTH_LIMIT, registered: options.registered, systemIdentity: options.systemIdentity, stream: options.stream })
      : null;
    const persistedWithStreamSeq = { ...persisted, streamSeq, deliveryState: repository.initialDeliveryState ?? 'delivered', ...(dispatch ? { roomDeliveries: dispatch.roomDeliveries } : {}) };
    if (options.onPersisted) await options.onPersisted({ envelope, persisted: persistedWithStreamSeq });
    return { status: 202, body: { request_id: options.request_id ?? null, code: 'ACCEPTED', message_id: persisted?.message_id ?? result.message_id, duplicate: persisted?.duplicate ?? false } };
  }).catch(async (error) => {
    // Devin review, PR #5: the app-level DUPLICATE_TASK_ID check above reads
    // via lookupTaskRequest inside this same transaction, so two concurrent
    // task.request submissions can both pass it before either commits --
    // neither sees the other's still-uncommitted row. The loser's INSERT
    // then hits the unique index from 024_task_request_id_uniqueness.sql
    // and raises a raw Postgres 23505 here. Translate only that specific
    // index's violation to the same audited rejection the app-level check
    // produces; every other unique-constraint error (idempotency_keys, etc.)
    // is left as-is.
    // A racing retry loses the idempotency_keys insert. A raw 23505 would reach
    // the caller as 500 INTERNAL_ERROR (toResponse), so translate it, the same
    // way the task-id check below does: assign to `error` (do not throw inside
    // this .catch) so the flow reaches toResponse. IDEMPOTENCY_RACE is only the
    // repository-level signal and is NOT in statusByCode, so it is never sent to
    // a client. The client-visible code is the existing 409 DUPLICATE_MESSAGE.
    // The send route re-reads the key on that code and answers 200.
    if ((error.code === '23505' && (error.table === 'idempotency_keys' || /idempotency_keys/.test(error.constraint ?? ''))) || error.code === 'IDEMPOTENCY_RACE') {
      error = reject('DUPLICATE_MESSAGE', 'Idempotency key was used by a concurrent request');
    }
    if (error.code === '23505' && error.constraint === 'envelopes_task_request_lookup_idx') {
      error = reject('DUPLICATE_TASK_ID', 'task_id is already claimed by another task.request in this conversation', { task_id: envelope.body?.task_id });
    }
    const response = toResponse(options, error);
    if (AUDITED_REJECTION_CODES.has(error.code) && repository.recordAuditEvent) {
      await writeRejectionAudit({
        repository,
        event: { eventType: `envelope.rejected.${error.code.toLowerCase()}`, subjectId: envelope.message_id, endpointId: envelope.sender?.endpoint_id, outcome: 'rejected', reason: error.message, now },
        fallbackLog: options.rejectionAuditFallbackLog,
        degradedCounter: options.rejectionAuditDegradedCounter,
      });
    }
    return response;
  });
}

// Origin-side forward of a foreign-domain envelope to its pinned peer relay
// (design: inter-relay routing). `sync` mode only in this task: the forward
// happens inside the accept transaction but writes nothing to local
// envelopes/deliveries -- it returns before persistAcceptedEnvelope is
// reached, so the transaction commits with no rows. Queue mode is Task 14.
async function forwardEnvelope(envelope, route, options, client) {
  const { repository } = options;
  // Neither forward path runs validateEnvelope, and the receiving peer
  // verifies only against the sender_key sent here. So the sender must be
  // active and the key named by signature.key_id must verify now, or a
  // retired key / revoked endpoint would still verify at every peer.
  // lookupTrustedEndpoint has a pool default, so the Phase 1 sync path's null
  // client is safe (lookupRecipientEndpoint, which has none, is not used).
  const senderEntry = await lookupTrustedEntry(repository, options.registered, envelope.sender.endpoint_id, client);
  const senderOwnerId = senderEntry?.owner_id;
  if (!senderEntry || !senderOwnerId) throw reject('FORWARD_MISCONFIGURED', 'Authenticated local sender has no registered owner or key');
  if (senderEntry.status !== 'active') throw reject('ENDPOINT_REVOKED', 'Sender endpoint is not active');
  const key = senderEntry.keys instanceof Map ? senderEntry.keys.get(envelope.signature?.key_id) : undefined;
  if (!key?.public_key) throw reject('INVALID_SIGNATURE', 'Signature key is not registered for the endpoint');
  if (!keyVerifies(key, options.now ?? new Date())) throw reject('INVALID_SIGNATURE', 'Signature key is outside its validity window');
  const senderPub = key.public_key;
  const senderKey = {
    kid: envelope.signature.key_id,
    alg: 'Ed25519',
    publicKey: (senderPub.export ? senderPub.export({ type: 'spki', format: 'der' }) : senderPub).toString('base64url'),
  };
  const { canonicalBytes } = buildForwardRequest(envelope, { originDomain: options.relayDomain, senderKey, senderOwnerId, now: options.now ?? new Date() });
  const signed = signForwardRequest(canonicalBytes, options.federationIdentity);

  if (options.federationMode === 'queue') {
    return enqueueForward(envelope, route, options, client, { senderKey, senderOwnerId }); // Task 14
  }

  // sync
  let outcome;
  try { outcome = await (options.postForwardImpl ?? postForward)(route.peer, canonicalBytes, signed, { fetchImpl: options.fetchImpl }); }
  catch (error) {
    if (error.code === 'FORWARD_TRANSPORT_FAILED') {
      await recordFederationAudit(repository, 'federation.forward_unavailable', 'rejected', envelope, { recipient_domain: route.recipientDomain }, options.now);
      return { status: 504, body: { request_id: options.request_id ?? null, code: 'FORWARD_UNAVAILABLE', message: 'Peer relay unreachable', details: { recipientDomain: route.recipientDomain } } };
    }
    throw error;
  }
  if (outcome.ok) {
    await recordFederationAudit(repository, 'federation.forwarded', 'forwarded', envelope, { recipient_domain: route.recipientDomain }, options.now);
    return { status: 202, body: { request_id: options.request_id ?? null, code: 'ACCEPTED', forwarded: true, forwarded_to: route.recipientDomain } };
  }
  await recordFederationAudit(repository, 'federation.forward_rejected', 'rejected', envelope, { recipient_domain: route.recipientDomain, peer_code: outcome.peerCode ?? null }, options.now);
  return { status: 502, body: { request_id: options.request_id ?? null, code: 'FORWARD_REJECTED', message: 'Peer relay rejected the forward', details: { peerStatus: outcome.status, peerCode: outcome.peerCode ?? null } } };
}

// Queue-mode federation forward: enqueue a federation-typed relay job for asynchronous
// delivery by a reaper process instead of forwarding synchronously (Task 14).
async function enqueueForward(envelope, route, options, client, { senderKey, senderOwnerId }) {
  const { repository } = options;
  const { row, inserted } = await repository.enqueueFederationForward({
    messageId: envelope.message_id, idempotencyKey: envelope.idempotency_key,
    recipientDomain: route.recipientDomain, originDomain: options.relayDomain,
    envelope, senderKey, senderOwnerId, now: options.now ?? new Date(),
  }, client);
  await recordFederationAudit(repository, 'federation.queued', 'accepted', envelope, { recipient_domain: route.recipientDomain }, options.now);
  return { status: 202, body: { request_id: options.request_id ?? null, code: 'ACCEPTED', queued: true, duplicate: !inserted } };
}

// `outcome` is passed explicitly by each call site (mirroring federation-reaper.mjs):
// the queue-enqueue path is a success ('accepted'); the forward path is
// 'forwarded' on 2xx and 'rejected' on a peer reject / transport failure. The
// old `eventType.endsWith('forwarded')` heuristic mislabelled `federation.queued`
// (a success) as 'rejected'.
function recordFederationAudit(repository, eventType, outcome, envelope, payload, now) {
  if (!repository.recordAuditEvent) return Promise.resolve();
  return repository.recordAuditEvent({ eventType, subjectId: envelope.message_id, endpointId: envelope.sender?.endpoint_id, outcome, reason: null, payload, now }).catch(() => {});
}

export async function acceptEnvelopeAsync(envelope, options = {}) {
  if (options.repository?.withTransaction) {
    const ids = { message_id: envelope?.message_id ?? null, sender_endpoint_id: envelope?.sender?.endpoint_id ?? null, conversation_id: envelope?.conversation_id ?? null };
    const startedAt = performance.now();
    logHop('relay.accept_received', ids);
    const response = await acceptWithRepository(envelope, options);
    logHop('relay.accept_done', { ...ids, status: response?.status ?? null, duration_ms: Math.round(performance.now() - startedAt) });
    return response;
  }
  // Legacy / unit-test path: no repository, caller supplies plain
  // lookupIdempotency + persist callbacks (map-backed, no transaction).
  try {
    const senderEntry = await lookupTrustedEntry(options.repository, options.registered, envelope?.sender?.endpoint_id);
    const result = validateEnvelope(envelope, { ...options, registered: senderOnlyMap(envelope, senderEntry), idempotency: new Map() });
    const prior = options.lookupIdempotency
      ? await options.lookupIdempotency(envelope.sender.endpoint_id, envelope.idempotency_key)
      : options.idempotency?.get(`${envelope.sender.endpoint_id}:${envelope.idempotency_key}`);
    if (prior && prior.canonical_hash !== result.canonical_hash) throw reject('DUPLICATE_MESSAGE', 'Idempotency key conflicts with an existing body');
    if (prior) return { status: 202, body: { request_id: options.request_id ?? null, code: 'ACCEPTED', message_id: prior.message_id, duplicate: true } };
    const persisted = await options.persist?.({ envelope, ...result });
    return { status: 202, body: { request_id: options.request_id ?? null, code: 'ACCEPTED', message_id: persisted?.message_id ?? result.message_id, duplicate: persisted?.duplicate ?? false } };
  } catch (error) {
    return toResponse(options, error);
  }
}
