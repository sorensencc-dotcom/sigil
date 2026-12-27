// The operator's lists and actions, GET and POST /v1/admin/*, on the cookie listener.
//
// Only the relay's operator may use them, from their own browser session.
// handleAdminRoute checks that once, before it looks at which route was asked
// for, so a row added to ADMIN_ROUTES is behind the check without more code.
// admin-routes.test.mjs walks the same table.
//
// Every query names its columns. Keep these out of them: room_invites.token_hash,
// human_sessions.session_id (the SHA-256 of the cookie) and device_context, and a
// passkey's credential id, which is both the subject of its oidc_identities row
// and the identity_subject of its sessions.
import { lookupTrustedEntry } from '../trusted-endpoint.mjs';
import { loadSessionRow, sessionIsUsable } from './session-auth.mjs';
import { PASSKEY_ISSUER } from './passkeys.mjs';
import { isFresh } from './identities.mjs';
import {
  createAdminInvite, revokeAdminInvite, revokeAdminIdentity, setHumanSuspended, revokeAdminSessions, removeAdminMember,
} from './admin-actions.mjs';
import { listInvites } from './invites.mjs';

// Rows per answer. A longer list is cut, and the answer says so in `truncated`.
export const ADMIN_LIST_MAX = 200;

// One row per human. A human with several human endpoints shows the oldest
// active one. The owner of a federated sender has none on this relay.
async function listHumans(client, { limit }) {
  const { rows } = await client.query(
    `SELECT h.human_id, h.status, h.created_at, e.endpoint_id, e.display_name, e.status AS endpoint_status
       FROM humans h
       LEFT JOIN LATERAL (
         SELECT endpoint_id, display_name, status FROM endpoints
          WHERE owner_id = h.human_id AND kind = 'human'
          ORDER BY (status = 'active') DESC, created_at, endpoint_id LIMIT 1) e ON true
      ORDER BY h.created_at DESC, h.human_id LIMIT $1`, [limit]);
  return rows;
}

async function listIdentities(client, { limit }) {
  const { rows } = await client.query(
    `SELECT issuer, CASE WHEN verified_via = 'passkey' THEN NULL ELSE subject END AS subject,
            human_id, endpoint_id, status, verified_via, created_at
       FROM oidc_identities ORDER BY created_at DESC, human_id, issuer LIMIT $1`, [limit]);
  return rows;
}

// Sessions that have not ended come first, so a cut list drops ended ones.
async function listSessions(client, { now, limit }) {
  const { rows } = await client.query(
    `SELECT human_id, endpoint_id, authentication_method, assurance, identity_issuer, issued_at, last_seen_at, expires_at, revoked_at
       FROM human_sessions
      ORDER BY (revoked_at IS NULL AND expires_at > $1) DESC, issued_at DESC, human_id LIMIT $2`, [now.toISOString(), limit]);
  return rows;
}

async function listRooms(client, { limit }) {
  const { rows } = await client.query(
    `SELECT r.conversation_id, r.name, c.created_by AS created_by_human_id, r.created_at, r.archived_at,
            (SELECT COUNT(*)::int FROM conversation_members m
              WHERE m.conversation_id = r.conversation_id AND m.removed_at IS NULL) AS member_count
       FROM rooms r JOIN conversations c ON c.conversation_id = r.conversation_id
      ORDER BY r.created_at DESC, r.conversation_id LIMIT $1`, [limit]);
  return rows;
}

// One room's current members, oldest first; an unknown room has none. `kind`
// follows room-policy.mjs, which removeAdminMember asks: a response mode means
// an agent, whatever the endpoint's own kind says.
async function listRoomMembers(client, { roomId, limit }) {
  const { rows } = await client.query(
    `SELECT m.endpoint_id, COALESCE(NULLIF(e.display_name, ''), m.endpoint_id) AS display_name,
            CASE WHEN m.response_mode IS NOT NULL THEN 'agent' ELSE e.kind END AS kind,
            e.owner_id AS owner_human_id, m.role, m.added_at
       FROM conversation_members m LEFT JOIN endpoints e ON e.endpoint_id = m.endpoint_id
      WHERE m.conversation_id = $1 AND m.removed_at IS NULL
      ORDER BY m.added_at, m.endpoint_id LIMIT $2`, [roomId, limit]);
  return rows;
}

const text = (value) => typeof value === 'string' && value.length > 0 && value.trim() === value && !value.includes('\0');
const only = (body, ...keys) => body && typeof body === 'object' && !Array.isArray(body)
  && Object.keys(body).every((key) => keys.includes(key));

const EMAIL = /^[^\s@]+@[^\s@]+$/;

function inviteInput(body) {
  if (!only(body, 'name', 'rooms', 'email', 'provider') || !text(body.name)) return null;
  // Only Google tells the relay an email address is verified, so only Google
  // can be pinned by one.
  const pinned = body.email !== undefined || body.provider !== undefined;
  if (pinned && !(body.provider === 'google' && text(body.email) && body.email.length <= 254 && EMAIL.test(body.email))) return null;
  const rooms = body.rooms === undefined ? [] : body.rooms;
  if (!Array.isArray(rooms) || !rooms.every((r) => only(r, 'room_id', 'role') && text(r.room_id)
    && ['member', 'room_manager'].includes(r.role))) return null;
  if (new Set(rooms.map((r) => r.room_id)).size !== rooms.length) return null;
  return { name: body.name, rooms: rooms.map(({ room_id, role }) => ({ roomId: room_id, role })),
    ...(pinned && { email: body.email.toLowerCase() }) };
}

const humanInput = (body) => only(body, 'human_id') && text(body.human_id) && { humanId: body.human_id };

// Exactly one room_id and nothing else.
const roomQuery = (params) => [...params.keys()].join() === 'room_id' && text(params.get('room_id')) && { roomId: params.get('room_id') };

// A list that needs parameters reads them from the query string with `query`,
// as an action reads its body with `input`. The other lists ignore theirs.
export const ADMIN_ROUTES = [
  { method: 'GET', path: '/v1/admin/humans', list: listHumans },
  { method: 'GET', path: '/v1/admin/identities', list: listIdentities },
  { method: 'GET', path: '/v1/admin/sessions', list: listSessions },
  { method: 'GET', path: '/v1/admin/rooms', list: listRooms },
  { method: 'GET', path: '/v1/admin/rooms/members', list: listRoomMembers, query: roomQuery },
  { method: 'GET', path: '/v1/admin/invites', list: listInvites },
  { method: 'POST', path: '/v1/admin/invites', action: createAdminInvite, input: inviteInput,
    output: ({ invite_id, token }) => ({ invite_id, token }) },
  { method: 'POST', path: '/v1/admin/invites/revoke', action: revokeAdminInvite, output: ({ revoked }) => ({ revoked }),
    input: (b) => only(b, 'invite_id') && text(b.invite_id) && { inviteId: b.invite_id } },
  { method: 'POST', path: '/v1/admin/identities/revoke', action: revokeAdminIdentity,
    output: ({ human_id, sessions }) => ({ human_id, sessions }),
    input: (b) => only(b, 'issuer', 'subject') && text(b.issuer) && b.issuer !== PASSKEY_ISSUER && text(b.subject)
      && { issuer: b.issuer, subject: b.subject } },
  { method: 'POST', path: '/v1/admin/humans/suspend', action: setHumanSuspended,
    input: (b, actor) => humanInput(b) && b.human_id !== actor && { humanId: b.human_id, suspended: true } },
  { method: 'POST', path: '/v1/admin/humans/unsuspend', action: setHumanSuspended,
    input: (b) => humanInput(b) && { humanId: b.human_id, suspended: false } },
  { method: 'POST', path: '/v1/admin/sessions/revoke', action: revokeAdminSessions, input: humanInput,
    output: ({ sessions }) => ({ sessions }) },
  { method: 'POST', path: '/v1/admin/rooms/remove-member', action: removeAdminMember, output: ({ removed }) => ({ removed }),
    input: (b) => only(b, 'room_id', 'endpoint_id') && text(b.room_id) && text(b.endpoint_id)
      && { roomId: b.room_id, endpointId: b.endpoint_id } },
];

export const matchAdminRoute = (method, pathname) =>
  ADMIN_ROUTES.find((route) => route.method === method && route.path === pathname) ?? null;

// With no operator configured nobody passes. The operator's agents carry the
// same human id, so the endpoint must be a human one as well.
async function isOperator({ operatorHumanId, principal, repository, registry }) {
  if (!operatorHumanId || principal?.human_id !== operatorHumanId) return false;
  return (await lookupTrustedEntry(repository, registry, principal.endpoint_id))?.kind === 'human';
}

// Check the actual cookie session. Neither recent activity nor a different
// passkey session belonging to the same human authorizes a write.
async function hasRecentPasskey(repository, principal, now) {
  if (!principal.session_id) return false;
  const session = await loadSessionRow(repository, principal.session_id);
  return sessionIsUsable(session, now.getTime()) && session.human_id === principal.human_id
    && session.endpoint_id === principal.endpoint_id && session.authentication_method === 'passkey'
    && session.identity_issuer === PASSKEY_ISSUER && new Date(session.issued_at) <= now && isFresh(session.issued_at, now);
}

const actionErrors = new Map([
  ['INVALID_REQUEST', 400], ['INVALID_INVITE', 400], ['INVALID_TARGET', 400], ['INVALID_ROLE', 400], ['NOT_FOUND', 404], ['CONFLICT', 409], ['ROUTE_NOT_AUTHORIZED', 403],
  ['HUMAN_REVOKED', 409], ['HUMAN_NOT_FOUND', 404], ['HUMAN_ALREADY_SUSPENDED', 409], ['HUMAN_NOT_SUSPENDED', 409],
]);

export async function handleAdminRoute({ readBody, systemIdentity, stream, inboxDepthLimit, operatorHumanId, request, response, parsedUrl, principal, repository, registry, requestId, now = new Date() }) {
  const send = (status, body) => {
    // no-store: answers name people and rooms and may pass through a tunnel provider.
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-sigil-request-id': requestId });
    response.end(JSON.stringify({ request_id: requestId, ...body }));
    return true;
  };
  const fail = (status, code, message) => send(status, { code, message, details: {} });
  if (!(await isOperator({ operatorHumanId, principal, repository, registry }))) {
    return fail(403, 'ROUTE_NOT_AUTHORIZED', 'Only the relay operator can use admin routes');
  }
  const route = matchAdminRoute(request.method, parsedUrl.pathname);
  if (!route) return false;
  if (route.method === 'POST') {
    if (!(await hasRecentPasskey(repository, principal, now))) {
      return fail(403, 'PASSKEY_REQUIRED', 'Sign in again with a passkey to make admin changes');
    }
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return fail(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send a JSON request');
    }
    const raw = await readBody(request);
    let body;
    try { body = JSON.parse(raw); } catch { return fail(400, 'INVALID_REQUEST', 'Invalid JSON'); }
    const input = route.input(body, operatorHumanId);
    if (!input) return fail(400, 'INVALID_REQUEST', 'Invalid admin action parameters');
    try {
      const result = await route.action(repository, {
        ...input, actorHumanId: operatorHumanId, now, registry, systemIdentity, stream, inboxDepthLimit,
      });
      return send(200, { code: 'OK', ...route.output?.(result) });
    } catch (error) {
      const status = actionErrors.get(error.code);
      if (!status) throw error;
      return fail(status, error.code, 'Admin action refused');
    }
  }
  const params = route.query ? route.query(parsedUrl.searchParams) : {};
  if (!params) return fail(400, 'INVALID_REQUEST', 'Invalid admin list parameters');
  const rows = await route.list(repository.pool, { ...params, now, limit: ADMIN_LIST_MAX + 1 });
  return send(200, { code: 'OK', items: rows.slice(0, ADMIN_LIST_MAX), truncated: rows.length > ADMIN_LIST_MAX });
}
