// Postgres storage for connector OAuth (migration 047). Every write that has
// to be all-or-nothing runs in one transaction. Reuse of a spent code or a
// rotated refresh token revokes the whole grant and returns a result rather
// than throwing, so the revocation commits.
export function createConnectorOAuthStore(repository) {
  const pool = repository.pool;
  const tx = (work) => repository.withTransaction(work);
  const iso = (date) => date.toISOString();

  const revokeGrantTx = (client, grantId, reason, now) => client.query(
    `UPDATE connector_oauth_grants SET revoked_at = $2, revoked_reason = $3 WHERE grant_id = $1 AND revoked_at IS NULL`,
    [grantId, iso(now), reason]);

  return {
    async getAgentEndpoint(endpointId) {
      const { rows } = await pool.query(
        `SELECT endpoint_id, display_name, kind, status FROM endpoints WHERE endpoint_id = $1`, [endpointId]);
      return rows[0] ?? null;
    },
    async countClients(endpointId) {
      const { rows } = await pool.query(`SELECT count(*)::int AS n FROM connector_oauth_clients WHERE endpoint_id = $1`, [endpointId]);
      return rows[0].n;
    },
    async insertClient({ clientId, endpointId, clientName, redirectUris, now }) {
      await pool.query(
        `INSERT INTO connector_oauth_clients (client_id, endpoint_id, client_name, redirect_uris, created_at) VALUES ($1, $2, $3, $4, $5)`,
        [clientId, endpointId, clientName, redirectUris, iso(now)]);
    },
    async getClient(clientId) {
      const { rows } = await pool.query(
        `SELECT client_id, endpoint_id, client_name, redirect_uris FROM connector_oauth_clients WHERE client_id = $1`, [clientId]);
      return rows[0] ?? null;
    },
    createGrantWithCode({ grantId, clientId, endpointId, humanId, scope, resource, codeHash, redirectUri, codeChallenge, expiresAt, now }) {
      return tx(async (client) => {
        await client.query(
          `INSERT INTO connector_oauth_grants (grant_id, client_id, endpoint_id, human_id, scope, resource, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [grantId, clientId, endpointId, humanId, scope, resource, iso(now)]);
        await client.query(
          `INSERT INTO connector_oauth_codes (code_hash, grant_id, redirect_uri, code_challenge, expires_at) VALUES ($1, $2, $3, $4, $5)`,
          [codeHash, grantId, redirectUri, codeChallenge, iso(expiresAt)]);
      });
    },
    // Returns { outcome: 'ok', grant, redirect_uri, code_challenge } | { outcome: 'invalid' } | { outcome: 'reused' }.
    redeemCode({ codeHash, clientId, endpointId, tokens, now }) {
      return tx(async (client) => {
        const { rows } = await client.query(
          `SELECT c.grant_id, c.redirect_uri, c.code_challenge, c.expires_at, c.consumed_at, g.client_id, g.endpoint_id, g.human_id, g.scope, g.resource, g.revoked_at
             FROM connector_oauth_codes c JOIN connector_oauth_grants g ON g.grant_id = c.grant_id
            WHERE c.code_hash = $1 FOR UPDATE OF c`, [codeHash]);
        const row = rows[0];
        if (!row || row.client_id !== clientId || row.endpoint_id !== endpointId || row.revoked_at) return { outcome: 'invalid' };
        if (row.consumed_at) { await revokeGrantTx(client, row.grant_id, 'code_reused', now); return { outcome: 'reused' }; }
        if (new Date(row.expires_at) <= now) return { outcome: 'invalid' };
        const check = tokens.check(row);
        if (!check) return { outcome: 'invalid' };
        await client.query(`UPDATE connector_oauth_codes SET consumed_at = $2 WHERE code_hash = $1`, [codeHash, iso(now)]);
        await insertTokensTx(client, row.grant_id, tokens, now);
        return { outcome: 'ok', grant: row };
      });
    },
    // Returns { outcome: 'ok', grant } | { outcome: 'invalid' } | { outcome: 'reused' }.
    rotateRefresh({ refreshHash, clientId, endpointId, tokens, now }) {
      return tx(async (client) => {
        const { rows } = await client.query(
          `SELECT t.grant_id, t.kind, t.expires_at, t.revoked_at AS token_revoked_at, t.rotated_at, g.client_id, g.endpoint_id, g.human_id, g.scope, g.resource, g.revoked_at
             FROM connector_oauth_tokens t JOIN connector_oauth_grants g ON g.grant_id = t.grant_id
            WHERE t.token_hash = $1 FOR UPDATE OF t`, [refreshHash]);
        const row = rows[0];
        if (!row || row.kind !== 'refresh' || row.client_id !== clientId || row.endpoint_id !== endpointId || row.revoked_at) return { outcome: 'invalid' };
        if (row.rotated_at) { await revokeGrantTx(client, row.grant_id, 'refresh_reused', now); return { outcome: 'reused' }; }
        if (row.token_revoked_at || new Date(row.expires_at) <= now) return { outcome: 'invalid' };
        await client.query(`UPDATE connector_oauth_tokens SET rotated_at = $2 WHERE token_hash = $1`, [refreshHash, iso(now)]);
        await insertTokensTx(client, row.grant_id, tokens, now);
        return { outcome: 'ok', grant: row };
      });
    },
    async lookupAccessToken(tokenHash, now) {
      const { rows } = await pool.query(
        `SELECT g.grant_id, g.client_id, g.endpoint_id, g.human_id, g.scope, g.resource, t.expires_at
           FROM connector_oauth_tokens t JOIN connector_oauth_grants g ON g.grant_id = t.grant_id
          WHERE t.token_hash = $1 AND t.kind = 'access' AND t.revoked_at IS NULL AND g.revoked_at IS NULL AND t.expires_at > $2`,
        [tokenHash, iso(now)]);
      return rows[0] ?? null;
    },
  };
}

async function insertTokensTx(client, grantId, tokens, now) {
  const iso = (date) => date.toISOString();
  await client.query(
    `INSERT INTO connector_oauth_tokens (token_hash, grant_id, kind, expires_at, created_at) VALUES ($1, $2, 'access', $3, $5), ($4, $2, 'refresh', $6, $5)`,
    [tokens.accessHash, grantId, iso(tokens.accessExpiresAt), tokens.refreshHash, iso(now), iso(tokens.refreshExpiresAt)]);
}
