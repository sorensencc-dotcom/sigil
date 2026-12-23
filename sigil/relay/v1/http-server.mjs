import http from 'node:http';
import crypto from 'node:crypto';
import { acceptEnvelopeAsync } from './accept-envelope.mjs';
import { createAcceptOptionsBuilder } from './accept-options.mjs';
import { acceptFederatedEnvelope } from './accept-federated-envelope.mjs';
import { verifyInboundRelayRequest, relayRejectSkewPayload } from './federation-relay-auth.mjs';
import { acceptDirectoryRedemption, acceptDirectoryConfirmation, acceptDirectoryRevocation } from './accept-federation-directory.mjs';
import { transitionDelivery } from './delivery-state.mjs';
import { mapReceiptState, toReceiptRow } from './receipt-state.mjs';
import { sendReceiptFrame } from './receipt-notify.mjs';
import { createBearerAuthenticator } from './transport-auth.mjs';
import { handleRoomRoute } from './room-routes.mjs';
import { handleContactsRoute } from './contacts.mjs';
import { handleBoardRoute } from './boards.mjs';
import { createBoardWakeDispatcher } from './board-wakes.mjs';
import { createConnectorOAuthBearerRoutes } from './connector-oauth.mjs';
import { createConnectorOAuthStore } from './connector-oauth-store.mjs';
import { lookupTrustedEntry } from './trusted-endpoint.mjs';
import { bindChallengeEnvelope } from './approval-envelope.mjs';
import { createFloorWardenReplyHandler } from './floor-warden-replies.mjs';
import { createFloorWardenGate } from './floor-warden-gate.mjs';
import { applyBrowserCors, isBrowserRoute } from './browser-cors.mjs';
import { createApprovalChallenge, coseKeyToPublicKey, parseAttestationObject, validateApprovalCallbackUrl, verifyPackedAttestation, verifyWebAuthnApproval, verifyWebAuthnAssertion } from './approval-ceremony.mjs';
import { renderApprovalPage } from './approval-ui.mjs';
import { computeActionHash } from './action-hash.mjs';
import { normalizeIssuer } from './issuer-normalization.mjs';
import { assertAccountLinkCeremony, assertAllowedIssuer, boundedCapabilityGrantExpiry, boundedDirectoryExpiry, boundedTokenExpiry } from './auth-policy.mjs';
import { verifyRealIdToken, createJwksCache, createDiscoveryCache, CLOCK_SKEW_SECONDS } from './oidc-client.mjs';
import { attemptDirectoryMatchOnOidcLogin } from './directory-trust.mjs';
import { DEFAULT_INBOX_DEPTH_LIMIT, resolveDirectoryRateLimits, resolveRelayRequestFreshnessMs, resolveStreamSequence } from './relay-config.mjs';
import { formatAgUiSseEvent, projectRelayFact } from './ag-ui-projection.mjs';

// Public through the package's ./relay entry so consumers can frame AG-UI events the same way.
export { formatAgUiSseEvent } from './ag-ui-projection.mjs';
import { createApprovalRoomHook } from './approval-room-events.mjs';
import { isExactLoopbackHost } from '../../contracts/v1/loopback-host.mjs';

function normalizeIssuerOrRespond(rawIssuer, response, requestId) {
  try {
    return { issuer: normalizeIssuer(rawIssuer) };
  } catch (error) {
    response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
    response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'INVALID_ISSUER', message: error.message, details: {} }));
    return { error: true };
  }
}

// relay-config.mjs's contract for the freshness window is "the effective value
// is logged once at startup". Only a federated relay ever applies the window.
// The "once" is per WINDOW VALUE, not per process: two federated relays in one
// process with different windows must both announce theirs, or the second
// one's configuration is invisible in the log. Repeated servers built on the
// same value (a test process spinning up dozens) still log once.
const loggedRelayRequestFreshness = new Set();
// Room messages in an AG-UI MESSAGES_SNAPSHOT: the newest this many.
const AG_UI_HISTORY_LIMIT = 500;
function logRelayRequestFreshnessOnce(freshnessMs, federationMode) {
  if (!federationMode || loggedRelayRequestFreshness.has(freshnessMs)) return;
  loggedRelayRequestFreshness.add(freshnessMs);
  console.error(`sigil: relay request freshness window = ${freshnessMs} ms`);
}

async function readBody(request, maxBytes = 1024 * 1024) {
  const chunks = []; let size = 0;
  for await (const chunk of request) { const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk; size += b.length; if (size > maxBytes) throw Object.assign(new Error('Request body too large'), { code: 'REQUEST_TOO_LARGE' }); chunks.push(b); }
  return Buffer.concat(chunks, size).toString('utf8');
}

// Shared `acceptEnvelopeAsync` `onPersisted` closure: drives the push-notify
// stream (`stream.notify` to the recipient, `stream.notifyReceipt` to the
// sender) whenever an envelope is persisted. Every transport that calls
// acceptEnvelopeAsync (HTTP here, and the libp2p data protocol in
// transport-libp2p/p2p-data-protocol.mjs, wired via cmdRelayUp in
// sigil/cli/sigil.mjs) must pass the SAME closure bound to the SAME `stream`
// instance -- otherwise WS subscribers/delivery receipts only fire for
// envelopes accepted over one transport and not the other.
export function createOnPersisted(stream, { repository = null, logger = null } = {}) {
  return async ({ envelope: accepted, persisted }) => {
    if (!stream || persisted?.duplicate) return;
    if (accepted.recipient?.endpoint_id) stream.notify(accepted.recipient.endpoint_id, persisted.message_id, persisted.streamSeq);
    // Room recipients get no streamSeq: they see a subset of the sender's
    // stream, so its sequence would read as gaps. room_seq is the room order.
    for (const target of [...(persisted.fanout ?? []), ...(persisted.roomDeliveries ?? [])]) stream.notify(target.endpoint_id, target.delivery_id);
    if (typeof stream.notifyReceipt !== 'function') return;
    // One frame per delivery row that exists, each naming that row's real
    // delivery id and recipient. The state is the repository's insert state
    // (queued on Postgres), never a hard-coded value.
    const state = persisted.deliveryState ?? 'delivered';
    const frame = (messageId, deliveryId, recipientEndpointId, streamSeq) => ({
      message_id: messageId, delivery_id: deliveryId, recipient_endpoint_id: recipientEndpointId,
      state, mapped_state: mapReceiptState(state), at: accepted.created_at, streamSeq,
    });
    const senderId = accepted.sender?.endpoint_id;
    if (senderId && accepted.recipient?.endpoint_id) {
      stream.notifyReceipt(senderId, frame(persisted.message_id, persisted.delivery_id ?? `del_${persisted.message_id}`, accepted.recipient.endpoint_id, persisted.streamSeq));
    }
    if (senderId) {
      for (const target of persisted.fanout ?? []) stream.notifyReceipt(senderId, frame(persisted.message_id, target.delivery_id, target.endpoint_id, persisted.streamSeq));
    }
    const roomDeliveries = persisted.roomDeliveries ?? [];
    const promotedIds = [...new Set(roomDeliveries
      .map((target) => target.message_id ?? persisted.message_id)
      .filter((messageId) => messageId !== persisted.message_id))];
    const promotedSenders = new Map();
    await Promise.all(promotedIds.map(async (messageId) => {
      try {
        promotedSenders.set(messageId, (await repository?.lookupMessageSender?.(messageId))?.endpoint_id ?? null);
      } catch (error) {
        logger?.error?.('promoted delivery sender lookup failed', error);
        promotedSenders.set(messageId, null);
      }
    }));
    for (const target of roomDeliveries) {
      const messageId = target.message_id ?? persisted.message_id;
      const own = messageId === persisted.message_id;
      const receiptTo = own ? senderId : promotedSenders.get(messageId);
      if (receiptTo) stream.notifyReceipt(receiptTo, frame(messageId, target.delivery_id, target.endpoint_id, own ? persisted.streamSeq : null));
    }
  };
}

export function createRelayServer({ registry, idempotency = new Map(), lookupIdempotency, persist, repository, authenticate, tokenHashes, now: configuredNow = () => new Date(), stream, relayOrigin, rpId, approvalChallenges = new Map(), maxPendingApprovals = 100, oidcIssuerAllowList = new Set(), lookupHumanCredential, verifyAssertion, enableMockOidc = false, oidcFetchImpl = fetch, relayDomain, federationMode, federationIdentity, fetchImpl, relayRequestFreshnessMs, stream_seq, resendMetrics, logger, agentmailIngress, agentmailControl, roomSystemIdentity, buildAcceptOptions: injectedBuildAcceptOptions, allowedOrigins = [], approvalOrigins, ticketStore = null, humanSigner = null, floorWardenReplies = null, registryRefreshAvailable } = {}) {
  const agUiRunIds = new Map();
  const agUiInterruptedRuns = new Map();
  // B3: one clamped relay-request freshness window for this server. It bounds
  // how long a captured signed peer request stays replayable and doubles as the
  // nonce row's expiry horizon (expiresAt = signed_at + freshnessMs).
  const freshnessMs = resolveRelayRequestFreshnessMs(relayRequestFreshnessMs);
  const streamSequence = resolveStreamSequence(stream_seq);
  logRelayRequestFreshnessOnce(freshnessMs, federationMode);
  const buildAcceptOptions = injectedBuildAcceptOptions ?? createAcceptOptionsBuilder({
    registered: registry, request_id: undefined, now: undefined, repository, relayDomain, persist,
    federationMode, federationIdentity, fetchImpl, stream_seq: streamSequence, resendMetrics, logger,
    onPersisted: createOnPersisted(stream, { repository, logger }), systemIdentity: roomSystemIdentity, stream,
  });
  // Rooms #269: hooks that write a held envelope's signed room record and tell
  // the room's humans to refetch approvals, inside the challenge's transaction.
  const approvalHook = (outcome, at) => createApprovalRoomHook({ outcome, repository, systemIdentity: roomSystemIdentity, registered: registry, stream, inboxDepthLimit: DEFAULT_INBOX_DEPTH_LIMIT, now: at, logger: logger ?? console });
  const jwksCache = createJwksCache({ fetchImpl: oidcFetchImpl });
  const discoveryCache = createDiscoveryCache({ fetchImpl: oidcFetchImpl });
  const authenticateRequest = authenticate ?? (tokenHashes ? createBearerAuthenticator(tokenHashes, registry) : null);
  // An injected handler wins; otherwise a configured bot signer gets the real
  // handler bound to this server's repository and accept path.
  const replyHandler = floorWardenReplies?.handler
    ?? (floorWardenReplies?.botSigner ? createFloorWardenReplyHandler({ repository, botSigner: floorWardenReplies.botSigner, buildAcceptOptions }) : null);
  const replyGate = createFloorWardenGate({
    match: async (bearer) => floorWardenReplies?.tokens?.matches(bearer) ? { kind: 'global' } : null,
    handler: replyHandler,
    authenticateRequest,
    distinguishEndpointPrincipal: true,
    logger,
    configured: Boolean(floorWardenReplies?.tokens),
  });
  const resolveHumanCredential = lookupHumanCredential ?? repository?.lookupHumanCredential?.bind(repository);
  // Connector OAuth (register, token, introspect): callable only by a
  // connector's own agent endpoint; needs Postgres.
  const handleConnectorOAuthBearerRoute = repository?.pool && repository?.withTransaction
    ? createConnectorOAuthBearerRoutes({
      store: createConnectorOAuthStore(repository), repository, readBody, now: configuredNow, logger,
      isAgent: async (p) => (await lookupTrustedEntry(repository, registry, p.endpoint_id))?.kind === 'agent',
    })
    : null;
  const assertionRateLimits = new Map();
  const MAX_STORED_LIMITS = 5000;
  const ATTEMPT_LIMIT = 10;
  const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

  function recordAttemptAndCheckLimit(challengeId, nowMs) {
    if (assertionRateLimits.size > MAX_STORED_LIMITS) {
      for (const [k, v] of assertionRateLimits.entries()) {
        if (v.expiresAt <= nowMs) assertionRateLimits.delete(k);
      }
    }
    const entry = assertionRateLimits.get(challengeId);
    if (entry && entry.expiresAt > nowMs) {
      entry.count += 1;
      if (entry.count > ATTEMPT_LIMIT) {
        return false;
      }
      return true;
    }
    assertionRateLimits.set(challengeId, { count: 1, expiresAt: nowMs + ATTEMPT_WINDOW_MS });
    return true;
  }

  async function reserveDirectoryQuota(scopeKind, scopeId, nowMsValue) {
    if (!repository?.reserveRateLimit) return { allowed: true };
    const limits = resolveDirectoryRateLimits();
    const windowStart = new Date(Math.floor(nowMsValue / 60_000) * 60_000).toISOString();
    return repository.reserveRateLimit(scopeKind, scopeId, windowStart, limits[scopeKind]);
  }

  return http.createServer(async (request, response) => {
    const now = typeof configuredNow === 'function' ? configuredNow() : configuredNow;
    const nowMs = now instanceof Date ? now.getTime() : typeof now === 'string' || typeof now === 'number' ? new Date(now).getTime() : Date.now();
    const requestId = request.headers['x-sigil-request-id'] ?? crypto.randomUUID();

    const parsedUrl = new URL(request.url, `http://${request.headers.host || '127.0.0.1'}`);
    if (request.method === 'GET' && (parsedUrl.pathname === '/approve' || parsedUrl.pathname === '/v1/approvals/ceremony')) {
      const challengeId = parsedUrl.searchParams.get('challenge');
      const challenge = challengeId ? (repository?.getApprovalChallenge ? await repository.getApprovalChallenge(challengeId) : approvalChallenges.get(challengeId)) : null;
      const html = renderApprovalPage({ challenge, rpId });
      // GET /approve sits before the auth gate: anyone with the challenge id can load it,
      // so the page omits the held envelope (#338) and must not be cached.
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-sigil-request-id': requestId });
      return response.end(html);
    }

    const resolveRelayOrigin = () => {
      if (typeof relayOrigin === 'function') return relayOrigin(request);
      if (relayOrigin) return relayOrigin;
      return null;
    };

    // Origins whose pages may run the approval ceremony (#255). Without a
    // configured list, only the relay's own origin, resolved per request.
    const resolveApprovalOrigins = () => {
      if (approvalOrigins?.length) return approvalOrigins;
      const own = resolveRelayOrigin();
      return own ? [own] : [];
    };

    const assertionMatch = request.url.match(/^\/v1\/approval-challenges\/([^/]+)\/assertion$/);
    // The assertion route sits before the auth gate and the general browser
    // CORS hook, so it answers CORS itself, for the approval origins only.
    if (assertionMatch && (request.method === 'POST' || request.method === 'OPTIONS') &&
        applyBrowserCors(request, response, resolveApprovalOrigins()) === 'preflight') return;
    if (request.method === 'POST' && assertionMatch) {
      const challengeId = assertionMatch[1];
      const challenge = repository?.getApprovalChallenge ? await repository.getApprovalChallenge(challengeId) : approvalChallenges.get(challengeId);
      if (!challenge) {
        response.writeHead(404, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'APPROVAL_EXPIRED', message: 'Approval challenge not found', details: {} }));
      }
      if (challenge.used || challenge.consuming || Date.parse(challenge.expiresAt) <= nowMs) {
        response.writeHead(409, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'APPROVAL_EXPIRED', message: 'Approval challenge expired or already used', details: {} }));
      }

      if (!recordAttemptAndCheckLimit(challengeId, nowMs)) {
        response.writeHead(429, { 'content-type': 'application/json', 'x-sigil-request-id': requestId, 'retry-after': '60' });
        return response.end(JSON.stringify({ request_id: requestId, code: 'RATE_LIMITED', message: 'Too many assertion attempts', details: {} }));
      }

      const effectiveRelayOrigin = resolveRelayOrigin();
      if (!effectiveRelayOrigin) {
        response.writeHead(500, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'RELAY_ORIGIN_UNCONFIGURED', message: 'relayOrigin must be configured on the server to process WebAuthn approvals', details: {} }));
      }

      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let assertion; try { assertion = JSON.parse(raw); } catch { assertion = null; }

      const effectiveRpId = rpId ?? new URL(effectiveRelayOrigin).hostname;

      try {
        // Policy fields come from the signed WebAuthn data and the relay's own
        // config, never from the request body (#255 finding 4). The body supplies
        // only the credential id, the signed data, the signature and the
        // challenge bindings, which verifyWebAuthnApproval checks against the
        // stored challenge.
        const clientDataJSON = assertion?.clientDataJSON ?? assertion?.client_data_json;
        const authenticatorData = assertion?.authenticatorData ?? assertion?.authenticator_data;
        let clientData = null;
        try { clientData = clientDataJSON ? JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8')) : null; } catch { clientData = null; }
        const authBytes = authenticatorData ? Buffer.from(authenticatorData, 'base64url') : null;
        const boundToChallenge = Boolean(challenge.webauthnChallenge) && clientData?.challenge === challenge.webauthnChallenge;
        const normalized = {
          clientDataJSON,
          authenticatorData,
          signature: assertion?.signature,
          credentialId: assertion?.credentialId ?? assertion?.credential_id,
          endpointId: assertion?.endpointId ?? assertion?.endpoint_id ?? challenge.endpointId,
          challenge: assertion?.challenge ?? (boundToChallenge ? challenge.id : undefined),
          actionHash: assertion?.actionHash ?? assertion?.action_hash ?? (boundToChallenge ? challenge.actionHash : undefined),
          origin: typeof clientData?.origin === 'string' ? clientData.origin : undefined,
          rpId: effectiveRpId,
          userVerified: authBytes && authBytes.length >= 33 ? (authBytes[32] & 0x04) !== 0 : undefined
        };
        const effectiveApprovalOrigins = resolveApprovalOrigins();
        const credential = await resolveHumanCredential?.(normalized.credentialId, challenge.endpointId);
        if (!credential || credential.endpointId !== challenge.endpointId) {
          throw Object.assign(new Error('WebAuthn authorization failed'), { code: 'APPROVAL_REQUIRED' });
        }
        if (credential?.coseKey && !credential.publicKey) Object.assign(credential, coseKeyToPublicKey(credential.coseKey) ?? {});
        const result = await verifyWebAuthnApproval({
          challenge,
          assertion: normalized,
          relayOrigin: effectiveRelayOrigin,
          allowedOrigins: effectiveApprovalOrigins,
          rpId: effectiveRpId,
          credential,
          verifyAssertion: verifyAssertion ?? (({ assertion: candidate, credential: registered }) => verifyWebAuthnAssertion({
            clientDataJSON: candidate.clientDataJSON, authenticatorData: candidate.authenticatorData, signature: candidate.signature,
            challenge, relayOrigin: effectiveRelayOrigin, allowedOrigins: effectiveApprovalOrigins, rpId: effectiveRpId, credential: registered
          })),
          now: nowMs
        });
        if (repository?.finalizeApprovalDecision) await repository.finalizeApprovalDecision({ challengeId: challenge.id, humanId: result.actorId, credentialId: result.credentialId, endpointId: challenge.endpointId, now, onChange: approvalHook('granted', now) });
        assertionRateLimits.delete(challengeId);
        response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', ...result }));
      } catch (error) {
        response.writeHead(409, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'APPROVAL_REQUIRED', message: error.message, details: {} }));
      }
    }

    if (request.method === 'GET' && parsedUrl.pathname === '/v1/health') {
      const health = { status: 'ok' };
      if (typeof registryRefreshAvailable === 'function') health.registry_refresh = Boolean(registryRefreshAvailable());
      // For `sigil health check` on this host (#435). Behind a local tunnel the
      // remote address is loopback too, so the Host the caller asked for decides.
      const streams = request.headers.host && isExactLoopbackHost(parsedUrl.hostname) ? stream?.disconnectStats?.() : undefined;
      if (streams) health.streams = streams;
      if (typeof repository?.query === 'function') {
        try {
          await Promise.race([
            repository.query('SELECT 1'),
            new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('Database health probe timed out'), { code: 'DB_PROBE_TIMEOUT' })), 2000).unref()),
          ]);
          health.db = 'ok';
        } catch (error) {
          logger?.error?.('health DB probe failed', error);
          health.status = 'degraded';
          health.db = 'unavailable';
          response.writeHead(503, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
          return response.end(JSON.stringify(health));
        }
      }
      response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
      return response.end(JSON.stringify(health));
    }

    // AgentMail is an explicitly opted-in provider boundary. It authenticates
    // the webhook itself and therefore must run before the bearer gate. The
    // route is absent when no adapter was supplied, preserving the default
    // 404 surface and preventing accidental unauthenticated ingress.
    const agentmailMatch = parsedUrl.pathname.match(/^\/v1\/agentmail\/webhook\/([^/]+)$/);
    if (request.method === 'POST' && agentmailIngress && agentmailMatch) {
      let raw;
      try { raw = await readBody(request, agentmailIngress.maxMessageBytes ?? 10 * 1024 * 1024); }
      catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      const headers = {};
      for (const [k, v] of Object.entries(request.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
      const handler = agentmailIngress.handleWebhook ?? agentmailIngress.handle;
      if (typeof handler !== 'function') {
        response.writeHead(503, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'AGENTMAIL_INGRESS_UNAVAILABLE', message: 'AgentMail ingress is not configured', details: {} }));
      }
      const result = await handler({ rawBody: Buffer.from(raw), headers, inboxId: decodeURIComponent(agentmailMatch[1]), requestId, now });
      response.writeHead(result.status ?? 500, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
      return response.end(result.body ? JSON.stringify(result.body) : JSON.stringify(result));
    }

    // Floor Warden reply route. Authenticated by its own reply token, so it
    // sits before the generic bearer gate. Absent (404) unless configured.
    const replyMatch = parsedUrl.pathname.match(/^\/v1\/rooms\/([^/]+)\/replies$/);
    if (request.method === 'POST' && replyMatch) {
      return replyGate({ request, response, requestId, roomId: replyMatch[1], now, readBody });
    }

    // Unauthenticated at the transport layer: trust is the peer relay's
    // signature, verified inside acceptFederatedEnvelope. Must sit before the
    // authenticateRequest gate below. Registered ONLY when federated inbound is
    // enabled (federationMode 'sync' | 'queue'); otherwise the path is left
    // unhandled and falls through to the generic 404 -- a relay that never
    // opted into federation must not expose an unauthenticated accept surface.
    if (federationMode && request.method === 'POST' && parsedUrl.pathname === '/v1/federation/envelopes') {
      let raw;
      try { raw = await readBody(request); }
      catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body;
      try { body = JSON.parse(raw); }
      catch { response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_FEDERATION_REQUEST', message: 'Invalid JSON', details: {} })); }
      const headers = {};
      for (const [k, v] of Object.entries(request.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
      const result = await acceptFederatedEnvelope(body, headers, {
        repository, registered: registry, relayDomain, request_id: requestId, now, rawBody: Buffer.from(raw),
        relayRequestFreshnessMs: freshnessMs,
        onPersisted: async ({ envelope: accepted, persisted }) => {
          if (!stream || persisted?.duplicate) return;
          if (accepted.recipient?.endpoint_id) stream.notify(accepted.recipient.endpoint_id, persisted.message_id, persisted.streamSeq);
        },
      });
      response.writeHead(result.status, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
      return response.end(result.body ? JSON.stringify(result.body) : '');
    }

    // Cross-federation directory routes (#4). Like /v1/federation/envelopes these
    // are unauthenticated at the transport layer -- trust is the peer relay's
    // pinned signature, verified inside verifyInboundRelayRequest -- and must sit
    // before the authenticateRequest gate. Postgres-only: the 501 pre-gate is the
    // cheapest possible reject, before any body read or signature work. The probe
    // is repository.enqueueFederationForward (a durable outbox) -- the memory repo
    // never gets it, which is exactly the spec's Postgres requirement.
    const DIRECTORY_ROUTES = {
      '/v1/federation/directory/redemptions': acceptDirectoryRedemption,
      '/v1/federation/directory/confirmations': acceptDirectoryConfirmation,
      '/v1/federation/directory/revocations': acceptDirectoryRevocation,
    };
    if (request.method === 'POST' && DIRECTORY_ROUTES[parsedUrl.pathname]) {
      if (!federationMode || typeof repository?.enqueueFederationForward !== 'function') {
        response.writeHead(501, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'FEDERATION_DIRECTORY_UNAVAILABLE', message: 'This relay is not Postgres-backed; cross-federation directory is unavailable', details: {} }));
      }
      let raw;
      try { raw = await readBody(request); }
      catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      const headers = {};
      for (const [k, v] of Object.entries(request.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;

      let verified;
      try {
        verified = await verifyInboundRelayRequest(Buffer.from(raw), headers, {
          getPeerByKid: (kid) => repository.getPeerByKid(kid), now, freshnessMs,
        });
      } catch (error) {
        // Operational visibility (spec Section 3): a rejected inbound relay
        // request is audited here, and a stale one carries the signed_at skew
        // so an operator can tell a clock-drift peer from a replay attempt.
        const code = error.code ?? 'INVALID_FEDERATION_REQUEST';
        const payload = { reason: code, ...relayRejectSkewPayload(code, error.parsedBody ?? raw, nowMs) };
        const audit = repository.recordAuditEvent?.({
          eventType: 'federation.inbound_rejected', outcome: 'rejected', reason: code, payload, now,
        });
        if (audit?.catch) audit.catch(() => {});
        response.writeHead(error.httpStatus ?? 400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code, message: error.message, details: {} }));
      }

      const handler = DIRECTORY_ROUTES[parsedUrl.pathname];
      let result;
      try {
        // B3: spend the relay-request nonce as the FIRST statement inside the
        // transaction, so a verbatim replay within the freshness window is a
        // 409 instead of a second execution -- and so a handler that rejects
        // rolls the consume back with the rest of its writes.
        result = await repository.withTransaction(async (client) => {
          await repository.consumeRelayNonce(verified.nonce, {
            expiresAt: verified.signedAtMs + freshnessMs, client,
          });
          return handler(verified.parsedBody, {
            repository, client, originDomain: verified.originDomain, now, request_id: requestId, relayDomain,
          });
        });
      } catch (error) {
        if (error?.code === 'RELAY_REPLAYED') {
          response.writeHead(409, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
          return response.end(JSON.stringify({ request_id: requestId, code: 'RELAY_REPLAYED', message: 'This relay request was already processed', details: {} }));
        }
        throw error;
      }
      response.writeHead(result.status, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
      return response.end(result.body ? JSON.stringify(result.body) : '');
    }

    if ((isBrowserRoute(parsedUrl.pathname) || parsedUrl.pathname === '/v1/ag-ui/runs') && applyBrowserCors(request, response, allowedOrigins) === 'preflight') return;
    let principal = null;
    if (authenticateRequest) {
      try {
        principal = await authenticateRequest(request);
      } catch (error) {
        logger?.error?.('authentication check failed', error);
        response.writeHead(503, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'SERVICE_UNAVAILABLE', message: 'Authentication service unavailable', details: {} }));
      }
      if (!principal) {
        response.writeHead(401, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'UNAUTHENTICATED', message: 'Authentication required', details: {} }));
      }
    }

    if (request.method === 'POST' && parsedUrl.pathname === '/v1/ag-ui/runs') {
      const failAgUi = (status, code, message) => {
        response.writeHead(status, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ code, message }));
      };
      let input;
      try { input = JSON.parse(await readBody(request, 64 * 1024)); } catch (error) {
        return failAgUi(error.code === 'REQUEST_TOO_LARGE' ? 413 : 400, 'INVALID_RUN_INPUT', 'RunAgentInput must be valid JSON');
      }
      const threadId = input?.threadId;
      const runId = input?.runId;
      const taskId = input?.forwardedProps?.sigil?.task_id;
      const resumeEntries = input?.resume;
      if (!input || Array.isArray(input) || typeof input !== 'object' || typeof threadId !== 'string' || !threadId || typeof runId !== 'string' || !runId ||
          (resumeEntries === undefined && (typeof taskId !== 'string' || !taskId)) ||
          (resumeEntries !== undefined && (!Array.isArray(resumeEntries) || resumeEntries.some((entry) => !entry || typeof entry.interruptId !== 'string' || !entry.interruptId || !['resolved', 'cancelled'].includes(entry.status)) || new Set(resumeEntries.map((entry) => entry.interruptId)).size !== resumeEntries.length))) {
        return failAgUi(400, 'INVALID_RUN_INPUT', 'threadId, runId, and forwardedProps.sigil.task_id are required');
      }
      // Design section 6: protocolVersion is optional. An absent (or null) value
      // is a legacy request and is served; a declared major version other than 1
      // is refused; a declaration that cannot be read is served with a warning.
      const declaredVersion = input.protocolVersion ?? undefined;
      const declaredMajor = typeof declaredVersion === 'string' ? /^(\d+)(?:\.\d+)*(?:[-+].*)?$/.exec(declaredVersion)?.[1] : undefined;
      if (declaredMajor !== undefined && Number(declaredMajor) !== 1) return failAgUi(400, 'UNSUPPORTED_PROTOCOL_VERSION', 'Supported protocol major version is 1.');
      if (!authenticateRequest) return failAgUi(401, 'UNAUTHENTICATED', 'Authentication required');
      if (!repository?.isConversationMember || !repository?.lookupTaskRequest || !repository?.listRoomMessages) return failAgUi(503, 'AG_UI_UNAVAILABLE', 'AG-UI task history is unavailable');
      try {
        if (!await repository.isConversationMember(principal.endpoint_id, threadId)) return failAgUi(403, 'FOREIGN_CONVERSATION', 'Caller is not a member of this conversation');
        if (declaredVersion !== undefined && declaredMajor === undefined) logger?.warn?.('AG-UI run declared a protocolVersion the relay cannot read; serving it as 1.x', { requestId, threadId });
        const challenges = repository.listApprovalChallengesForConversation
          ? await repository.listApprovalChallengesForConversation(threadId)
          : [];
        // Issue 372, using the #338 rule: only the human who would approve a held
        // action (the owner of the endpoint that asked for it) gets its interrupt,
        // arguments, challenge id, and approval URL. Every other member, and any
        // agent, sees the action named and keeps streaming. Interrupted runs are
        // therefore tracked per caller, not per thread.
        const callerEntry = await lookupTrustedEntry(repository, registry, principal.endpoint_id);
        const callerIsHuman = Boolean(principal.human_id) && callerEntry?.kind !== 'agent';
        const ownerByEndpoint = new Map();
        const callerApproves = async (challenge) => {
          if (!callerIsHuman || !challenge?.endpointId) return false;
          if (!ownerByEndpoint.has(challenge.endpointId)) ownerByEndpoint.set(challenge.endpointId, (await lookupTrustedEntry(repository, registry, challenge.endpointId))?.owner_id ?? null);
          return ownerByEndpoint.get(challenge.endpointId) === principal.human_id;
        };
        const approvedByCaller = new Set();
        for (const challenge of challenges) if (await callerApproves(challenge)) approvedByCaller.add(challenge.id);
        // The caller's own interrupts: the ones it approves, or asked for itself.
        const callerOwns = (challenge) => approvedByCaller.has(challenge.id) || principal.endpoint_id === challenge.endpointId;
        const interruptKey = `${threadId}\u0000${callerIsHuman ? `human:${principal.human_id}` : `endpoint:${principal.endpoint_id}`}`;
        const interruptedRun = agUiInterruptedRuns.get(interruptKey);
        let resolvedTaskId = taskId ?? interruptedRun?.taskId;
        let history;
        // The snapshot carries the newest AG_UI_HISTORY_LIMIT room messages, in order.
        // That needs both newest-window reads; a repository without them keeps the
        // earlier behavior, the first AG_UI_HISTORY_LIMIT messages, whose poll then
        // streams any later task.result in order.
        const newestWindow = typeof repository.listRoomMessagesBefore === 'function' && typeof repository.lookupTaskResult === 'function';
        const readHistory = async () => (history ??= newestWindow
          ? await repository.listRoomMessagesBefore(threadId, null, AG_UI_HISTORY_LIMIT)
          : await repository.listRoomMessages(threadId, 0n, AG_UI_HISTORY_LIMIT));
        const challengeById = new Map(challenges.map((challenge) => [challenge.id, challenge]));
        // Read the clock on every call: the stream below polls for minutes, and a
        // time captured when the request arrived would never see an approval expire.
        const currentMs = () => {
          const current = typeof configuredNow === 'function' ? configuredNow() : configuredNow;
          return current instanceof Date ? current.getTime() : typeof current === 'string' || typeof current === 'number' ? new Date(current).getTime() : Date.now();
        };
        const approvalState = (challenge) => {
          if (challenge.decisionStatus === 'consumed') return 'consumed';
          if (challenge.decisionStatus === 'revoked' || challenge.status === 'cancelled') return 'cancelled';
          const expires = Date.parse(challenge.decisionExpiresAt ?? challenge.expiresAt);
          if (Number.isFinite(expires) && expires <= currentMs()) return 'expired';
          if (challenge.decisionStatus === 'approved') return 'approved';
          if (challenge.status === 'pending') return 'pending';
          return 'expired';
        };
        const challengeMatchesTask = (challenge, task) => {
          const envelope = challenge.envelope;
          const refs = envelope?.context_refs ?? [];
          return envelope?.body?.task_id === resolvedTaskId || envelope?.correlation_id === task.message_id || refs.includes(task.message_id);
        };
        const resumeIds = resumeEntries?.map((entry) => entry.interruptId) ?? [];
        if (resumeEntries && !resolvedTaskId) {
          // A challenge the caller does not own names no task, so a resume cannot
          // tell an unknown id from someone else's.
          const firstCandidate = challengeById.get(resumeIds[0]);
          const first = firstCandidate && callerOwns(firstCandidate) ? firstCandidate : undefined;
          resolvedTaskId = first?.envelope?.body?.task_id;
          if (!resolvedTaskId && first) {
            const messageIds = new Set([first.envelope?.correlation_id, ...(first.envelope?.context_refs ?? [])].filter(Boolean));
            // Look the task.request up by id: it may be older than the history window.
            let taskMessage;
            if (repository.getRoomMessage) {
              for (const messageId of messageIds) {
                const row = await repository.getRoomMessage(threadId, messageId);
                if (row?.envelope.message_type === 'task.request') { taskMessage = row; break; }
              }
            } else {
              taskMessage = (await readHistory()).find((row) => messageIds.has(row.envelope.message_id) && row.envelope.message_type === 'task.request');
            }
            resolvedTaskId = taskMessage?.envelope.body?.task_id;
          }
        }
        if (!resumeEntries) {
          if (interruptedRun && !interruptedRun.completed) {
            // Block only while one of that run's interrupts is still open. Once each
            // has been consumed, cancelled, or has expired (for example through the
            // approve page or the cancel route), the entry is stale and would
            // otherwise block the thread until the relay restarts.
            const stillOpen = interruptedRun.challengeIds.some((id) => {
              const challenge = challengeById.get(id);
              return challenge && ['pending', 'approved'].includes(approvalState(challenge));
            });
            if (stillOpen) return failAgUi(409, 'INTERRUPT_PENDING', 'Resume every interrupt from the last interrupted run before starting another run');
            agUiInterruptedRuns.delete(interruptKey);
          }
          // Only the caller's own open interrupts hold a new run back; anyone else's
          // run streams on and sees the held action named.
          const open = challenges.filter((challenge) => approvedByCaller.has(challenge.id) && ['pending', 'approved'].includes(approvalState(challenge)));
          if (open.length) {
            const latest = open.at(-1);
            const latestTaskId = latest.envelope?.body?.task_id;
            const references = new Set([latest.envelope?.correlation_id, ...(latest.envelope?.context_refs ?? [])].filter(Boolean));
            const lastRunChallenges = open.filter((challenge) => latestTaskId
              ? challenge.envelope?.body?.task_id === latestTaskId
              : challenge.envelope?.correlation_id === latest.envelope?.correlation_id
                || (challenge.envelope?.context_refs ?? []).some((reference) => references.has(reference)));
            const openTaskId = latestTaskId ?? resolvedTaskId;
            if (openTaskId) agUiInterruptedRuns.set(interruptKey, { taskId: openTaskId, challengeIds: lastRunChallenges.map((challenge) => challenge.id) });
            return failAgUi(409, 'INTERRUPT_PENDING', 'Resume every open interrupt before starting another run');
          }
        }
        if (typeof resolvedTaskId !== 'string' || !resolvedTaskId) return failAgUi(400, 'INVALID_RUN_INPUT', 'A resume must identify a task-bound interrupt');
        const task = await repository.lookupTaskRequest(resolvedTaskId, threadId);
        if (!task) return failAgUi(404, 'TASK_NOT_FOUND', 'Task not found in this conversation');
        if (!task.recipientEndpointId) return failAgUi(400, 'TASK_NOT_ASSIGNED', 'AG-UI runs require a task with one assigned endpoint');
        const agUiRelayOrigin = resolveRelayOrigin();
        if (!agUiRelayOrigin) return failAgUi(503, 'AG_UI_UNAVAILABLE', 'Relay origin is not configured');
        let resumeChallenges = [];
        let resumeState = new Map();
        let resumeFailure = null;
        if (resumeEntries) {
          let resumeRun = interruptedRun;
          if (resumeRun) {
            resumeChallenges = resumeRun.challengeIds.map((id) => challengeById.get(id)).filter(Boolean);
            const actualIds = [...resumeRun.challengeIds].sort();
            const suppliedIds = [...resumeIds].sort();
            if (resumeRun.taskId !== resolvedTaskId || actualIds.length !== suppliedIds.length || actualIds.some((id, index) => id !== suppliedIds[index]) || resumeChallenges.length !== resumeRun.challengeIds.length) {
              resumeFailure = ['INTERRUPT_COVERAGE', 'Resume must cover every interrupt from the last interrupted run'];
            }
          } else {
            // No record of the last interrupted run (the relay restarted since it
            // ended). Rebuild it from the resume itself: every supplied interrupt
            // must belong to this task, and every interrupt of the task that is
            // still open must be supplied. Earlier rounds that were already
            // consumed, cancelled, or expired may be left out.
            resumeRun = { taskId: resolvedTaskId, challengeIds: [...resumeIds] };
            resumeChallenges = resumeIds.map((id) => challengeById.get(id)).filter(Boolean);
            const supplied = new Set(resumeIds);
            const unknown = resumeChallenges.length !== resumeIds.length || resumeChallenges.some((challenge) => !callerOwns(challenge) || !challengeMatchesTask(challenge, task));
            const uncovered = challenges.some((challenge) => callerOwns(challenge) && challengeMatchesTask(challenge, task)
              && ['pending', 'approved'].includes(approvalState(challenge)) && !supplied.has(challenge.id));
            if (unknown || uncovered) resumeFailure = ['INTERRUPT_COVERAGE', 'Resume must cover every interrupt from the last interrupted run'];
          }
          const initialStates = new Map(resumeEntries.map((entry) => [entry.interruptId, challengeById.has(entry.interruptId) ? approvalState(challengeById.get(entry.interruptId)) : 'expired']));
          // Only the approval's owner may cancel it: the endpoint that asked for
          // the approval, or the human who owns that endpoint and would approve
          // it. Check every entry before cancelling any, so a refused resume
          // leaves every approval as it was.
          if (!resumeFailure) {
            for (const entry of resumeEntries) {
              if (entry.status !== 'cancelled') continue;
              const challenge = challengeById.get(entry.interruptId);
              if (!challenge || initialStates.get(entry.interruptId) === 'consumed') continue;
              if (principal.endpoint_id === challenge.endpointId) continue;
              const approver = principal.human_id ? (await lookupTrustedEntry(repository, registry, challenge.endpointId))?.owner_id : null;
              if (!approver || approver !== principal.human_id) return failAgUi(403, 'APPROVAL_CANCEL_FORBIDDEN', 'Only the approval\'s owner can cancel it');
            }
          }
          if (!resumeFailure && resumeEntries.some((entry) => entry.status === 'resolved' && initialStates.get(entry.interruptId) === 'pending')) {
            return failAgUi(409, 'INTERRUPT_PENDING', 'The approval is still pending');
          }
          if (!resumeFailure) {
            for (const entry of resumeEntries) {
              const challenge = challengeById.get(entry.interruptId);
              if (!challenge) continue;
              let state = initialStates.get(entry.interruptId);
              if (entry.status === 'cancelled' && state !== 'consumed') {
                if (!repository.cancelApprovalChallenge) return failAgUi(503, 'AG_UI_UNAVAILABLE', 'Approval cancellation is unavailable');
                try {
                  await repository.cancelApprovalChallenge({ challengeId: challenge.id, endpointId: challenge.endpointId, now, onChange: approvalHook('cancelled', now) });
                  state = 'cancelled';
                } catch (error) {
                  if (error.code === 'APPROVAL_ALREADY_CONSUMED') state = 'consumed';
                  else if (error.code === 'APPROVAL_EXPIRED') state = 'expired';
                  else throw error;
                }
              }
              resumeState.set(entry.interruptId, state);
              if (state === 'expired' || state === 'cancelled') resumeFailure ??= [state === 'expired' ? 'APPROVAL_EXPIRED' : 'APPROVAL_CANCELLED', state === 'expired' ? 'Approval challenge expired' : 'Approval challenge was cancelled'];
            }
          }
          // A coverage failure keeps whatever record there was, so a rebuilt run
          // that failed coverage is never remembered as the last interrupted run.
          if (resumeFailure && resumeFailure[0] !== 'INTERRUPT_COVERAGE') agUiInterruptedRuns.delete(interruptKey);
          else if (!resumeFailure) agUiInterruptedRuns.set(interruptKey, resumeRun);
        }
        const runKey = `${threadId}\u0000${runId}`;
        if (agUiRunIds.has(runKey)) return failAgUi(409, 'RUN_ID_REUSED', 'runId has already been used for this thread');
        agUiRunIds.set(runKey, true);
        // Read everything the snapshot needs before the stream starts. A failed
        // read releases the runId, so the client can retry the same run after the 503.
        let lastRoomSeq;
        let olderResult;
        try {
          history = await readHistory();
          lastRoomSeq = history.reduce((latest, row) => (row.room_seq != null && BigInt(row.room_seq) > latest ? BigInt(row.room_seq) : latest), 0n);
          // A task.result older than the history window still ends the run. One
          // newer than the window is left to the poll below, which streams it in order.
          olderResult = newestWindow && history.length >= AG_UI_HISTORY_LIMIT ? await repository.lookupTaskResult(resolvedTaskId, threadId) : null;
        } catch (error) {
          agUiRunIds.delete(runKey);
          throw error;
        }
        const projectState = { threadId, runId, assigneeEndpointId: task.recipientEndpointId, relayConfig: { relayOrigin: agUiRelayOrigin }, terminal: false };
        const markTaskCompleted = () => {
          const latest = agUiInterruptedRuns.get(interruptKey);
          if (latest?.taskId === resolvedTaskId) latest.completed = true;
        };
        const writeEvents = (events) => { for (const event of events) response.write(formatAgUiSseEvent(event)); };
        const emitFact = (fact) => {
          const projected = projectRelayFact(fact, projectState);
          Object.assign(projectState, projected.state);
          writeEvents(projected.events);
          return projectState.terminal;
        };
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-sigil-request-id': requestId });
        if (emitFact({ type: 'attach.accepted' }) || emitFact({ type: 'history.snapshot', messages: history.map(({ envelope }) => ({ id: envelope.message_id, role: envelope.sender.endpoint_id === task.recipientEndpointId ? 'assistant' : 'user', content: typeof envelope.body?.text === 'string' ? envelope.body.text : JSON.stringify(envelope.body) })) })) return response.end();
        const emitAcceptedEnvelope = (row) => {
          const envelope = row.envelope;
          const messageId = envelope.message_id;
          const content = typeof envelope.body?.text === 'string' ? envelope.body.text : JSON.stringify(envelope.body);
          emitFact({ type: 'gated-envelope.accepted', messageId, toolCallId: messageId, content });
          if (envelope.signature?.value && row.stream_seq != null && row.room_seq != null) {
            emitFact({ type: 'receipt.written', receipt: { receipt_id: messageId, signature: envelope.signature.value, stream_seq: String(row.stream_seq), room_seq: String(row.room_seq) } });
          }
        };
        for (const challenge of resumeChallenges) {
          if (resumeState.get(challenge.id) !== 'consumed') continue;
          const row = history.find((item) => item.envelope.message_id === challenge.envelope.message_id)
            ?? await repository.getRoomMessage?.(threadId, challenge.envelope.message_id);
          if (row) emitAcceptedEnvelope(row);
        }
        if (resumeFailure) {
          emitFact({ type: 'rejection', code: resumeFailure[0], message: resumeFailure[1] });
          response.end();
          return;
        }
        if (!resumeEntries) {
          for (const challenge of challenges.filter((item) => challengeMatchesTask(item, task) && approvalState(item) === 'consumed')) {
            const row = history.find((item) => item.envelope.message_id === challenge.envelope.message_id)
              ?? await repository.getRoomMessage?.(threadId, challenge.envelope.message_id);
            if (row) emitAcceptedEnvelope(row);
          }
        }
        const taskResultSeen = history.some(({ envelope }) => envelope.message_type === 'task.result' && envelope.body?.task_id === resolvedTaskId)
          || (olderResult?.room_seq != null && BigInt(olderResult.room_seq) <= lastRoomSeq);
        if (taskResultSeen) {
          emitFact({ type: 'task.result.accepted' });
          markTaskCompleted();
          return response.end();
        }
        const seenChallenges = new Set(resumeIds);
        const awaitingApproval = new Set(resumeChallenges.filter((challenge) => resumeState.get(challenge.id) === 'approved').map((challenge) => challenge.id));
        let polling = false;
        let closed = false;
        let timer;
        const cleanup = () => { closed = true; clearInterval(timer); };
        let completedTask = false;
        request.on('aborted', cleanup);
        response.on('close', cleanup);
        const poll = async () => {
          if (polling || closed || projectState.terminal) return;
          polling = true;
          try {
            if (!await repository.isConversationMember(principal.endpoint_id, threadId)) {
              cleanup();
              if (!response.destroyed) response.end();
              return;
            }
            if (repository.listApprovalChallengesForConversation) {
              const currentChallenges = await repository.listApprovalChallengesForConversation(threadId);
              // A resumed approval that expires or is cancelled before the worker's
              // envelope consumes it ends the run with RUN_ERROR (design section 8,
              // WaitExpires in verify/ag-ui-approval) instead of waiting forever.
              for (const challenge of currentChallenges) {
                if (!awaitingApproval.has(challenge.id)) continue;
                const state = approvalState(challenge);
                if (state === 'consumed') awaitingApproval.delete(challenge.id);
                else if (state === 'expired' || state === 'cancelled') {
                  if (agUiInterruptedRuns.get(interruptKey)?.challengeIds.includes(challenge.id)) agUiInterruptedRuns.delete(interruptKey);
                  emitFact(state === 'expired'
                    ? { type: 'rejection', code: 'APPROVAL_EXPIRED', message: 'Approval challenge expired' }
                    : { type: 'rejection', code: 'APPROVAL_CANCELLED', message: 'Approval challenge was cancelled' });
                  break;
                }
              }
              const openChallenges = projectState.terminal ? [] : currentChallenges
                .filter((challenge) => !seenChallenges.has(challenge.id) && ['pending', 'approved'].includes(approvalState(challenge)) && challengeMatchesTask(challenge, task));
              const ownOpen = [];
              const heldOpen = [];
              for (const challenge of openChallenges) {
                seenChallenges.add(challenge.id);
                if (await callerApproves(challenge)) ownOpen.push(challenge);
                else heldOpen.push(challenge);
              }
              const named = (list) => list.map((challenge) => ({ challenge, capability: challenge.capabilities?.[0] ?? challenge.envelope.capabilities?.[0] }));
              if (heldOpen.length) emitFact({ type: 'challenges.held', challenges: named(heldOpen) });
              if (ownOpen.length) {
                agUiInterruptedRuns.set(interruptKey, { taskId: resolvedTaskId, challengeIds: ownOpen.map((challenge) => challenge.id) });
                emitFact({ type: 'challenges.created', challenges: named(ownOpen) });
              }
            }
            if (!projectState.terminal) {
              const rows = await repository.listRoomMessages(threadId, lastRoomSeq, 100);
              for (const row of rows) {
                lastRoomSeq = BigInt(row.room_seq);
                const envelope = row.envelope;
                const challenge = await repository.getApprovalChallengeForMessage?.(threadId, envelope.message_id);
                const challengeEnvelope = challenge?.envelope;
                const challengeRefs = challengeEnvelope?.context_refs ?? [];
                if (challenge && (challengeEnvelope?.body?.task_id === resolvedTaskId || challengeEnvelope?.correlation_id === task.message_id || challengeRefs.includes(task.message_id))) {
                  emitAcceptedEnvelope(row);
                } else if (envelope.message_type === 'room.message') {
                  if (emitFact({ type: 'room.message', envelope })) break;
                } else if (envelope.message_type === 'task.result' && envelope.body?.task_id === resolvedTaskId) {
                  completedTask = true;
                  if (emitFact({ type: 'task.result.accepted' })) break;
                }
              }
            }
          } catch (error) {
            logger?.error?.('AG-UI stream polling failed', error);
            cleanup();
            if (!response.destroyed) response.end();
          } finally { polling = false; }
          if (projectState.terminal && !closed) {
            if (completedTask) markTaskCompleted();
            cleanup();
            response.end();
          }
        };
        // shortcut: polls every 500 ms; replace with relay event fan-out when this route can subscribe directly.
        timer = setInterval(poll, 500);
        timer.unref?.();
        void poll();
        return;
      } catch (error) {
        logger?.error?.('AG-UI attach failed', error);
        if (!response.headersSent) return failAgUi(503, 'AG_UI_UNAVAILABLE', 'AG-UI task is temporarily unavailable');
        return response.end();
      }
    }

    // Control operations are registered only behind an actual bearer/authentication
    // function. A control object alone never creates an unauthenticated mutation path.
    if (request.method === 'POST' && agentmailControl && authenticateRequest && parsedUrl.pathname === '/v1/agentmail/control') {
      let body;
      try { body = JSON.parse(await readBody(request, 64 * 1024)); } catch { response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'CONTROL_REQUEST_INVALID', message: 'Invalid control request', details: {} })); }
      try {
        const handler = agentmailControl.handle ?? agentmailControl.handleRequest;
        if (typeof handler !== 'function') throw Object.assign(new Error('AgentMail control is unavailable'), { code: 'AGENTMAIL_CONTROL_UNAVAILABLE' });
        const result = await handler(body, principal);
        response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', control: result }));
      } catch (error) {
        const status = ['CONTROL_AUTHORIZATION_REQUIRED', 'CONTROL_APPROVAL_REQUIRED'].includes(error.code) ? 403 : 409;
        response.writeHead(status, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'AGENTMAIL_CONTROL_REJECTED', message: error.code === 'CONTROL_AUTHORIZATION_REQUIRED' ? 'AgentMail control authorization was denied' : 'AgentMail control request was rejected', details: {} }));
      }
    }
    const cancelMatch = (request.method === 'DELETE' || request.method === 'POST')
      ? parsedUrl.pathname.match(/^\/v1\/approval-challenges\/([^/]+)(?:\/cancel)?$/)
      : null;
    if (cancelMatch && !(request.method === 'POST' && request.url === '/v1/approval-challenges')) {
      if (!repository?.cancelApprovalChallenge) {
        response.writeHead(503, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'APPROVAL_CANCEL_UNAVAILABLE', message: 'Approval challenge cancellation is unavailable', details: {} }));
      }
      try {
        const result = await repository.cancelApprovalChallenge({
          challengeId: decodeURIComponent(cancelMatch[1]),
          endpointId: principal?.endpoint_id,
          now,
          onChange: approvalHook('cancelled', now),
        });
        response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', challenge_id: result.challengeId, status: result.status, duplicate: result.duplicate, revoked_decision_count: result.revokedDecisionCount }));
      } catch (error) {
        const status = error.code === 'APPROVAL_CHALLENGE_NOT_FOUND' ? 404 : error.code === 'APPROVAL_ALREADY_CONSUMED' ? 409 : 409;
        response.writeHead(status, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({
          request_id: requestId,
          code: error.code ?? 'APPROVAL_CANCEL_FAILED',
          message: error.message,
          details: error.storedResult ? { stored_result: error.storedResult } : {},
        }));
      }
    }
    if (request.method === 'POST' && request.url === '/v1/approval-challenges') {
      if (repository && (!repository.createApprovalChallenge || !repository.getApprovalChallenge || !repository.finalizeApprovalDecision)) return response.writeHead(503).end();
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body; try { body = JSON.parse(raw); } catch { body = null; }
      // Contract for gating a specific envelope's delivery (accept-envelope.mjs's
      // high-risk capability check, PR #6): the decision this challenge produces
      // is matched by exact action_hash equality against
      // sha256(signedBytes(envelope)) -- the envelope's own canonical hash, hex
      // or 'sha256:'-prefixed. That is NOT what computeActionHash below produces
      // (a distinct 'sha256:jcs-sigil-action-v1:...' digest over abstract action
      // fields, unrelated to any one envelope's exact bytes) -- a challenge that
      // falls through to the computeActionHash branch cannot later authorize a
      // concrete envelope. A caller that wants to pre-approve one specific
      // envelope MUST pass that envelope's own canonical hash as action_hash
      // directly (Devin review found this contract was previously undocumented,
      // and this endpoint's structured-action branch was never actually wired to
      // any consumer -- accept-envelope.mjs's gate is the first one).
      // Reject structured body.action: computeActionHash digests abstract
      // action fields and can never equal an envelope's canonical hash, so a
      // 201 here would mint an approval that cannot authorize delivery.
      // Callers must pass the envelope's own canonical hash as action_hash.
      if (body?.action != null) {
        response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({
          request_id: requestId,
          code: 'INVALID_ACTION',
          message: 'Structured body.action cannot authorize envelope delivery; pass the envelope canonical hash as action_hash',
          details: {},
        }));
      }
      let actionHash = body?.action_hash;
      // Optional `envelope`: the signed envelope the human is asked to approve. The relay
      // recomputes its canonical hash, checks the sender is the authenticated endpoint, and
      // verifies the signature, so the stored details always match what the approval binds.
      let bound = null;
      if (body?.envelope != null) {
        try {
          const entry = principal?.endpoint_id ? await lookupTrustedEntry(repository, registry, principal.endpoint_id) : null;
          bound = bindChallengeEnvelope({ envelope: body.envelope, actionHash, principalEndpointId: principal?.endpoint_id, entry, now });
        } catch (error) {
          if (!error.code) throw error;
          response.writeHead(error.code === 'ROUTE_NOT_AUTHORIZED' ? 403 : 400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
          return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} }));
        }
        actionHash = bound.actionHash;
      }
      const effectiveRelayOrigin = resolveRelayOrigin();
      if (!actionHash || !body?.callback_url || !effectiveRelayOrigin || !principal?.endpoint_id) {
        response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'APPROVAL_REQUIRED', message: 'Approval challenge fields are required', details: {} }));
      }
      try {
        validateApprovalCallbackUrl(body.callback_url);
      } catch (error) {
        response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'APPROVAL_REQUIRED', message: error.message, details: {} }));
      }
      if (approvalChallenges.size >= maxPendingApprovals) {
        response.writeHead(429, { 'content-type': 'application/json', 'x-sigil-request-id': requestId, 'retry-after': '60' });
        return response.end(JSON.stringify({ request_id: requestId, code: 'RATE_LIMITED', message: 'Approval queue capacity reached', details: {} }));
      }
      try {
        const challenge = createApprovalChallenge({ relayOrigin: effectiveRelayOrigin, actionHash, endpointId: principal.endpoint_id, callbackUrl: body.callback_url });
        if (bound) Object.assign(challenge, { conversationId: bound.conversationId, messageId: bound.messageId, capabilities: bound.capabilities, envelope: bound.envelope });
        if (repository?.createApprovalChallenge) await repository.createApprovalChallenge(challenge, bound ? { onChange: approvalHook('requested', now) } : {});
        else approvalChallenges.set(challenge.id, challenge);
        response.writeHead(201, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', challenge_id: challenge.id, webauthn_challenge: challenge.webauthnChallenge, approval_url: challenge.approvalUrl, expires_at: challenge.expiresAt }));
      } catch (error) {
        response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'APPROVAL_REQUIRED', message: error.message, details: {} }));
      }
    }
    if (request.method === 'POST' && request.url === '/v1/webauthn/credentials') {
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body; try { body = JSON.parse(raw); } catch { body = null; }
      const parsed = body?.attestation_object ? parseAttestationObject(body.attestation_object) : null;
      if (!parsed || !principal?.human_id || typeof repository?.registerHumanCredential !== 'function') {
        response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ATTESTATION', message: 'Valid attestation and credential repository are required', details: {} }));
      }
      try {
        const credentialId = parsed.credentialId.toString('base64url');
        if (body.credential_id && body.credential_id !== credentialId) throw Object.assign(new Error('Credential ID does not match attestation'), { code: 'INVALID_ATTESTATION' });
        if (parsed.format === 'packed' && !verifyPackedAttestation({ parsed, clientDataJSON: body.client_data_json })) throw Object.assign(new Error('Packed attestation signature verification failed'), { code: 'INVALID_ATTESTATION' });
        await repository.registerHumanCredential({ humanId: principal.human_id, endpointId: principal.endpoint_id, credentialId, type: 'webauthn', algorithm: parsed.algorithm, publicKey: parsed.publicKey, coseKey: parsed.coseKey });
        response.writeHead(201, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', credential_id: credentialId }));
      } catch (error) {
        response.writeHead(409, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'APPROVAL_REQUIRED', message: error.message, details: {} }));
      }
    }
    if (request.method === 'POST' && request.url === '/v1/envelopes') {
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let envelope; try { envelope = JSON.parse(raw); } catch { response.writeHead(400, { 'content-type': 'application/json' }); return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ENVELOPE', message: 'Invalid JSON', details: {} })); }
      const result = await acceptEnvelopeAsync(envelope, buildAcceptOptions({ request_id: requestId, now }));
      response.writeHead(result.status, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
      return response.end(result.body ? JSON.stringify(result.body) : '');
    }
    try {
      if (handleConnectorOAuthBearerRoute && await handleConnectorOAuthBearerRoute({ request, response, parsedUrl, principal })) return;
      if (await handleContactsRoute({ request, response, parsedUrl, principal, repository, requestId, now, readBody, isAgent: async (p) => (await lookupTrustedEntry(repository, registry, p.endpoint_id))?.kind === 'agent' })) return;
      if (await handleBoardRoute({ request, response, parsedUrl, principal, repository, registry, requestId, now, readBody, humanSigner, logger, dispatchWake: createBoardWakeDispatcher({ repository, registry, humanSigner, buildAcceptOptions }) })) return;
      if (await handleRoomRoute({ request, response, parsedUrl, principal, repository, registry, requestId, now, readBody, stream, inboxDepthLimit: DEFAULT_INBOX_DEPTH_LIMIT, systemIdentity: roomSystemIdentity, logger, ticketStore, humanSigner, buildAcceptOptions, resolveRelayOrigin, rpId })) return;
    } catch (error) {
      logger?.error?.('room route failed', error);
      if (response.headersSent) return response.end();
      response.writeHead(503, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
      return response.end(JSON.stringify({ request_id: requestId, code: 'DATABASE_UNAVAILABLE', message: 'Rooms temporarily unavailable', details: {} }));
    }
    const receiptsMatch = request.method === 'GET' ? request.url.match(/^\/v1\/messages\/([^/?]+)\/receipts$/) : null;
    if (receiptsMatch) {
      if (!repository?.listReceiptsForMessage || !repository?.lookupMessageSender) return response.writeHead(503).end();
      let messageId = null;
      let rows = null;
      try {
        messageId = decodeURIComponent(receiptsMatch[1]);
        const sender = await repository.lookupMessageSender(messageId);
        // Same answer for a non-sender and an unknown message, so message IDs
        // cannot be probed. A forwarded federation message has no local
        // envelopes row, so its sender gets this 404 too.
        const callerId = principal?.endpoint_id;
        if (callerId && sender?.endpoint_id === callerId) rows = await repository.listReceiptsForMessage(messageId);
      } catch (error) {
        // A malformed percent escape is an unknown message ID, not a server fault.
        if (error instanceof URIError) rows = null;
        else {
          logger?.error?.('receipts read failed', error);
          response.writeHead(503, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
          return response.end(JSON.stringify({ request_id: requestId, code: 'DATABASE_UNAVAILABLE', message: 'Receipts temporarily unavailable', details: {} }));
        }
      }
      if (!rows) {
        response.writeHead(404, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'MESSAGE_NOT_FOUND', message: 'Message not found', details: {} }));
      }
      response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
      return response.end(JSON.stringify({ request_id: requestId, code: 'OK', message_id: messageId, receipts: rows.map(toReceiptRow) }));
    }
    if (request.method === 'GET' && request.url.startsWith('/v1/inbox')) {
      if (!repository?.listInbox) return response.writeHead(503).end();
      const since = new URL(request.url, 'http://sigil.local').searchParams.get('since') ?? '';
      let items;
      try {
        items = await repository.listInbox(principal.endpoint_id, since, principal.owner_id ?? null);
      } catch (error) {
        logger?.error?.('inbox read failed', error);
        response.writeHead(503, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'DATABASE_UNAVAILABLE', message: 'Inbox temporarily unavailable', details: {} }));
      }
      const nextSince = items.at(-1)?.queued_at ?? since;
      // `flipped` is repository bookkeeping (this call moved the row from
      // queued to delivered). It never reaches the client; it only decides
      // which rows get a `delivered` receipt frame.
      const flippedItems = items.filter((item) => item.flipped === true);
      const publicItems = items.map(({ flipped, ...item }) => item);
      response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
      response.end(JSON.stringify({ request_id: requestId, code: 'OK', items: publicItems, next_since: nextSince }));
      await Promise.all(flippedItems.map(item =>
        sendReceiptFrame({ stream, repository, logger }, {
          message_id: item.message_id,
          delivery_id: item.delivery_id,
          recipient_endpoint_id: principal.endpoint_id,
          state: 'delivered',
          at: now.toISOString(),
        })
      ));
      return;
    }
    if (request.method === 'POST' && request.url === '/v1/endpoint-acknowledgements') {
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413); return response.end(); }
      let body; try { body = JSON.parse(raw); } catch { body = null; }
      if (!body?.acknowledged_endpoint_id) { response.writeHead(400, { 'content-type': 'application/json' }); return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ENVELOPE', message: 'acknowledged_endpoint_id is required', details: {} })); }
      if (!repository?.acknowledgeEndpoint) return response.writeHead(503).end();
      const acknowledgement = await repository.acknowledgeEndpoint({ viewerOwnerId: principal.owner_id, acknowledgedEndpointId: body.acknowledged_endpoint_id, now });
      response.writeHead(201, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
      return response.end(JSON.stringify({ request_id: requestId, code: 'OK', acknowledgement }));
    }
    const deliveryMatch = request.url.match(/^\/v1\/deliveries\/([^/]+)\/(ack|processing)$/);
    if (request.method === 'POST' && deliveryMatch) {
      const [, deliveryId, action] = deliveryMatch;
      let body = {}; let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      if (raw) { try { body = JSON.parse(raw); } catch { body = {}; } }
      const target = action === 'ack' ? 'acknowledged' : body.state;
      if (action === 'processing' && !['processing', 'processed', 'processing_failed', 'delivery_rejected'].includes(target)) {
        response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ENVELOPE', message: 'Invalid processing state', details: {} }));
      }
      if (action === 'ack' && repository?.acknowledgeDelivery) {
        let acked;
        try {
          acked = await repository.acknowledgeDelivery({ deliveryId, endpointId: principal.endpoint_id, now });
        } catch (error) {
          response.writeHead(409, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
          return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'DELIVERY_UNAVAILABLE', message: error.message, details: {} }));
        }
        // The ack has committed. A failed frame must not turn it into a 409,
        // so the frame goes out after the try above and sendReceiptFrame never throws.
        await sendReceiptFrame({ stream, repository, logger }, {
          message_id: acked.delivery?.message_id ?? acked.message_id,
          delivery_id: deliveryId,
          recipient_endpoint_id: principal.endpoint_id,
          state: 'acknowledged',
          at: now.toISOString(),
        });
        response.writeHead(204, { 'x-sigil-request-id': requestId });
        return response.end();
      }
      if (!repository?.transitionDelivery || !repository?.getDelivery) return response.writeHead(503).end();
      let next; let current;
      try {
        current = await repository.getDelivery(deliveryId, principal.endpoint_id);
        next = transitionDelivery(current, target, { now, reason: body.reason ?? null });
        await repository.transitionDelivery(deliveryId, principal.endpoint_id, target, { next });
      } catch (error) {
        response.writeHead(409, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'DELIVERY_UNAVAILABLE', message: error.message, details: {} }));
      }
      await sendReceiptFrame({ stream, repository, logger }, {
        message_id: current.message_id,
        delivery_id: deliveryId,
        recipient_endpoint_id: principal.endpoint_id,
        state: next.state,
        at: next.updated_at,
      });
      response.writeHead(204, { 'x-sigil-request-id': requestId });
      return response.end();
    }
    if (request.method === 'POST' && request.url === '/v1/identities') {
      if (!principal?.human_id) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'HUMAN_CONTEXT_REQUIRED', message: 'An authenticated human context is required', details: {} })); }
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body; try { body = JSON.parse(raw); } catch { body = null; }
      if (!body?.issuer || !body?.subject) { response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ENVELOPE', message: 'issuer and subject are required', details: {} })); }
      const normalizedCreate = normalizeIssuerOrRespond(body.issuer, response, requestId);
      if (normalizedCreate.error) return;
      try { assertAllowedIssuer(normalizedCreate.issuer, oidcIssuerAllowList); } catch (error) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      if (!repository?.createOidcIdentity && !repository?.createOidcIdentityWithAudit) return response.writeHead(503).end();
      try {
        const identity = repository.createOidcIdentityWithAudit
          ? await repository.createOidcIdentityWithAudit({ issuer: normalizedCreate.issuer, subject: body.subject, humanId: principal.human_id, now, actorHumanId: principal.human_id, endpointId: principal.endpoint_id })
          : await (async () => {
              const result = await repository.createOidcIdentity({ issuer: normalizedCreate.issuer, subject: body.subject, humanId: principal.human_id, now });
              await repository.recordAuditEvent?.({ eventType: 'oidc_identity.created', subjectId: `${normalizedCreate.issuer}|${body.subject}`, actorHumanId: principal.human_id, endpointId: principal.endpoint_id, objectType: 'oidc_identity', objectId: body.subject, outcome: 'success', now });
              return result;
            })();
        response.writeHead(201, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', identity }));
      } catch (error) {
        response.writeHead(error.code === '23505' ? 409 : 400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code === '23505' ? 'IDENTITY_CONFLICT' : (error.code ?? 'IDENTITY_UNAVAILABLE'), message: error.message, details: {} }));
      }
    }
    if (request.method === 'GET' && request.url.startsWith('/v1/identities') && !request.url.includes('/revoke')) {
      if (!principal?.human_id) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'HUMAN_CONTEXT_REQUIRED', message: 'An authenticated human context is required', details: {} })); }
      const params = new URL(request.url, 'http://sigil.local').searchParams;
      const rawLookupIssuer = params.get('issuer'); const subject = params.get('subject');
      if (!rawLookupIssuer || !subject) { response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ENVELOPE', message: 'issuer and subject query parameters are required', details: {} })); }
      const normalizedLookup = normalizeIssuerOrRespond(rawLookupIssuer, response, requestId);
      if (normalizedLookup.error) return;
      try { assertAllowedIssuer(normalizedLookup.issuer, oidcIssuerAllowList); } catch (error) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      if (!repository?.lookupOidcIdentity) return response.writeHead(503).end();
      const identity = await repository.lookupOidcIdentity(normalizedLookup.issuer, subject);
      // Owner mismatch is reported the same as "not found" so a caller can't
      // use this route to enumerate other humans' linked identities.
      if (!identity || identity.human_id !== principal.human_id) {
        response.writeHead(404, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'IDENTITY_UNAVAILABLE', message: 'OIDC identity not found', details: {} }));
      }
      response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
      return response.end(JSON.stringify({ request_id: requestId, code: 'OK', identity }));
    }
    if (request.method === 'POST' && request.url === '/v1/identities/revoke') {
      if (!principal?.human_id) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'HUMAN_CONTEXT_REQUIRED', message: 'An authenticated human context is required', details: {} })); }
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body; try { body = JSON.parse(raw); } catch { body = null; }
      if (!body?.issuer || !body?.subject) { response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ENVELOPE', message: 'issuer and subject are required', details: {} })); }
      const normalizedRevoke = normalizeIssuerOrRespond(body.issuer, response, requestId);
      if (normalizedRevoke.error) return;
      try { assertAllowedIssuer(normalizedRevoke.issuer, oidcIssuerAllowList); } catch (error) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      if (!repository?.lookupOidcIdentity || (!repository?.revokeOidcIdentity && !repository?.revokeOidcIdentityWithAudit)) return response.writeHead(503).end();
      const owned = await repository.lookupOidcIdentity(normalizedRevoke.issuer, body.subject);
      if (!owned || owned.human_id !== principal.human_id) {
        response.writeHead(404, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'IDENTITY_UNAVAILABLE', message: 'OIDC identity not found', details: {} }));
      }
      try {
        // Prefer the audit-atomic method when the repository supports it, so
        // the revoke and its audit_events row commit or roll back together.
        const revoked = repository.revokeOidcIdentityWithAudit
          ? await repository.revokeOidcIdentityWithAudit(normalizedRevoke.issuer, body.subject, { now, actorHumanId: principal.human_id, endpointId: principal.endpoint_id })
          : await (async () => {
              const result = await repository.revokeOidcIdentity(normalizedRevoke.issuer, body.subject, { now });
              if (!result.duplicate) await repository.recordAuditEvent?.({ eventType: 'oidc_identity.revoked', subjectId: `${normalizedRevoke.issuer}|${body.subject}`, actorHumanId: principal.human_id, endpointId: principal.endpoint_id, objectType: 'oidc_identity', objectId: body.subject, outcome: 'success', now });
              return result;
            })();
        response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', identity: revoked }));
      } catch (error) {
        response.writeHead(409, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'IDENTITY_UNAVAILABLE', message: error.message, details: {} }));
      }
    }
    if (request.method === 'POST' && request.url === '/v1/account-links') {
      if (!principal?.human_id) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'HUMAN_CONTEXT_REQUIRED', message: 'An authenticated human context is required', details: {} })); }
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body; try { body = JSON.parse(raw); } catch { body = null; }
      if (!body?.issuer || !body?.subject) { response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ENVELOPE', message: 'issuer and subject are required', details: {} })); }
      const normalizedLink = normalizeIssuerOrRespond(body.issuer, response, requestId);
      if (normalizedLink.error) return;
      try { assertAllowedIssuer(normalizedLink.issuer, oidcIssuerAllowList); } catch (error) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      try { assertAccountLinkCeremony({ nonceHash: body.nonce_hash, stateHash: body.state_hash, issuedAt: body.issued_at, expiresAt: body.expires_at, now }); } catch (error) { response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      if (!repository?.linkAccount && !repository?.linkAccountWithAudit) return response.writeHead(503).end();
      try {
        const linkId = `link_${crypto.randomUUID()}`;
        const link = repository.linkAccountWithAudit
          ? await repository.linkAccountWithAudit({ linkId, humanId: principal.human_id, issuer: normalizedLink.issuer, subject: body.subject, nonceHash: body.nonce_hash, stateHash: body.state_hash, issuedAt: body.issued_at, expiresAt: body.expires_at, now, actorHumanId: principal.human_id, endpointId: principal.endpoint_id })
          : await (async () => {
              const result = await repository.linkAccount({ linkId, humanId: principal.human_id, issuer: normalizedLink.issuer, subject: body.subject, nonceHash: body.nonce_hash, stateHash: body.state_hash, issuedAt: body.issued_at, expiresAt: body.expires_at, now });
              await repository.recordAuditEvent?.({ eventType: 'account_link.created', subjectId: linkId, actorHumanId: principal.human_id, endpointId: principal.endpoint_id, objectType: 'account_link', objectId: linkId, outcome: 'success', now });
              return result;
            })();
        response.writeHead(201, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', link }));
      } catch (error) {
        response.writeHead(error.code === '23503' ? 404 : 409, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code === '23503' ? 'IDENTITY_UNAVAILABLE' : (error.code ?? 'LINK_UNAVAILABLE'), message: error.message, details: {} }));
      }
    }
    const unlinkMatch = request.url.match(/^\/v1\/account-links\/([^/]+)\/unlink$/);
    if (request.method === 'POST' && unlinkMatch) {
      if (!principal?.human_id) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'HUMAN_CONTEXT_REQUIRED', message: 'An authenticated human context is required', details: {} })); }
      const [, linkId] = unlinkMatch;
      if ((!repository?.unlinkAccount && !repository?.unlinkAccountWithAudit) || !repository?.query) return response.writeHead(503).end();
      const owner = await repository.query('SELECT human_id FROM account_links WHERE link_id = $1', [linkId]);
      if (!owner.rows[0] || owner.rows[0].human_id !== principal.human_id) {
        response.writeHead(404, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'LINK_UNAVAILABLE', message: 'Account link not found', details: {} }));
      }
      try {
        const unlinked = repository.unlinkAccountWithAudit
          ? await repository.unlinkAccountWithAudit(linkId, { now, actorHumanId: principal.human_id, endpointId: principal.endpoint_id })
          : await (async () => {
              const result = await repository.unlinkAccount(linkId, { now });
              if (!result.duplicate) await repository.recordAuditEvent?.({ eventType: 'account_link.unlinked', subjectId: linkId, actorHumanId: principal.human_id, endpointId: principal.endpoint_id, objectType: 'account_link', objectId: linkId, outcome: 'success', now });
              return result;
            })();
        response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', link: unlinked }));
      } catch (error) {
        response.writeHead(409, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'LINK_UNAVAILABLE', message: error.message, details: {} }));
      }
    }
    const sessionRevokeMatch = request.url.match(/^\/v1\/sessions\/([^/]+)\/revoke$/);
    if (request.method === 'POST' && sessionRevokeMatch) {
      if (!principal?.human_id) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'HUMAN_CONTEXT_REQUIRED', message: 'An authenticated human context is required', details: {} })); }
      const [, sessionId] = sessionRevokeMatch;
      if ((!repository?.revokeHumanSession && !repository?.revokeHumanSessionWithAudit) || !repository?.query) return response.writeHead(503).end();
      const owner = await repository.query('SELECT human_id FROM human_sessions WHERE session_id = $1', [sessionId]);
      if (!owner.rows[0] || owner.rows[0].human_id !== principal.human_id) {
        response.writeHead(404, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'SESSION_UNAVAILABLE', message: 'Session not found', details: {} }));
      }
      try {
        const revoked = repository.revokeHumanSessionWithAudit
          ? await repository.revokeHumanSessionWithAudit(sessionId, { now, actorHumanId: principal.human_id, endpointId: principal.endpoint_id })
          : await (async () => {
              const result = await repository.revokeHumanSession(sessionId, { now });
              if (!result.duplicate) await repository.recordAuditEvent?.({ eventType: 'human_session.revoked', subjectId: sessionId, actorHumanId: principal.human_id, endpointId: principal.endpoint_id, objectType: 'human_session', objectId: sessionId, outcome: 'success', now });
              return result;
            })();
        response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', session: revoked }));
      } catch (error) {
        response.writeHead(409, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'SESSION_UNAVAILABLE', message: error.message, details: {} }));
      }
    }
    if (request.method === 'POST' && request.url === '/v1/endpoint-tokens') {
      if (!repository?.issueEndpointToken && !repository?.issueEndpointTokenWithAudit) return response.writeHead(503).end();
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body = {}; if (raw) { try { body = JSON.parse(raw); } catch { body = {}; } }
      try {
        const tokenId = `tok_${crypto.randomUUID()}`;
        const issued = repository.issueEndpointTokenWithAudit
          ? await repository.issueEndpointTokenWithAudit({ tokenId, endpointId: principal.endpoint_id, expiresAt: boundedTokenExpiry({ now, expiresAt: body.expires_at }), now, actorHumanId: principal.human_id })
          : await (async () => {
              const result = await repository.issueEndpointToken({ tokenId, endpointId: principal.endpoint_id, expiresAt: boundedTokenExpiry({ now, expiresAt: body.expires_at }), now });
              // Audit payload deliberately excludes `token` -- only the response
              // body carries the plaintext secret, and only for this one call.
              await repository.recordAuditEvent?.({ eventType: 'endpoint_token.issued', subjectId: tokenId, endpointId: principal.endpoint_id, objectType: 'endpoint_token', objectId: tokenId, outcome: 'success', now });
              return result;
            })();
        response.writeHead(201, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', token_id: issued.token_id, token: issued.token, expires_at: issued.expires_at }));
      } catch (error) {
        response.writeHead(409, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'TOKEN_UNAVAILABLE', message: error.message, details: {} }));
      }
    }
    const tokenRotateMatch = request.url.match(/^\/v1\/endpoint-tokens\/([^/]+)\/rotate$/);
    if (request.method === 'POST' && tokenRotateMatch) {
      const [, oldTokenId] = tokenRotateMatch;
      if (!repository?.rotateEndpointToken) return response.writeHead(503).end();
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body = {}; if (raw) { try { body = JSON.parse(raw); } catch { body = {}; } }
      try {
        const newTokenId = `tok_${crypto.randomUUID()}`;
        // rotateEndpointToken already writes its own audit_events row
        // (endpoint_token.rotated), so this route does not emit a second one.
        const rotated = await repository.rotateEndpointToken({ oldTokenId, newTokenId, endpointId: principal.endpoint_id, expiresAt: boundedTokenExpiry({ now, expiresAt: body.expires_at }), now });
        response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', token_id: rotated.token_id, token: rotated.token, expires_at: rotated.expires_at }));
      } catch (error) {
        response.writeHead(409, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'TOKEN_UNAVAILABLE', message: error.message, details: {} }));
      }
    }
    const tokenRevokeMatch = request.url.match(/^\/v1\/endpoint-tokens\/([^/]+)\/revoke$/);
    if (request.method === 'POST' && tokenRevokeMatch) {
      const [, tokenId] = tokenRevokeMatch;
      if (!repository?.revokeEndpointToken) return response.writeHead(503).end();
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body = {}; if (raw) { try { body = JSON.parse(raw); } catch { body = {}; } }
      try {
        // revokeEndpointToken already writes its own audit_events row
        // (endpoint_token.revoked), so this route does not emit a second one.
        const revoked = await repository.revokeEndpointToken(tokenId, { endpointId: principal.endpoint_id, reason: body.reason ?? null, now });
        response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', token_id: revoked.token_id, status: revoked.status }));
      } catch (error) {
        response.writeHead(404, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'TOKEN_UNAVAILABLE', message: error.message, details: {} }));
      }
    }
    if (request.method === 'POST' && request.url === '/v1/capability-grants') {
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body; try { body = JSON.parse(raw); } catch { body = null; }
      if (!body?.capability || !body?.scope || !body?.expires_at) { response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ENVELOPE', message: 'capability, scope, and expires_at are required', details: {} })); }
      if (!principal.human_id) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'GRANT_HUMAN_REQUIRED', message: 'Only a human principal can create capability grants', details: {} })); }
      if (!repository?.createCapabilityGrant && !repository?.createCapabilityGrantWithAudit) return response.writeHead(503).end();
      try {
        const grantId = `grant_${crypto.randomUUID()}`;
        const grantFields = { grantId, capability: body.capability, scope: body.scope, purpose: body.purpose ?? null, provenance: body.provenance ?? null, issuer: body.issuer ?? null, grantedTo: principal.endpoint_id, grantedBy: principal.human_id ?? principal.endpoint_id, expiresAt: boundedCapabilityGrantExpiry({ now, expiresAt: body.expires_at }), now };
        const grant = repository.createCapabilityGrantWithAudit
          ? await repository.createCapabilityGrantWithAudit({ ...grantFields, actorHumanId: principal.human_id ?? null, endpointId: principal.endpoint_id })
          : await (async () => {
              const result = await repository.createCapabilityGrant(grantFields);
              await repository.recordAuditEvent?.({ eventType: 'capability_grant.created', subjectId: grantId, actorHumanId: principal.human_id ?? null, endpointId: principal.endpoint_id, objectType: 'capability_grant', objectId: grantId, outcome: 'success', now });
              return result;
            })();
        response.writeHead(201, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', grant }));
      } catch (error) {
        response.writeHead(409, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'GRANT_UNAVAILABLE', message: error.message, details: {} }));
      }
    }
    const grantRevokeMatch = request.url.match(/^\/v1\/capability-grants\/([^/]+)\/revoke$/);
    if (request.method === 'POST' && grantRevokeMatch) {
      const [, grantId] = grantRevokeMatch;
      if ((!repository?.revokeCapabilityGrant && !repository?.revokeCapabilityGrantWithAudit) || !repository?.query) return response.writeHead(503).end();
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body = {}; if (raw) { try { body = JSON.parse(raw); } catch { body = {}; } }
      const owner = await repository.query('SELECT granted_to, granted_by FROM capability_grants WHERE grant_id = $1', [grantId]);
      const grantRow = owner.rows[0];
      if (!grantRow || (grantRow.granted_to !== principal.endpoint_id && (!principal.human_id || grantRow.granted_by !== principal.human_id))) {
        response.writeHead(404, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'GRANT_UNAVAILABLE', message: 'Capability grant not found', details: {} }));
      }
      try {
        const revoked = repository.revokeCapabilityGrantWithAudit
          ? await repository.revokeCapabilityGrantWithAudit(grantId, { revokedBy: principal.human_id ?? null, revokedByEndpoint: principal.endpoint_id, reason: body.reason ?? null, now, actorHumanId: principal.human_id ?? null, endpointId: principal.endpoint_id })
          : await (async () => {
              const result = await repository.revokeCapabilityGrant(grantId, { revokedBy: principal.human_id ?? null, revokedByEndpoint: principal.endpoint_id, reason: body.reason ?? null, now });
              if (!result.duplicate) await repository.recordAuditEvent?.({ eventType: 'capability_grant.revoked', subjectId: grantId, actorHumanId: principal.human_id ?? null, endpointId: principal.endpoint_id, objectType: 'capability_grant', objectId: grantId, outcome: 'success', reason: body.reason ?? null, now });
              return result;
            })();
        response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', grant: revoked }));
      } catch (error) {
        response.writeHead(409, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'GRANT_UNAVAILABLE', message: error.message, details: {} }));
      }
    }
    if (request.method === 'GET' && request.url.startsWith('/v1/audit')) {
      const conversationId = new URL(request.url, 'http://sigil.local').searchParams.get('conversation_id');
      if (!conversationId) { response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ENVELOPE', message: 'conversation_id query parameter is required', details: {} })); }
      if (!repository?.isConversationMember || !repository?.listAuditEventsForConversation) return response.writeHead(503).end();
      const isMember = await repository.isConversationMember(principal.endpoint_id, conversationId);
      if (!isMember) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'ROUTE_NOT_AUTHORIZED', message: 'Not a member of this conversation', details: {} })); }
      const events = await repository.listAuditEventsForConversation(conversationId);
      response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
      return response.end(JSON.stringify({ request_id: requestId, code: 'OK', events }));
    }
    if (request.method === 'POST' && request.url === '/v1/directory/invites') {
      if (!principal?.human_id) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'HUMAN_CONTEXT_REQUIRED', message: 'An authenticated human context is required', details: {} })); }
      if (!repository?.createDirectoryInvite && !repository?.createDirectoryInviteWithAudit) return response.writeHead(503).end();
      const inviteQuota = await reserveDirectoryQuota('directory_invite_create', principal.human_id, nowMs);
      if (!inviteQuota.allowed) { response.writeHead(429, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'RATE_LIMITED', message: 'directory_invite_create rate limit exceeded', details: {} })); }
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body = {}; if (raw) { try { body = JSON.parse(raw); } catch { body = {}; } }
      try {
        const expiresAt = boundedDirectoryExpiry({ now, expiresAt: body.expires_at });
        const invite = repository.createDirectoryInviteWithAudit
          ? await repository.createDirectoryInviteWithAudit({ issuerEndpointId: principal.endpoint_id, issuerHumanId: principal.human_id, expiresAt, homeRelay: resolveRelayOrigin() ?? 'local', now, actorHumanId: principal.human_id, endpointId: principal.endpoint_id })
          : await (async () => {
              const result = await repository.createDirectoryInvite({ issuerEndpointId: principal.endpoint_id, issuerHumanId: principal.human_id, expiresAt, homeRelay: resolveRelayOrigin() ?? 'local', now });
              await repository.recordAuditEvent?.({ eventType: 'directory_invite.created', subjectId: result.invite_id, actorHumanId: principal.human_id, endpointId: principal.endpoint_id, objectType: 'directory_invite', objectId: result.invite_id, outcome: 'success', now });
              return result;
            })();
        response.writeHead(201, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', invite }));
      } catch (error) {
        response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'DIRECTORY_EXPIRY_INVALID', message: error.message, details: {} }));
      }
    }
    if (request.method === 'POST' && request.url === '/v1/directory/invites/redeem') {
      if (!principal?.human_id) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'HUMAN_CONTEXT_REQUIRED', message: 'An authenticated human context is required', details: {} })); }
      if (!repository?.redeemDirectoryInvite && !repository?.redeemDirectoryInviteWithAudit) return response.writeHead(503).end();
      const redeemQuota = await reserveDirectoryQuota('directory_invite_redeem', principal.human_id, nowMs);
      if (!redeemQuota.allowed) { response.writeHead(429, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'RATE_LIMITED', message: 'directory_invite_redeem rate limit exceeded', details: {} })); }
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body; try { body = JSON.parse(raw); } catch { body = null; }
      if (!body?.code) { response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ENVELOPE', message: 'code is required', details: {} })); }
      try {
        const link = repository.redeemDirectoryInviteWithAudit
          ? await repository.redeemDirectoryInviteWithAudit({ code: body.code, redeemerEndpointId: principal.endpoint_id, redeemerHumanId: principal.human_id, homeRelay: resolveRelayOrigin() ?? 'local', now, actorHumanId: principal.human_id, endpointId: principal.endpoint_id })
          : await (async () => {
              const result = await repository.redeemDirectoryInvite({ code: body.code, redeemerEndpointId: principal.endpoint_id, redeemerHumanId: principal.human_id, homeRelay: resolveRelayOrigin() ?? 'local', now });
              await repository.recordAuditEvent?.({ eventType: 'directory_link.created', subjectId: result.link_id, actorHumanId: principal.human_id, endpointId: principal.endpoint_id, objectType: 'directory_link', objectId: result.link_id, outcome: 'success', now });
              return result;
            })();
        response.writeHead(201, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', link }));
      } catch (error) {
        // spec §3.1.4: one generic error for wrong/expired/revoked/unknown invite
        // codes -- 404 INVITE_UNAVAILABLE regardless of which, to avoid a
        // code-guessing oracle. DIRECTORY_LINK_CONFLICT (409) is the one
        // exception: spec §4 treats it as non-sensitive since both parties are
        // already linked, so it's surfaced distinctly rather than folded into
        // the generic 404.
        response.writeHead(error.code === 'DIRECTORY_LINK_CONFLICT' ? 409 : 404, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'INVITE_UNAVAILABLE', message: error.code === 'DIRECTORY_LINK_CONFLICT' ? error.message : 'Invite code is invalid or expired', details: {} }));
      }
    }
    if (request.method === 'POST' && request.url === '/v1/directory/matches') {
      if (!principal?.human_id) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'HUMAN_CONTEXT_REQUIRED', message: 'An authenticated human context is required', details: {} })); }
      if (!repository?.createDirectoryMatchRequest && !repository?.createDirectoryMatchRequestWithAudit) return response.writeHead(503).end();
      const matchQuota = await reserveDirectoryQuota('directory_match_create', principal.human_id, nowMs);
      if (!matchQuota.allowed) { response.writeHead(429, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'RATE_LIMITED', message: 'directory_match_create rate limit exceeded', details: {} })); }
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body; try { body = JSON.parse(raw); } catch { body = null; }
      if (!body?.issuer || !body?.match_target) { response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ENVELOPE', message: 'issuer and match_target are required', details: {} })); }
      const normalizedMatch = normalizeIssuerOrRespond(body.issuer, response, requestId);
      if (normalizedMatch.error) return;
      try { assertAllowedIssuer(normalizedMatch.issuer, oidcIssuerAllowList); } catch (error) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      try {
        const expiresAt = boundedDirectoryExpiry({ now, expiresAt: body.expires_at });
        const match = repository.createDirectoryMatchRequestWithAudit
          ? await repository.createDirectoryMatchRequestWithAudit({ issuerEndpointId: principal.endpoint_id, issuerHumanId: principal.human_id, issuer: normalizedMatch.issuer, matchTarget: body.match_target, expiresAt, homeRelay: resolveRelayOrigin() ?? 'local', now, actorHumanId: principal.human_id, endpointId: principal.endpoint_id })
          : await (async () => {
              const result = await repository.createDirectoryMatchRequest({ issuerEndpointId: principal.endpoint_id, issuerHumanId: principal.human_id, issuer: normalizedMatch.issuer, matchTarget: body.match_target, expiresAt, homeRelay: resolveRelayOrigin() ?? 'local', now });
              await repository.recordAuditEvent?.({ eventType: 'directory_match_request.created', subjectId: result.request_id, actorHumanId: principal.human_id, endpointId: principal.endpoint_id, objectType: 'directory_match_request', objectId: result.request_id, outcome: 'success', now });
              return result;
            })();
        response.writeHead(201, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', match }));
      } catch (error) {
        response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'DIRECTORY_EXPIRY_INVALID', message: error.message, details: {} }));
      }
    }
    const nominateMatch = request.url.match(/^\/v1\/directory\/matches\/([^/]+)\/nominate$/);
    if (request.method === 'POST' && nominateMatch) {
      if (!principal?.human_id) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'HUMAN_CONTEXT_REQUIRED', message: 'An authenticated human context is required', details: {} })); }
      const [, requestIdParam] = nominateMatch;
      if (!repository?.nominateDirectoryLinkEndpoint && !repository?.nominateDirectoryLinkEndpointWithAudit) return response.writeHead(503).end();
      const nominateQuota = await reserveDirectoryQuota('directory_match_attempt', `${requestIdParam}:${principal.human_id}`, nowMs);
      if (!nominateQuota.allowed) { response.writeHead(429, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'RATE_LIMITED', message: 'directory_match_attempt rate limit exceeded', details: {} })); }
      try {
        const link = repository.nominateDirectoryLinkEndpointWithAudit
          ? await repository.nominateDirectoryLinkEndpointWithAudit({ requestId: requestIdParam, nominatedEndpointId: principal.endpoint_id, nominatedHumanId: principal.human_id, homeRelay: resolveRelayOrigin() ?? 'local', now, actorHumanId: principal.human_id, endpointId: principal.endpoint_id })
          : await (async () => {
              const result = await repository.nominateDirectoryLinkEndpoint({ requestId: requestIdParam, nominatedEndpointId: principal.endpoint_id, nominatedHumanId: principal.human_id, homeRelay: resolveRelayOrigin() ?? 'local', now });
              await repository.recordAuditEvent?.({ eventType: 'directory_link.created', subjectId: result.link_id, actorHumanId: principal.human_id, endpointId: principal.endpoint_id, objectType: 'directory_link', objectId: result.link_id, outcome: 'success', now });
              return result;
            })();
        response.writeHead(201, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', link }));
      } catch (error) {
        response.writeHead(error.code === 'DIRECTORY_LINK_CONFLICT' ? 409 : 404, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'MATCH_UNAVAILABLE', message: error.message, details: {} }));
      }
    }
    const confirmMatch = request.url.match(/^\/v1\/directory\/links\/([^/]+)\/confirm$/);
    if (request.method === 'POST' && confirmMatch) {
      if (!principal?.human_id) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'HUMAN_CONTEXT_REQUIRED', message: 'An authenticated human context is required', details: {} })); }
      const [, linkId] = confirmMatch;
      if (!repository?.confirmDirectoryLink && !repository?.confirmDirectoryLinkWithAudit) return response.writeHead(503).end();
      try {
        const link = repository.confirmDirectoryLinkWithAudit
          ? await repository.confirmDirectoryLinkWithAudit({ linkId, confirmingHumanId: principal.human_id, now, actorHumanId: principal.human_id, endpointId: principal.endpoint_id })
          : await (async () => {
              const result = await repository.confirmDirectoryLink({ linkId, confirmingHumanId: principal.human_id, now });
              if (result.status === 'active') await repository.recordAuditEvent?.({ eventType: 'directory_link.activated', subjectId: linkId, actorHumanId: principal.human_id, endpointId: principal.endpoint_id, objectType: 'directory_link', objectId: linkId, outcome: 'success', now });
              else await repository.recordAuditEvent?.({ eventType: 'directory_link.confirmed', subjectId: linkId, actorHumanId: principal.human_id, endpointId: principal.endpoint_id, objectType: 'directory_link', objectId: linkId, outcome: 'success', now });
              return result;
            })();
        response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', link }));
      } catch (error) {
        response.writeHead(error.code === 'LINK_UNAVAILABLE' ? 404 : 403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'LINK_UNAVAILABLE', message: error.message, details: {} }));
      }
    }
    const revokeMatch = request.url.match(/^\/v1\/directory\/links\/([^/]+)\/revoke$/);
    if (request.method === 'POST' && revokeMatch) {
      if (!principal?.human_id) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'HUMAN_CONTEXT_REQUIRED', message: 'An authenticated human context is required', details: {} })); }
      const [, linkId] = revokeMatch;
      if (!repository?.revokeDirectoryLink && !repository?.revokeDirectoryLinkWithAudit) return response.writeHead(503).end();
      try {
        const link = repository.revokeDirectoryLinkWithAudit
          ? await repository.revokeDirectoryLinkWithAudit({ linkId, revokingHumanId: principal.human_id, now, actorHumanId: principal.human_id, endpointId: principal.endpoint_id })
          : await (async () => {
              const result = await repository.revokeDirectoryLink({ linkId, revokingHumanId: principal.human_id, now });
              if (!result.duplicate) await repository.recordAuditEvent?.({ eventType: 'directory_link.revoked', subjectId: linkId, actorHumanId: principal.human_id, endpointId: principal.endpoint_id, objectType: 'directory_link', objectId: linkId, outcome: 'success', now });
              return result;
            })();
        response.writeHead(200, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', link }));
      } catch (error) {
        response.writeHead(error.code === 'LINK_UNAVAILABLE' ? 404 : 403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'LINK_UNAVAILABLE', message: error.message, details: {} }));
      }
    }
    if (request.method === 'POST' && request.url === '/v1/auth/mock-login' && enableMockOidc) {
      if (!principal?.human_id) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'HUMAN_CONTEXT_REQUIRED', message: 'An authenticated human context is required', details: {} })); }
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body; try { body = JSON.parse(raw); } catch { body = null; }
      if (!body?.id_token) { response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ENVELOPE', message: 'id_token is required', details: {} })); }

      // Imported here, not at module top: mock-oidc.mjs reads a dev/test-only
      // keypair fixture on load, and that fixture is deliberately not in the
      // published package. A static import broke `import '@sorensencc/sigil/relay'`
      // for every installed consumer, even with mock OIDC disabled.
      let verifyMockIdToken;
      try { ({ verifyMockIdToken } = await import('./mock-oidc.mjs')); }
      catch {
        response.writeHead(503, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'MOCK_OIDC_UNAVAILABLE', message: 'Mock OIDC is only available from a source checkout', details: {} }));
      }
      let claims;
      try { claims = verifyMockIdToken(body.id_token, { now: () => now }); }
      catch (error) {
        response.writeHead(401, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'INVALID_ID_TOKEN', message: error.message, details: {} }));
      }

      if (!repository?.consumeLoginJti || !repository?.createHumanSession || !repository?.recordAuditEvent) {
        response.writeHead(503, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'MOCK_LOGIN_UNAVAILABLE', message: 'Repository does not support mock-OIDC login', details: {} }));
      }

      try {
        const sessionId = `sess_${crypto.randomUUID()}`;
        const sessionTtlMs = 5 * 60 * 1000;
        const expiresAt = new Date(now.getTime() + sessionTtlMs);
        const result = await repository.withTransaction(async (client) => {
          await repository.consumeLoginJti(claims.jti, { now, expiresAt, client });
          const session = await repository.createHumanSession({ sessionId, humanId: principal.human_id, authenticationMethod: 'mock_oidc', assurance: 'standard', issuedAt: now, expiresAt, now, client });
          await repository.recordAuditEvent?.({ eventType: 'human_session.created', subjectId: sessionId, actorHumanId: principal.human_id, endpointId: principal.endpoint_id, objectType: 'human_session', objectId: sessionId, outcome: 'success', now, client });
          const match = await attemptDirectoryMatchOnOidcLogin({ repository: { claimDirectoryMatch: (args) => repository.claimDirectoryMatch({ ...args, client }) }, issuer: claims.issuer, verifiedEmail: claims.email, matchedHumanId: principal.human_id, now });
          return { session, match };
        });
        response.writeHead(201, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', session: result.session, match: result.match ?? null }));
      } catch (error) {
        response.writeHead(error.code === 'TOKEN_REPLAYED' ? 401 : 500, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'MOCK_LOGIN_FAILED', message: error.message, details: {} }));
      }
    }
    if (request.method === 'POST' && request.url === '/v1/auth/login') {
      if (!principal?.human_id) { response.writeHead(403, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'HUMAN_CONTEXT_REQUIRED', message: 'An authenticated human context is required', details: {} })); }
      let raw; try { raw = await readBody(request); } catch (error) { response.writeHead(413, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} })); }
      let body; try { body = JSON.parse(raw); } catch { body = null; }
      if (!body?.id_token) { response.writeHead(400, { 'content-type': 'application/json', 'x-sigil-request-id': requestId }); return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ENVELOPE', message: 'id_token is required', details: {} })); }

      if (!repository?.getOidcIssuerAllowlistEntry || !repository?.consumeLoginJti || !repository?.createHumanSession || !repository?.recordAuditEvent) {
        response.writeHead(503, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'REAL_LOGIN_UNAVAILABLE', message: 'Repository does not support real OIDC login', details: {} }));
      }

      // Read the issuer from the token's unverified payload purely to do the
      // allow-list lookup -- it is not trusted until verifyRealIdToken
      // confirms the signature against that same issuer's own JWKS below.
      // Rejecting an unrecognized issuer here, before any outbound fetch,
      // is what keeps discoverIssuer/JWKS fetch from ever running against
      // an attacker-supplied host.
      // Normalized once, immediately, and reused for every downstream use of
      // this issuer in the route (allow-list lookup, discovery, and the
      // directory-match call below) -- the /v1/directory/matches route
      // stores match requests under the *normalized* issuer, so comparing a
      // raw, un-normalized `iss` claim against that store would silently
      // never match on a real IdP whose raw `iss` differs from its
      // normalized form only in ways normalizeIssuer treats as identical
      // (trailing slash, non-default port, host case).
      let unverifiedIssuer;
      try {
        const segments = body.id_token.split('.');
        const rawIssuer = JSON.parse(Buffer.from(segments[1], 'base64url').toString()).iss;
        unverifiedIssuer = normalizeIssuer(rawIssuer);
      } catch {
        response.writeHead(401, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ID_TOKEN', message: 'Malformed ID token', details: {} }));
      }

      let allowlistEntry;
      try {
        allowlistEntry = await repository.getOidcIssuerAllowlistEntry(unverifiedIssuer);
      } catch {
        response.writeHead(503, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'REAL_LOGIN_UNAVAILABLE', message: 'OIDC issuer allowlist lookup failed', details: {} }));
      }
      if (!allowlistEntry || !allowlistEntry.enabled || !allowlistEntry.clientId) {
        response.writeHead(401, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'INVALID_ID_TOKEN', message: 'Issuer is not allow-listed for real OIDC login', details: {} }));
      }

      let claims;
      try {
        const jwksUri = await discoveryCache.getJwksUri(unverifiedIssuer, now);
        claims = await verifyRealIdToken(body.id_token, { issuer: unverifiedIssuer, clientId: allowlistEntry.clientId, jwksCache, jwksUri, now: () => now });
      } catch (error) {
        response.writeHead(401, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: error.code ?? 'INVALID_ID_TOKEN', message: error.message, details: {} }));
      }

      // Real IdPs are inconsistent about including jti (Google's standard ID
      // tokens omit it). When absent, derive a stable replay key from the
      // signature segment: same token replayed -> same key -> collides; a
      // fresh token for the same subject has a different signature -> no
      // false-positive block on legitimate re-logins.
      const replayKey = claims.jti ?? crypto.createHash('sha256').update(`${claims.issuer}:${claims.subject}:${body.id_token.split('.')[2]}`).digest('hex');

      try {
        const sessionId = `sess_${crypto.randomUUID()}`;
        const sessionTtlMs = 5 * 60 * 1000;
        const expiresAt = new Date(now.getTime() + sessionTtlMs);
        // The replay-guard row must outlive the token's own lifetime, not
        // the (much shorter) session TTL -- otherwise a sweeper that reaps
        // expired login_jti_replays rows would make a still-valid real ID
        // token (Google tokens live up to 1h) replayable again once its
        // guard row is prematurely swept. +CLOCK_SKEW_SECONDS mirrors the
        // same clock-skew tolerance verifyRealIdToken applies to `exp`.
        const replayExpiresAt = new Date((claims.exp + CLOCK_SKEW_SECONDS) * 1000);
        const result = await repository.withTransaction(async (client) => {
          await repository.consumeLoginJti(replayKey, { now, expiresAt: replayExpiresAt, client });
          const session = await repository.createHumanSession({ sessionId, humanId: principal.human_id, authenticationMethod: 'oidc', assurance: 'standard', issuedAt: now, expiresAt, now, client });
          await repository.recordAuditEvent?.({ eventType: 'human_session.created', subjectId: sessionId, actorHumanId: principal.human_id, endpointId: principal.endpoint_id, objectType: 'human_session', objectId: sessionId, outcome: 'success', now, client });
          const match = await attemptDirectoryMatchOnOidcLogin({ repository: { claimDirectoryMatch: (args) => repository.claimDirectoryMatch({ ...args, client }) }, issuer: claims.issuer, verifiedEmail: claims.email, matchedHumanId: principal.human_id, now });
          return { session, match };
        });
        response.writeHead(201, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'OK', session: result.session, match: result.match ?? null }));
      } catch (error) {
        if (error.code === 'TOKEN_REPLAYED') {
          response.writeHead(401, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
          return response.end(JSON.stringify({ request_id: requestId, code: error.code, message: error.message, details: {} }));
        }
        // Anything else here can be a raw Postgres error string / bare
        // SQLSTATE code -- never pass those through. Every other route in
        // this file uses a Sigil symbol for `code`; this 500 branch is no
        // exception.
        console.error('POST /v1/auth/login failed:', error);
        response.writeHead(500, { 'content-type': 'application/json', 'x-sigil-request-id': requestId });
        return response.end(JSON.stringify({ request_id: requestId, code: 'REAL_LOGIN_FAILED', message: 'Login failed', details: {} }));
      }
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ request_id: requestId, code: 'CONTEXT_NOT_FOUND', message: 'Route not found', details: {} }));
  });
}
