// Database side of passkey sign-in (#434). Each function runs on a client
// inside the caller's transaction.
import crypto from 'node:crypto';
import { PASSKEY_ISSUER } from './passkeys.mjs';
import { lockActiveHumanEndpoint, SESSION_ABSOLUTE_MS } from './login-tx.mjs';

export const MAX_PASSKEYS_PER_HUMAN = 10;

const audit = (client, { type, subjectId, actorHumanId, outcome = 'success', now }) =>
  client.query(
    `INSERT INTO audit_events (event_id, event_type, subject_id, actor_human_id, object_type, object_id, outcome, created_at)
     VALUES ($1,$2,$3,$4,'sign_in_passkey',NULL,$5,$6)`,
    [`audit_${crypto.randomUUID()}`, type, subjectId, actorHumanId, outcome, now.toISOString()]);

export async function listPasskeyIds(client, { humanId }) {
  const { rows } = await client.query(`SELECT credential_id FROM sign_in_passkeys WHERE human_id = $1 ORDER BY created_at, credential_id`, [humanId]);
  return rows.map((r) => r.credential_id);
}

export async function loadPasskey(client, credentialId) {
  const { rows } = await client.query(`SELECT * FROM sign_in_passkeys WHERE credential_id = $1`, [credentialId]);
  return rows[0] ?? null;
}

// Outcomes: 'registered', 'already_registered' (this credential id exists),
// 'limit' (too many passkeys), 'denied' (inactive human or endpoint).
export async function registerPasskeyTx(client, { humanId, endpointId, credentialId, spki, algorithm, signCount, label, now }) {
  if (!(await lockActiveHumanEndpoint(client, humanId, endpointId))) return { outcome: 'denied' };
  const { rows: [{ n }] } = await client.query(`SELECT count(*)::int AS n FROM sign_in_passkeys WHERE human_id = $1`, [humanId]);
  if (n >= MAX_PASSKEYS_PER_HUMAN) return { outcome: 'limit' };
  const { rows: existing } = await client.query(`SELECT 1 FROM oidc_identities WHERE issuer = $1 AND subject = $2`, [PASSKEY_ISSUER, credentialId]);
  if (existing.length) return { outcome: 'already_registered' };
  await client.query(
    `INSERT INTO oidc_identities (issuer, subject, human_id, status, created_at, verified_via, endpoint_id) VALUES ($1,$2,$3,'active',$4,'passkey',$5)`,
    [PASSKEY_ISSUER, credentialId, humanId, now.toISOString(), endpointId]);
  await client.query(
    `INSERT INTO sign_in_passkeys (credential_id, human_id, endpoint_id, public_key, algorithm, sign_count, label, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [credentialId, humanId, endpointId, spki, algorithm, signCount, label, now.toISOString()]);
  await audit(client, { type: 'passkey.registered', subjectId: humanId, actorHumanId: humanId, now });
  return { outcome: 'registered' };
}

// Called after the signature checked out. Locks the identity row, requires it
// and the human and endpoint active, records the counter and creates the
// session. Outcomes: 'login' (with human_id, endpoint_id) or 'denied'.
export async function passkeyLoginTx(client, { repository, credentialId, signCount, previousSignCount, sessionId, now }) {
  const { rows: [identity] } = await client.query(
    `SELECT human_id, endpoint_id, status FROM oidc_identities WHERE issuer = $1 AND subject = $2 AND verified_via = 'passkey' FOR UPDATE`,
    [PASSKEY_ISSUER, credentialId]);
  if (!identity || identity.status !== 'active') return { outcome: 'denied' };
  if (!(await lockActiveHumanEndpoint(client, identity.human_id, identity.endpoint_id))) {
    await audit(client, { type: 'passkey_login.denied', subjectId: identity.human_id, actorHumanId: identity.human_id, outcome: 'denied', now });
    return { outcome: 'denied' };
  }
  // A concurrent sign-in with the same counter loses here.
  const updated = await client.query(
    `UPDATE sign_in_passkeys SET sign_count = $2, last_used_at = $3 WHERE credential_id = $1 AND sign_count = $4`,
    [credentialId, signCount, now.toISOString(), previousSignCount]);
  if (updated.rowCount !== 1) return { outcome: 'denied' };
  await repository.createHumanSession({
    sessionId, humanId: identity.human_id, authenticationMethod: 'passkey', assurance: 'standard', issuedAt: now,
    expiresAt: new Date(now.getTime() + SESSION_ABSOLUTE_MS), now, client,
    endpointId: identity.endpoint_id, lastSeenAt: now, identityIssuer: PASSKEY_ISSUER, identitySubject: credentialId,
  });
  await audit(client, { type: 'passkey_login.success', subjectId: identity.human_id, actorHumanId: identity.human_id, now });
  return { outcome: 'login', human_id: identity.human_id, endpoint_id: identity.endpoint_id };
}
