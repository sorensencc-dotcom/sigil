import crypto from 'node:crypto';
import { publishAdmin } from '../admin-notify.mjs';
import { createInvite, revokeInvite } from './invites.mjs';
import { removeLockedMember } from '../remove-locked-member.mjs';
import { isAgentMember } from '../room-policy.mjs';
import { GOOGLE_ISSUER } from './issuers.mjs';

const failure = (code, message) => Object.assign(new Error(message), { code });
const WEEK_MS = 7 * 24 * 3600_000;

export function createAdminInvite(repository, { name, rooms = [], actorHumanId, now = new Date(), ttlMs = WEEK_MS, pin = null, email = null }) {
  return repository.withTransaction(async (client) => {
    // `email` invites a new guest: only that Google account can redeem it.
    let target = email ? { issuer: GOOGLE_ISSUER, email } : null;
    if (pin) {
      const humanId = pin.humanId;
      let endpointId = pin.endpointId;
      if (!endpointId) {
        const { rows } = await client.query(
          `SELECT endpoint_id FROM endpoints WHERE owner_id = $1 AND kind = 'human' AND status = 'active' ORDER BY created_at, endpoint_id`, [humanId]);
        if (rows.length === 0) throw new Error(`no active human endpoint for ${humanId}`);
        if (rows.length > 1) throw new Error(`${humanId} has ${rows.length} human endpoints; pass --endpoint <id> (${rows.map((r) => r.endpoint_id).join(', ')})`);
        endpointId = rows[0].endpoint_id;
      }
      target = { humanId, endpointId, issuer: pin.issuer, subject: pin.subject, email: pin.email };
    }
    return createInvite(client, { name, createdByHumanId: actorHumanId, rooms, target, ttlMs, now });
  });
}

export function revokeAdminInvite(repository, { inviteId, actorHumanId, now }) {
  return repository.withTransaction((client) => revokeInvite(client, { inviteId, actorHumanId, now }));
}

export function revokeAdminIdentity(repository, {
  issuer, subject: lookedUp, actorHumanId, now = new Date(), lookupHumanId, provider = issuer, protectActor = true,
}) {
  const stamp = now.toISOString();
  return repository.withTransaction(async (client) => {
    let subject = lookedUp;
    if (!subject) {
      // --human: that person's one active sign-in with this provider.
      const { rows } = await client.query(
        `SELECT subject FROM oidc_identities WHERE issuer = $1 AND human_id = $2 AND verified_via = 'oauth' AND status = 'active' ORDER BY subject`, [issuer, lookupHumanId]);
      if (rows.length === 0) throw failure('NOT_FOUND', `no active OAuth-verified ${provider} identity for ${lookupHumanId}`);
      if (rows.length > 1) throw failure('CONFLICT', `${lookupHumanId} has ${rows.length} active ${provider} identities; pass --subject (${rows.map((r) => r.subject).join(', ')})`);
      subject = rows[0].subject;
    }
    const updated = await client.query(
      `UPDATE oidc_identities SET status = 'revoked' WHERE issuer = $1 AND subject = $2 AND verified_via = 'oauth' RETURNING human_id`,
      [issuer, subject]);
    if (!updated.rows[0]) throw failure('NOT_FOUND', `no OAuth-verified ${provider} identity with subject ${subject}`);
    const humanId = updated.rows[0].human_id;
    if (protectActor && humanId === actorHumanId) throw failure('CONFLICT', 'Cannot revoke your own sign-in');
    const sessions = await client.query(
      `UPDATE human_sessions SET revoked_at = now() WHERE identity_issuer = $1 AND identity_subject = $2 AND revoked_at IS NULL AND expires_at > now()`,
      [issuer, subject]);
    await client.query(
      `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, object_type, object_id, outcome, created_at)
       VALUES ($1,'oidc_identity.revoked',$2,$3,'oidc_identity',$4,'success',$5)`,
      [`audit_${crypto.randomUUID()}`, `${issuer}|${subject}`, actorHumanId, subject, stamp]);
    await publishAdmin(client, { type: 'identity.revoked', human_id: humanId });
    // Revoking one sign-in does not lock the person out while another is active.
    const others = await client.query(
      `SELECT issuer FROM oidc_identities WHERE human_id = $1 AND status = 'active' AND verified_via IN ('oauth', 'passkey') ORDER BY issuer`, [humanId]);
    return { human_id: humanId, subject, sessions: sessions.rowCount, others: others.rows.map((r) => r.issuer) };
  });
}

export function setHumanSuspended(repository, { humanId, actorHumanId, suspended }) {
  const method = suspended ? 'suspendHuman' : 'unsuspendHuman';
  const type = suspended ? 'human.suspended' : 'human.unsuspended';
  return repository.withTransaction(async (client) => {
    const changed = await repository[method]({ humanId, actorHumanId }, client);
    await publishAdmin(client, { type, human_id: humanId });
    return changed;
  });
}

export function revokeAdminSessions(repository, { humanId, actorHumanId, now = new Date() }) {
  return repository.withTransaction(async (client) => {
    const human = await client.query('SELECT human_id FROM humans WHERE human_id = $1 FOR UPDATE', [humanId]);
    if (!human.rowCount) throw failure('NOT_FOUND', 'Human not found');
    const result = await client.query(
      `UPDATE human_sessions SET revoked_at = $2 WHERE human_id = $1 AND revoked_at IS NULL AND expires_at > $2`,
      [humanId, now]);
    await repository.recordAuditEvent({
      eventType: 'human_sessions.revoked', subjectId: humanId, actorHumanId, objectType: 'human', objectId: humanId,
      outcome: 'success', payload: { sessions: result.rowCount }, now, client,
    });
    await publishAdmin(client, { type: 'sessions.revoked', human_id: humanId });
    return { sessions: result.rowCount };
  });
}

export function removeAdminMember(repository, { roomId, endpointId, actorHumanId, now = new Date(), registry, systemIdentity, inboxDepthLimit, stream }) {
  return repository.withTransaction(async (client) => {
    // Lock in room-before-member order. lookupRoom alone omits archived_at.
    const active = await client.query('SELECT 1 FROM rooms WHERE conversation_id = $1 AND archived_at IS NULL FOR UPDATE', [roomId]);
    if (!active.rowCount) throw failure('NOT_FOUND', 'Room not found');
    const room = await repository.lookupRoom(roomId, client);
    await client.query(
      'SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND endpoint_id = $2 AND removed_at IS NULL FOR UPDATE',
      [roomId, endpointId]);
    const target = await repository.lookupRoomMember(roomId, endpointId, client);
    if (!target) throw failure('NOT_FOUND', 'Member not found');
    if (target.role === 'owner') throw failure('ROUTE_NOT_AUTHORIZED', 'Cannot remove room owner');
    if (await isAgentMember(target, repository, client, registry) && target.owner_id !== actorHumanId) {
      throw failure('ROUTE_NOT_AUTHORIZED', 'Only the agent owner may remove it');
    }
    await removeLockedMember({ repository, client, room, target, registry, now, systemIdentity, inboxDepthLimit, stream });
    await repository.recordAuditEvent({
      eventType: 'room.member_removed', subjectId: endpointId, actorHumanId, conversationId: roomId, objectType: 'room', objectId: roomId,
      outcome: 'success', now, client,
    });
    await publishAdmin(client, { type: 'room.members', room_ids: [roomId] });
    return { removed: true };
  });
}
