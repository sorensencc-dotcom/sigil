import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  boardNotifyStartupWarnings,
  loadBoardNotifyConfigFile,
  resolveBoardNotifyConfig,
  validateNotifyConfig,
} from './board-notify-config.mjs';
import { buildBoardPointerEmail, KANBAN_STATE_LABELS } from './board-notify-email.mjs';
import { EMAIL_BACKOFF_MS, EMAIL_MAX_ATTEMPTS, jitteredDelayMs, runBoardNotifyWorkerPass } from './board-notify-worker.mjs';
import { handleBoardRoute } from './boards.mjs';
import { buildServicePlan, validateServiceConfig } from '../../cli/service-config.mjs';

const BASE_NOTIFY = {
  email: {
    provider: 'agentmail',
    api_key_env: 'SIGIL_NOTIFY_EMAIL_KEY',
    from_env: 'SIGIL_NOTIFY_EMAIL_FROM',
    reply_to_env: 'SIGIL_NOTIFY_EMAIL_REPLY_TO',
  },
  endpoints: {
    'ep_torque@rewritelabs.io': {
      channel: 'email',
      email: { to_env: 'SIGIL_TORQUE_WAKE_TO' },
      events: ['mention', 'assignment'],
    },
    'ep_grok_bot@rewritelabs.io': {
      channel: 'email',
      email: { to_env: 'SIGIL_GROKBOT_BOARD_TO', body: 'pointer' },
      webhook: { url_env: 'SIGIL_GROKBOT_BOARD_HOOK_URL', secret_env: 'SIGIL_GROKBOT_BOARD_HOOK_SECRET' },
    },
    'ep_disabled@rewritelabs.io': {
      channel: 'none',
    },
    'ep_room@rewritelabs.io': {
      channel: 'bridge',
    },
  },
};

const BASE_ENV = {
  SIGIL_NOTIFY_EMAIL_KEY: ['fixture', 'email', 'credential'].join('-'),
  SIGIL_NOTIFY_EMAIL_FROM: 'board@send.rewritelabs.io',
  SIGIL_NOTIFY_EMAIL_REPLY_TO: 'replies@rewritelabs.io',
  SIGIL_TORQUE_WAKE_TO: 'sorensen@muse.ai',
  SIGIL_GROKBOT_BOARD_TO: 'csorensen+sigil-board@mail.grokbot.com',
};

test('notify config: resolves valid config, ignores webhook block in first build, and validates service-config', () => {
  assert.deepEqual(validateNotifyConfig(BASE_NOTIFY), []);
  const resolved = resolveBoardNotifyConfig(BASE_NOTIFY, BASE_ENV);
  assert.equal(resolved.email.provider, 'agentmail');
  assert.equal(resolved.email.from, 'board@send.rewritelabs.io');
  assert.equal(resolved.email.replyTo, 'replies@rewritelabs.io');
  assert.equal(resolved.endpoints.get('ep_torque@rewritelabs.io').channel, 'email');
  assert.equal(resolved.endpoints.get('ep_grok_bot@rewritelabs.io').email.to, 'csorensen+sigil-board@mail.grokbot.com');
  assert.equal(resolved.endpoints.get('ep_disabled@rewritelabs.io').channel, 'none');
  assert.equal(resolved.endpoints.get('ep_room@rewritelabs.io').channel, 'bridge');

  const svc = {
    relay: {
      port: 8787,
      registry: 'registry.json',
      notify: BASE_NOTIFY,
    },
  };
  assert.equal(validateServiceConfig(svc, { checkFiles: false }).ok, true);
  const plan = buildServicePlan(svc, { configPath: '/tmp/service.json' });
  const relayCmd = plan.components.find((c) => c.name === 'relay').command;
  assert.ok(relayCmd.includes('--notify-config'));
  assert.ok(relayCmd.includes('/tmp/service.json'));
});

test('notify config: warns at startup when email is on with no Reply-To, naming no address', () => {
  assert.deepEqual(boardNotifyStartupWarnings(resolveBoardNotifyConfig(BASE_NOTIFY, BASE_ENV)), []);
  assert.deepEqual(boardNotifyStartupWarnings(null), []);
  const { reply_to_env: _unused, ...emailNoReplyTo } = BASE_NOTIFY.email;
  const noReplyTo = resolveBoardNotifyConfig({ ...BASE_NOTIFY, email: emailNoReplyTo }, BASE_ENV);
  assert.equal(noReplyTo.email.replyTo, null);
  const warnings = boardNotifyStartupWarnings(noReplyTo);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].event, 'board_notify.reply_to_unset');
  assert.ok(!JSON.stringify(warnings).includes('@'));
  const bridgeOnly = resolveBoardNotifyConfig({ endpoints: { 'ep_room@rewritelabs.io': { channel: 'bridge' } } }, {});
  assert.deepEqual(boardNotifyStartupWarnings(bridgeOnly), []);
});

test('notify config: missing env var fails naming only the variable, never secrets or addresses', () => {
  assert.throws(
    () => resolveBoardNotifyConfig(BASE_NOTIFY, { ...BASE_ENV, SIGIL_NOTIFY_EMAIL_KEY: '' }),
    (err) => err.code === 'INVALID_CONFIG' && err.message.includes('SIGIL_NOTIFY_EMAIL_KEY') && !err.message.includes('fixture-email-credential'),
  );
  assert.throws(
    () => resolveBoardNotifyConfig(BASE_NOTIFY, { ...BASE_ENV, SIGIL_NOTIFY_EMAIL_REPLY_TO: 'not-an-email' }),
    (err) => err.code === 'INVALID_CONFIG' && err.message.includes('SIGIL_NOTIFY_EMAIL_REPLY_TO') && !err.message.includes('not-an-email'),
  );
});

test('notify config: refuses webhook channel and instruction body mode in first build', () => {
  const hookIssues = validateNotifyConfig({
    endpoints: { 'ep_a@x.test': { channel: 'webhook', webhook: { url_env: 'U', secret_env: 'S' } } },
  });
  assert.ok(hookIssues.some((i) => i.code === 'NOTIFY_CHANNEL_UNSUPPORTED'));

  const instrIssues = validateNotifyConfig({
    email: BASE_NOTIFY.email,
    endpoints: { 'ep_a@x.test': { channel: 'email', email: { to_env: 'TO', body: 'instruction' } } },
  });
  assert.ok(instrIssues.some((i) => i.code === 'NOTIFY_EMAIL_BODY_UNSUPPORTED'));
});

test('notify config: loadBoardNotifyConfigFile reads relay.notify from service.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-notify-cfg-'));
  try {
    const file = path.join(dir, 'service.json');
    fs.writeFileSync(file, JSON.stringify({ relay: { notify: BASE_NOTIFY } }));
    const cfg = loadBoardNotifyConfigFile(file, BASE_ENV);
    assert.equal(cfg.endpoints.size, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pointer email: IDs-only, includes state + how-to-read/answer steps + replies-change-nothing copy', () => {
  const wakeId = `bwake_${'a'.repeat(32)}`;
  const boardId = `board_${'b'.repeat(32)}`;
  const cardId = `card_${'c'.repeat(32)}`;
  const mail = buildBoardPointerEmail({
    domain: 'send.rewritelabs.io',
    wakeId,
    event: 'mention',
    boardId,
    cardId,
    commentId: 42,
    targetEndpointId: 'ep_grok_bot@rewritelabs.io',
    state: 'in_progress',
    sentAt: '2026-12-27T12:00:00.000Z',
  });
  assert.equal(mail.subject, `[sigil-board] mention ${cardId}`);
  assert.equal(mail.idempotency_key, wakeId);
  assert.equal(mail.message_id, `<${wakeId}@send.rewritelabs.io>`);
  assert.match(mail.text, /Replies to this email change nothing/);
  assert.match(mail.text, /Card state: in_progress \(Running\)/);
  assert.match(mail.text, new RegExp(`GET /v1/boards/${boardId}/cards/${cardId}`));
  assert.match(mail.text, new RegExp(`POST /v1/boards/${boardId}/cards/${cardId}/comments`));
  assert.match(mail.text, new RegExp(`POST /v1/boards/${boardId}/inbox/${wakeId}/ack`));
  assert.match(mail.text, /"schema": "sigil\.board_wake\/1"/);
  assert.equal(/Rotate|SECRET|display_name|Bearer /.test(mail.text), false);
  assert.match(mail.text, /"comment_id": 42/);
  assert.equal(KANBAN_STATE_LABELS.inbox, 'Queued');
  assert.equal(KANBAN_STATE_LABELS.done, 'Completed');
});

test('worker: sends pointer email with Reply-To, handles retryable + dead_letter, and enforces pre-send checks', async () => {
  const notifyConfig = resolveBoardNotifyConfig(BASE_NOTIFY, BASE_ENV);
  assert.equal(jitteredDelayMs(10_000, () => 0), 8_000);
  assert.equal(jitteredDelayMs(10_000, () => 1), 12_000);
  assert.equal(EMAIL_BACKOFF_MS.length, EMAIL_MAX_ATTEMPTS - 1);

  const calls = [];
  const finalized = [];
  const wakeUpdates = [];
  const makeRepo = (jobs, memberActive = true, boardOpen = true, redelivered = false, lockFree = true) => ({
    pool: {
      connect: async () => ({
        query: async (sql) => (sql.includes('pg_try_advisory_lock') ? { rows: [{ locked: lockFree }] } : { rows: [] }),
        release() {},
      }),
      query: async (sql, params) => {
        if (sql.includes('FROM boards WHERE board_id')) return { rows: boardOpen ? [{ '?column?': 1 }] : [] };
        if (sql.includes('WHERE redelivered_from = $1')) return { rows: redelivered ? [{ wake_id: 'bwake_new' }] : [] };
        if (sql.includes('FROM board_members')) {
          return {
            rows: memberActive
              ? [{ endpoint_id: params[1], may_wake: true, kind: 'agent', status: 'active', display_name: 'Bot' }]
              : [],
          };
        }
        if (sql.includes('UPDATE board_wakes')) {
          wakeUpdates.push(params);
          return { rowCount: 1 };
        }
        return { rows: [] };
      },
    },
    withTransaction: async (fn) => fn({
      query: async (sql, params) => {
        if (sql.includes('UPDATE board_wakes')) wakeUpdates.push(params);
        return { rowCount: 1 };
      },
    }),
    claimDueRelayJobs: async () => jobs,
    finalizeRelayJob: async (_type, id, _token, state, patch) => {
      finalized.push({ id, state, patch });
      return { updated: true };
    },
  });

  const jobPayload = {
    wake_id: 'bwake_11111111111111111111111111111111',
    event: 'assignment',
    board_id: 'board_11111111111111111111111111111111',
    card_id: 'card_11111111111111111111111111111111',
    target_endpoint_id: 'ep_grok_bot@rewritelabs.io',
    actor_endpoint_id: 'ep_chris@rewritelabs.io',
    actor_kind: 'human',
    channel: 'email',
    card_state: 'in_progress',
    sent_at: '2026-12-27T12:00:00.000Z',
  };

  // 1. 2xx success sends reply_to and marks wake sent
  const res1 = await runBoardNotifyWorkerPass({
    repository: makeRepo([{ id: 1, claimToken: 'tok1', attemptCount: 0, payload: jobPayload }]),
    notifyConfig,
    now: new Date('2026-12-27T12:00:05.000Z'),
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  assert.equal(res1.sent, 1);
  assert.equal(calls[0].body.reply_to, 'replies@rewritelabs.io');
  assert.equal(calls[0].body.to[0], 'csorensen+sigil-board@mail.grokbot.com');
  assert.equal(finalized[0].state, 'done');
  assert.equal(wakeUpdates[0][1], 'sent');

  // 2. 6th retryable failure dead-letters and marks wake failed
  finalized.length = 0;
  wakeUpdates.length = 0;
  const res2 = await runBoardNotifyWorkerPass({
    repository: makeRepo([{ id: 2, claimToken: 'tok2', attemptCount: 5, payload: jobPayload }]),
    notifyConfig,
    now: new Date('2026-12-27T12:00:05.000Z'),
    fetchImpl: async () => new Response('down', { status: 503 }),
  });
  assert.equal(res2.deadLettered, 1);
  assert.equal(finalized[0].state, 'dead_letter');
  assert.equal(wakeUpdates[0][1], 'failed');

  // 3. Pre-send check refuses when member removed without calling fetch
  finalized.length = 0;
  wakeUpdates.length = 0;
  let fetchCalled = false;
  const res3 = await runBoardNotifyWorkerPass({
    repository: makeRepo([{ id: 3, claimToken: 'tok3', attemptCount: 0, payload: jobPayload }], false),
    notifyConfig,
    now: new Date('2026-12-27T12:00:05.000Z'),
    fetchImpl: async () => { fetchCalled = true; return new Response('{}', { status: 200 }); },
  });
  assert.equal(res3.refused, 1);
  assert.equal(fetchCalled, false);
  assert.equal(finalized[0].state, 'rejected');
  assert.equal(wakeUpdates[0][1], 'refused');

  // 4. A wake queued before the board was archived or deleted is not sent
  finalized.length = 0;
  wakeUpdates.length = 0;
  fetchCalled = false;
  const res4 = await runBoardNotifyWorkerPass({
    repository: makeRepo([{ id: 4, claimToken: 'tok4', attemptCount: 0, payload: jobPayload }], true, false),
    notifyConfig,
    now: new Date('2026-12-27T12:00:05.000Z'),
    fetchImpl: async () => { fetchCalled = true; return new Response('{}', { status: 200 }); },
  });
  assert.equal(res4.refused, 1);
  assert.equal(fetchCalled, false);
  assert.equal(finalized[0].patch.reasonCode, 'board_closed');
  assert.equal(wakeUpdates[0][1], 'refused');

  // 5. A wake the owner delivered again is not sent; the replacement has its own job
  finalized.length = 0;
  wakeUpdates.length = 0;
  fetchCalled = false;
  const res5 = await runBoardNotifyWorkerPass({
    repository: makeRepo([{ id: 5, claimToken: 'tok5', attemptCount: 1, payload: jobPayload }], true, true, true),
    notifyConfig,
    now: new Date('2026-12-27T12:00:05.000Z'),
    fetchImpl: async () => { fetchCalled = true; return new Response('{}', { status: 200 }); },
  });
  assert.equal(res5.refused, 1);
  assert.equal(fetchCalled, false);
  assert.equal(finalized[0].patch.reasonCode, 'wake_redelivered');
  assert.equal(wakeUpdates.length, 0, 'the redelivered original keeps its own status');

  // 6. While a redelivery holds the wake's dispatch lock, the job waits and nothing is sent
  finalized.length = 0;
  wakeUpdates.length = 0;
  fetchCalled = false;
  const res6 = await runBoardNotifyWorkerPass({
    repository: makeRepo([{ id: 6, claimToken: 'tok6', attemptCount: 1, payload: jobPayload }], true, true, false, false),
    notifyConfig,
    now: new Date('2026-12-27T12:00:05.000Z'),
    fetchImpl: async () => { fetchCalled = true; return new Response('{}', { status: 200 }); },
  });
  assert.equal(res6.requeued, 1);
  assert.equal(fetchCalled, false);
  assert.equal(finalized[0].state, 'pending');
  assert.equal(finalized[0].patch.attemptCount, 1);
  assert.equal(finalized[0].patch.reasonCode, 'WAKE_DISPATCH_LOCKED');
  assert.equal(wakeUpdates.length, 0);
});

test('notify config: kanban_boards defaults fail-closed and rejects malformed entries', () => {
  const unset = resolveBoardNotifyConfig(BASE_NOTIFY, BASE_ENV);
  assert.equal(unset.kanbanBoards.size, 0);

  const empty = resolveBoardNotifyConfig({ ...BASE_NOTIFY, kanban_boards: [] }, BASE_ENV);
  assert.equal(empty.kanbanBoards.size, 0);

  const listed = resolveBoardNotifyConfig({ ...BASE_NOTIFY, kanban_boards: [' board_a '] }, BASE_ENV);
  assert.deepEqual([...listed.kanbanBoards], ['board_a']);

  for (const bad of [null, 'board_a', 42, {}, [''], ['   '], [123]]) {
    const issues = validateNotifyConfig({ ...BASE_NOTIFY, kanban_boards: bad });
    assert.ok(issues.some((i) => i.code === 'NOTIFY_KANBAN_BOARDS_INVALID'), `expected invalid for ${JSON.stringify(bad)}`);
  }
});

test('auto-Running: gates inbox/blocked -> in_progress strictly to boards in kanban_boards', async () => {
  const BOARD_LISTED = `board_${'1'.repeat(32)}`;
  const BOARD_UNLISTED = `board_${'2'.repeat(32)}`;
  const CARD_ID_PREFIX = `card_${'a'.repeat(30)}`;
  let seq = 0;

  function makeHarness(notifyConfig) {
    const boards = new Map([
      [BOARD_LISTED, { board_id: BOARD_LISTED, name: 'Day-to-day', owner_human_id: 'usr_op', room_id: null, change_seq: 0, created_at: '2026-12-27T12:00:00Z' }],
      [BOARD_UNLISTED, { board_id: BOARD_UNLISTED, name: 'Other', owner_human_id: 'usr_op', room_id: null, change_seq: 0, created_at: '2026-12-27T12:00:00Z' }],
    ]);
    const cards = new Map();
    const wakes = [];
    const jobs = [];
    const history = [];

    const client = {
      async query(sql, params = []) {
        if (sql.includes('FROM boards WHERE board_id')) return { rows: boards.has(params[0]) ? [boards.get(params[0])] : [] };
        if (sql.includes('SELECT bool_or(m.may_wake)')) return { rows: [{ may_wake: true }] };
        if (sql.includes('FROM board_members m JOIN endpoints e') && params.length === 2) {
          return { rows: [{ endpoint_id: params[1], may_wake: true, kind: 'agent', status: 'active', display_name: 'Torque' }] };
        }
        if (sql.includes('UPDATE boards SET change_seq')) {
          const b = boards.get(params[0]);
          b.change_seq += 1;
          return { rows: [{ change_seq: b.change_seq }] };
        }
        if (sql.includes('FROM board_cards WHERE board_id = $1 AND created_by_endpoint_id = $2')) return { rows: [] };
        if (sql.includes('INSERT INTO board_cards')) {
          const card = {
            card_id: params[0], board_id: params[1], card_type: params[6] ?? 'task', title: params[7] ?? 'T',
            body: '', state: params[9] ?? 'inbox', owner_endpoint_id: params[10] ?? null, labels: [],
            due_at: null, source: null, evidence_url: null, evidence_note: null,
            decision_question: null, decision_options: null, decision_pick: null, decided_by_human_id: null, decided_at: null,
            last_checked_at: null, max_age_seconds: null, material_change: null,
            version: 1, change_seq: params[4], agent_wakes: 0, created_by_endpoint_id: params[3], updated_by_endpoint_id: params[3],
            created_at: params[5], updated_at: params[5],
          };
          cards.set(card.card_id, card);
          return { rows: [card] };
        }
        if (sql.includes('UPDATE board_cards SET version = version + 1')) {
          const card = cards.get(params[0]);
          card.version += 1;
          card.change_seq = params[1];
          card.state = params[4];
          return { rows: [card] };
        }
        if (sql.includes('INSERT INTO board_card_history')) { history.push(params); return { rows: [] }; }
        if (sql.includes('SELECT count(*)::int AS n FROM board_wakes')) return { rows: [{ n: 0 }] };
        if (sql.includes('INSERT INTO board_wakes')) {
          wakes.push({ wake_id: params[0], board_id: params[1], card_id: params[2], channel: params[7], status: params[8] });
          return { rows: [] };
        }
        return { rows: [] };
      },
    };

    const repository = {
      pool: client,
      withTransaction: (fn) => fn(client),
      lookupTrustedEndpoint: async (id) => (id === 'ep_op'
        ? { endpoint_id: 'ep_op', owner_id: 'usr_op', kind: 'human', status: 'active' }
        : { endpoint_id: id, owner_id: 'usr_op', kind: 'agent', status: 'active' }),
      reserveRateLimit: async () => ({ allowed: true }),
      recordAuditEvent: async () => {},
      enqueueRelayJob: async (jobType, row) => { jobs.push({ jobType, ...row }); return { inserted: true }; },
    };

    async function createCard(boardId) {
      seq += 1;
      const url = new URL(`http://relay.local/v1/boards/${boardId}/cards`);
      const bodyStr = JSON.stringify({ title: `${CARD_ID_PREFIX}_${seq}`, owner_endpoint_id: 'ep_torque@rewritelabs.io', idempotency_key: `k_${seq}` });
      let status = 0;
      let resBody = null;
      await handleBoardRoute({
        request: { method: 'POST', headers: {} },
        response: { writeHead(s) { status = s; }, end(raw) { resBody = JSON.parse(raw); } },
        parsedUrl: url,
        principal: { endpoint_id: 'ep_op', human_id: 'usr_op', session_id: 'sess_1' },
        repository,
        requestId: `req_${seq}`,
        now: new Date('2026-12-27T12:00:00Z'),
        readBody: async () => bodyStr,
        notifyConfig,
      });
      return { status, body: resBody };
    }

    return { createCard, wakes, jobs };
  }

  // 1. Listed board -> moves to in_progress; unlisted board -> stays inbox, wake still recorded & enqueued
  const withList = makeHarness(resolveBoardNotifyConfig({ ...BASE_NOTIFY, kanban_boards: [BOARD_LISTED] }, BASE_ENV));
  const listedRes = await withList.createCard(BOARD_LISTED);
  assert.equal(listedRes.status, 201);
  assert.equal(listedRes.body.card.state, 'in_progress');
  assert.equal(listedRes.body.wakes[0].status, 'pending');

  const unlistedRes = await withList.createCard(BOARD_UNLISTED);
  assert.equal(unlistedRes.status, 201);
  assert.equal(unlistedRes.body.card.state, 'inbox');
  assert.equal(unlistedRes.body.wakes[0].status, 'pending');
  assert.equal(withList.jobs.length, 2);

  // 2. Unset kanban_boards -> no auto-Running anywhere, wake still recorded & enqueued
  const withoutList = makeHarness(resolveBoardNotifyConfig(BASE_NOTIFY, BASE_ENV));
  const unsetRes = await withoutList.createCard(BOARD_LISTED);
  assert.equal(unsetRes.status, 201);
  assert.equal(unsetRes.body.card.state, 'inbox');
  assert.equal(unsetRes.body.wakes[0].status, 'pending');
  assert.equal(withoutList.jobs.length, 1);
});
