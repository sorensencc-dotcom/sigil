import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadBoardNotifyConfigFile,
  resolveBoardNotifyConfig,
  validateNotifyConfig,
} from './board-notify-config.mjs';
import { buildBoardPointerEmail, KANBAN_STATE_LABELS } from './board-notify-email.mjs';
import { EMAIL_BACKOFF_MS, EMAIL_MAX_ATTEMPTS, jitteredDelayMs, runBoardNotifyWorkerPass } from './board-notify-worker.mjs';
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
  SIGIL_NOTIFY_EMAIL_KEY: 'am_secret_value_do_not_leak',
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

test('notify config: missing env var fails naming only the variable, never secrets or addresses', () => {
  assert.throws(
    () => resolveBoardNotifyConfig(BASE_NOTIFY, { ...BASE_ENV, SIGIL_NOTIFY_EMAIL_KEY: '' }),
    (err) => err.code === 'INVALID_CONFIG' && err.message.includes('SIGIL_NOTIFY_EMAIL_KEY') && !err.message.includes('am_secret'),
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
  assert.match(mail.text, /"schema": "sigil\.board_wake\/1"/);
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
  const makeRepo = (jobs, memberActive = true) => ({
    pool: {
      query: async (sql, params) => {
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
});
