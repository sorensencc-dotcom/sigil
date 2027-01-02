// Boards: /v1/boards. One set of rules for every way in. The bearer server, the
// cookie listener and the reply ingress each authenticate their own caller and
// then call handleBoardRoute, so none of them can drift on who may do what.
//
// - A caller reaches a board only while it is a member. A missing board and
//   someone else's board get the same 404.
// - Only the board owner, signed in through a browser session, can pick a
//   decision. A pick is a note on a card: it grants no capability and is not an
//   approval (that stays in the WebAuthn ceremony).
// - Card text is data. A wake comes only from an explicit owner or mentions
//   field, never from parsing text.
// - Audit rows carry ids and field names, never card or comment text.
import crypto from 'node:crypto';
import { boardStore as store } from './board-store.mjs';
import { lookupTrustedEntry } from './trusted-endpoint.mjs';

export const CARD_STATES = Object.freeze(['inbox', 'needs_human', 'in_progress', 'blocked', 'done']);
export const CARD_TYPES = Object.freeze(['task', 'code', 'decision']);
// Agent-started wakes allowed on one card before a human has to act on it.
// The same number as a room thread's default turn budget.
export const AGENT_WAKE_LIMIT = 6;
export const NOTIFY_HOURLY_CAP = 30;
export const BOARD_CALLS_PER_MINUTE = Object.freeze({ agent: 60, human: 240 });

const BODY_BYTES_MAX = 96 * 1024;
const TEXT_MAX = 16_000;
const URL_MAX = 2000;
const MENTIONS_MAX = 10;
const LIST_LIMIT_MAX = 100;
const PAGE = 50;
// A pending or sent wake younger than this is not offered for redelivery.
const WAKE_STALE_MINUTES = 30;
const AUDIT_ID_MAX = 128;
const UNTRUSTED_FIELDS = Object.freeze(['board.name', 'card.title', 'card.body', 'card.source', 'card.labels', 'card.evidence_note', 'card.decision_question', 'card.decision_options', 'card.material_change', 'links[].label', 'comments[].body', 'history[].changes', '*.display_name', 'items[].card_title', 'item.card_title', 'wakes[].card_title', 'wake.card_title']);

class BoardError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const refuse = (status, code, message) => { throw new BoardError(status, code, message); };
const invalid = (message) => refuse(400, 'INVALID_REQUEST', message);

// ---------------------------------------------------------------- routes

const B = '/v1/boards/([^/]+)';
const C = `${B}/cards/([^/]+)`;
// `ingress: false` keeps a route off the public agent ingress entirely.
const ROUTES = [
  ['GET', '/v1/boards', { name: 'board.list' }],
  ['POST', '/v1/boards', { name: 'board.create', ingress: false }],
  ['GET', B, { name: 'board.read' }],
  ['POST', `${B}/update`, { name: 'board.update', ingress: false }],
  ['POST', `${B}/archive`, { name: 'board.archive', ingress: false }],
  ['DELETE', B, { name: 'board.delete', ingress: false }],
  ['POST', `${B}/members`, { name: 'board.member_put', ingress: false }],
  ['POST', `${B}/members/([^/]+)/remove`, { name: 'board.member_remove', ingress: false, second: 'memberId' }],
  ['GET', `${B}/cards`, { name: 'board.cards_list' }],
  ['POST', `${B}/cards`, { name: 'board.card_create' }],
  ['GET', C, { name: 'board.card_read' }],
  ['GET', `${C}/comments`, { name: 'board.comments_list' }],
  ['GET', `${C}/history`, { name: 'board.history_list' }],
  ['POST', `${C}/move`, { name: 'board.card_move' }],
  ['POST', `${C}/update`, { name: 'board.card_update' }],
  ['POST', `${C}/comments`, { name: 'board.card_comment' }],
  ['POST', `${C}/links`, { name: 'board.card_link' }],
  ['POST', `${C}/decision`, { name: 'board.decision_propose' }],
  ['POST', `${C}/decision/pick`, { name: 'board.decision_pick', ingress: false }],
  ['GET', `${B}/inbox`, { name: 'board.inbox_list' }],
  ['POST', `${B}/inbox/ack-through`, { name: 'board.inbox_ack_through' }],
  ['POST', `${B}/inbox/([^/]+)/ack`, { name: 'board.inbox_ack', second: 'itemId' }],
  ['GET', `${B}/wakes`, { name: 'board.wakes_list', ingress: false }],
  ['POST', `${B}/wakes/([^/]+)/redeliver`, { name: 'board.wake_redeliver', ingress: false, second: 'wakeId' }],
].map(([method, pattern, spec]) => ({ method, pattern: new RegExp(`^${pattern}$`), ...spec }));

export const isBoardPath = (pathname) => pathname === '/v1/boards' || pathname.startsWith('/v1/boards/');

export function matchBoardRoute(method, pathname, { ingress = false } = {}) {
  if (/%2f|%5c|%2e/i.test(pathname)) return null;
  for (const route of ROUTES) {
    if (route.method !== method || (ingress && route.ingress === false)) continue;
    const found = pathname.match(route.pattern);
    if (!found) continue;
    let ids;
    try { ids = found.slice(1).map(decodeURIComponent); } catch { return null; }
    if (ids.some((id) => id.includes('\u0000'))) return null;
    return { name: route.name, write: method !== 'GET', hasBody: method === 'POST', boardId: ids[0], [route.second ?? 'cardId']: ids[1] };
  }
  return null;
}

// ---------------------------------------------------------------- parsing

function text(value, name, { max, min = 0 }) {
  if (typeof value !== 'string' || value.includes('\u0000') || !value.isWellFormed()) invalid(`${name} must be a string of valid text`);
  if (value.trim().length < min || value.length > max) invalid(`${name} must be ${min}-${max} characters`);
  return value;
}
const nullable = (parse) => (value, name) => (value === null ? null : parse(value, name));
const oneOf = (allowed) => (value, name) => (allowed.includes(value) ? value : invalid(`${name} must be one of ${allowed.join(', ')}`));
const optionalText = (max) => nullable((value, name) => text(value, name, { min: 1, max }));

function httpUrl(value, name) {
  text(value, name, { min: 1, max: URL_MAX });
  let url;
  try { url = new URL(value); } catch { invalid(`${name} must be an http or https URL`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) invalid(`${name} must be an http or https URL without credentials`);
  return url.href.length > URL_MAX ? invalid(`${name} is too long`) : url.href;
}

function timestamp(value, name) {
  const at = typeof value === 'string' && /^[1-9]\d{3}-\d{2}-\d{2}T/.test(value) ? new Date(value) : null;
  if (!at || Number.isNaN(at.getTime())) invalid(`${name} must be an ISO 8601 date and time`);
  return at.toISOString();
}

function labels(value, name) {
  if (!Array.isArray(value) || value.length > 20) invalid(`${name} must be an array of at most 20 labels`);
  return [...new Set(value.map((label) => text(label, 'a label', { min: 1, max: 40 }).trim()))];
}

function object(value, name, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${name} must be a JSON object`);
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) invalid(`${name} has an unknown field`);
  return value;
}

function evidence(value) {
  if (value === null) return { evidence_url: null, evidence_note: null };
  const { url, note = null } = object(value, 'evidence', ['url', 'note']);
  return { evidence_url: httpUrl(url, 'evidence.url'), evidence_note: optionalText(1000)(note, 'evidence.note') };
}

function proposal(value) {
  const { question, options } = object(value, 'decision', ['question', 'options']);
  if (!Array.isArray(options) || options.length < 2 || options.length > 10) invalid('decision.options must hold 2-10 options');
  const parsed = options.map((option) => {
    const { id, label } = object(option, 'an option', ['id', 'label']);
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(id)) invalid('an option id must be 1-40 letters, digits, _ or -');
    return { id, label: text(label, 'an option label', { min: 1, max: 200 }) };
  });
  if (new Set(parsed.map((option) => option.id)).size !== parsed.length) invalid('option ids must be unique');
  return { decision_question: text(question, 'decision.question', { min: 1, max: 1000 }), decision_options: parsed };
}

const FIELD_PARSERS = {
  card_type: oneOf(CARD_TYPES),
  title: (value, name) => text(value, name, { min: 1, max: 200 }).trim(),
  body: (value, name) => text(value, name, { max: TEXT_MAX }),
  owner_endpoint_id: optionalText(200),
  labels,
  due_at: nullable(timestamp),
  source: optionalText(500),
  last_checked_at: nullable(timestamp),
  max_age_seconds: nullable((value, name) => (Number.isInteger(value) && value >= 60 && value <= 31_536_000 ? value : invalid(`${name} must be 60-31536000`))),
  material_change: optionalText(500),
};
const EDITABLE = Object.keys(FIELD_PARSERS);

function cardFields(body) {
  const fields = {};
  for (const name of EDITABLE) if (body[name] !== undefined) fields[name] = FIELD_PARSERS[name](body[name], name);
  if (body.evidence !== undefined) Object.assign(fields, evidence(body.evidence));
  return fields;
}

function intParam(query, name, { fallback, min, max }) {
  const raw = query.get(name);
  if (raw === null) return fallback;
  const value = /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
  return value >= min && value <= max ? value : invalid(`${name} must be an integer from ${min} to ${max}`);
}
// A seq past Number.MAX_SAFE_INTEGER must be rejected here. Postgres would otherwise
// throw on the unsafe integer and the route would answer 503.
function assertPositiveSeq(seq, name) {
  if (typeof seq === 'number' && Number.isInteger(seq) && !Number.isSafeInteger(seq)) refuse(400, 'INVALID_INPUT', `${name} must be a positive integer`);
  if (!Number.isSafeInteger(seq) || seq < 1) invalid(`${name} must be a positive integer`);
}
function seqParam(query, name) {
  if (!query.has(name)) return null;
  const raw = query.get(name);
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) invalid(`${name} must be a positive integer`);
  const value = Number(raw);
  assertPositiveSeq(value, name);
  return value;
}
const textParam = (query, name) => (query.has(name) ? text(query.get(name), name, { min: 1, max: 200 }) : null);
function wakeIdParam(query, name) {
  if (!query.has(name)) return null;
  const raw = query.get(name);
  if (typeof raw !== 'string' || !/^bwake_[0-9a-f]{32}$/.test(raw)) invalid(`${name} must be a wake id`);
  return raw;
}
function staleMinutesField(value) {
  if (value === undefined) return WAKE_STALE_MINUTES;
  if (!Number.isInteger(value) || value < 1 || value > 10080) invalid('stale_minutes must be an integer from 1 to 10080');
  return value;
}
function attentionReason(wake, staleBefore) {
  if (wake.acked_at) return null;
  if (wake.status === 'refused') return 'refused';
  if (wake.status === 'failed') return 'failed';
  if ((wake.status === 'pending' || wake.status === 'sent') && Date.parse(wake.created_at) <= staleBefore.getTime()) return 'unacked';
  return null;
}
const before = (query) => intParam(query, 'before', { fallback: null, min: 1, max: 999_999_999_999_999 });

// ---------------------------------------------------------------- rules

// What counts as proof that a card is done, per card type. null: accepted.
const EVIDENCE_RULES = {
  task: () => null,
  code: (card) => (/\/(pull|merge_requests)\/\d+|\/commit\/[0-9a-f]{7,64}/.test(new URL(card.evidence_url).pathname)
    ? null : 'A code card needs a pull request or commit link as evidence'),
  decision: (card) => (card.decision_pick ? null : 'A decision card needs the owner\'s pick before it is done'),
};
function assertEvidence(card) {
  if (card.state !== 'done') return;
  // An open question on any type of card still waits for the owner.
  const problem = !card.evidence_url ? 'Done needs an evidence link'
    : (card.decision_question ? EVIDENCE_RULES.decision(card) : null) ?? EVIDENCE_RULES[card.card_type](card);
  if (problem) refuse(409, 'EVIDENCE_REQUIRED', problem);
}

function assertVersion(card, version) {
  if (!Number.isInteger(version)) invalid('version is required');
  if (version !== card.version) refuse(409, 'VERSION_CONFLICT', `The card is at version ${card.version}. Read it again before you change it`);
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const diff = (from, fields) => Object.fromEntries(Object.entries(fields).filter(([name, to]) => !same(from[name], to)).map(([name, to]) => [name, { from: from[name], to }]));

async function assertMember(client, boardId, endpointId, message) {
  const member = await store.lookupMember(client, boardId, endpointId);
  return member?.status === 'active' ? member : refuse(400, 'INVALID_REQUEST', message);
}

function cardView(card, now) {
  const { agent_wakes: _wakes, ...view } = card;
  if (card.max_age_seconds !== null) {
    view.check_overdue = card.last_checked_at === null || Date.parse(card.last_checked_at) + card.max_age_seconds * 1000 < new Date(now).getTime();
  }
  return view;
}

// A human acting through a browser sign-in. The owner's endpoint token also
// resolves to a human, but it sits in a file a local agent could read, so it
// cannot do what only the person should: reset the loop limit, change a type.
const signedInHuman = (actor) => actor.kind === 'human' && Boolean(actor.sessionId);

const isKanbanBoard = (notifyConfig, boardId) =>
  Boolean(notifyConfig?.kanbanBoards?.has(boardId));

function resolveTargetChannel(notifyConfig, targetEndpointId, trigger) {
  if (!notifyConfig) return { channel: 'bridge', reason: null, skip: false };
  const ep = notifyConfig.endpoints?.get(targetEndpointId);
  if (!ep) return { channel: 'none', reason: 'notify_not_configured', skip: false };
  if (ep.channel === 'none') return { channel: 'none', reason: 'notify_disabled', skip: false };
  if (!ep.events.includes(trigger)) return { channel: ep.channel, reason: null, skip: true };
  if (ep.channel === 'email' && (!notifyConfig.email || !ep.email?.to)) {
    return { channel: 'none', reason: 'notify_not_configured', skip: false };
  }
  return { channel: ep.channel, reason: null, skip: false };
}

// Decides each wake under the board lock, so two agents cannot both take the
// last one. Every target gets an inbox row. Refused wakes still get one, and so
// does an agent whose notify config skips this trigger (no wake in that case).
// A signed-in human's write to the card gives agents a fresh budget.
// Redelivery passes resetAllowance: false so asking again does not.
async function requestWakes({ client, actor, board, mayWake, now, notifyConfig = null, repository }, card, targets, trigger, { commentId = null, resetAllowance = true, redeliveredFrom = null } = {}) {
  let used = card.agent_wakes;
  if (resetAllowance && signedInHuman(actor) && used > 0) { used = 0; await store.setAgentWakes(client, card.card_id, 0); }

  const resolved = [];
  const skipped = [];
  for (const target of targets) {
    if (target.kind !== 'agent' || target.endpoint_id === actor.endpointId) continue;
    const res = resolveTargetChannel(notifyConfig, target.endpoint_id, trigger);
    if (res.skip) { skipped.push(target); continue; }
    resolved.push({ target, ...res });
  }

  // Advisory locks for email/webhook targets are taken in sorted order so
  // concurrent multi-mention writes across boards cannot deadlock.
  const lockIds = resolved
    .filter((item) => !item.reason && (item.channel === 'email' || item.channel === 'webhook'))
    .map((item) => item.target.endpoint_id);
  if (lockIds.length > 0) await store.lockNotifyTargets(client, lockIds);

  const wakes = [];
  const pendingJobs = [];
  for (const { target, channel, reason: channelReason } of resolved) {
    let reason = null;
    if (actor.kind === 'agent' && !mayWake) reason = 'not_allowlisted';
    else if (actor.kind === 'agent' && used >= AGENT_WAKE_LIMIT) reason = 'agent_wake_limit';
    else if (channelReason) reason = channelReason;
    else if (channel === 'bridge' && !board.room_id) reason = 'board_has_no_room';
    else if ((channel === 'email' || channel === 'webhook') && (await store.countRecentNotifyWakes(client, target.endpoint_id, now)) >= NOTIFY_HOURLY_CAP) {
      reason = 'notify_rate_limited';
    }
    const wake = { wake_id: `bwake_${crypto.randomBytes(16).toString('hex')}`, target_endpoint_id: target.endpoint_id, trigger, channel, status: reason ? 'refused' : 'pending', reason };
    if (!reason && actor.kind === 'agent') { used += 1; await store.setAgentWakes(client, card.card_id, used); }
    await store.insertWake(client, { wakeId: wake.wake_id, boardId: board.board_id, cardId: card.card_id, actor, targetEndpointId: target.endpoint_id, trigger, channel, status: wake.status, reason, now, redeliveredFrom });
    // A redelivery keeps the event's one inbox item and hands it to the new wake.
    const moved = redeliveredFrom
      ? await store.moveInboxItemToWake(client, { boardId: board.board_id, fromWakeId: redeliveredFrom, toWakeId: wake.wake_id })
      : false;
    if (!moved) {
      await store.insertInboxItem(client, {
        boardId: board.board_id, cardId: card.card_id, commentId, wakeId: wake.wake_id,
        targetEndpointId: target.endpoint_id, actorEndpointId: actor.endpointId, reason: trigger, now,
      });
    }
    wakes.push(wake);
    if (!reason && (channel === 'email' || channel === 'webhook')) pendingJobs.push(wake);
  }

  for (const target of skipped) {
    await store.insertInboxItem(client, {
      boardId: board.board_id, cardId: card.card_id, commentId, wakeId: null,
      targetEndpointId: target.endpoint_id, actorEndpointId: actor.endpointId, reason: trigger, now,
    });
  }

  for (const target of targets) {
    if (target.kind !== 'human' || target.endpoint_id === actor.endpointId) continue;
    await store.insertInboxItem(client, {
      boardId: board.board_id, cardId: card.card_id, commentId, wakeId: null,
      targetEndpointId: target.endpoint_id, actorEndpointId: actor.endpointId, reason: trigger, now,
    });
  }

  let currentCard = card;
  if (wakes.some((w) => w.status === 'pending') && isKanbanBoard(notifyConfig, board.board_id) && (card.state === 'inbox' || card.state === 'blocked')) {
    const nextSeq = await store.nextChange(client, board.board_id);
    currentCard = await store.updateCard(client, { cardId: card.card_id, fields: { state: 'in_progress' }, endpointId: actor.endpointId, changeSeq: nextSeq, now });
    await store.insertHistory(client, { cardId: card.card_id, action: 'move', version: currentCard.version, changes: { state: { from: card.state, to: 'in_progress' } }, actor, now });
  }

  for (const wake of pendingJobs) {
    await repository.enqueueRelayJob('board_notify', {
      idempotencyKey: wake.wake_id,
      payload: {
        wake_id: wake.wake_id,
        event: trigger,
        board_id: board.board_id,
        card_id: currentCard.card_id,
        ...(commentId != null ? { comment_id: commentId } : {}),
        target_endpoint_id: wake.target_endpoint_id,
        actor_endpoint_id: actor.endpointId,
        actor_kind: actor.kind,
        channel: wake.channel,
        card_state: currentCard.state,
        sent_at: new Date(now).toISOString(),
      },
      now,
    }, client);
  }

  return { wakes, card: currentCard };
}

// The one write path for a card's own fields: evidence rule, history, wakes.
async function writeCard(ctx, card, fields, action) {
  const { client, actor, board, now } = ctx;
  const changes = diff(card, fields);
  ctx.facts.fields = Object.keys(changes);
  if (!ctx.facts.fields.length) return { status: 200, body: { card: cardView(card, now), changed: false, wakes: [] } };
  let assignee = null;
  if (changes.owner_endpoint_id && fields.owner_endpoint_id !== null) assignee = await assertMember(client, board.board_id, fields.owner_endpoint_id, 'owner_endpoint_id must be a member of this board');
  assertEvidence({ ...card, ...fields });
  const updated = await store.updateCard(client, { cardId: card.card_id, fields, endpointId: actor.endpointId, changeSeq: await store.nextChange(client, board.board_id), now });
  const { wakes, card: finalCard } = await requestWakes(ctx, updated, assignee ? [assignee] : [], 'assignment');
  ctx.facts.version = finalCard.version;
  await store.insertHistory(client, { cardId: card.card_id, action, version: updated.version, changes, actor, now });
  return { status: 200, body: { card: cardView(finalCard, now), changed: true, wakes } };
}

// ---------------------------------------------------------------- handlers

const requireOwner = ({ actor, board }) => {
  if (actor.kind !== 'human') refuse(403, 'HUMAN_CONTEXT_REQUIRED', 'An authenticated human context is required');
  if (actor.humanId !== board.owner_human_id) refuse(403, 'ROUTE_NOT_AUTHORIZED', 'Only the board owner can do this');
};

// Renaming, re-pointing the wake room, archiving and deleting change the
// whole board, so the owner's endpoint token (readable by a local agent) is
// not enough: only the owner signed in through the browser may do them.
const requireSignedInOwner = (ctx) => {
  requireOwner(ctx);
  if (!signedInHuman(ctx.actor)) refuse(403, 'HUMAN_CONTEXT_REQUIRED', 'Only the board owner signed in through the browser can do this');
};

// Wake attention and redeliver are owner-only browser actions. A member who is
// not the owner is told so; a missing board stays a 404 from the member check.
const requireWakeOwner = (ctx) => {
  if (ctx.actor.kind !== 'human' || ctx.actor.humanId !== ctx.board.owner_human_id) {
    refuse(403, 'FORBIDDEN', 'Only the board owner can do this');
  }
  if (!signedInHuman(ctx.actor)) refuse(403, 'HUMAN_CONTEXT_REQUIRED', 'Sign in through the browser to do this');
};

const HANDLERS = {
  async 'board.list'({ client, actor }) {
    return { status: 200, body: { items: await store.listBoards(client, actor) } };
  },

  async 'board.create'({ client, actor, body, now, repository, registry, humanSigner }) {
    if (actor.kind !== 'human') refuse(403, 'HUMAN_CONTEXT_REQUIRED', 'Agents cannot create boards');
    // The operator, found the way room creation finds them (room-routes.mjs).
    if (!humanSigner) refuse(503, 'NO_OPERATOR_IDENTITY', 'Board creation is not configured (--room-human-identity)');
    const operator = await lookupTrustedEntry(repository, registry, humanSigner.endpointId, client);
    if (!operator?.owner_id || operator.status !== 'active' || operator.owner_id !== actor.humanId) refuse(403, 'ROUTE_NOT_AUTHORIZED', 'Only the operator can create boards');
    const { name, room_id: roomId = null } = object(body, 'body', ['name', 'room_id']);
    const boardName = text(name, 'name', { min: 1, max: 80 }).trim();
    if (roomId !== null && (typeof roomId !== 'string' || !(await repository.lookupRoomMember(roomId, actor.endpointId, client)))) refuse(404, 'ROOM_NOT_FOUND', 'Room not found');
    const board = await store.createBoard(client, { boardId: `board_${crypto.randomBytes(16).toString('hex')}`, name: boardName, ownerHumanId: actor.humanId, roomId, now });
    if (!board) refuse(409, 'BOARD_NAME_TAKEN', 'You already have a board with that name');
    await store.putMember(client, { boardId: board.board_id, endpointId: actor.endpointId, mayWake: false, humanId: actor.humanId, now });
    return { status: 201, body: { board }, boardId: board.board_id };
  },

  async 'board.read'({ client, board, notifyConfig = null }) {
    const rawMembers = await store.listMembers(client, board.board_id);
    const members = rawMembers.map((member) => (member.kind === 'agent'
      ? { ...member, channel: notifyConfig ? (notifyConfig.endpoints?.get(member.endpoint_id)?.channel ?? 'none') : 'bridge' }
      : member));
    return { status: 200, body: { board, members } };
  },

  async 'board.update'(ctx) {
    requireSignedInOwner(ctx);
    const { client, board, body, actor, repository } = ctx;
    object(body, 'body', ['name', 'room_id']);
    const hasName = body.name !== undefined;
    const hasRoomId = body.room_id !== undefined;
    if (!hasName && !hasRoomId) invalid('At least one of name or room_id is required');
    const boardName = hasName ? text(body.name, 'name', { min: 1, max: 80 }).trim() : board.name;
    const roomId = hasRoomId ? body.room_id : board.room_id;
    if (hasRoomId && roomId !== null && (typeof roomId !== 'string' || !(await repository.lookupRoomMember(roomId, actor.endpointId, client)))) {
      refuse(404, 'ROOM_NOT_FOUND', 'Room not found');
    }
    const updated = await store.updateBoard(client, { boardId: board.board_id, name: boardName, roomId, hasName, hasRoomId });
    if (!updated) refuse(409, 'BOARD_NAME_TAKEN', 'You already have a board with that name');
    ctx.facts.fields = [...(hasName ? ['name'] : []), ...(hasRoomId ? ['room_id'] : [])];
    ctx.facts.roomId = updated.room_id;
    return { status: 200, body: { board: updated } };
  },

  async 'board.archive'(ctx) {
    requireSignedInOwner(ctx);
    const { client, board, now } = ctx;
    const archived = await store.archiveBoard(client, { boardId: board.board_id, now });
    return { status: 200, body: { board: archived } };
  },

  async 'board.delete'(ctx) {
    requireSignedInOwner(ctx);
    const { client, board, now } = ctx;
    await store.deleteBoard(client, { boardId: board.board_id, now });
    return { status: 200, body: { deleted: true, board_id: board.board_id } };
  },

  async 'board.member_put'(ctx) {
    requireOwner(ctx);
    const { client, board, body, actor, now, repository, registry } = ctx;
    const { endpoint_id: endpointId, may_wake: mayWake = false } = object(body, 'body', ['endpoint_id', 'may_wake']);
    text(endpointId, 'endpoint_id', { min: 1, max: 200 });
    if (typeof mayWake !== 'boolean') invalid('may_wake must be true or false');
    const entry = await lookupTrustedEntry(repository, registry, endpointId, client);
    if (entry?.status !== 'active' || !['human', 'agent'].includes(entry.kind)) invalid('endpoint_id must be an active human or agent endpoint');
    ctx.facts.fields = ['endpoint_id', 'may_wake'];
    await store.putMember(client, { boardId: board.board_id, endpointId, mayWake, humanId: actor.humanId, now });
    return { status: 200, body: { members: await store.listMembers(client, board.board_id) } };
  },

  async 'board.member_remove'(ctx) {
    requireOwner(ctx);
    const { client, board, route, now, repository, registry } = ctx;
    // The owner's own endpoints stay, or nobody could answer a decision.
    const entry = await lookupTrustedEntry(repository, registry, route.memberId, client);
    if (entry?.kind === 'human' && entry.owner_id === board.owner_human_id) refuse(403, 'ROUTE_NOT_AUTHORIZED', 'The board owner cannot be removed');
    if (!(await store.removeMember(client, { boardId: board.board_id, endpointId: route.memberId, now }))) refuse(404, 'BOARD_MEMBER_NOT_FOUND', 'Member not found');
    return { status: 200, body: { members: await store.listMembers(client, board.board_id) } };
  },

  // Ordered by change_seq. Pass next_changed_since back as changed_since to
  // read the next page now, or what changed later.
  async 'board.cards_list'({ client, board, query, now }) {
    const state = query.get('state');
    if (state !== null) oneOf(CARD_STATES)(state, 'state');
    const changedSince = intParam(query, 'changed_since', { fallback: 0, min: 0, max: 999_999_999_999_999 });
    const limit = intParam(query, 'limit', { fallback: PAGE, min: 1, max: LIST_LIMIT_MAX });
    const rows = await store.listCards(client, { boardId: board.board_id, state, owner: textParam(query, 'owner'), label: textParam(query, 'label'), changedSince, limit: limit + 1 });
    const items = rows.slice(0, limit).map((card) => { const { body: _body, ...view } = cardView(card, now); return view; });
    return { status: 200, body: { items, has_more: rows.length > limit, next_changed_since: items.at(-1)?.change_seq ?? changedSince, untrusted_fields: UNTRUSTED_FIELDS } };
  },

  async 'board.card_create'(ctx) {
    const { client, actor, board, body, now } = ctx;
    object(body, 'body', [...EDITABLE, 'idempotency_key', 'state', 'evidence', 'decision']);
    const key = text(body.idempotency_key, 'idempotency_key', { min: 1, max: 128 });
    // The board lock is held, so a racing create with the same key waits here
    // and then finds the winner. A replay wakes nobody.
    const prior = await store.lookupCardByKey(client, board.board_id, actor.endpointId, key);
    if (prior) return { status: 200, body: { card: cardView(prior, now), duplicate: true, wakes: [] }, cardId: prior.card_id };
    if (body.title === undefined) invalid('title is required');
    const fields = {
      card_type: 'task', body: '', labels: [], state: oneOf(CARD_STATES)(body.state ?? 'inbox', 'state'),
      ...cardFields(body), ...(body.decision === undefined ? {} : proposal(body.decision)),
    };
    const assignee = fields.owner_endpoint_id ? await assertMember(client, board.board_id, fields.owner_endpoint_id, 'owner_endpoint_id must be a member of this board') : null;
    assertEvidence({ evidence_url: null, decision_pick: null, ...fields });
    const cardId = `card_${crypto.randomBytes(16).toString('hex')}`;
    const card = await store.insertCard(client, { boardId: board.board_id, cardId, fields, key, endpointId: actor.endpointId, changeSeq: await store.nextChange(client, board.board_id), now });
    ctx.facts.fields = Object.keys(fields);
    ctx.facts.version = card.version;
    await store.insertHistory(client, { cardId, action: 'create', version: card.version, changes: Object.fromEntries(Object.entries(fields).map(([name, to]) => [name, { from: null, to }])), actor, now });
    const { wakes, card: finalCard } = await requestWakes(ctx, card, assignee ? [assignee] : [], 'assignment');
    return { status: 201, body: { card: cardView(finalCard, now), duplicate: false, wakes }, cardId };
  },

  async 'board.card_read'({ client, card, now }) {
    const comments = await store.listComments(client, card.card_id, { limit: PAGE + 1 });
    const receipts = await store.listCardInboxReceipts(client, card.card_id, { limit: PAGE + 1 });
    return { status: 200, body: {
      card: cardView(card, now), links: await store.listLinks(client, card.card_id),
      comments: comments.slice(0, PAGE), comments_truncated: comments.length > PAGE,
      inbox_receipts: receipts.slice(0, PAGE), inbox_receipts_truncated: receipts.length > PAGE,
      untrusted_fields: UNTRUSTED_FIELDS,
    } };
  },
  async 'board.comments_list'({ client, card, query }) {
    const rows = await store.listComments(client, card.card_id, { before: before(query), limit: PAGE + 1 });
    return { status: 200, body: { items: rows.slice(0, PAGE), has_more: rows.length > PAGE, untrusted_fields: UNTRUSTED_FIELDS } };
  },
  async 'board.history_list'({ client, card, query }) {
    const rows = await store.listHistory(client, card.card_id, { before: before(query), limit: PAGE + 1 });
    return { status: 200, body: { items: rows.slice(0, PAGE), has_more: rows.length > PAGE, untrusted_fields: UNTRUSTED_FIELDS } };
  },

  async 'board.card_move'(ctx) {
    const { card, body } = ctx;
    object(body, 'body', ['state', 'version', 'evidence']);
    const state = oneOf(CARD_STATES)(body.state, 'state');
    assertVersion(card, body.version);
    return writeCard(ctx, card, { state, ...(body.evidence === undefined ? {} : evidence(body.evidence)) }, 'move');
  },

  async 'board.card_update'(ctx) {
    const { card, body } = ctx;
    object(body, 'body', [...EDITABLE, 'version', 'evidence']);
    assertVersion(card, body.version);
    const fields = cardFields(body);
    // The type decides what proof Done needs, so an agent cannot relabel a card to get past it.
    if (!signedInHuman(ctx.actor) && fields.card_type !== undefined && fields.card_type !== card.card_type) refuse(403, 'HUMAN_CONTEXT_REQUIRED', 'Only a human signed in through the browser can change a card\'s type');
    return writeCard(ctx, card, fields, 'update');
  },

  async 'board.decision_propose'(ctx) {
    const { card, body } = ctx;
    object(body, 'body', ['question', 'options', 'version']);
    const fields = proposal({ question: body.question, options: body.options });
    assertVersion(card, body.version);
    // Rewording a question after the answer would change what the owner agreed to.
    if (card.decision_pick !== null) refuse(409, 'DECISION_LOCKED', 'This decision was already made');
    return writeCard(ctx, card, fields, 'decision_propose');
  },

  async 'board.decision_pick'(ctx) {
    requireOwner(ctx);
    const { card, body, actor, now } = ctx;
    // The owner's endpoint token sits in a file on the relay host, where a local
    // agent could read it. Only a browser sign-in proves the person.
    if (!actor.sessionId) refuse(403, 'HUMAN_CONTEXT_REQUIRED', 'Sign in through the browser to decide');
    object(body, 'body', ['option_id', 'version']);
    assertVersion(card, body.version);
    if (!card.decision_options?.some((option) => option.id === body.option_id)) invalid('option_id must be one of the card\'s options');
    if (card.decision_pick === body.option_id) return writeCard(ctx, card, {}, 'decision_pick');
    return writeCard(ctx, card, { decision_pick: body.option_id, decided_by_human_id: actor.humanId, decided_at: new Date(now).toISOString() }, 'decision_pick');
  },

  async 'board.card_comment'(ctx) {
    const { client, actor, board, card, body, now } = ctx;
    const { body: comment, mentions = [] } = object(body, 'body', ['body', 'mentions', 'state', 'evidence']);
    text(comment, 'body', { min: 1, max: TEXT_MAX });
    const targetState = body.state === undefined ? null : oneOf(['done', 'blocked'])(body.state, 'state');
    if (body.evidence !== undefined && targetState !== 'done') invalid('evidence on a comment requires state "done"');
    if (!Array.isArray(mentions) || mentions.length > MENTIONS_MAX || mentions.some((id) => typeof id !== 'string')) invalid(`mentions must be an array of at most ${MENTIONS_MAX} endpoint ids`);
    const targets = [];
    for (const id of new Set(mentions)) targets.push(await assertMember(client, board.board_id, id, 'mentions must name members of this board'));
    const row = await store.insertComment(client, { cardId: card.card_id, body: comment, mentions: targets.map((target) => target.endpoint_id), endpointId: actor.endpointId, now });

    let nextCard;
    if (targetState) {
      const fields = { state: targetState, ...(body.evidence === undefined ? {} : evidence(body.evidence)) };
      const changes = diff(card, fields);
      assertEvidence({ ...card, ...fields });
      if (Object.keys(changes).length > 0) {
        nextCard = await store.updateCard(client, { cardId: card.card_id, fields, endpointId: actor.endpointId, changeSeq: await store.nextChange(client, board.board_id), now });
        await store.insertHistory(client, { cardId: card.card_id, action: 'move', version: nextCard.version, changes, actor, now });
      } else {
        nextCard = await store.touchCard(client, { cardId: card.card_id, changeSeq: await store.nextChange(client, board.board_id) });
      }
    } else {
      nextCard = await store.touchCard(client, { cardId: card.card_id, changeSeq: await store.nextChange(client, board.board_id) });
    }
    await store.insertHistory(client, { cardId: card.card_id, action: 'comment', version: nextCard.version, changes: { comment_id: { from: null, to: row.comment_id } }, actor, now });
    const { wakes, card: finalCard } = await requestWakes(ctx, nextCard, targets, 'mention', { commentId: row.comment_id });
    return { status: 201, body: { comment: row, card: cardView(finalCard, now), wakes } };
  },

  async 'board.card_link'(ctx) {
    const { client, actor, board, card, body, now } = ctx;
    const { url, label = null } = object(body, 'body', ['url', 'label']);
    const href = httpUrl(url, 'url');
    const link = await store.insertLink(client, { cardId: card.card_id, url: href, label: optionalText(200)(label, 'label'), endpointId: actor.endpointId, now });
    if (!link) return { status: 200, body: { link: (await store.listLinks(client, card.card_id)).find((item) => item.url === href), duplicate: true } };
    const touched = await store.touchCard(client, { cardId: card.card_id, changeSeq: await store.nextChange(client, board.board_id) });
    await store.insertHistory(client, { cardId: card.card_id, action: 'link', version: card.version, changes: { link_id: { from: null, to: link.link_id } }, actor, now });
    await requestWakes(ctx, touched, [], 'mention');
    return { status: 201, body: { link, duplicate: false } };
  },

  async 'board.inbox_list'({ client, actor, board, query }) {
    const includeRaw = query.get('include_acked');
    if (includeRaw !== null && includeRaw !== 'true' && includeRaw !== 'false') invalid('include_acked must be true or false');
    const includeAcked = includeRaw === 'true';
    const reason = query.has('reason') ? oneOf(['assignment', 'mention'])(query.get('reason'), 'reason') : null;
    const cardId = textParam(query, 'card_id');
    const limit = intParam(query, 'limit', { fallback: PAGE, min: 1, max: LIST_LIMIT_MAX });
    const afterSeq = seqParam(query, 'after_seq');
    const asked = query.has('endpoint_id') ? text(query.get('endpoint_id'), 'endpoint_id', { min: 1, max: 200 }) : null;
    const owner = actor.kind === 'human' && actor.humanId === board.owner_human_id;
    // No endpoint_id: a human sees every human endpoint of theirs. Naming one of
    // theirs, the current one or another, narrows the list to that endpoint.
    const ownHuman = actor.kind === 'human' && asked === null;
    const namedOwn = asked !== null && asked !== 'all' && (asked === actor.endpointId
      || (actor.kind === 'human' && await store.isHumanEndpointOf(client, { endpointId: asked, humanId: actor.humanId })));
    let targetEndpointId = ownHuman ? null : (namedOwn ? asked : actor.endpointId);
    // Acks advance the caller's own position, so that is the one shown for their own items.
    let positionEndpointId = actor.endpointId;
    let matchHuman = ownHuman;
    if (asked !== null && !namedOwn) {
      if (!owner) refuse(403, 'FORBIDDEN', 'Only the board owner can read another member\'s inbox');
      matchHuman = false;
      if (asked === 'all') targetEndpointId = null;
      else {
        targetEndpointId = asked;
        positionEndpointId = asked;
      }
    }
    const includePosition = !(asked === 'all' && owner);
    const snapshot = await store.listInboxSnapshot(client, {
      boardId: board.board_id, targetEndpointId, humanId: actor.humanId, matchHuman,
      includeAcked, cardId, reason, afterSeq, limit,
      positionEndpointId: includePosition ? positionEndpointId : null,
      includePosition,
    });
    const hasMore = snapshot.items.length > limit;
    const items = hasMore ? snapshot.items.slice(0, limit) : snapshot.items;
    return { status: 200, body: {
      items,
      has_more: hasMore,
      next_after_seq: hasMore ? items.at(-1).seq : null,
      read_position: includePosition ? snapshot.read_position : null,
      untrusted_fields: UNTRUSTED_FIELDS,
    } };
  },

  async 'board.inbox_ack_through'({ client, actor, board, body, now }) {
    const { seq } = object(body, 'body', ['seq']);
    assertPositiveSeq(seq, 'seq');
    const result = await store.ackInboxThrough(client, {
      boardId: board.board_id, endpointId: actor.endpointId,
      humanId: actor.kind === 'human' ? actor.humanId : null, seq, now,
    });
    return { status: 200, body: result };
  },

  async 'board.inbox_ack'({ client, actor, board, route, now }) {
    const result = await store.ackInboxItem(client, {
      boardId: board.board_id, itemId: route.itemId, endpointId: actor.endpointId,
      humanId: actor.kind === 'human' ? actor.humanId : null, now,
    });
    if (result.missing) refuse(404, 'NOT_FOUND', 'Inbox item not found');
    if (result.forbidden) refuse(403, 'FORBIDDEN', 'Only the recipient can ack this inbox item');
    return { status: 200, body: { item: result.item, already_acked: result.already_acked, read_position: result.read_position, untrusted_fields: UNTRUSTED_FIELDS } };
  },

  async 'board.wakes_list'(ctx) {
    requireWakeOwner(ctx);
    const { client, board, query, now } = ctx;
    const attentionRaw = query.get('attention');
    if (attentionRaw !== null && attentionRaw !== 'true' && attentionRaw !== 'false') invalid('attention must be true or false');
    const attentionOnly = attentionRaw === 'true';
    const status = query.has('status') ? oneOf(['pending', 'sent', 'refused', 'failed'])(query.get('status'), 'status') : null;
    const cardId = textParam(query, 'card_id');
    const staleMinutes = intParam(query, 'stale_minutes', { fallback: WAKE_STALE_MINUTES, min: 1, max: 10080 });
    const limit = intParam(query, 'limit', { fallback: PAGE, min: 1, max: LIST_LIMIT_MAX });
    const beforeWakeId = wakeIdParam(query, 'before');
    if (beforeWakeId && !(await store.boardHasWake(client, { boardId: board.board_id, wakeId: beforeWakeId }))) {
      invalid('before does not match a wake on this board');
    }
    ctx.facts.fields = ['attention', 'status', 'card_id', 'stale_minutes', 'limit', 'before'].filter((name) => query.has(name));
    const staleBefore = new Date(new Date(now).getTime() - staleMinutes * 60_000);
    const rows = await store.listBoardWakes(client, {
      boardId: board.board_id, attentionOnly, status, cardId, staleBefore, beforeWakeId, limit: limit + 1, now,
    });
    const hasMore = rows.length > limit;
    const wakes = hasMore ? rows.slice(0, limit) : rows;
    return { status: 200, body: {
      wakes,
      stale_minutes: staleMinutes,
      has_more: hasMore,
      next_before: hasMore ? wakes.at(-1).wake_id : null,
      untrusted_fields: UNTRUSTED_FIELDS,
    } };
  },

  async 'board.wake_redeliver'(ctx) {
    requireWakeOwner(ctx);
    const { client, board, route, body, now } = ctx;
    const parsed = object(body ?? {}, 'body', ['stale_minutes']);
    const staleMinutes = staleMinutesField(parsed.stale_minutes);
    ctx.facts.fields = parsed.stale_minutes === undefined ? ['wake_id'] : ['wake_id', 'stale_minutes'];
    // execute() already holds the board row FOR UPDATE, so this check and the insert commit together.
    const original = await store.getBoardWake(client, { boardId: board.board_id, wakeId: route.wakeId });
    if (!original) refuse(404, 'NOT_FOUND', 'Wake not found');
    const staleBefore = new Date(new Date(now).getTime() - staleMinutes * 60_000);
    const existingId = await store.findRedelivery(client, original.wake_id);
    if (existingId) {
      const wake = await store.getAttentionWake(client, { boardId: board.board_id, wakeId: existingId, staleBefore, now });
      return {
        status: 200,
        cardId: original.card_id,
        skipWakeDelivery: true,
        staleMinutes,
        body: { wake, original_wake_id: original.wake_id, untrusted_fields: UNTRUSTED_FIELDS },
      };
    }
    // Same key the dispatcher holds for the whole send. Held until this
    // transaction commits, then released by the route. A timestamp older than
    // the lease is not enough while this lock is still taken.
    const dispatchLock = await ctx.repository.pool.connect();
    let dispatchLocked = false;
    try {
      dispatchLocked = await store.tryWakeDispatchLock(dispatchLock, original.wake_id);
    } catch (error) {
      dispatchLock.release();
      throw error;
    }
    if (!dispatchLocked) {
      dispatchLock.release();
      refuse(409, 'WAKE_DISPATCH_IN_FLIGHT', 'A send of this wake is still in flight');
    }
    ctx.heldDispatchLocks.push({ client: dispatchLock, wakeId: original.wake_id });
    // A stored send only blocks a replacement once this wake is actually due.
    // A young pending or sent wake still answers WAKE_NOT_ATTENTION. Marking
    // sent uses another connection, so it stays committed when this request rolls back.
    const due = !((original.status === 'pending' || original.status === 'sent') && Date.parse(original.created_at) > staleBefore.getTime());
    if (due && original.channel === 'bridge' && original.status === 'pending' && board.room_id) {
      const messageId = await store.findBridgeWakeMessage(client, {
        endpointId: original.actor_endpoint_id, roomId: board.room_id, wakeId: original.wake_id,
      });
      if (messageId) {
        try {
          await store.finishWake(ctx.repository.pool, { wakeId: original.wake_id, status: 'sent', messageId, now });
        } catch (error) {
          ctx.logger?.error?.({ event: 'board_wake_record_failed', wake_id: original.wake_id, code: error?.code ?? null });
        }
        refuse(409, 'WAKE_ALREADY_SENT', 'This wake was already sent');
      }
    }
    // Board row, then inbox, then the wake row. The same order as every other wake lock.
    const inbox = await store.lockWakeInbox(client, original.wake_id);
    const locked = await store.lockWake(client, { wakeId: original.wake_id, now });
    if (!locked) refuse(404, 'NOT_FOUND', 'Wake not found');
    if (locked.dispatch_in_flight) refuse(409, 'WAKE_DISPATCH_IN_FLIGHT', 'A send of this wake is still in flight');
    if (inbox?.acked_at) refuse(409, 'WAKE_ACKED', 'This wake is already acked');
    if ((locked.status === 'pending' || locked.status === 'sent') && Date.parse(locked.created_at) > staleBefore.getTime()) {
      refuse(409, 'WAKE_NOT_ATTENTION', 'This wake is not old enough to need attention');
    }
    const card = await store.lookupCard(client, board.board_id, original.card_id);
    if (!card) refuse(404, 'CARD_NOT_FOUND', 'Card not found');
    const target = await store.lookupMember(client, board.board_id, original.target_endpoint_id);
    if (!target || target.status !== 'active' || target.kind !== 'agent') {
      refuse(409, 'TARGET_NOT_BOARD_MEMBER', 'The wake target is no longer an active agent on this board');
    }
    if (resolveTargetChannel(ctx.notifyConfig, target.endpoint_id, original.trigger).skip) {
      refuse(409, 'NOTIFY_TRIGGER_DISABLED', 'This agent is not notified for that trigger');
    }
    const { wakes } = await requestWakes(ctx, card, [target], original.trigger, {
      commentId: original.comment_id,
      resetAllowance: false,
      redeliveredFrom: original.wake_id,
    });
    if (!wakes.length) refuse(409, 'TARGET_NOT_BOARD_MEMBER', 'The wake target is no longer an active agent on this board');
    const wake = await store.getAttentionWake(client, { boardId: board.board_id, wakeId: wakes[0].wake_id, staleBefore, now });
    return {
      status: 201,
      cardId: card.card_id,
      refreshWake: true,
      staleMinutes,
      body: { wake, original_wake_id: original.wake_id, untrusted_fields: UNTRUSTED_FIELDS },
    };
  },
};

// ---------------------------------------------------------------- entry

// Who is calling, from the endpoints row. A human_id beside an agent endpoint
// is ignored, so an agent the owner runs is still an agent.
async function resolveActor(principal, { repository, registry }) {
  const entry = await lookupTrustedEntry(repository, registry, principal.endpoint_id);
  if (entry?.status !== 'active') return null;
  if (entry.kind === 'agent') return { endpointId: principal.endpoint_id, humanId: null, kind: 'agent', sessionId: null };
  if (entry.kind === 'human' && principal.human_id && principal.human_id === entry.owner_id) {
    return { endpointId: principal.endpoint_id, humanId: principal.human_id, kind: 'human', sessionId: principal.session_id ?? null };
  }
  return null;
}

async function execute({ route, actor, query, body, now, facts, services }) {
  return services.repository.withTransaction(async (client) => {
    const ctx = { client, route, actor, query, body, now, facts, ...services };
    if (route.boardId) {
      const access = await store.memberBoard(client, { boardId: route.boardId, ...actor, lock: route.write });
      if (!access) refuse(404, 'BOARD_NOT_FOUND', 'Board not found');
      Object.assign(ctx, access);
      facts.boardId = access.board.board_id;
      facts.roomId = access.board.room_id;
      if (route.write && access.board.archived_at && !['board.archive', 'board.delete'].includes(route.name)) {
        refuse(409, 'BOARD_ARCHIVED', 'This board is archived');
      }
    }
    if (route.cardId) {
      ctx.card = await store.lookupCard(client, ctx.board.board_id, route.cardId);
      if (!ctx.card) refuse(404, 'CARD_NOT_FOUND', 'Card not found');
    }
    const result = await HANDLERS[route.name](ctx);
    if (result.boardId) facts.boardId = result.boardId;
    await audit(services.repository, { route, actor, facts, now, cardId: result.cardId ?? route.cardId, outcome: 'accepted', status: result.status, wakes: wakesForAudit(result.body), client });
    return result;
  });
}

function wakesForAudit(body) {
  if (body?.wakes?.length) return body.wakes;
  if (body?.wake) return [{ ...body.wake, original_wake_id: body.original_wake_id }];
  return undefined;
}

function audit(repository, { route, actor, facts, now, cardId, outcome, reason = null, status, wakes, client }) {
  const objectId = (cardId ?? facts.boardId ?? route.boardId ?? 'boards').slice(0, AUDIT_ID_MAX);
  return repository.recordAuditEvent({
    eventType: route.name, subjectId: actor.endpointId, endpointId: actor.endpointId, actorHumanId: actor.humanId,
    objectType: cardId ? 'board_card' : 'board', objectId, outcome, reason,
    payload: {
      request_id: facts.requestId, via: facts.via, status, board_id: facts.boardId,
      ...(facts.fields ? { fields: facts.fields } : {}), ...(facts.version ? { version: facts.version } : {}),
      ...(wakes?.length ? { wakes: wakes.map(({ wake_id, status: wakeStatus, reason: wakeReason, original_wake_id: originalWakeId }) => ({
        wake_id, status: wakeStatus, reason: wakeReason ?? null, ...(originalWakeId ? { original_wake_id: originalWakeId } : {}),
      })) } : {}),
    },
    now, ...(client ? { client } : {}),
  });
}

// Wakes go out only after the card write has committed. A failed wake is
// recorded and reported, and never undoes the write.
// The row claim commits before the room send. A separate connection holds the
// wake's advisory lock until the send attempt finishes, so a send longer than
// the claim lease still blocks redelivery. A successful send whose status
// write fails keeps the claim.
async function deliverWakes({ result, actor, principal, facts, route, now, services }) {
  if (result.skipWakeDelivery) return;
  const { repository, dispatchWake, logger } = services;
  for (const wake of result.body.wakes ?? (result.body.wake ? [result.body.wake] : [])) {
    if (wake.status !== 'pending' || (wake.channel ?? 'bridge') !== 'bridge') continue;
    let lockClient = null;
    try {
      lockClient = await repository.pool.connect();
      const locked = await store.tryWakeDispatchLock(lockClient, wake.wake_id);
      if (!locked) continue;
      const claim = await repository.withTransaction((client) => store.claimBridgeDispatch(client, { wakeId: wake.wake_id, now }));
      if (claim === 'refused') {
        Object.assign(wake, { status: 'refused', reason: 'target_not_board_member' });
        continue;
      }
      if (claim !== true) continue;
      let outcome;
      try {
        outcome = dispatchWake
          ? await dispatchWake({ wake, actor, principal, boardId: facts.boardId, cardId: result.cardId ?? route.cardId, roomId: facts.roomId, now, requestId: facts.requestId })
          : { status: 'refused', reason: 'wake_delivery_unavailable' };
      } catch (error) {
        logger?.error?.({ event: 'board_wake_failed', wake_id: wake.wake_id, code: error?.code ?? null });
        outcome = { status: 'failed', reason: 'dispatch_error' };
      }
      Object.assign(wake, { status: outcome.status, reason: outcome.reason ?? null });
      let recorded = false;
      try {
        await store.finishWake(repository.pool, { wakeId: wake.wake_id, status: outcome.status, reason: outcome.reason, messageId: outcome.messageId, now });
        recorded = true;
      } catch (error) {
        logger?.error?.({ event: 'board_wake_record_failed', wake_id: wake.wake_id, code: error?.code ?? null });
      }
      if (outcome.status !== 'sent' || recorded) {
        await store.clearDispatchClaim(repository.pool, wake.wake_id)
          .catch((error) => logger?.error?.({ event: 'board_wake_claim_clear_failed', wake_id: wake.wake_id, code: error?.code ?? null }));
      }
    } catch (error) {
      logger?.error?.({ event: 'board_wake_claim_failed', wake_id: wake.wake_id, code: error?.code ?? null });
    } finally {
      if (lockClient) {
        await store.unlockWakeDispatch(lockClient, wake.wake_id).catch((error) => {
          logger?.error?.({ event: 'board_wake_lock_release_failed', wake_id: wake.wake_id, code: error?.code ?? null });
        });
        lockClient.release();
      }
    }
  }
}

async function releaseDispatchLocks(locks) {
  while (locks.length > 0) {
    const { client, wakeId } = locks.pop();
    try { await store.unlockWakeDispatch(client, wakeId); } catch { /* the connection release still runs */ }
    client.release();
  }
}

export async function handleBoardRoute({ request, response, parsedUrl, principal, repository, registry = null, requestId, now, readBody, humanSigner = null, dispatchWake = null, notifyConfig = null, logger = null, via = 'relay' }) {
  if (!isBoardPath(parsedUrl.pathname)) return false;
  const send = (status, body, headers = {}) => {
    // no-store: answers carry card text and may pass through a tunnel provider.
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-sigil-request-id': requestId, ...headers });
    response.end(JSON.stringify({ request_id: requestId, ...body }));
    return true;
  };
  const fail = (status, code, message, headers) => send(status, { code, message, details: {} }, headers);

  const route = matchBoardRoute(request.method, parsedUrl.pathname, { ingress: via === 'ingress' });
  if (!route) return fail(404, 'NOT_FOUND', 'Not found');
  if (!principal?.endpoint_id) return fail(401, 'UNAUTHENTICATED', 'Authentication required');
  if (!repository?.pool || typeof repository.withTransaction !== 'function') return fail(503, 'DATABASE_UNAVAILABLE', 'Boards need Postgres');

  const heldDispatchLocks = [];
  const services = { repository, registry, humanSigner, dispatchWake, notifyConfig, logger, heldDispatchLocks };
  const facts = { requestId: String(requestId).slice(0, AUDIT_ID_MAX), via, boardId: null };
  let actor;
  try {
    actor = await resolveActor(principal, services);
    if (!actor) return fail(403, 'ROUTE_NOT_AUTHORIZED', 'This endpoint cannot use boards');
    const minute = new Date(Math.floor(new Date(now).getTime() / 60_000) * 60_000).toISOString();
    if (!(await repository.reserveRateLimit('board_api', actor.endpointId, minute, BOARD_CALLS_PER_MINUTE[actor.kind])).allowed) {
      return fail(429, 'RATE_LIMITED', 'Too many requests', { 'retry-after': '60' });
    }
    let body = null;
    if (route.hasBody) {
      let raw;
      try { raw = await readBody(request, BODY_BYTES_MAX); } catch (error) {
        if (error.code === 'REQUEST_TOO_LARGE') refuse(413, 'REQUEST_TOO_LARGE', 'Request body too large');
        throw error;
      }
      try { body = JSON.parse(raw || '{}'); } catch { invalid('Body must be JSON'); }
    }
    const result = await execute({ route, actor, query: parsedUrl.searchParams, body, now, facts, services });
    // The redelivery lock is held through commit, then dropped before the replacement is sent.
    await releaseDispatchLocks(heldDispatchLocks);
    await deliverWakes({ result, actor, principal, facts, route, now, services });
    if (result.refreshWake && result.body.wake) {
      const staleBefore = new Date(new Date(now).getTime() - (result.staleMinutes ?? WAKE_STALE_MINUTES) * 60_000);
      const fresh = await store.getAttentionWake(repository.pool, {
        boardId: facts.boardId, wakeId: result.body.wake.wake_id, staleBefore, now,
      }).catch((error) => {
        logger?.error?.({ event: 'board_wake_reread_failed', wake_id: result.body.wake.wake_id, code: error?.code ?? null });
        return null;
      });
      if (fresh) result.body.wake = fresh;
      else result.body.wake.attention_reason = attentionReason(result.body.wake, staleBefore);
    }
    return send(result.status, { code: 'OK', ...result.body });
  } catch (error) {
    await releaseDispatchLocks(heldDispatchLocks);
    const known = error instanceof BoardError;
    if (!known) logger?.error?.({ event: 'board_route_failed', request_id: facts.requestId, code: error?.code ?? null });
    const [status, code] = known ? [error.status, error.code] : [503, 'DATABASE_UNAVAILABLE'];
    if (actor) {
      try { await audit(repository, { route, actor, facts, now, cardId: route.cardId, outcome: 'refused', reason: code, status }); } catch (auditError) {
        logger?.error?.({ event: 'board_audit_failed', request_id: facts.requestId, code: auditError?.code ?? null });
      }
    }
    if (response.headersSent) { response.end(); return true; }
    return fail(status, code, known ? error.message : 'Boards temporarily unavailable');
  }
}

// The reply ingress side. The credential is a room bot's own reply token, which
// names one agent endpoint; from there the same rules as everywhere else apply.
export function createBoardIngressGate({ repository, logger = null, dispatchWake = null, notifyConfig = null }) {
  return async function boardGate({ request, response, requestId, parsedUrl, now, readBody, matched }) {
    // The shared fallback token names no bot, so it opens nothing here.
    const bot = matched?.botId ? await repository.lookupFloorWardenBot(matched.botId) : null;
    const principal = bot?.status === 'active' ? { endpoint_id: bot.endpoint_id } : null;
    return handleBoardRoute({ request, response, parsedUrl, principal, repository, requestId, now, readBody, dispatchWake, notifyConfig, logger, via: 'ingress' });
  };
}
