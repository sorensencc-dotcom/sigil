// Live Postgres tests for board notify channels, hourly cap + advisory lock,
// worker delivery, and Agent Kanban states. No real email is sent: fetchImpl
// is an in-process stub.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { PostgresRepository } from './postgres-repository.mjs';
import { createRelayServer } from './http-server.mjs';
import { createIdentity } from '../../cli/identity.mjs';
import { resolveBoardNotifyConfig } from './board-notify-config.mjs';
import { runBoardNotifyWorkerPass } from './board-notify-worker.mjs';
import { assertDisposableTestDatabase } from '../../scripts/assert-disposable-test-db.mjs';
import { applyMigrations } from '../../scripts/apply-migrations.mjs';

const connectionString = process.env.SIGIL_TEST_DATABASE_URL;
const skip = !connectionString;
const OP = 'usr_op';
const PRINCIPALS = {
  op: { endpoint_id: 'ep_op', owner_id: OP, human_id: OP, session_id: 'sess_1' },
  agentA: { endpoint_id: 'ep_a', owner_id: OP, human_id: OP },
  agentB: { endpoint_id: 'ep_b', owner_id: OP, human_id: OP },
};

let clock = new Date();
let pool;
let repository;
let relay;
let relayUrl;
let notifyConfig;

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));

before(async () => {
  if (skip) return;
  assertDisposableTestDatabase(connectionString);
  await applyMigrations(connectionString, { reset: true });
  pool = new pg.Pool({ connectionString });
  repository = new PostgresRepository({ pool });

  await pool.query(`INSERT INTO humans (human_id, status, created_at) VALUES ($1, 'active', NOW())`, [OP]);
  for (const [id, kind] of [['ep_op', 'human'], ['ep_a', 'agent'], ['ep_b', 'agent'], ['ep_off', 'agent'], ['ep_unconf', 'agent']]) {
    await pool.query(
      `INSERT INTO endpoints (endpoint_id, owner_id, runtime, kind, installation_id, display_name, status, created_at)
       VALUES ($1, $2, 'web', $3, $1, $1, 'active', NOW())`,
      [id, OP, kind],
    );
  }
  const identity = createIdentity({ ownerId: OP, endpointId: 'ep_op', kind: 'human' });
  notifyConfig = resolveBoardNotifyConfig({
    email: {
      provider: 'agentmail',
      api_key_env: 'FIXTURE_EMAIL_CREDENTIAL',
      from_env: 'FROM',
      reply_to_env: 'REPLY_TO',
    },
    endpoints: {
      ep_a: { channel: 'email', email: { to_env: 'TO_A' } },
      ep_b: { channel: 'email', email: { to_env: 'TO_B' } },
      ep_off: { channel: 'none' },
    },
  }, {
    FIXTURE_EMAIL_CREDENTIAL: ['fixture', 'email', 'credential'].join('-'),
    FROM: 'board@send.rewritelabs.io',
    REPLY_TO: 'replies@rewritelabs.io',
    TO_A: 'a@example.test',
    TO_B: 'b@example.test',
  });

  relay = createRelayServer({
    repository,
    registry: new Map([['ep_op', { ...identity, kind: 'human', owner_id: OP, status: 'active' }]]),
    authenticate: async (req) => PRINCIPALS[req.headers.authorization?.split(' ')[1]] ?? null,
    humanSigner: { endpointId: 'ep_op', signForEndpoint: () => ({}) },
    notifyConfig,
    now: () => clock,
  });
  relayUrl = await listen(relay);
});

after(async () => {
  await new Promise((resolve) => (relay ? relay.close(resolve) : resolve()));
  await pool?.end();
});

beforeEach(async () => {
  if (skip) return;
  clock = new Date('2026-12-27T12:00:00.000Z');
  await pool.query('TRUNCATE boards, relay_jobs, audit_events RESTART IDENTITY CASCADE');
});

async function call(who, method, pathname, body) {
  const res = await fetch(`${relayUrl}${pathname}`, {
    method,
    headers: { authorization: `Bearer ${who}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('email wake without room, Kanban auto-move to Running (listed board only), evidence->Completed, blocker->Blocked, and worker delivery', { skip }, async () => {
  const b = (await call('op', 'POST', '/v1/boards', { name: 'Day-to-day' })).body.board;
  const unlisted = (await call('op', 'POST', '/v1/boards', { name: 'Unlisted' })).body.board;
  notifyConfig.kanbanBoards.clear();
  notifyConfig.kanbanBoards.add(b.board_id);

  for (const boardId of [b.board_id, unlisted.board_id]) {
    for (const ep of ['ep_a', 'ep_b', 'ep_off', 'ep_unconf']) {
      await call('op', 'POST', `/v1/boards/${boardId}/members`, { endpoint_id: ep, may_wake: true });
    }
  }

  // Unlisted board wake keeps card in inbox while still queuing and delivering the wake
  const unlistedCreated = await call('op', 'POST', `/v1/boards/${unlisted.board_id}/cards`, {
    title: 'Stay queued',
    owner_endpoint_id: 'ep_a',
    idempotency_key: 'ku1',
  });
  assert.equal(unlistedCreated.status, 201);
  assert.equal(unlistedCreated.body.card.state, 'inbox');
  assert.equal(unlistedCreated.body.wakes[0].status, 'pending');

  // board.read includes channel on agent members, never addresses
  const read = await call('op', 'GET', `/v1/boards/${b.board_id}`);
  assert.equal(read.body.members.find((m) => m.endpoint_id === 'ep_a').channel, 'email');
  assert.equal(read.body.members.find((m) => m.endpoint_id === 'ep_off').channel, 'none');
  assert.equal(read.body.members.find((m) => m.endpoint_id === 'ep_unconf').channel, 'none');

  // Assigning ep_a on a board with no room queues an email wake and moves card inbox -> in_progress (Running)
  const created = await call('op', 'POST', `/v1/boards/${b.board_id}/cards`, {
    title: 'Check DNS',
    owner_endpoint_id: 'ep_a',
    idempotency_key: 'k1',
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.card.state, 'in_progress');
  assert.equal(created.body.wakes.length, 1);
  assert.equal(created.body.wakes[0].channel, 'email');
  assert.equal(created.body.wakes[0].status, 'pending');

  // Worker delivers the queued email with Reply-To and state=in_progress (Running)
  const sentEmails = [];
  const pass = await runBoardNotifyWorkerPass({
    repository,
    notifyConfig,
    now: clock,
    fetchImpl: async (_url, init) => {
      sentEmails.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  assert.equal(pass.sent, 2);
  assert.equal(sentEmails[0].reply_to, 'replies@rewritelabs.io');
  assert.ok(sentEmails.some((e) => /Card state: inbox \(Queued\)/.test(e.text)));
  assert.ok(sentEmails.some((e) => /Card state: in_progress \(Running\)/.test(e.text)));

  // General comment wakes nobody and does not change state
  const general = await call('agentA', 'POST', `/v1/boards/${b.board_id}/cards/${created.body.card.card_id}/comments`, {
    body: 'Looking into it',
  });
  assert.equal(general.status, 201);
  assert.deepEqual(general.body.wakes, []);
  assert.equal(general.body.card.state, 'in_progress');

  // Blocker comment moves card to blocked
  const blocked = await call('agentA', 'POST', `/v1/boards/${b.board_id}/cards/${created.body.card.card_id}/comments`, {
    body: 'Blocked on Cloudflare token',
    state: 'blocked',
  });
  assert.equal(blocked.status, 201);
  assert.equal(blocked.body.card.state, 'blocked');

  // Mentioning ep_b wakes ep_b and moves blocked -> in_progress
  const mention = await call('op', 'POST', `/v1/boards/${b.board_id}/cards/${created.body.card.card_id}/comments`, {
    body: 'Please check',
    mentions: ['ep_b'],
  });
  assert.equal(mention.status, 201);
  assert.equal(mention.body.card.state, 'in_progress');
  assert.equal(mention.body.wakes[0].status, 'pending');

  // Evidence comment without evidence link is refused with 409 EVIDENCE_REQUIRED
  const badDone = await call('agentB', 'POST', `/v1/boards/${b.board_id}/cards/${created.body.card.card_id}/comments`, {
    body: 'Done!',
    state: 'done',
  });
  assert.equal(badDone.status, 409);
  assert.equal(badDone.body.code, 'EVIDENCE_REQUIRED');

  // Evidence comment with link moves card to done (Completed)
  const goodDone = await call('agentB', 'POST', `/v1/boards/${b.board_id}/cards/${created.body.card.card_id}/comments`, {
    body: 'Verified',
    state: 'done',
    evidence: { url: 'https://ci.example/run/1', note: 'all green' },
  });
  assert.equal(goodDone.status, 201);
  assert.equal(goodDone.body.card.state, 'done');
  assert.equal(goodDone.body.card.evidence_url, 'https://ci.example/run/1');

  // Refused wakes (notify_disabled / notify_not_configured)
  const c2 = await call('op', 'POST', `/v1/boards/${b.board_id}/cards`, {
    title: 'Disabled target',
    owner_endpoint_id: 'ep_off',
    idempotency_key: 'k2',
  });
  assert.equal(c2.body.wakes[0].status, 'refused');
  assert.equal(c2.body.wakes[0].reason, 'notify_disabled');
  assert.equal(c2.body.card.state, 'inbox');
});

test('hourly cap of 30/target/hour excludes refused and failed wakes', { skip }, async () => {
  const b = (await call('op', 'POST', '/v1/boards', { name: 'CapTest' })).body.board;
  await call('op', 'POST', `/v1/boards/${b.board_id}/members`, { endpoint_id: 'ep_a', may_wake: true });
  const c = (await call('op', 'POST', `/v1/boards/${b.board_id}/cards`, { title: 'Card', idempotency_key: 'c1' })).body.card;

  // Insert 29 sent/pending + 5 refused + 5 failed wakes in the last hour for ep_a
  for (let i = 0; i < 29; i += 1) {
    await pool.query(
      `INSERT INTO board_wakes (wake_id, board_id, card_id, actor_endpoint_id, actor_kind, target_endpoint_id, trigger, channel, status, created_at)
       VALUES ($1, $2, $3, 'ep_op', 'human', 'ep_a', 'mention', 'email', $4, $5)`,
      [`bwake_${crypto.randomBytes(16).toString('hex')}`, b.board_id, c.card_id, i % 2 === 0 ? 'sent' : 'pending', clock.toISOString()],
    );
  }
  for (const status of ['refused', 'failed']) {
    for (let i = 0; i < 5; i += 1) {
      await pool.query(
        `INSERT INTO board_wakes (wake_id, board_id, card_id, actor_endpoint_id, actor_kind, target_endpoint_id, trigger, channel, status, created_at)
         VALUES ($1, $2, $3, 'ep_op', 'human', 'ep_a', 'mention', 'email', $4, $5)`,
        [`bwake_${crypto.randomBytes(16).toString('hex')}`, b.board_id, c.card_id, status, clock.toISOString()],
      );
    }
  }

  // 30th succeeds
  const ok = await call('op', 'POST', `/v1/boards/${b.board_id}/cards/${c.card_id}/comments`, { body: '30th', mentions: ['ep_a'] });
  assert.equal(ok.body.wakes[0].status, 'pending');

  // 31st is refused with notify_rate_limited
  const limited = await call('op', 'POST', `/v1/boards/${b.board_id}/cards/${c.card_id}/comments`, { body: '31st', mentions: ['ep_a'] });
  assert.equal(limited.body.wakes[0].status, 'refused');
  assert.equal(limited.body.wakes[0].reason, 'notify_rate_limited');
});
