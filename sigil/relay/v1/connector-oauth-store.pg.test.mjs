import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { provisionHumanTx } from './provision-human.mjs';
import { withTransaction } from './with-transaction.mjs';
import { createConnectorOAuthStore } from './connector-oauth-store.mjs';
import { assertDisposableTestDatabase } from '../../scripts/assert-disposable-test-db.mjs';
import { applyMigrations } from '../../scripts/apply-migrations.mjs';

const connectionString = process.env.SIGIL_TEST_DATABASE_URL;
const skip = !connectionString;
const NOW = new Date('2030-01-02T03:04:05.000Z');
const later = (ms) => new Date(NOW.getTime() + ms);
const hex = () => crypto.randomBytes(32).toString('hex');
const id = (prefix) => `${prefix}_${crypto.randomBytes(16).toString('hex')}`;

async function setup(t) {
  assertDisposableTestDatabase(connectionString);
  const pool = new pg.Pool({ connectionString });
  t.after(() => pool.end());
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await applyMigrations(connectionString);
  const operator = await withTransaction(pool, (c) => provisionHumanTx(c, { displayName: 'Operator', wrapKey: crypto.randomBytes(32), now: NOW }));
  await pool.query(
    `INSERT INTO endpoints (endpoint_id, owner_id, runtime, kind, installation_id, display_name, status, created_at)
     VALUES ('ep_claude', $1, 'mcp', 'agent', 'install_claude', 'Claude', 'active', $2)`, [operator.human_id, NOW]);
  const repository = { pool, withTransaction: (work) => withTransaction(pool, work) };
  const store = createConnectorOAuthStore(repository);
  const clientId = id('coc');
  await store.insertClient({ clientId, endpointId: 'ep_claude', clientName: 'Claude', redirectUris: ['https://claude.ai/api/mcp/auth_callback'], now: NOW });
  return { pool, store, operator, clientId };
}

async function grantWithCode({ store, operator, clientId }, { expiresAt = later(60_000) } = {}) {
  const codeHash = hex();
  const grantId = id('cog');
  await store.createGrantWithCode({
    grantId, clientId, endpointId: 'ep_claude', humanId: operator.human_id, scope: 'rooms', resource: null,
    codeHash, redirectUri: 'https://claude.ai/api/mcp/auth_callback', codeChallenge: 'c'.repeat(43), expiresAt, now: NOW,
  });
  return { codeHash, grantId };
}

const tokenSet = (check = () => true) => ({ accessHash: hex(), refreshHash: hex(), accessExpiresAt: later(3_600_000), refreshExpiresAt: later(86_400_000), check });

test('connector OAuth store: client, endpoint and count lookups', { skip }, async (t) => {
  const ctx = await setup(t);
  assert.equal(await ctx.store.countClients('ep_claude'), 1);
  const client = await ctx.store.getClient(ctx.clientId);
  assert.deepEqual(client.redirect_uris, ['https://claude.ai/api/mcp/auth_callback']);
  assert.equal(client.endpoint_id, 'ep_claude');
  const agent = await ctx.store.getAgentEndpoint('ep_claude');
  assert.equal(agent.kind, 'agent');
  assert.equal(agent.display_name, 'Claude');
});

test('connector OAuth store: a code redeems once, and reuse revokes the grant in a committed write', { skip }, async (t) => {
  const ctx = await setup(t);
  const { codeHash, grantId } = await grantWithCode(ctx);
  const tokens = tokenSet((row) => row.code_challenge === 'c'.repeat(43));
  const first = await ctx.store.redeemCode({ codeHash, clientId: ctx.clientId, endpointId: 'ep_claude', tokens, now: NOW });
  assert.equal(first.outcome, 'ok');
  const active = await ctx.store.lookupAccessToken(tokens.accessHash, NOW);
  assert.equal(active.human_id, ctx.operator.human_id);
  assert.equal(active.scope, 'rooms');

  const reuse = await ctx.store.redeemCode({ codeHash, clientId: ctx.clientId, endpointId: 'ep_claude', tokens: tokenSet(), now: NOW });
  assert.equal(reuse.outcome, 'reused');
  const { rows } = await ctx.pool.query('SELECT revoked_at, revoked_reason FROM connector_oauth_grants WHERE grant_id = $1', [grantId]);
  assert.ok(rows[0].revoked_at);
  assert.equal(rows[0].revoked_reason, 'code_reused');
  assert.equal(await ctx.store.lookupAccessToken(tokens.accessHash, NOW), null);
});

test('connector OAuth store: a failed check, an expired code or another endpoint leaves the code unused', { skip }, async (t) => {
  const ctx = await setup(t);
  const { codeHash } = await grantWithCode(ctx);
  assert.equal((await ctx.store.redeemCode({ codeHash, clientId: ctx.clientId, endpointId: 'ep_claude', tokens: tokenSet(() => false), now: NOW })).outcome, 'invalid');
  assert.equal((await ctx.store.redeemCode({ codeHash, clientId: ctx.clientId, endpointId: 'ep_other', tokens: tokenSet(), now: NOW })).outcome, 'invalid');
  assert.equal((await ctx.store.redeemCode({ codeHash, clientId: ctx.clientId, endpointId: 'ep_claude', tokens: tokenSet(), now: later(120_000) })).outcome, 'invalid');
  assert.equal((await ctx.store.redeemCode({ codeHash, clientId: ctx.clientId, endpointId: 'ep_claude', tokens: tokenSet(), now: NOW })).outcome, 'ok');
});

test('connector OAuth store: refresh tokens rotate, and replay revokes the grant', { skip }, async (t) => {
  const ctx = await setup(t);
  const { codeHash, grantId } = await grantWithCode(ctx);
  const first = tokenSet();
  await ctx.store.redeemCode({ codeHash, clientId: ctx.clientId, endpointId: 'ep_claude', tokens: first, now: NOW });
  const second = tokenSet();
  assert.equal((await ctx.store.rotateRefresh({ refreshHash: first.refreshHash, clientId: ctx.clientId, endpointId: 'ep_claude', tokens: second, now: NOW })).outcome, 'ok');
  assert.ok(await ctx.store.lookupAccessToken(second.accessHash, NOW));
  assert.equal((await ctx.store.rotateRefresh({ refreshHash: first.refreshHash, clientId: ctx.clientId, endpointId: 'ep_claude', tokens: tokenSet(), now: NOW })).outcome, 'reused');
  const { rows } = await ctx.pool.query('SELECT revoked_reason FROM connector_oauth_grants WHERE grant_id = $1', [grantId]);
  assert.equal(rows[0].revoked_reason, 'refresh_reused');
  assert.equal(await ctx.store.lookupAccessToken(second.accessHash, NOW), null);
  assert.equal((await ctx.store.rotateRefresh({ refreshHash: second.refreshHash, clientId: ctx.clientId, endpointId: 'ep_claude', tokens: tokenSet(), now: NOW })).outcome, 'invalid');
});

test('connector OAuth store: access tokens stop working when they expire, and an access token cannot refresh', { skip }, async (t) => {
  const ctx = await setup(t);
  const { codeHash } = await grantWithCode(ctx);
  const tokens = tokenSet();
  await ctx.store.redeemCode({ codeHash, clientId: ctx.clientId, endpointId: 'ep_claude', tokens, now: NOW });
  assert.equal(await ctx.store.lookupAccessToken(tokens.accessHash, later(3_600_001)), null);
  assert.equal(await ctx.store.lookupAccessToken(tokens.refreshHash, NOW), null);
  assert.equal((await ctx.store.rotateRefresh({ refreshHash: tokens.accessHash, clientId: ctx.clientId, endpointId: 'ep_claude', tokens: tokenSet(), now: NOW })).outcome, 'invalid');
});
