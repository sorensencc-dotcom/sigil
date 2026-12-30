import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  UNKNOWN, cleanStreak, readJsonl, runOpsMetrics, runOpsWorkaround,
  summarizeHealth, summarizeVerify, summarizeWorkarounds,
} from './ops-metrics-command.mjs';

const NOW = new Date('2026-12-24T12:00:00Z');
const MIN = 60_000;
const at = (iso) => new Date(iso);

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-ops-metrics-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const jsonl = (rows) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');

/** One sample every 5 minutes from `from` to `to`; `override(date)` may replace a sample. */
function samples(from, to, override = () => null) {
  const rows = [];
  for (let ms = from.getTime(); ms <= to.getTime(); ms += 5 * MIN) {
    const date = new Date(ms);
    rows.push({ at: date.toISOString(), ok: true, failing: [], ...override(date) });
  }
  return rows;
}

const total = (days, key) => [...days.values()].reduce((sum, d) => sum + d[key], 0);

function fakeDb({ createdAt = '2026-11-01T00:00:00Z', room = true, rows = {}, fail = null } = {}) {
  const seen = [];
  let closed = false;
  return {
    seen,
    isClosed: () => closed,
    open: async () => ({
      query: async (sql, params) => {
        seen.push({ sql, params });
        if (fail) throw fail;
        if (sql.includes('FROM rooms')) return { rows: room ? [{ name: 'Ops', created_at: new Date(createdAt) }] : [] };
        if (sql.includes('percentile_cont') && sql.includes('room_invocations')) return { rows: [rows.reply ?? { n: 0, median_seconds: null }] };
        if (sql.includes('percentile_cont')) return { rows: [rows.approval ?? { n: 0, median_seconds: null }] };
        if (sql.includes('FROM approval_challenges')) return { rows: rows.holds ?? [] };
        if (sql.includes('FROM deliveries')) return { rows: rows.deliveries ?? [] };
        if (sql.includes('FROM relay_jobs')) return { rows: rows.jobs ?? [] };
        if (sql.includes("status IN ('failed', 'refused')")) return { rows: rows.failedInvocations ?? [] };
        if (sql.includes('FROM room_invocations')) return { rows: rows.invocations ?? [] };
        if (sql.includes('FROM envelopes')) return { rows: rows.messages ?? [] };
        throw new Error(`unexpected query: ${sql}`);
      },
      close: async () => { closed = true; },
    }),
  };
}

async function metrics(t, { db = fakeDb(), health, workarounds, verify, args = [], now = NOW } = {}) {
  const dir = tmp(t);
  const files = { health: path.join(dir, 'h.jsonl'), workarounds: path.join(dir, 'w.jsonl'), verify: path.join(dir, 'v.jsonl') };
  if (health) fs.writeFileSync(files.health, jsonl(health));
  if (workarounds) fs.writeFileSync(files.workarounds, jsonl(workarounds));
  if (verify) fs.writeFileSync(files.verify, jsonl(verify));
  const lines = [];
  const code = await runOpsMetrics([
    '--room', 'room_ops', '--database-url', 'postgres://fake/db', '--health-history', files.health,
    '--workarounds', files.workarounds, '--verify-log', files.verify, ...args,
  ], { env: {}, now: () => now, openDatabase: db.open, out: (l) => lines.push(l) });
  return { code, text: lines.join('\n'), files };
}
const report = async (t, options = {}) => {
  const result = await metrics(t, { ...options, args: ['--json', ...(options.args ?? [])] });
  return { ...result, json: JSON.parse(result.text) };
};
const cleanHealth = () => samples(at('2026-11-20T00:00:00Z'), NOW);

test('readJsonl tells a missing file from an empty one and counts unreadable lines', (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'x.jsonl');
  assert.deepEqual(readJsonl(file, () => true), { found: false, reason: 'missing', records: [], invalidLines: 0 });
  fs.writeFileSync(file, '');
  assert.deepEqual(readJsonl(file, () => true), { found: true, reason: null, records: [], invalidLines: 0 });
  fs.writeFileSync(file, '\uFEFF{"n":1}\r\n\n{"n":\nnull\n{"n":2}\n');
  assert.deepEqual(readJsonl(file, (r) => r.n === 1), { found: true, reason: null, records: [{ n: 1 }], invalidLines: 3 });
});

test('summarizeHealth: minutes of every kind add up to the window, and a gap is unknown, never up', () => {
  const start = at('2026-12-23T00:00:00Z');
  const rows = [
    ...samples(at('2026-12-23T01:00:00Z'), at('2026-12-23T02:00:00Z')),
    // 02:00 to 03:00 is a gap.
    ...samples(at('2026-12-23T03:00:00Z'), at('2026-12-24T11:00:00Z'), (d) => {
      const iso = d.toISOString();
      if (iso >= '2026-12-23T04:00' && iso < '2026-12-23T04:20') return { ok: false, failing: ['relay_health'] };
      if (iso >= '2026-12-23T05:00' && iso < '2026-12-23T05:10') return { ok: false, failing: ['backup_age'] };
      return null;
    }),
  ];
  const days = summarizeHealth(rows, { start, end: NOW, maxGapMinutes: 15 });
  assert.deepEqual([...days.keys()], ['2026-12-23', '2026-12-24']);
  const first = days.get('2026-12-23');
  assert.equal(first.outageMinutes, 20);
  assert.equal(first.otherFailingMinutes, 10, 'a stale backup is not an outage');
  assert.equal(first.unknownMinutes, 120, 'one hour before the first sample and one hour of gap');
  assert.equal(days.get('2026-12-24').unknownMinutes, 60, 'after the last sample');
  const sum = ['upMinutes', 'outageMinutes', 'otherFailingMinutes', 'unknownMinutes'].reduce((s, k) => s + total(days, k), 0);
  assert.equal(sum, 36 * 60);
});

test('summarizeHealth: unsorted input, an interval across midnight, and a failure without names', () => {
  const rows = [
    { at: '2026-12-24T00:05:00Z', ok: true, failing: [] },
    { at: '2026-12-23T23:55:00Z', ok: false },
    { at: '2026-12-25T00:00:00Z', ok: false, failing: ['relay_health'] },
  ];
  const days = summarizeHealth(rows, { start: at('2026-12-23T00:00:00Z'), end: NOW, maxGapMinutes: 15 });
  assert.equal(days.get('2026-12-23').outageMinutes, 5);
  assert.equal(days.get('2026-12-24').outageMinutes, 5);
  assert.equal(days.get('2026-12-24').failingSamples, 0, 'a sample after the window is ignored');
});

test('summarizeHealth: an outage sample followed by a gap still marks the day as failing', () => {
  const days = summarizeHealth([{ at: '2026-12-23T10:00:00Z', ok: false, failing: ['relay_health'] }],
    { start: at('2026-12-23T00:00:00Z'), end: NOW, maxGapMinutes: 15 });
  assert.equal(days.get('2026-12-23').outageMinutes, 0);
  assert.equal(days.get('2026-12-23').unknownMinutes, 1440);
  assert.equal(days.get('2026-12-23').failingSamples, 1);
});

test('summarizeVerify filters the room, rates runs, and marks a week without a run as unknown', () => {
  const rows = [
    { at: '2026-12-22T09:00:00Z', room_id: 'room_ops', ok: true },
    { at: '2026-12-15T09:00:00Z', room_id: 'room_ops', ok: false },
    { at: '2026-12-08T09:00:00Z', room_id: 'room_other', ok: true },
  ];
  const result = summarizeVerify({ found: true, records: rows, invalidLines: 0 }, { roomId: 'room_ops', start: at('2026-12-04T00:00:00Z'), end: NOW });
  assert.equal(result.runs, 2);
  assert.equal(result.passed, 1);
  assert.equal(result.pass_rate, 0.5);
  assert.deepEqual(result.weeks, [
    { from: '2026-12-04', to: '2026-12-10', runs: 0, passed: 0, status: UNKNOWN },
    { from: '2026-12-11', to: '2026-12-17', runs: 1, passed: 0, status: 'fail' },
    { from: '2026-12-18', to: '2026-12-24', runs: 1, passed: 1, status: 'pass' },
  ]);
  const none = summarizeVerify({ found: true, records: [], invalidLines: 0 }, { roomId: 'room_ops', start: at('2026-12-04T00:00:00Z'), end: NOW });
  assert.equal(none.pass_rate, UNKNOWN);
  const corrupt = summarizeVerify({ found: true, records: rows, invalidLines: 1 }, { roomId: 'room_ops', start: at('2026-12-04T00:00:00Z'), end: NOW });
  assert.equal(corrupt.pass_rate, UNKNOWN);
  assert.deepEqual(corrupt.weeks.map((week) => week.status), [UNKNOWN, 'fail', UNKNOWN]);
});

test('summarizeWorkarounds: a missing log or an unreadable line is unknown, an empty log is zero', () => {
  const window = { start: at('2026-12-01T00:00:00Z'), end: NOW };
  assert.equal(summarizeWorkarounds({ found: false, records: [], invalidLines: 0 }, window).count, UNKNOWN);
  assert.equal(summarizeWorkarounds({ found: true, records: [], invalidLines: 1 }, window).count, UNKNOWN);
  assert.equal(summarizeWorkarounds({ found: true, records: [], invalidLines: 0 }, window).count, 0);
  const some = summarizeWorkarounds({ found: true, records: [{ at: '2026-11-30T23:59:59Z', note: 'old' }, { at: '2026-12-02T00:00:00Z', note: 'new' }], invalidLines: 0 }, window);
  assert.equal(some.count, 1);
  assert.deepEqual(some.notes, [{ at: '2026-12-02T00:00:00.000Z', note: 'new' }]);
});

test('cleanStreak counts back from yesterday; today can only break it', () => {
  const days = (statuses, today = 'clean') => [...statuses.map((status, i) => ({ day: `d${i}`, status })), { day: 'today', status: today }];
  const clean = (n) => Array(n).fill('clean');
  assert.deepEqual(cleanStreak(days(['dirty', ...clean(3)])), { days: 3, at_least: false, stopped_by: 'incident', stopped_on: 'd0', target: 14, met: false });
  assert.deepEqual(cleanStreak(days(['unknown', ...clean(3)])), { days: 3, at_least: true, stopped_by: UNKNOWN, stopped_on: 'd0', target: 14, met: UNKNOWN });
  assert.equal(cleanStreak(days([...clean(3), 'unknown'])).days, UNKNOWN);
  assert.equal(cleanStreak(days(clean(3), 'dirty')).days, 0);
  assert.equal(cleanStreak(days(clean(3), 'unknown')).days, 3, 'an unfinished day does not count either way');
  assert.equal(cleanStreak(days(['unknown', ...clean(14)])).met, true);
  assert.deepEqual(cleanStreak(days(clean(3)), { stoppedAtStart: 'room_created' }), { days: 3, at_least: false, stopped_by: 'room_created', stopped_on: null, target: 14, met: false });
});

test('metrics: a fully covered window reports a met streak and states its timezone', async (t) => {
  const { code, json } = await report(t, { health: cleanHealth(), workarounds: [], verify: [{ at: '2026-12-22T09:00:00Z', room_id: 'room_ops', ok: true, entries: 3, problems: 0, file: 'x' }] });
  assert.equal(code, 0);
  assert.equal(json.timezone, 'UTC');
  assert.deepEqual(json.window, { from: '2026-11-25T00:00:00.000Z', to: NOW.toISOString(), days: 30 });
  assert.equal(json.days.length, 30);
  assert.equal(json.days.at(-1).day, '2026-12-24');
  assert.equal(json.outage.outage_minutes, 0);
  assert.equal(json.outage.unknown_minutes, 0);
  assert.equal(json.streak.met, true);
  assert.equal(json.workarounds.count, 0);
  assert.equal(json.verify.pass_rate, 1);
  assert.equal(json.mention_to_reply.median_seconds, UNKNOWN, 'no replies is not a zero-second median');
});

test('metrics: samples a few seconds off the 5-minute mark still cover the day', async (t) => {
  const health = [];
  for (let i = 0, ms = at('2026-11-20T00:00:00Z').getTime(); ms <= NOW.getTime(); i += 1, ms += 5 * MIN) {
    health.push({ at: new Date(ms + (i * 137) % 4000).toISOString(), ok: true, failing: [] });
  }
  const days = summarizeHealth(health, { start: at('2026-12-01T00:00:00Z'), end: NOW });
  assert.equal(days.get('2026-12-10').unknownMinutes, 0);
  assert.equal(days.get('2026-12-10').upMinutes, 1440);
  const { json } = await report(t, { health, workarounds: [], verify: [] });
  assert.equal(json.streak.met, true);
});

test('metrics: a missing or unreadable verify log makes days unknown; a week without a run does not', async (t) => {
  const base = { health: cleanHealth(), workarounds: [] };
  assert.equal((await report(t, base)).json.streak.days, UNKNOWN);
  assert.equal((await report(t, { ...base, verify: [{ at: 'not a time' }] })).json.streak.days, UNKNOWN);
  assert.equal((await report(t, { ...base, verify: [] })).json.streak.met, true);
});

test('metrics: a malformed health record makes outage duration unknown while retaining known failing samples', async (t) => {
  const health = [...cleanHealth(), { at: 'invalid' }, { at: '2026-12-24T10:01:00Z', ok: false, failing: ['relay_health'] }];
  const { json } = await report(t, { health, workarounds: [], verify: [] });
  assert.equal(json.outage.outage_minutes, UNKNOWN);
  assert.equal(json.outage.failing_samples, 1);
  assert.equal(json.days.at(-1).status, 'dirty');
  assert.equal(json.days.at(-2).status, UNKNOWN);
});

test('metrics: missing logs give unknown, never zero or clean', async (t) => {
  const { json, text } = await report(t);
  assert.equal(json.outage.outage_minutes, UNKNOWN);
  assert.equal(json.workarounds.count, UNKNOWN);
  assert.equal(json.verify.pass_rate, UNKNOWN);
  assert.equal(json.streak.days, UNKNOWN);
  assert.equal(json.streak.met, UNKNOWN);
  assert.ok(json.days.every((d) => d.status === UNKNOWN));
  assert.ok(!text.includes('"clean"'));
  const plain = await metrics(t);
  assert.match(plain.text, /Workarounds: unknown/);
  assert.match(plain.text, /empty file/, 'says how to start the log');
});

test('metrics: a workaround, failed delivery, failed verify or failed invocation breaks the streak; a refusal does not', async (t) => {
  const base = { health: cleanHealth(), workarounds: [], verify: [] };
  const streakDays = async (options) => (await report(t, { ...base, ...options })).json.streak;
  assert.deepEqual((await streakDays({ workarounds: [{ at: '2026-12-20T10:00:00Z', note: 'used Slack' }] })).days, 3);
  assert.equal((await streakDays({ db: fakeDb({ rows: { deliveries: [{ day: '2026-12-21', state: 'dead_letter', n: 1 }] } }) })).days, 2);
  assert.equal((await streakDays({ db: fakeDb({ rows: { jobs: [{ day: '2026-12-21', state: 'rejected', n: 1 }] } }) })).days, 2);
  assert.equal((await streakDays({ db: fakeDb({ rows: { failedInvocations: [{ day: '2026-12-21', status: 'failed', n: 1 }] } }) })).days, 2);
  assert.equal((await streakDays({ verify: [{ at: '2026-12-21T09:00:00Z', room_id: 'room_ops', ok: false }] })).days, 2);
  assert.equal((await streakDays({ db: fakeDb({ rows: { failedInvocations: [{ day: '2026-12-21', status: 'refused', n: 1 }] } }) })).met, true);
});

test('metrics: --days below the streak target still looks back far enough, and totals stay inside the window', async (t) => {
  const db = fakeDb({ rows: { deliveries: [{ day: '2026-12-12', state: 'dead_letter', n: 4 }, { day: '2026-12-23', state: 'processing_failed', n: 1 }] } });
  const { json } = await report(t, { db, health: cleanHealth(), workarounds: [], args: ['--days', '3'] });
  assert.equal(json.days.length, 3);
  assert.deepEqual(json.failures.deliveries, { dead_letter: 0, processing_failed: 1, delivery_rejected: 0 });
  const ok = await report(t, { health: cleanHealth(), workarounds: [], verify: [], args: ['--days', '3'] });
  assert.equal(ok.json.streak.met, true);
});

test('metrics: days before the room existed are left out instead of shown as zero', async (t) => {
  const { json } = await report(t, { db: fakeDb({ createdAt: '2026-12-20T15:00:00Z' }), health: cleanHealth(), workarounds: [], verify: [] });
  assert.equal(json.days[0].day, '2026-12-20');
  assert.equal(json.streak.days, 4);
  assert.equal(json.streak.stopped_by, 'room_created');
  assert.equal(json.streak.met, false);
  assert.deepEqual(json.verify.weeks.map((w) => w.from), ['2026-12-18']);
});

test('metrics: aggregates messages, invocations, medians and holds', async (t) => {
  const db = fakeDb({ rows: {
    messages: [{ day: '2026-12-23', conversation: 4, reports: 7 }],
    invocations: [{ day: '2026-12-23', decided_by: 'mention', status: 'completed', n: 2 }, { day: '2026-12-24', decided_by: 'assignee', status: 'failed', n: 1 }],
    reply: { n: 2, median_seconds: 90 },
    holds: [{ status: 'consumed', n: 1 }, { status: 'expired', n: 2 }],
    approval: { n: 1, median_seconds: 3700 },
  } });
  const { json } = await report(t, { db, args: ['--days', '2'] });
  assert.deepEqual(json.messages, { conversation: 4, reports: 7 });
  assert.deepEqual(json.invocations, { total: 3, by_decided_by: { mention: 2, assignee: 1 }, by_status: { completed: 2, failed: 1 } });
  assert.deepEqual(json.days[0].invocations, [{ decided_by: 'mention', status: 'completed', n: 2 }]);
  assert.deepEqual(json.mention_to_reply, { replies: 2, median_seconds: 90 });
  assert.deepEqual(json.holds, { approved: 1, median_approval_seconds: 3700, expired: 2, cancelled: 0, pending: 0 });
  const plain = await metrics(t, { db, args: ['--days', '2'] });
  assert.match(plain.text, /Mention to reply: median 1m 30s \(2 replies\)/);
  assert.match(plain.text, /Hold approval: median 1h 1m \(1 approved\)/);
  assert.match(plain.text, /relay-wide/);
  assert.match(plain.text, /UTC/);
});

test('metrics: a database error leaves database figures unknown, exits 1, hides the message, and closes', async (t) => {
  const fail = Object.assign(new Error('login failed for private-dsn-text'), { code: '28P01' });
  const db = fakeDb({ fail });
  const { code, json, text } = await report(t, { db, health: cleanHealth(), workarounds: [] });
  assert.equal(code, 1);
  assert.equal(json.database.ok, false);
  assert.equal(json.database.code, '28P01');
  assert.equal(json.messages, UNKNOWN);
  assert.equal(json.failures, UNKNOWN);
  assert.equal(json.streak.days, UNKNOWN);
  assert.equal(json.outage.outage_minutes, 0, 'the health log still counts');
  assert.ok(!text.includes('private-dsn-text'));
  assert.ok(db.isClosed());
  const plain = await metrics(t, { db });
  assert.match(plain.text, /Messages: unknown/);
});

test('metrics: usage errors exit 2 and an unknown room is refused, not reported as all zeros', async (t) => {
  const run = (argv, extra = {}) => runOpsMetrics(argv, { env: {}, now: () => NOW, openDatabase: fakeDb().open, out: () => {}, ...extra });
  const usage = { exitCode: 2, message: /usage: sigil ops metrics/ };
  await assert.rejects(run(['--database-url', 'x']), usage);
  await assert.rejects(run(['--room', 'r']), usage);
  for (const bad of ['0', '1.5', 'x', '-1', '367']) await assert.rejects(run(['--room', 'r', '--database-url', 'x', `--days=${bad}`]), usage);
  await assert.rejects(run(['--room', 'r', '--nope']), usage);
  await assert.rejects(metrics(t, { db: fakeDb({ room: false }) }), { exitCode: 1, message: /no room room_ops/ });
});

test('metrics: --service-config supplies SIGIL_DATABASE_URL from its secrets', async (t) => {
  const dir = tmp(t);
  const secrets = path.join(dir, 'secrets.env');
  fs.writeFileSync(secrets, 'SIGIL_DATABASE_URL=postgres://from-config/db\n', { mode: 0o600 });
  const config = path.join(dir, 'service.json');
  fs.writeFileSync(config, JSON.stringify({ secrets: { env_files: [secrets] } }));
  let opened;
  const db = fakeDb();
  const env = {};
  await runOpsMetrics(['--room', 'room_ops', '--service-config', config, '--json'], { env, now: () => NOW, openDatabase: (url) => { opened = url; return db.open(); }, out: () => {} });
  assert.equal(opened, 'postgres://from-config/db');
});

test('workaround appends one JSON line per note and survives a file without a final newline', (t) => {
  const file = path.join(tmp(t), 'nested', 'w.jsonl');
  const lines = [];
  const run = (note) => runOpsWorkaround(['--note', note, '--workarounds', file], { now: () => NOW, out: (l) => lines.push(l) });
  assert.equal(run('  merged by hand\nrelay was down '), 0);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').trimEnd());
  run('second');
  const log = readJsonl(file, () => true);
  assert.equal(log.invalidLines, 0);
  assert.deepEqual(log.records, [{ at: NOW.toISOString(), note: 'merged by hand\nrelay was down' }, { at: NOW.toISOString(), note: 'second' }]);
  assert.match(lines[0], /recorded/);
  assert.throws(() => run('   '), { exitCode: 2 });
  assert.throws(() => runOpsWorkaround([], {}), { exitCode: 2 });
});

const snapshot = (out) => JSON.parse(fs.readFileSync(path.join(out, 'ops-metrics-room_ops-2026-12-24.json'), 'utf8'));
const down = () => fakeDb({ fail: Object.assign(new Error('down'), { code: 'ECONNREFUSED' }) });

test('metrics: --out-dir writes one dated JSON snapshot per UTC day and a rerun replaces it', async (t) => {
  const out = path.join(tmp(t), 'nested', 'snapshots');
  const first = await report(t, { args: ['--out-dir', out] });
  assert.equal(first.code, 0);
  assert.deepEqual(snapshot(out), first.json, 'stdout stays one JSON document');
  const second = await metrics(t, { db: fakeDb({ rows: { messages: [{ day: '2026-12-23', conversation: 2, reports: 1 }] } }), args: ['--out-dir', out] });
  assert.match(second.text, /Snapshot written: .*ops-metrics-room_ops-2026-12-24\.json/);
  assert.deepEqual(snapshot(out).messages, { conversation: 2, reports: 1 });
  assert.equal(fs.readdirSync(out).length, 1);
});

test('metrics: a database failure records unknown for a new day but never replaces that day\'s snapshot', async (t) => {
  const out = tmp(t);
  const failed = await metrics(t, { db: down(), args: ['--out-dir', out] });
  assert.equal(failed.code, 1);
  assert.equal(snapshot(out).messages, UNKNOWN);
  await metrics(t, { args: ['--out-dir', out] });
  assert.equal(snapshot(out).database.ok, true);
  const again = await metrics(t, { db: down(), args: ['--out-dir', out] });
  assert.equal(again.code, 1);
  assert.match(again.text, /Snapshot kept/);
  assert.equal(snapshot(out).database.ok, true);
});

test('metrics: an unknown room writes no snapshot', async (t) => {
  const out = tmp(t);
  await assert.rejects(metrics(t, { db: fakeDb({ room: false }), args: ['--out-dir', out] }), { exitCode: 1 });
  assert.deepEqual(fs.readdirSync(out), []);
});
