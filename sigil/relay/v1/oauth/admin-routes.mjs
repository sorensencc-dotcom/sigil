// The operator's read-only lists, GET /v1/admin/*, on the cookie listener.
//
// Only the relay's operator may read them, from their own browser session.
// handleAdminRoute checks that once, before it looks at which route was asked
// for, so a row added to ADMIN_ROUTES is behind the check without more code.
// admin-routes.test.mjs walks the same table.
//
// Every query names its columns. Keep these out of them: room_invites.token_hash,
// human_sessions.session_id (the SHA-256 of the cookie) and device_context, and a
// passkey's credential id, which is both the subject of its oidc_identities row
// and the identity_subject of its sessions.
import { lookupTrustedEntry } from '../trusted-endpoint.mjs';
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

export const ADMIN_ROUTES = [
  { method: 'GET', path: '/v1/admin/humans', list: listHumans },
  { method: 'GET', path: '/v1/admin/identities', list: listIdentities },
  { method: 'GET', path: '/v1/admin/sessions', list: listSessions },
  { method: 'GET', path: '/v1/admin/rooms', list: listRooms },
  { method: 'GET', path: '/v1/admin/invites', list: listInvites },
];

export const matchAdminRoute = (method, pathname) =>
  ADMIN_ROUTES.find((route) => route.method === method && route.path === pathname) ?? null;

// With no operator configured nobody passes. The operator's agents carry the
// same human id, so the endpoint must be a human one as well.
async function isOperator({ operatorHumanId, principal, repository, registry }) {
  if (!operatorHumanId || principal?.human_id !== operatorHumanId) return false;
  return (await lookupTrustedEntry(repository, registry, principal.endpoint_id))?.kind === 'human';
}

export async function handleAdminRoute({ operatorHumanId, request, response, parsedUrl, principal, repository, registry, requestId, now = new Date() }) {
  const send = (status, body) => {
    // no-store: answers name people and rooms and may pass through a tunnel provider.
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-sigil-request-id': requestId });
    response.end(JSON.stringify({ request_id: requestId, ...body }));
    return true;
  };
  if (!(await isOperator({ operatorHumanId, principal, repository, registry }))) {
    return send(403, { code: 'ROUTE_NOT_AUTHORIZED', message: 'Only the relay operator can use admin routes', details: {} });
  }
  const route = matchAdminRoute(request.method, parsedUrl.pathname);
  if (!route) return false;
  const rows = await route.list(repository.pool, { now, limit: ADMIN_LIST_MAX + 1 });
  return send(200, { code: 'OK', items: rows.slice(0, ADMIN_LIST_MAX), truncated: rows.length > ADMIN_LIST_MAX });
}
