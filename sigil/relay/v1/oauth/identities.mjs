// Connected accounts (#434, TODOS "Google and X sign-in for rooms" step 4): a
// signed-in person lists, adds and removes their own sign-ins.
//
// - Adding runs the provider's normal flow with a link intent bound to the
//   current session, and attaches the new (issuer, subject) to the session's
//   human and endpoint instead of logging in.
// - Adding and removing need a fresh sign-in: the session must have been
//   issued within REAUTH_WINDOW_MS.
// - A sign-in already linked to anyone else is refused, never moved, and
//   nothing is ever linked by matching an email address.
// - Removing refuses the last active sign-in, and the sign-in the current
//   session came from, checked under a lock on the human's identity rows. It
//   deletes the row (so the account can be added again later), revokes the
//   sessions that came from it, and asks running relays to revalidate sockets.
import crypto from 'node:crypto';
import { publishAdmin } from '../admin-notify.mjs';
import { lockActiveHumanEndpoint } from './login-tx.mjs';

export const REAUTH_WINDOW_MS = 5 * 60_000;

export const isFresh = (issuedAt, now) => now.getTime() - new Date(issuedAt).getTime() < REAUTH_WINDOW_MS;

const audit = (client, { type, subjectId, actorHumanId, now }) =>
  client.query(
    `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, object_type, object_id, outcome, created_at)
     VALUES ($1,$2,$3,$4,'oidc_identity',NULL,'success',$5)`,
    [`audit_${crypto.randomUUID()}`, type, subjectId, actorHumanId, now.toISOString()]);

// The person's own active OAuth sign-ins, oldest first.
export async function listIdentities(client, { humanId }) {
  // Passkeys (#434) are identities too; their label lives on the passkey row.
  const { rows } = await client.query(
    `SELECT i.issuer, i.subject, i.created_at, i.verified_via, p.label AS passkey_label, p.last_used_at
       FROM oidc_identities i
       LEFT JOIN sign_in_passkeys p ON p.identity_issuer = i.issuer AND p.credential_id = i.subject
      WHERE i.human_id = $1 AND i.verified_via IN ('oauth', 'passkey') AND i.status = 'active'
      ORDER BY i.created_at, i.issuer, i.subject`, [humanId]);
  return rows;
}

// Outcomes: 'linked', 'already_linked', 'link_conflict' (someone else has it),
// 'denied' (revoked by the operator, an unproven row, or an inactive human).
export async function linkIdentityTx(client, { identity, humanId, endpointId, repository, now }) {
  const { rows: [row] } = await client.query(
    `SELECT human_id, status, verified_via FROM oidc_identities WHERE issuer = $1 AND subject = $2 FOR UPDATE`,
    [identity.issuer, identity.subject]);
  if (row) {
    if (row.human_id !== humanId) return { outcome: 'link_conflict' };
    if (row.verified_via === 'oauth' && row.status === 'active') return { outcome: 'already_linked' };
    // A row the operator revoked comes back only through a pinned invite.
    return { outcome: 'denied' };
  }
  if (!(await lockActiveHumanEndpoint(client, humanId, endpointId))) return { outcome: 'denied' };
  try {
    await client.query('SAVEPOINT link_identity');
    await repository.createOidcIdentity({ issuer: identity.issuer, subject: identity.subject, humanId, now, client, verifiedVia: 'oauth', endpointId });
    await client.query('RELEASE SAVEPOINT link_identity');
  } catch (error) {
    if (error.code !== '23505') throw error;
    // A concurrent link or login took the pair first.
    await client.query('ROLLBACK TO SAVEPOINT link_identity');
    return { outcome: 'link_conflict' };
  }
  await audit(client, { type: 'oidc_identity.linked', subjectId: `${identity.issuer}|${identity.subject}`, actorHumanId: humanId, now });
  return { outcome: 'linked' };
}

// Outcomes: 'removed', 'not_found', 'current_sign_in', 'last_sign_in'.
export async function removeIdentityTx(client, { humanId, issuer, subject, current, now }) {
  if (current && current.issuer === issuer && current.subject === subject) return { outcome: 'current_sign_in' };
  const { rows } = await client.query(
    `SELECT issuer, subject, status, verified_via FROM oidc_identities WHERE human_id = $1 ORDER BY issuer, subject FOR UPDATE`, [humanId]);
  const usable = rows.filter((r) => (r.verified_via === 'oauth' || r.verified_via === 'passkey') && r.status === 'active');
  const target = usable.find((r) => r.issuer === issuer && r.subject === subject);
  if (!target) return { outcome: 'not_found' };
  if (usable.length < 2) return { outcome: 'last_sign_in' };
  await client.query(`DELETE FROM oidc_identities WHERE issuer = $1 AND subject = $2 AND human_id = $3`, [issuer, subject, humanId]);
  const sessions = await client.query(
    `UPDATE human_sessions SET revoked_at = $3 WHERE identity_issuer = $1 AND identity_subject = $2 AND revoked_at IS NULL`,
    [issuer, subject, now.toISOString()]);
  await audit(client, { type: 'oidc_identity.unlinked', subjectId: `${issuer}|${subject}`, actorHumanId: humanId, now });
  // Sockets opened from those sessions close on the running relays.
  await publishAdmin(client, { type: 'identity.revoked', human_id: humanId });
  return { outcome: 'removed', sessions_revoked: sessions.rowCount };
}
