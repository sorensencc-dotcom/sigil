import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { alertRequest, checkBackupStatus, checkDatabase, planAlerts, runHealthCheck } from './health-check-command.mjs';

const NOW = new Date('2026-12-20T12:00:00Z');

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-health-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body, headers: init.headers });
    const route = routes[url] ?? routes[new URL(url).origin + new URL(url).pathname];
    if (route instanceof Error) throw route;
    const { status = 200, json } = route ?? { status: 404 };
    return { status, ok: status >= 200 && status < 300, json: async () => json ?? {} };
  };
  return { impl, calls };
}

function fakeDb({ deadDeliveries = 0, deadJobs = 0, open = 0, oldest = null } = {}) {
  const seen = [];
  return {
    seen,
    open: async () => ({
      query: async (sql, params) => {
        seen.push({ sql, params });
        if (sql.includes('FROM deliveries')) return { rows: [{ n: deadDeliveries }] };
        if (sql.includes("state = 'dead_letter'")) return { rows: [{ n: deadJobs }] };
        return { rows: [{ n: open, oldest }] };
      },
      close: async () => {},
    }),
  };
}

test('checkDatabase counts only dead letters since the last run and flags a large or stale relay_jobs backlog', async () => {
  const db = await fakeDb({ deadDeliveries: 2, open: 3, oldest: new Date(NOW.getTime() - 40 * 60000) }).open();
  const since = new Date('2026-12-20T11:55:00Z');
  const results = await checkDatabase(db.query, { since, now: NOW, maxJobBacklog: 50, maxJobAgeMinutes: 15 });
  assert.deepEqual(results.map((r) => [r.name, r.ok]), [['dead_letter_deliveries', false], ['dead_letter_jobs', true], ['relay_job_backlog', false]]);
  assert.equal(results[2].detail, '3 open, oldest 40 min');
  const quiet = await (await fakeDb().open());
  assert.ok((await checkDatabase(quiet.query, { since, now: NOW, maxJobBacklog: 50, maxJobAgeMinutes: 15 })).every((r) => r.ok));
});

test('checkBackupStatus is skipped when no backups are set up and fails a stale or failed latest backup', () => {
  const read = (json) => () => JSON.stringify(json);
  const missing = () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }); };
  assert.equal(checkBackupStatus('x', { now: NOW, maxAgeHours: 36, required: false, readFile: missing }), null);
  assert.equal(checkBackupStatus('x', { now: NOW, maxAgeHours: 36, required: true, readFile: missing }).ok, false);
  assert.equal(checkBackupStatus('x', { now: NOW, maxAgeHours: 36, readFile: read({ last_success_at: '2026-12-20T03:00:00Z' }) }).ok, true);
  assert.equal(checkBackupStatus('x', { now: NOW, maxAgeHours: 36, readFile: read({ last_success_at: '2026-12-18T03:00:00Z' }) }).detail, 'last good backup 57 h ago');
  const retried = checkBackupStatus('x', { now: NOW, maxAgeHours: 36, readFile: read({ last_success_at: '2026-12-20T03:00:00Z', retries: 2, last_retry_error: 'server closed the connection' }) });
  assert.equal(retried.ok, true);
  assert.match(retried.detail, /after 2 dropped database connection\(s\)$/);
  assert.equal(checkBackupStatus('x', { now: NOW, maxAgeHours: 36, readFile: read({ last_success_at: '2026-12-20T03:00:00Z', last_failure_at: '2026-12-20T04:00:00Z' }) }).ok, false);
});

test('planAlerts alerts once on a new failure, again after the realert interval, and once on recovery', () => {
  const fail = [{ name: 'relay_health', ok: false, detail: 'HTTP 503' }];
  const first = planAlerts(fail, {}, { now: NOW, realertMinutes: 60 });
  assert.deepEqual(first.lines, ['FAILING Relay health: HTTP 503']);
  const tenLater = planAlerts(fail, first.state, { now: new Date(NOW.getTime() + 10 * 60000), realertMinutes: 60 });
  assert.deepEqual(tenLater.lines, []);
  assert.equal(tenLater.state.failing.relay_health.since, NOW.toISOString());
  const hourLater = planAlerts(fail, tenLater.state, { now: new Date(NOW.getTime() + 61 * 60000), realertMinutes: 60 });
  assert.deepEqual(hourLater.lines, ['STILL FAILING Relay health: HTTP 503']);
  const back = planAlerts([{ name: 'relay_health', ok: true, detail: 'ok' }], hourLater.state, { now: NOW, realertMinutes: 60 });
  assert.deepEqual([back.lines, back.state.failing], [['RESOLVED Relay health: ok'], {}]);
});

test('alertRequest shapes text, Slack and Discord bodies', () => {
  assert.equal(alertRequest(['a'], 'text').body, 'a');
  assert.deepEqual(JSON.parse(alertRequest(['a'], 'slack').body), { text: 'Sigil health check\na' });
  assert.deepEqual(JSON.parse(alertRequest(['a'], 'discord').body), { content: 'Sigil health check\na' });
});

test('runHealthCheck pings the heartbeat when everything passes and alerts the webhook when something fails', async (t) => {
  const dir = tmp(t);
  const state = path.join(dir, 'state.json');
  const env = { SIGIL_ALERT_WEBHOOK_URL: 'https://alerts.example.test/topic-secret', SIGIL_HEARTBEAT_URL: 'https://hc.example.test/ping/uuid-secret', SIGIL_DATABASE_URL: 'postgres://sigil@127.0.0.1/sigil' };
  const healthy = fakeFetch({
    'http://127.0.0.1:8791/v1/health': { json: { status: 'ok', db: 'ok' } },
    'https://rooms.example.test/': { status: 302 },
    'https://hc.example.test/ping/uuid-secret': {},
    'https://alerts.example.test/topic-secret': {},
  });
  const lines = [];
  const code = await runHealthCheck(['--state', state, '--backup-status', path.join(dir, 'none.json'), '--public-url', 'https://rooms.example.test/', '--max-backup-age-hours', '36'], { env, now: () => NOW, fetchImpl: healthy.impl, openDatabase: fakeDb().open, out: (l) => lines.push(l) });
  // The backup status file is required when named, so that check fails here.
  assert.equal(code, 1);
  assert.ok(lines.some((l) => l === 'FAIL Backups: no backup status file'));
  assert.equal(healthy.calls.some((c) => c.url.includes('hc.example.test')), false);
  assert.equal(healthy.calls.filter((c) => c.url.includes('alerts.example.test')).length, 1);
  assert.equal(lines.join('\n').includes('secret'), false);

  fs.writeFileSync(path.join(dir, 'backup.json'), JSON.stringify({ last_success_at: '2026-12-20T03:00:00Z' }));
  const okLines = [];
  const okCode = await runHealthCheck(['--state', state, '--backup-status', path.join(dir, 'backup.json'), '--public-url', 'https://rooms.example.test/'], { env, now: () => new Date(NOW.getTime() + 5 * 60000), fetchImpl: healthy.impl, openDatabase: fakeDb().open, out: (l) => okLines.push(l) });
  assert.equal(okCode, 0);
  assert.equal(okLines.at(-1), 'alert: sent; heartbeat: sent');
  const resolved = healthy.calls.filter((c) => c.url.includes('alerts.example.test')).at(-1);
  assert.equal(resolved.body, 'RESOLVED Backups: last good backup 9 h ago');
});

test('runHealthCheck keeps the old state when the alert cannot be delivered, so the next run retries it', async (t) => {
  const dir = tmp(t);
  const state = path.join(dir, 'state.json');
  const env = { SIGIL_ALERT_WEBHOOK_URL: 'https://alerts.example.test/x' };
  const down = fakeFetch({ 'http://127.0.0.1:9000/v1/health': new Error('ECONNREFUSED'), 'https://alerts.example.test/x': { status: 500 } });
  const lines = [];
  assert.equal(await runHealthCheck(['--state', state, '--relay-url', 'http://127.0.0.1:9000'], { env, now: () => NOW, fetchImpl: down.impl, out: (l) => lines.push(l) }), 1);
  assert.equal(lines.at(-1), 'alert: failed (HTTP 500); heartbeat: skipped');
  assert.equal(fs.existsSync(state), false);
  const up = fakeFetch({ 'http://127.0.0.1:9000/v1/health': new Error('ECONNREFUSED'), 'https://alerts.example.test/x': {} });
  await runHealthCheck(['--state', state, '--relay-url', 'http://127.0.0.1:9000'], { env, now: () => NOW, fetchImpl: up.impl, out: () => {} });
  assert.equal(up.calls.at(-1).body, 'FAILING Relay health: relay unreachable');
  assert.ok(JSON.parse(fs.readFileSync(state, 'utf8')).failing.relay_health);
});

test('runHealthCheck reports database errors as one failed check and validates its flags and URLs', async (t) => {
  const dir = tmp(t);
  const ok = fakeFetch({ 'http://127.0.0.1:8791/v1/health': { json: { status: 'ok' } } });
  const lines = [];
  const brokenDb = async () => { throw Object.assign(new Error('password authentication failed for user sigil'), { code: '28P01' }); };
  await runHealthCheck(['--state', path.join(dir, 's.json'), '--database-url', 'postgres://x@h/d'], { env: {}, now: () => NOW, fetchImpl: ok.impl, openDatabase: brokenDb, out: (l) => lines.push(l) });
  assert.ok(lines.includes('FAIL Database checks: could not run database checks (28P01)'));
  await assert.rejects(runHealthCheck(['--alert-format', 'teams'], { env: {} }), (e) => e.exitCode === 2);
  await assert.rejects(runHealthCheck(['--realert-minutes', '0'], { env: {} }), (e) => e.exitCode === 2);
  await assert.rejects(runHealthCheck([], { env: { SIGIL_ALERT_WEBHOOK_URL: 'http://alerts.example.test/x' } }), (e) => e.exitCode === 2 && !/alerts\.example/.test(e.message));
});

test('runHealthCheck accepts http://[::1] secret URLs and refuses plain http non-loopback URLs', async (t) => {
  const dir = tmp(t);
  const ok = fakeFetch({
    'http://127.0.0.1:8791/v1/health': { json: { status: 'ok' } },
    'http://[::1]:19090/ping': {},
  });
  const code = await runHealthCheck(['--state', path.join(dir, 's.json')], {
    env: { SIGIL_HEARTBEAT_URL: 'http://[::1]:19090/ping' },
    now: () => NOW,
    fetchImpl: ok.impl,
    out: () => {},
  });
  assert.equal(code, 0);
  assert.ok(ok.calls.some((c) => c.url === 'http://[::1]:19090/ping'));
  await assert.rejects(runHealthCheck([], { env: { SIGIL_HEARTBEAT_URL: 'http://example.test/ping' } }), (e) => e.exitCode === 2 && !/example\.test/.test(e.message));
});

test('runHealthCheck appends one history line per run, even when the alert cannot be sent', async (t) => {
  const dir = tmp(t);
  const state = path.join(dir, 'state.json');
  const run = (health, webhook, minutes, args = []) => runHealthCheck(['--state', state, ...args], {
    env: { SIGIL_ALERT_WEBHOOK_URL: 'https://alerts.example.test/x' },
    now: () => new Date(NOW.getTime() + minutes * 60000),
    fetchImpl: fakeFetch({ 'http://127.0.0.1:8791/v1/health': health, 'https://alerts.example.test/x': webhook }).impl,
    out: () => {},
  });
  const up = { json: { status: 'ok' } };
  const down = new Error('ECONNREFUSED');
  assert.deepEqual([await run(up, {}, 0), await run(down, { status: 500 }, 5), await run(down, new Error('ENOTFOUND'), 10), await run(up, {}, 15)], [0, 1, 1, 0]);
  // With no --history it sits beside the state file: .sigil/ by default.
  const history = fs.readFileSync(path.join(dir, 'health-history.jsonl'), 'utf8');
  assert.deepEqual(history.trim().split('\n').map((l) => JSON.parse(l)), [
    { at: '2026-12-20T12:00:00.000Z', ok: true, failing: [] },
    { at: '2026-12-20T12:05:00.000Z', ok: false, failing: ['relay_health'] },
    { at: '2026-12-20T12:10:00.000Z', ok: false, failing: ['relay_health'] },
    { at: '2026-12-20T12:15:00.000Z', ok: true, failing: [] },
  ]);
  const named = path.join(dir, 'elsewhere', 'outages.jsonl');
  await run(up, {}, 20, ['--history', named]);
  assert.deepEqual(JSON.parse(fs.readFileSync(named, 'utf8')), { at: '2026-12-20T12:20:00.000Z', ok: true, failing: [] });
});

test('a history line that cannot be written is reported but changes neither the exit code nor the alert', async (t) => {
  const dir = tmp(t);
  const run = async (health, args = []) => {
    const net = fakeFetch({ 'http://127.0.0.1:8791/v1/health': health, 'https://alerts.example.test/x': {} });
    const lines = [];
    // The history path is a folder, so the append fails.
    const code = await runHealthCheck(['--state', path.join(dir, 'state.json'), '--history', dir, ...args], { env: { SIGIL_ALERT_WEBHOOK_URL: 'https://alerts.example.test/x' }, now: () => NOW, fetchImpl: net.impl, out: (l) => lines.push(l) });
    return { code, lines, alerts: net.calls.filter((c) => c.url.includes('alerts.')).length };
  };
  const ok = await run({ json: { status: 'ok' } });
  assert.equal(ok.code, 0);
  assert.ok(ok.lines.some((l) => l.startsWith('history: failed (')));
  assert.equal(ok.lines.at(-1), 'alert: none; heartbeat: skipped');
  const down = await run(new Error('ECONNREFUSED'), ['--json']);
  assert.deepEqual([down.code, down.alerts], [1, 1]);
  assert.match(JSON.parse(down.lines[0]).history, /^failed \(/);
});

// Runs the command every five minutes against the given /v1/health answers.
async function streamRuns(t, answers, { args = [], webhookStatus = () => 200 } = {}) {
  const state = path.join(tmp(t), 'state.json');
  const runs = [];
  for (const [i, answer] of answers.entries()) {
    const route = answer instanceof Error ? answer : { json: { status: 'ok', ...(answer ? { streams: answer } : {}) } };
    const net = fakeFetch({ 'http://127.0.0.1:8791/v1/health': route, 'https://alerts.example.test/x': { status: webhookStatus(i) } });
    const lines = [];
    const code = await runHealthCheck(['--state', state, ...args], { env: { SIGIL_ALERT_WEBHOOK_URL: 'https://alerts.example.test/x' }, now: () => new Date(NOW.getTime() + i * 5 * 60000), fetchImpl: net.impl, out: (l) => lines.push(l) });
    runs.push({ code, stream: lines.find((l) => l.includes('Agent stream disconnects')), alert: net.calls.find((c) => c.url.includes('alerts.'))?.body });
  }
  return runs;
}
const drops = (agent, since = '2026-12-20T00:00:00.000Z', browser = 0) => ({ since, agent, browser });

test('health check alerts when agent streams drop too often between runs, then recovers', async (t) => {
  const runs = await streamRuns(t, [drops(400), drops(410), drops(421), drops(421)]);
  assert.deepEqual(runs.map((r) => r.code), [0, 0, 1, 0]);
  assert.equal(runs[0].stream, 'ok   Agent stream disconnects: baseline recorded');
  assert.equal(runs[1].stream, 'ok   Agent stream disconnects: 10 since the last run');
  assert.equal(runs[2].alert, 'FAILING Agent stream disconnects: 11 since the last run');
  assert.equal(runs[3].alert, 'RESOLVED Agent stream disconnects: 0 since the last run');
});

test('health check takes its stream limit from a flag and ignores browser drops', async (t) => {
  const runs = await streamRuns(t, [drops(0), drops(3, undefined, 500)], { args: ['--max-stream-disconnects', '2'] });
  assert.equal(runs[1].alert, 'FAILING Agent stream disconnects: 3 since the last run');
  const browserOnly = await streamRuns(t, [drops(0), drops(0, undefined, 500)]);
  assert.equal(browserOnly[1].code, 0);
  await assert.rejects(runHealthCheck(['--max-stream-disconnects', '0'], { env: {} }), (e) => e.exitCode === 2);
});

test('health check counts from zero after a relay restart and skips a relay that reports no streams', async (t) => {
  const restarted = await streamRuns(t, [drops(400), drops(12, '2026-12-20T12:03:00.000Z')]);
  assert.equal(restarted[1].stream, 'FAIL Agent stream disconnects: 12 since the last run');
  const old = await streamRuns(t, [null, null]);
  assert.deepEqual(old.map((r) => [r.code, r.stream]), [[0, undefined], [0, undefined]]);
});

test('health check keeps its stream baseline while the relay is down and when an alert is lost', async (t) => {
  const down = await streamRuns(t, [drops(5), new Error('ECONNREFUSED'), drops(20)]);
  assert.equal(down[2].stream, 'FAIL Agent stream disconnects: 15 since the last run');
  const lost = await streamRuns(t, [drops(5), drops(20), drops(21)], { webhookStatus: (i) => (i === 1 ? 500 : 200) });
  assert.equal(lost[2].alert, 'FAILING Agent stream disconnects: 16 since the last run');
});
