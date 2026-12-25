// sigil/bridges/v1/floor-warden-bridge.mjs
// Outbound half of the Floor Warden bridge (spec: "Outbound delivery and
// failures", "Catch-up watermarks", "Loop guards" item 3). Handles one
// room.message delivery for one bot endpoint: confirm the relay still has this
// bot invoked for this message, build the message, and hand it to a transport:
// the one "Sigil rooms" webhook, or a wake email (email-transport.mjs). The bot
// answers later through the relay's reply route, so once the transport accepts,
// the invocation stays running and this bridge only watches it: a reply
// deadline, and a halt frame if the room stops the work.
//
// createFloorWardenBridge(options) -> { handle({ envelope }), recover(), close() }
//   identity        { endpoint_id } of the bot endpoint (a receive-only identity is enough)
//   bot             { bot_id, display_name? }: the Grok Bot id; display_name falls back to the member list
//   relay           RelayClient-like: listRoomInvocations, listRoomMembers, listRoomMessages,
//                   failRoomInvocation, and request('/v1/rooms') for room name, turn cap and recover()
//   sessions        createSessionStore(...) for this bot endpoint
//   webhook         { url, key, keyHeader? }: the default transport, floor-warden-webhook-transport.mjs
//   transport       any other transport, instead of webhook (contract below)
//   fetchImpl, postTimeoutMs  passed to the webhook transport
//   replyUrl        public relay origin (or base URL); the payload's reply.url is
//                   <replyUrl>/v1/rooms/<room_id>/replies. Empty: every forward fails REPLY_URL_UNSET.
//   replyTimeoutMs  reply deadline after a forward (default 15 minutes)
//   maxAttempts     forward attempts per invocation before reasons.unreachable (default 5)
//   pollIntervalMs  halt / completion poll (default 2000, the CLI bridges' Stop poll)
//   retryBackoffMs  waits between in-bridge retries of a retryable forward (default 1s, 2s, 4s);
//                   past the list, or at maxAttempts, the daemon's next poll or a failure takes over
//   sleep           (ms) => Promise, injectable for tests
//   logger          console-like; never receives a transport secret (peerName only, errors scrubbed)
//
// transport:
//   label, title, peer, peerName  words for log lines and errors; none is a secret
//   secrets         strings scrubbed from every log line and error
//   reasons         { rejected, unreachable }: failInvocation reasons
//   maxBytes?       a larger serialized message fails PAYLOAD_TOO_LARGE
//   renderOnce?     store each built message and resend it unchanged, also after
//                   a restart, for a peer that refuses a key reused with a new body
//   refuse?(invocation)  a reason to fail the invocation without sending, or null
//   buildForward(context), buildHalt(context)  the JSON-able message; no I/O
//   send(message)   { kind: 'ok'|'reject', status } or { kind: 'retry', detail }
//
// handle outcomes: skipped | forwarded | failed (with reason). It throws only
// for a retryable send (408, 429, 5xx, network error, timeout), or a
// relay error before the invocation is known, so the daemon leaves the
// delivery unacked and the retry resends the same delivery_key.
//
// Session store value per room (shares the CLI bridges' format):
//   { session_id: null, last_seq_by_thread: { [thread_root_id]: "<room_seq>" },
//     floor_warden: { attempts: { [inv]: n }, forwards: { [inv]: { thread_root_id,
//       trigger_message_id, trigger_room_seq, forwarded_at, bot } }, halts: { [inv]: iso } },
//     outbox: { [delivery_key]: { at: iso, message } } }   (renderOnce transports only)
import { createWebhookTransport } from './floor-warden-webhook-transport.mjs';
import { attachmentRefs } from './attachment-refs.mjs';
import { applyWatchEvent, canWatchEvent, deriveWatchState } from './floor-warden-watch-state.mjs';
import { logHop } from '../../relay/v1/hop-log.mjs';

const DEFAULT_MAX_TURNS = 6;
const PAGE = 500;
const RECORD_TTL_MS = 24 * 3600_000;
const HALT_MAX_BACKOFF_MS = 5 * 60_000;
const RETRY = 'FLOOR_WARDEN_RETRY';

const toSeq = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) ? n : null;
};

export function createFloorWardenBridge({
  identity, bot, relay, sessions, fetchImpl, postTimeoutMs, webhook, transport = createWebhookTransport({ webhook, fetchImpl, postTimeoutMs }), replyUrl,
  replyTimeoutMs = 15 * 60_000, maxAttempts = 5, pollIntervalMs = 2000, haltMaxBackoffMs = HALT_MAX_BACKOFF_MS, haltGiveUpMs = RECORD_TTL_MS, logger = console,
  retryBackoffMs = [1000, 2000, 4000], sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const self = identity.endpoint_id;
  const { label, title, peer, peerName, reasons } = transport;
  const replyBase = String(replyUrl ?? '').trim().replace(/\/+$/, '');
  const watches = new Map();
  const attemptCounts = new Map();
  let closed = false;

  const secrets = [...new Set(transport.secrets.filter((s) => typeof s === 'string' && s.length >= 4))].sort((a, b) => b.length - a.length);
  const scrub = (text) => secrets.reduce((out, secret) => out.split(secret).join('[redacted]'), String(text ?? ''));
  const warn = (text) => logger.warn?.(scrub(text));

  // ---- session store ----------------------------------------------------
  function roomValue(roomId) {
    const current = sessions.get(roomId) ?? {};
    const fw = current.floor_warden ?? {};
    return {
      ...current,
      session_id: current.session_id ?? null,
      last_seq_by_thread: { ...(current.last_seq_by_thread ?? {}) },
      floor_warden: { attempts: { ...(fw.attempts ?? {}) }, forwards: { ...(fw.forwards ?? {}) }, halts: { ...(fw.halts ?? {}) } },
    };
  }
  function update(roomId, change) {
    const value = roomValue(roomId);
    change(value);
    sessions.set(roomId, value);
  }
  function snapshotOf(roomId, invocationId) {
    const fw = roomValue(roomId).floor_warden;
    const watch = watches.get(invocationId);
    return {
      closed,
      forward: fw.forwards[invocationId] ?? null,
      attempts: Number(fw.attempts[invocationId] ?? 0) || 0,
      halt: fw.halts[invocationId] ?? null,
      watch: watch ? {
        reason: watch.reason,
        deadlineAt: watch.deadlineAt,
        haltAttempts: watch.haltAttempts,
        errors: watch.errors,
        deadlineErrors: watch.deadlineErrors,
        busy: watch.busy,
        source: watch.source ?? 'recover',
      } : null,
    };
  }
  function writeSnap(value, invocationId, snap) {
    const fw = value.floor_warden;
    if (snap.forward) fw.forwards[invocationId] = snap.forward;
    else delete fw.forwards[invocationId];
    if (snap.attempts > 0) fw.attempts[invocationId] = snap.attempts;
    else delete fw.attempts[invocationId];
    if (snap.halt) fw.halts[invocationId] = snap.halt;
    else delete fw.halts[invocationId];
  }
  function sessionChanged(before, after) {
    return before.attempts !== after.attempts || before.halt !== after.halt || JSON.stringify(before.forward) !== JSON.stringify(after.forward);
  }
  function applyAndCommit(roomId, invocationId, event, extra = {}) {
    const before = snapshotOf(roomId, invocationId);
    const result = applyWatchEvent(before, event, extra);
    if (result.rejected) return result;
    closed = result.snapshot.closed;
    if (sessionChanged(before, result.snapshot) || extra.patch) {
      update(roomId, (value) => {
        writeSnap(value, invocationId, result.snapshot);
        extra.patch?.(value);
      });
    }
    if (!result.snapshot.forward && result.snapshot.attempts === 0) attemptCounts.delete(invocationId);
    syncWatch(roomId, invocationId, event, result.snapshot);
    return result;
  }
  function forget(roomId, invocationId) {
    applyAndCommit(roomId, invocationId, 'recover.forget');
    dropMessage(roomId, invocationId);
  }

  // ---- outbox (renderOnce transports) ------------------------------------
  // The first render is what every retry sends. Room and display names, the
  // clock, and the halt event can all change between attempts. Entries whose
  // invocation ended before a send was accepted are dropped a day later.
  function messageFor(roomId, deliveryKey, build) {
    if (!transport.renderOnce) return build();
    const stored = roomValue(roomId).outbox?.[deliveryKey];
    if (stored) return stored.message;
    const message = build();
    update(roomId, (value) => {
      const kept = Object.entries(value.outbox ?? {}).filter(([, entry]) => Date.now() - Date.parse(entry.at) <= RECORD_TTL_MS);
      value.outbox = { ...Object.fromEntries(kept), [deliveryKey]: { at: new Date().toISOString(), message } };
    });
    return message;
  }
  function dropMessage(roomId, deliveryKey) {
    if (!roomValue(roomId).outbox?.[deliveryKey]) return;
    update(roomId, (value) => {
      const { [deliveryKey]: _sent, ...rest } = value.outbox;
      value.outbox = rest;
    });
  }

  // ---- timers -----------------------------------------------------------
  function disarm(invocationId) {
    const watch = watches.get(invocationId);
    if (!watch) return;
    clearTimeout(watch.deadline);
    clearInterval(watch.poll);
    watches.delete(invocationId);
  }
  function startWatch(roomId, invocationId, logical) {
    disarm(invocationId);
    if (closed) return;
    const watch = {
      roomId,
      reason: logical.reason,
      deadlineAt: logical.deadlineAt,
      busy: logical.busy,
      haltAttempts: logical.haltAttempts,
      errors: logical.errors,
      deadlineErrors: logical.deadlineErrors,
      nextHaltAt: 0,
      haltSince: 0,
      source: logical.source ?? 'recover',
      deadline: null,
      poll: null,
    };
    watch.deadline = setTimeout(() => onDeadline(invocationId), Math.max(0, logical.deadlineAt - Date.now()));
    watch.poll = setInterval(() => onPoll(invocationId), pollIntervalMs);
    watches.set(invocationId, watch);
  }
  function syncWatch(roomId, invocationId, event, snap) {
    if (!snap.watch) {
      disarm(invocationId);
      return;
    }
    const restart = event === 'handle.forwarded' || event === 'handle.fail.retry' || event === 'recover.arm' || event === 'recover.fail.retry';
    if (restart || !watches.has(invocationId)) {
      startWatch(roomId, invocationId, snap.watch);
      return;
    }
    const watch = watches.get(invocationId);
    watch.reason = snap.watch.reason;
    watch.deadlineAt = snap.watch.deadlineAt;
    watch.haltAttempts = snap.watch.haltAttempts;
    watch.errors = snap.watch.errors;
    watch.deadlineErrors = snap.watch.deadlineErrors;
    watch.busy = snap.watch.busy;
    watch.source = snap.watch.source;
    if (event === 'deadline.fail.retry') {
      clearTimeout(watch.deadline);
      watch.deadline = setTimeout(() => onDeadline(invocationId), pollIntervalMs);
    }
  }
  function finish(roomId, invocationId) {
    applyAndCommit(roomId, invocationId, 'finish');
  }
  function arm(roomId, invocationId, deadlineAt, reason = 'REPLY_TIMEOUT') {
    applyAndCommit(roomId, invocationId, 'recover.arm', { reason, deadlineAt });
  }

  async function isRunning(roomId, invocationId) {
    const running = await relay.listRoomInvocations(roomId, { endpointId: self, status: 'running' });
    return running.some((row) => row.invocation_id === invocationId);
  }

  // Relay errors, counted per path: `errors` for consecutive poll reads (a
  // good read resets it) and `deadlineErrors` for the deadline check and its
  // failRoomInvocation, which the poll never resets. At maxAttempts on either
  // counter the watch stops (one warning) but the forward record stays in the
  // session store, so recover() retries it after a restart. Returns true when stopped.
  function watchError(invocationId, watch, what, error, event) {
    const result = applyAndCommit(watch.roomId, invocationId, event, { maxAttempts });
    warn(`${label}: ${what} for ${invocationId}: ${error?.message ?? String(error)}`);
    if (result.snapshot.watch) return false;
    warn(`${label}: stopped watching ${invocationId} after ${maxAttempts} consecutive relay errors; recover() retries it`);
    return true;
  }

  async function onDeadline(invocationId) {
    const watch = watches.get(invocationId);
    if (!watch || closed) return;
    try {
      if (await isRunning(watch.roomId, invocationId)) {
        if (closed || watches.get(invocationId) !== watch) return;
        // Rethrows: the record and timers stay until the relay confirms.
        await failConfirmed(watch.roomId, invocationId, watch.reason, 'deadline.fail.ok');
      }
      // Not running: the poll decides between nothing and a halt frame.
    } catch (error) {
      if (closed || watches.get(invocationId) !== watch) return;
      watchError(invocationId, watch, 'deadline check', error, 'deadline.fail.retry');
    }
  }

  function haltBackoffMs(haltAttempts) {
    const cap = Math.max(pollIntervalMs, haltMaxBackoffMs);
    const shift = Math.min(Math.max(0, haltAttempts - 1), 30);
    return Math.min(pollIntervalMs * (2 ** shift), cap);
  }

  async function onPoll(invocationId) {
    const watch = watches.get(invocationId);
    if (!watch || watch.busy || closed) return;
    if (watch.haltAttempts > 0 && Date.now() < watch.nextHaltAt) return;
    watch.busy = true;
    try {
      const running = await isRunning(watch.roomId, invocationId);
      watch.errors = 0;
      if (running) return;
      const row = await lookupInvocation(watch.roomId, invocationId);
      if (closed || watches.get(invocationId) !== watch) return;
      if (row?.status === 'cancelled') {
        if (!(await sendHalt(watch.roomId, invocationId))) {
          // A halt notice is a courtesy, and the reply route refuses a late reply
          // to a stopped run, so stop retrying a day after the first failure.
          watch.haltSince ||= Date.now();
          if (Date.now() - watch.haltSince >= haltGiveUpMs) {
            warn(`${label}: gave up on the halt frame for ${invocationId} after ${Math.round(haltGiveUpMs / 60_000)} minutes of failed tries`);
            finish(watch.roomId, invocationId);
            dropMessage(watch.roomId, `halt:${invocationId}`);
            return;
          }
          const after = applyAndCommit(watch.roomId, invocationId, 'poll.halt.retry');
          const attempts = after.snapshot.watch?.haltAttempts ?? 0;
          watch.nextHaltAt = Date.now() + haltBackoffMs(attempts);
          if (attempts === maxAttempts) {
            warn(`${label}: halt frame for ${invocationId} not delivered after ${maxAttempts} attempts; continuing with bounded backoff`);
          }
          return;
        }
      }
      finish(watch.roomId, invocationId);
    } catch (error) {
      if (!closed && watches.get(invocationId) === watch) watchError(invocationId, watch, 'invocation poll', error, 'poll.error');
    } finally {
      watch.busy = false;
    }
  }

  // ---- relay reads ------------------------------------------------------
  async function runningFor(roomId) {
    const [running] = await relay.listRoomInvocations(roomId, { endpointId: self, status: 'running' });
    return running ?? null;
  }

  async function lookupInvocation(roomId, invocationId) {
    if (typeof relay.getRoomInvocation === 'function') {
      return relay.getRoomInvocation(roomId, invocationId);
    }
    const all = await relay.listRoomInvocations(roomId, { endpointId: self });
    return all.find((item) => item.invocation_id === invocationId) ?? null;
  }

  async function readMessages(roomId, afterSeq = '0') {
    const items = [];
    let cursor = String(afterSeq);
    for (;;) {
      const page = await relay.listRoomMessages(roomId, cursor, PAGE);
      items.push(...page.items);
      if (page.items.length < PAGE || page.next_after_seq == null) return items;
      cursor = String(page.next_after_seq);
    }
  }

  async function listRooms() {
    const body = await relay.request('/v1/rooms');
    return body?.items ?? [];
  }

  async function roomInfo(roomId) {
    try {
      return (await listRooms()).find((room) => room.conversation_id === roomId) ?? null;
    } catch (error) {
      warn(`${label}: room lookup for ${roomId}: ${error.message}`);
      return null;
    }
  }

  async function failConfirmed(roomId, invocationId, reason, event = 'finish') {
    await relay.failRoomInvocation(roomId, reason, invocationId);
    applyAndCommit(roomId, invocationId, event);
  }

  async function fail(roomId, invocationId, reason) {
    dropMessage(roomId, invocationId);
    try {
      await relay.failRoomInvocation(roomId, reason, invocationId);
    } catch (error) {
      warn(`${label}: failRoomInvocation: ${error.message}`);
      // Unconfirmed: keep the record and hand the retries to a watch whose
      // deadline is already due, so the invocation is not left running.
      applyAndCommit(roomId, invocationId, 'handle.fail.retry', { reason, deadlineAt: Date.now() });
      return { outcome: 'failed', reason };
    }
    applyAndCommit(roomId, invocationId, 'handle.fail.ok');
    return { outcome: 'failed', reason };
  }

  // ---- transport --------------------------------------------------------
  async function send(message) {
    const result = await transport.send(message);
    return result.kind === 'retry' ? { ...result, detail: scrub(result.detail) } : result;
  }

  // ---- forward ----------------------------------------------------------
  // A throw before the invocation is known propagates, so the daemon leaves
  // the delivery unacked for the next poll. Once it is known, a retryable
  // send also throws (same delivery_key on the retry); any other
  // error fails the invocation, or it would stay running with the delivery
  // acked and the bot stuck until Stop.
  async function handle({ envelope }) {
    const roomId = envelope.conversation_id;
    const invocation = await runningFor(roomId);
    if (!invocation || invocation.trigger_message_id !== envelope.message_id) return { outcome: 'skipped' };
    const snap = snapshotOf(roomId, invocation.invocation_id);
    // Already forwarded (a redelivery, or a poll racing a stream trigger): the
    // reply watch owns it now, and a second POST would run the bot twice.
    if (snap.forward) return { outcome: 'skipped' };
    if (!canWatchEvent(deriveWatchState(snap), 'handle.forwarded')) return { outcome: 'skipped' };
    logHop('bridge.invocation_seen', { invocation_id: invocation.invocation_id, room_id: roomId, trigger_message_id: envelope.message_id }, logger);
    try {
      return await forward(envelope, roomId, invocation);
    } catch (error) {
      if (error?.code === RETRY) throw error;
      logger.error?.(scrub(`${label} bridge: ${error?.message ?? String(error)}`));
      return fail(roomId, invocation.invocation_id, (typeof error?.code === 'string' && error.code) || 'BRIDGE_ERROR');
    }
  }

  async function forward(envelope, roomId, invocation) {
    const invocationId = invocation.invocation_id;
    const refused = transport.refuse?.(invocation);
    if (refused) return fail(roomId, invocationId, refused);
    if (!replyBase) return fail(roomId, invocationId, 'REPLY_URL_UNSET');
    const threadRootId = invocation.thread_root_id;
    const [members, messages, room] = await Promise.all([relay.listRoomMembers(roomId), readMessages(roomId), roomInfo(roomId)]);
    const triggerRow = messages.find((item) => item.message_id === envelope.message_id);
    const triggerSeq = toSeq(triggerRow?.room_seq);
    if (triggerSeq === null) return fail(roomId, invocationId, 'TRIGGER_NOT_FOUND');

    const memberOf = new Map(members.map((member) => [member.endpoint_id, member]));
    const isAgent = (endpointId) => {
      const member = memberOf.get(endpointId);
      const kind = member?.kind ?? member?.endpoint_kind ?? null;
      return kind !== null ? kind === 'agent' : (member?.response_mode ?? null) !== null;
    };
    const thread = messages
      .filter((item) => item.envelope?.message_type === 'room.message' && (item.message_id === threadRootId || item.envelope?.body?.thread_root_id === threadRootId))
      .map((item) => ({ room_seq: toSeq(item.room_seq), message_id: item.message_id, sender_endpoint_id: item.envelope?.sender?.endpoint_id ?? null, text: typeof item.envelope?.body?.text === 'string' ? item.envelope.body.text : '', attachments: attachmentRefs(item.envelope?.body) }))
      .filter((item) => item.room_seq !== null);

    // Agent turns used: agent messages in the thread since its latest human message.
    const upTo = thread.filter((item) => item.room_seq <= triggerSeq).sort((a, b) => a.room_seq - b.room_seq);
    let used = 0;
    for (const item of upTo) used = isAgent(item.sender_endpoint_id) ? used + 1 : 0;
    const maxTurns = Number.isInteger(room?.max_agent_turns) ? room.max_agent_turns : DEFAULT_MAX_TURNS;

    const value = roomValue(roomId);
    const watermark = toSeq(value.last_seq_by_thread[threadRootId]);
    const senderId = envelope.sender?.endpoint_id ?? triggerRow.envelope?.sender?.endpoint_id ?? null;
    const senderMember = memberOf.get(senderId);
    const senderKind = senderMember?.kind ?? senderMember?.endpoint_kind ?? (isAgent(senderId) ? 'agent' : 'human');
    const target = { bot_id: bot.bot_id, endpoint_id: self, display_name: bot.display_name ?? memberOf.get(self)?.display_name ?? self };
    const builtAt = new Date();
    const message = messageFor(roomId, invocationId, () => transport.buildForward({
      room: { id: roomId, name: room?.name ?? null },
      bot: target,
      invocation: { id: invocationId, decided_by: invocation.decided_by },
      trigger: {
        message_id: envelope.message_id,
        room_seq: triggerSeq,
        thread_root_id: threadRootId,
        sender: { endpoint_id: senderId, kind: senderKind, display_name: senderMember?.display_name ?? triggerRow.display_name ?? senderId },
        text: typeof envelope.body?.text === 'string' ? envelope.body.text : '',
        attachments: attachmentRefs(envelope.body),
        created_at: envelope.created_at ?? triggerRow.envelope?.created_at ?? null,
      },
      thread,
      watermark,
      replyUrl: `${replyBase}/v1/rooms/${encodeURIComponent(roomId)}/replies`,
      agentTurnsLeft: Math.max(0, maxTurns - used),
      // Never later than the enforced deadline, which starts when a send is accepted.
      replyDeadline: new Date(builtAt.getTime() + replyTimeoutMs),
      now: builtAt,
    }));
    // The webhook builder drops thread entries to fit, but never clips trigger.text.
    if (transport.maxBytes && Buffer.byteLength(JSON.stringify(message)) > transport.maxBytes) return fail(roomId, invocationId, 'PAYLOAD_TOO_LARGE');

    const startedAt = Date.now();
    const stored = Number(value.floor_warden.attempts[invocationId] ?? 0);
    let attempt = Math.max(attemptCounts.get(invocationId) ?? 0, Number.isFinite(stored) ? stored : 0);
    let result;
    for (let retry = 0; ; retry += 1) {
      if (closed) {
        throw Object.assign(new Error(`${title} bridge closed; attempt ${attempt} of ${maxAttempts}`), { code: RETRY });
      }
      result = await send(message);
      if (result.kind !== 'retry') break;
      attempt += 1;
      warn(`${label}: ${peer} ${peerName} unavailable for ${invocationId} (${result.detail}), attempt ${attempt} of ${maxAttempts}`);
      if (attempt >= maxAttempts) return fail(roomId, invocationId, reasons.unreachable);
      attemptCounts.set(invocationId, attempt);
      applyAndCommit(roomId, invocationId, 'handle.attempts', { attempts: attempt });
      if (closed || retry >= retryBackoffMs.length) {
        throw Object.assign(new Error(`${title} ${peer} unavailable (${result.detail}); attempt ${attempt} of ${maxAttempts}`), { code: RETRY });
      }
      await sleep(retryBackoffMs[retry]);
    }
    if (result.kind === 'reject') {
      warn(`${label}: ${peer} ${peerName} rejected ${invocationId} with HTTP ${result.status}`);
      return fail(roomId, invocationId, reasons.rejected);
    }

    const forwardedAt = Date.now();
    attemptCounts.delete(invocationId);
    applyAndCommit(roomId, invocationId, 'handle.forwarded', {
      forward: { thread_root_id: threadRootId, trigger_message_id: envelope.message_id, trigger_room_seq: triggerSeq, forwarded_at: new Date(forwardedAt).toISOString(), bot: target },
      deadlineAt: forwardedAt + replyTimeoutMs,
      patch: (next) => {
        const previous = toSeq(next.last_seq_by_thread[threadRootId]);
        next.last_seq_by_thread[threadRootId] = String(previous === null ? triggerSeq : Math.max(previous, triggerSeq));
      },
    });
    dropMessage(roomId, invocationId);
    logger.info?.(`${label}: forwarded ${invocationId} to ${peerName}`);
    logHop('bridge.forwarded', { invocation_id: invocationId, room_id: roomId, trigger_message_id: envelope.message_id, attempts: attempt + 1, forward_ms: forwardedAt - startedAt }, logger);
    return { outcome: 'forwarded' };
  }

  // ---- halt -------------------------------------------------------------
  async function findHaltEvent(roomId, record, invocationId) {
    const items = await readMessages(roomId, String(record.trigger_room_seq ?? 0));
    const events = items.filter((item) => item.envelope?.message_type === 'room.event');
    const halted = events.find((item) => item.envelope.body?.kind === 'room_halted' && Array.isArray(item.envelope.body.endpoint_ids) && item.envelope.body.endpoint_ids.includes(self));
    const stopped = events.find((item) => item.envelope.body?.kind === 'invocation_stopped' && item.envelope.body.invocation_id === invocationId);
    const event = halted ?? stopped;
    if (!event) return { room_seq: null, message_id: null, reason: 'cancelled' };
    return { room_seq: toSeq(event.room_seq), message_id: event.message_id, reason: event.envelope.body.reason ?? 'stopped' };
  }

  // true: sent, rejected for good, or nothing to send. false: retry later.
  async function sendHalt(roomId, invocationId) {
    const fw = roomValue(roomId).floor_warden;
    if (fw.halts[invocationId]) return true;
    const record = fw.forwards[invocationId];
    if (!record) return true;
    const halt = await findHaltEvent(roomId, record, invocationId);
    const haltKey = `halt:${invocationId}`;
    const message = messageFor(roomId, haltKey, () => transport.buildHalt({ room: { id: roomId }, bot: record.bot ?? { bot_id: bot.bot_id, endpoint_id: self, display_name: bot.display_name ?? self }, invocation: { id: invocationId }, trigger: { message_id: record.trigger_message_id }, halt, now: new Date() }));
    const result = await send(message);
    if (result.kind === 'retry') {
      warn(`${label}: halt frame for ${invocationId} to ${peerName} not delivered (${result.detail})`);
      return false;
    }
    if (result.kind === 'reject') warn(`${label}: ${peer} ${peerName} rejected the halt frame for ${invocationId} with HTTP ${result.status}`);
    else logger.info?.(`${label}: sent halt frame for ${invocationId} to ${peerName}`);
    update(roomId, (next) => {
      // halts only stop a resend; entries older than a day can no longer matter.
      for (const [id, at] of Object.entries(next.floor_warden.halts)) if (Date.now() - Date.parse(at) > RECORD_TTL_MS) delete next.floor_warden.halts[id];
      next.floor_warden.halts[invocationId] = new Date().toISOString();
      delete next.floor_warden.forwards[invocationId];
      delete next.floor_warden.attempts[invocationId];
    });
    dropMessage(roomId, haltKey);
    return true;
  }

  // ---- restart ------------------------------------------------------------
  // Fails running invocations past the deadline (measured from the recorded
  // forward, else started_at), re-arms the younger ones, and sends any halt
  // frame a restart lost between the cancel and the poll.
  async function recover() {
    if (closed) return;
    let listed = [];
    try { listed = (await listRooms()).map((room) => room.conversation_id); } catch (error) { warn(`${label}: recover room list: ${error.message}`); }
    // Rooms the bot left still hold forward records; the store lists them.
    let stored = [];
    try { if (typeof sessions.rooms === 'function') stored = sessions.rooms(); } catch (error) { warn(`${label}: recover session store room list: ${error?.message ?? String(error)}`); }
    for (const roomId of new Set([...listed, ...stored])) {
      try {
        const fw = roomValue(roomId).floor_warden;
        const running = await relay.listRoomInvocations(roomId, { endpointId: self, status: 'running' });
        const runningIds = new Set();
        for (const invocation of running) {
          const invocationId = invocation.invocation_id;
          runningIds.add(invocationId);
          const startedAt = Date.parse(fw.forwards[invocationId]?.forwarded_at ?? invocation.started_at ?? invocation.created_at ?? '');
          const deadlineAt = Number.isFinite(startedAt) ? startedAt + replyTimeoutMs : Date.now() + replyTimeoutMs;
          if (Date.now() >= deadlineAt) {
            await failConfirmed(roomId, invocationId, 'REPLY_TIMEOUT', 'recover.fail.ok').catch((error) => {
              warn(`${label}: recover failRoomInvocation for ${invocationId}: ${error.message}`);
              applyAndCommit(roomId, invocationId, 'recover.fail.retry', { reason: 'REPLY_TIMEOUT', deadlineAt: Date.now() });
            });
          } else arm(roomId, invocationId, deadlineAt);
        }
        const pending = Object.keys(fw.forwards).filter((id) => !runningIds.has(id) && !fw.halts[id]);
        if (!pending.length) continue;
        if (typeof relay.getRoomInvocation === 'function') {
          for (const invocationId of pending) {
            try {
              const row = await relay.getRoomInvocation(roomId, invocationId);
              if (row?.status === 'cancelled') await sendHalt(roomId, invocationId);
              else forget(roomId, invocationId);
            } catch (error) {
              warn(`${label}: recover ${roomId} ${invocationId}: ${error.message}`);
            }
          }
        } else {
          const all = await relay.listRoomInvocations(roomId, { endpointId: self });
          for (const invocationId of pending) {
            const row = all.find((item) => item.invocation_id === invocationId);
            if (row?.status === 'cancelled') await sendHalt(roomId, invocationId);
            else forget(roomId, invocationId);
          }
        }
      } catch (error) {
        warn(`${label}: recover ${roomId}: ${error.message}`);
      }
    }
  }

  function close() {
    closed = true;
    for (const invocationId of [...watches.keys()]) disarm(invocationId);
  }

  return { handle, recover, close };
}
