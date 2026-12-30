// Issue #433: `sigil ops metrics`, the 30-day daily-use report for one room,
// and `sigil ops workaround`, which records a time we went around Sigil.
//
// Room figures come from PostgreSQL over a read-only session. Outages, verify
// runs and workarounds come from append-only JSONL logs on this host. A figure
// whose source is missing or has a hole in it is "unknown", never 0 and never
// clean. Days are UTC days, in SQL and here.
import { parseArgs } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { loadServiceConfigFile } from './service-config.mjs';
import { loadServiceSecrets } from './service-runner.mjs';
import { writeFileAtomicSync } from '../relay/v1/atomic-write.mjs';

export const OPS_METRICS_USAGE = `usage: sigil ops metrics --room <room_id> [--days 30] [--service-config path] [--database-url url]
  [--health-history path] [--workarounds path] [--verify-log path] [--out-dir dir] [--json]
--out-dir also writes the report as JSON to <dir>/ops-metrics-<room_id>-<UTC date>.json.
Exit 0: report printed. Exit 1: the database could not be read, or there is no such room. Exit 2: usage.`;
export const OPS_WORKAROUND_USAGE = 'usage: sigil ops workaround --note "<text>" [--workarounds path]';

export const DEFAULT_HEALTH_HISTORY = path.join('.sigil', 'health-history.jsonl');
export const DEFAULT_WORKAROUNDS_LOG = path.join('.sigil', 'workarounds.jsonl');
export const DEFAULT_VERIFY_LOG = path.join('.sigil', 'room-verify.jsonl');

export const UNKNOWN = 'unknown';
export const STREAK_TARGET_DAYS = 14;
// The health check runs every 5 minutes. Two missed runs are tolerated; after
// that nobody knows what happened between the samples.
export const MAX_HEALTH_GAP_MINUTES = 15;
const MAX_DAYS = 366;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

const INCIDENT_DEFINITION = 'An incident day has a failing health check, a failed or dead-letter delivery in the room, a dead-letter or rejected relay job (relay-wide), a failed invocation, or a failed verify. Refused invocations are not incidents. A day with any health gap or an unreadable source is unknown. A week without a verify run does not affect the streak, as long as the verify log exists.';

const usageError = (message, usage) => Object.assign(new Error(`${message}\n${usage}`), { exitCode: 2 });
const parse = (argv, options, usage) => {
  try { return parseArgs({ args: argv, allowPositionals: false, options }).values; } catch (error) { throw usageError(error.message, usage); }
};

const dayKey = (value) => new Date(value).toISOString().slice(0, 10);
const dayStart = (value) => new Date(`${dayKey(value)}T00:00:00.000Z`);
const round1 = (n) => Math.round(n * 10) / 10;

function dayKeys(start, end) {
  const keys = [];
  for (let ms = dayStart(start).getTime(); ms <= end.getTime(); ms += DAY_MS) keys.push(dayKey(ms));
  return keys;
}

const isTime = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const isHealthRecord = (r) => isTime(r.at) && typeof r.ok === 'boolean';
const isVerifyRecord = (r) => isTime(r.at) && typeof r.ok === 'boolean' && typeof r.room_id === 'string';
const isWorkaroundRecord = (r) => isTime(r.at) && typeof r.note === 'string';
const inWindow = (r, { start, end }) => Date.parse(r.at) >= start.getTime() && Date.parse(r.at) <= end.getTime();

/** Reads a JSONL log. A missing file is not an empty one, so `found` says which. */
export function readJsonl(filePath, isValid) {
  let text;
  try { text = fs.readFileSync(filePath, 'utf8'); } catch (error) {
    return { found: false, reason: error.code === 'ENOENT' ? 'missing' : `unreadable (${error.code ?? 'error'})`, records: [], invalidLines: 0 };
  }
  const records = [];
  let invalidLines = 0;
  for (const line of text.replace(/^\uFEFF/, '').split('\n')) {
    if (!line.trim()) continue;
    let record = null;
    try { record = JSON.parse(line); } catch { /* counted below */ }
    if (record && typeof record === 'object' && isValid(record)) records.push(record);
    else invalidLines += 1;
  }
  return { found: true, reason: null, records, invalidLines };
}

// The health check also fails for a stale backup, a backlog or a dead letter.
// Sigil still answers then, so those minutes are not an outage.
const isOutageCheck = (name) => name === 'relay_health' || name === 'database' || name.startsWith('public_url_');
function healthKind({ ok, failing }) {
  if (ok) return 'upMinutes';
  if (!Array.isArray(failing) || failing.length === 0) return 'outageMinutes';
  return failing.some((name) => isOutageCheck(String(name))) ? 'outageMinutes' : 'otherFailingMinutes';
}

/**
 * Splits every minute from `start` (a UTC midnight) to `end` into up, outage,
 * other failing check, or unknown. The time between two samples takes the
 * earlier sample's result, unless they are more than `maxGapMinutes` apart:
 * then all of it is unknown, as is the time before the first sample.
 * Returns a Map of day to minutes.
 */
export function summarizeHealth(records, { start, end, maxGapMinutes = MAX_HEALTH_GAP_MINUTES, canEstimate = true }) {
  // Whole milliseconds until the end: summing fractional minutes would leave a
  // residue, and a fully covered day would then count as having a gap.
  const days = new Map(dayKeys(start, end).map((day) => {
    const from = Date.parse(`${day}T00:00:00.000Z`);
    const ms = Math.min(from + DAY_MS, end.getTime()) - from;
    return [day, { upMinutes: 0, outageMinutes: 0, otherFailingMinutes: 0, unknownMinutes: ms, failingSamples: 0 }];
  }));
  const samples = records
    .map((r) => ({ ms: Date.parse(r.at), kind: healthKind(r) }))
    .filter((s) => s.ms <= end.getTime())
    .sort((a, b) => a.ms - b.ms);
  for (const [i, sample] of samples.entries()) {
    const sampleDay = days.get(dayKey(sample.ms));
    if (sampleDay && sample.kind !== 'upMinutes') sampleDay.failingSamples += 1;
    const until = samples[i + 1]?.ms ?? end.getTime();
    if (!canEstimate || until - sample.ms > maxGapMinutes * MINUTE_MS) continue;
    let from = Math.max(sample.ms, start.getTime());
    while (from < until) {
      const to = Math.min(until, dayStart(from).getTime() + DAY_MS);
      const day = days.get(dayKey(from));
      day[sample.kind] += to - from;
      day.unknownMinutes -= to - from;
      from = to;
    }
  }
  for (const day of days.values()) {
    for (const key of ['upMinutes', 'outageMinutes', 'otherFailingMinutes', 'unknownMinutes']) day[key] /= MINUTE_MS;
  }
  return days;
}

/** Pass rate over runs, plus whole 7-day blocks ending today so a missed week shows. */
export function summarizeVerify(log, { roomId, start, end, notBefore = start }) {
  const complete = log.found && log.invalidLines === 0;
  const runs = log.records.filter((r) => r.room_id === roomId && inWindow(r, { start, end }));
  const passed = runs.filter((r) => r.ok).length;
  const weeks = [];
  const today = dayStart(end).getTime();
  for (let from = today - 6 * DAY_MS; from >= dayStart(start).getTime(); from -= 7 * DAY_MS) {
    const week = { from: dayKey(from), to: dayKey(from + 6 * DAY_MS) };
    if (week.to < dayKey(notBefore)) break;
    const inWeek = runs.filter((r) => dayKey(r.at) >= week.from && dayKey(r.at) <= week.to);
    const weekPassed = inWeek.filter((r) => r.ok).length;
    weeks.unshift({
      ...week,
      runs: complete ? inWeek.length : UNKNOWN,
      passed: complete ? weekPassed : UNKNOWN,
      status: weekPassed < inWeek.length ? 'fail' : complete && inWeek.length ? 'pass' : UNKNOWN,
    });
  }
  return {
    runs: complete ? runs.length : UNKNOWN,
    passed: complete ? passed : UNKNOWN,
    pass_rate: complete && runs.length ? passed / runs.length : UNKNOWN,
    weeks,
    failed_days: runs.filter((r) => !r.ok).map((r) => dayKey(r.at)),
  };
}

/** An unreadable line may be a workaround on any day, so it makes the count unknown. */
export function summarizeWorkarounds(log, { start, end }) {
  const known = log.found && log.invalidLines === 0;
  const notes = log.records.filter((r) => inWindow(r, { start, end }))
    .map((r) => ({ at: new Date(r.at).toISOString(), note: r.note }))
    .sort((a, b) => a.at.localeCompare(b.at));
  return { count: known ? notes.length : UNKNOWN, notes };
}

/**
 * Current run of clean days. `days` is oldest first and ends with today:
 * [{ day, status: 'clean' | 'dirty' | 'unknown' }]. Today is not over, so it can
 * break the streak but not extend it. `stoppedAtStart` names why the list
 * starts where it does.
 */
export function cleanStreak(days, { stoppedAtStart = 'window_start', target = STREAK_TARGET_DAYS } = {}) {
  let count = 0;
  let stop = null;
  const today = days.at(-1);
  if (today?.status === 'dirty') stop = today;
  for (let i = days.length - 2; i >= 0 && !stop; i -= 1) {
    if (days[i].status === 'clean') count += 1;
    else stop = days[i];
  }
  const unknown = stop?.status === UNKNOWN;
  return {
    days: unknown && count === 0 ? UNKNOWN : count,
    at_least: unknown && count > 0,
    stopped_by: stop ? (unknown ? UNKNOWN : 'incident') : stoppedAtStart,
    stopped_on: stop?.day ?? null,
    target,
    met: count >= target ? true : unknown ? UNKNOWN : false,
  };
}

const DAY_SQL = (column) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD')`;

/**
 * Every database figure for one room. `query(sql, params)` returns { rows }.
 * Failure rows start at `failuresSince`, which may be before the window, because
 * the streak looks back further than a short window. Returns null when there is
 * no such room, so a mistyped id is not reported as a quiet room.
 */
export async function queryRoomMetrics(query, { roomId, start, end, failuresSince = start }) {
  const room = (await query('SELECT name, created_at FROM rooms WHERE conversation_id = $1', [roomId])).rows[0];
  if (!room) return null;
  const window = [start.toISOString(), end.toISOString()];
  const failureWindow = [failuresSince.toISOString(), end.toISOString()];
  const rows = async (sql, params) => (await query(sql, params)).rows;

  const messages = await rows(
    `SELECT ${DAY_SQL('created_at')} AS day,
            count(*) FILTER (WHERE NOT report_post)::int AS conversation,
            count(*) FILTER (WHERE report_post)::int AS reports
       FROM envelopes
      WHERE conversation_id = $1 AND message_type = 'room.message' AND room_seq IS NOT NULL
        AND created_at >= $2 AND created_at <= $3
      GROUP BY 1`, [roomId, ...window]);
  const invocations = await rows(
    `SELECT ${DAY_SQL('created_at')} AS day, decided_by, status, count(*)::int AS n
       FROM room_invocations
      WHERE room_id = $1 AND created_at >= $2 AND created_at <= $3
      GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`, [roomId, ...window]);
  const reply = (await rows(
    `SELECT count(*)::int AS n,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - created_at))::float8 AS median_seconds
       FROM room_invocations
      WHERE room_id = $1 AND created_at >= $2 AND created_at <= $3
        AND decided_by = 'mention' AND status = 'completed'
        AND reply_message_id IS NOT NULL AND finished_at IS NOT NULL`, [roomId, ...window]))[0];
  // The expiry sweep may not have reached an overdue hold yet.
  const holds = await rows(
    `SELECT CASE WHEN status = 'pending' AND expires_at <= $3 THEN 'expired' ELSE status END AS status, count(*)::int AS n
       FROM approval_challenges
      WHERE conversation_id = $1 AND created_at >= $2 AND created_at <= $3
      GROUP BY 1`, [roomId, ...window]);
  const approval = (await rows(
    `SELECT count(*)::int AS n,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM consumed_at - created_at))::float8 AS median_seconds
       FROM approval_challenges
      WHERE conversation_id = $1 AND created_at >= $2 AND created_at <= $3
        AND status = 'consumed' AND consumed_at IS NOT NULL`, [roomId, ...window]))[0];
  const deliveries = await rows(
    `SELECT ${DAY_SQL('d.updated_at')} AS day, d.state, count(*)::int AS n
       FROM deliveries d JOIN envelopes e ON e.message_id = d.message_id
      WHERE e.conversation_id = $1 AND d.state IN ('dead_letter', 'processing_failed', 'delivery_rejected')
        AND d.updated_at >= $2 AND d.updated_at <= $3
      GROUP BY 1, 2`, [roomId, ...failureWindow]);
  const relayJobs = await rows(
    `SELECT ${DAY_SQL('updated_at')} AS day, state, count(*)::int AS n
       FROM relay_jobs
      WHERE state IN ('dead_letter', 'rejected') AND updated_at >= $1 AND updated_at <= $2
      GROUP BY 1, 2`, failureWindow);
  const failedInvocations = await rows(
    `SELECT ${DAY_SQL('COALESCE(finished_at, created_at)')} AS day, status, count(*)::int AS n
       FROM room_invocations
      WHERE room_id = $1 AND status IN ('failed', 'refused')
        AND COALESCE(finished_at, created_at) >= $2 AND COALESCE(finished_at, created_at) <= $3
      GROUP BY 1, 2`, [roomId, ...failureWindow]);
  return { room, messages, invocations, reply, holds, approval, deliveries, relayJobs, failedInvocations };
}

const sumBy = (rows, key, seed = {}) => rows.reduce((acc, r) => ({ ...acc, [r[key]]: (acc[r[key]] ?? 0) + r.n }), { ...seed });
const failureCounts = (db, keep) => ({
  deliveries: sumBy(db.deliveries.filter(keep), 'state', { dead_letter: 0, processing_failed: 0, delivery_rejected: 0 }),
  relay_jobs_relay_wide: sumBy(db.relayJobs.filter(keep), 'state', { dead_letter: 0, rejected: 0 }),
  invocations: sumBy(db.failedInvocations.filter(keep), 'status', { failed: 0, refused: 0 }),
});
const sumValues = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);
const incidentCount = (f) => sumValues(f.deliveries) + sumValues(f.relay_jobs_relay_wide) + f.invocations.failed;

function outageFigures(days) {
  const sum = (key) => days.reduce((total, d) => total + d[key], 0);
  const observed = sum('upMinutes') + sum('outageMinutes') + sum('otherFailingMinutes');
  const seen = observed > 0;
  return {
    outage_minutes: seen ? round1(sum('outageMinutes')) : UNKNOWN,
    other_failing_minutes: seen ? round1(sum('otherFailingMinutes')) : UNKNOWN,
    observed_minutes: round1(observed),
    unknown_minutes: round1(sum('unknownMinutes')),
    failing_samples: sum('failingSamples'),
  };
}

/** Joins the database result (null when it could not be read) and the logs. Pure. */
export function buildReport({ roomId, days, start, lookback, end, db, databaseError = null, health, verify, workarounds }) {
  const firstDay = db ? dayKey(db.room.created_at) : '';
  const healthDays = summarizeHealth(health.records, { start: lookback, end, canEstimate: health.invalidLines === 0 });
  const verifyAll = summarizeVerify(verify, { roomId, start: lookback, end });
  const workaroundsAll = summarizeWorkarounds(workarounds, { start: lookback, end });

  const allDays = dayKeys(lookback, end).filter((day) => day >= firstDay).map((day) => {
    const healthDay = healthDays.get(day);
    const outage = outageFigures([healthDay]);
    const failures = db ? failureCounts(db, (r) => r.day === day) : UNKNOWN;
    const verifyFailures = verifyAll.failed_days.filter((d) => d === day).length;
    const noted = workaroundsAll.notes.filter((n) => dayKey(n.at) === day).length;
    const dirty = outage.failing_samples > 0 || healthDay.outageMinutes > 0 || healthDay.otherFailingMinutes > 0
      || (db && incidentCount(failures) > 0) || verifyFailures > 0 || noted > 0;
    const incomplete = !db || workaroundsAll.count === UNKNOWN || verifyAll.runs === UNKNOWN || healthDay.unknownMinutes > 0;
    const message = db?.messages.find((m) => m.day === day);
    return {
      day,
      status: dirty ? 'dirty' : incomplete ? UNKNOWN : 'clean',
      messages: db ? { conversation: message?.conversation ?? 0, reports: message?.reports ?? 0 } : UNKNOWN,
      invocations: db ? db.invocations.filter((r) => r.day === day).map(({ decided_by, status, n }) => ({ decided_by, status, n })) : UNKNOWN,
      failures,
      outage_minutes: outage.outage_minutes,
      other_failing_minutes: outage.other_failing_minutes,
      unknown_minutes: outage.unknown_minutes,
      verify_failures: verifyAll.runs === UNKNOWN && verifyFailures === 0 ? UNKNOWN : verifyFailures,
      workarounds: workaroundsAll.count === UNKNOWN && noted === 0 ? UNKNOWN : noted,
    };
  });

  const from = dayKey(start);
  const shown = allDays.filter((d) => d.day >= from);
  const holds = db && sumBy(db.holds, 'status', { consumed: 0, expired: 0, cancelled: 0, pending: 0, consuming: 0 });
  const { failed_days: _omit, ...verifyFigures } = summarizeVerify(verify, { roomId, start, end, notBefore: db?.room.created_at ?? start });
  const source = (log, file) => ({ path: file, found: log.found, reason: log.reason ?? null, invalid_lines: log.invalidLines });
  return {
    room_id: roomId,
    room_name: db ? db.room.name : UNKNOWN,
    timezone: 'UTC',
    window: { from: start.toISOString(), to: end.toISOString(), days },
    database: { ok: Boolean(db), code: databaseError },
    messages: db ? { conversation: db.messages.reduce((n, m) => n + m.conversation, 0), reports: db.messages.reduce((n, m) => n + m.reports, 0) } : UNKNOWN,
    invocations: db ? { total: db.invocations.reduce((n, r) => n + r.n, 0), by_decided_by: sumBy(db.invocations, 'decided_by'), by_status: sumBy(db.invocations, 'status') } : UNKNOWN,
    mention_to_reply: db ? { replies: db.reply.n, median_seconds: db.reply.median_seconds ?? UNKNOWN } : UNKNOWN,
    failures: db ? failureCounts(db, (r) => r.day >= from) : UNKNOWN,
    holds: db ? {
      approved: holds.consumed,
      median_approval_seconds: db.approval.median_seconds ?? UNKNOWN,
      expired: holds.expired,
      cancelled: holds.cancelled,
      pending: holds.pending + holds.consuming,
    } : UNKNOWN,
    outage: outageFigures([...healthDays].filter(([day]) => day >= from).map(([, d]) => d)),
    workarounds: summarizeWorkarounds(workarounds, { start, end }),
    verify: verifyFigures,
    streak: cleanStreak(allDays, { stoppedAtStart: firstDay >= dayKey(lookback) ? 'room_created' : 'window_start' }),
    incident_definition: INCIDENT_DEFINITION,
    sources: { health_history: source(health, health.path), workarounds: source(workarounds, workarounds.path), verify_log: source(verify, verify.path) },
    days: shown,
  };
}

function duration(seconds) {
  if (seconds === UNKNOWN) return UNKNOWN;
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
const counts = (object) => Object.entries(object).map(([key, n]) => `${key} ${n}`).join(', ') || 'none';

function streakLine(streak) {
  const met = streak.met === true ? 'met' : streak.met === false ? 'not met' : UNKNOWN;
  const length = streak.days === UNKNOWN ? UNKNOWN : `${streak.at_least ? 'at least ' : ''}${streak.days} days`;
  const why = { incident: `incident or workaround on ${streak.stopped_on}`, unknown: `data missing on ${streak.stopped_on}`, room_created: 'the room is no older', window_start: 'every day looked at was clean' }[streak.stopped_by];
  return `Clean streak: ${length} (${why}); ${streak.target}-day target ${met}`;
}

export function formatReport(r) {
  const lines = [
    `Room ${r.room_id}${r.room_name === UNKNOWN ? '' : ` (${r.room_name})`}: last ${r.window.days} days to ${r.window.to}, days in ${r.timezone}`,
  ];
  if (!r.database.ok) lines.push(`Database could not be read (${r.database.code}); its figures are unknown.`);
  lines.push(r.messages === UNKNOWN ? 'Messages: unknown' : `Messages: ${r.messages.conversation} conversation, ${r.messages.reports} report posts`);
  lines.push(r.invocations === UNKNOWN ? 'Invocations: unknown' : `Invocations: ${r.invocations.total} (by decision: ${counts(r.invocations.by_decided_by)}; by status: ${counts(r.invocations.by_status)})`);
  lines.push(r.mention_to_reply === UNKNOWN ? 'Mention to reply: unknown' : `Mention to reply: median ${duration(r.mention_to_reply.median_seconds)} (${r.mention_to_reply.replies} replies)`);
  if (r.failures === UNKNOWN) lines.push('Failures: unknown');
  else {
    lines.push(`Failed deliveries: ${counts(r.failures.deliveries)}`);
    lines.push(`Failed relay jobs (relay-wide, not only this room): ${counts(r.failures.relay_jobs_relay_wide)}`);
    lines.push(`Failed invocations: ${counts(r.failures.invocations)}`);
  }
  lines.push(r.holds === UNKNOWN ? 'Hold approval: unknown'
    : `Hold approval: median ${duration(r.holds.median_approval_seconds)} (${r.holds.approved} approved); expired ${r.holds.expired}, cancelled ${r.holds.cancelled}, pending ${r.holds.pending}`);
  lines.push(`Outage: ${r.outage.outage_minutes} min; other failing checks ${r.outage.other_failing_minutes} min; no data for ${r.outage.unknown_minutes} min`);
  lines.push(`Workarounds: ${r.workarounds.count}`);
  for (const { at, note } of r.workarounds.notes) lines.push(`  ${at} ${note.replace(/\s+/g, ' ')}`);
  const rate = r.verify.pass_rate === UNKNOWN ? UNKNOWN : `${Math.round(r.verify.pass_rate * 100)}% (${r.verify.passed} of ${r.verify.runs} runs)`;
  lines.push(`Verify pass rate: ${rate}; weeks: ${r.verify.weeks.map((w) => `${w.from} ${w.status}`).join(', ') || 'no full week yet'}`);
  lines.push(streakLine(r.streak), `  ${r.incident_definition}`);
  for (const [name, s] of Object.entries(r.sources)) {
    const label = name.replaceAll('_', ' ');
    if (!s.found) lines.push(`Note: ${label} file ${s.reason}: ${s.path}${name === 'workarounds' ? '. Create an empty file there to record that none have happened.' : ''}`);
    if (s.invalid_lines) lines.push(`Note: ${label} file has ${s.invalid_lines} unreadable line(s): ${s.path}`);
  }
  lines.push('', ['day       ', 'messages', 'reports', 'invocations', 'failures', 'outage min', 'unknown min', 'workarounds', 'status'].join('  '));
  for (const d of r.days) {
    const cells = [
      [d.messages === UNKNOWN ? UNKNOWN : d.messages.conversation, 8],
      [d.messages === UNKNOWN ? UNKNOWN : d.messages.reports, 7],
      [d.invocations === UNKNOWN ? UNKNOWN : d.invocations.reduce((n, i) => n + i.n, 0), 11],
      [d.failures === UNKNOWN ? UNKNOWN : incidentCount(d.failures), 8],
      [d.outage_minutes, 10], [d.unknown_minutes, 11], [d.workarounds, 11],
    ];
    lines.push([d.day, ...cells.map(([value, width]) => String(value).padStart(width)), d.status].join('  '));
  }
  return lines;
}

/** One read-only connection: any write is refused by the server. */
export async function openReadOnlyDatabase(databaseUrl) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5000, options: '-c default_transaction_read_only=on' });
  return { query: (sql, params) => pool.query(sql, params), close: () => pool.end() };
}

/**
 * One file per room and UTC day, so a rerun replaces that day's figures. A run
 * that could not read the database never replaces a file that is already there.
 */
function writeSnapshot(dir, report) {
  const room = report.room_id.replace(/[^A-Za-z0-9._@-]/g, '_');
  const file = path.join(dir, `ops-metrics-${room}-${dayKey(report.window.to)}.json`);
  if (!report.database.ok && fs.existsSync(file)) return { file, written: false };
  writeFileAtomicSync(file, `${JSON.stringify(report)}\n`, { mode: 0o600 });
  return { file, written: true };
}

/** `sigil ops metrics`. Resolves to the exit code; usage errors throw with exitCode 2. */
export async function runOpsMetrics(argv, { env = process.env, now = () => new Date(), openDatabase = openReadOnlyDatabase, out = console.log } = {}) {
  const values = parse(argv, {
    room: { type: 'string' },
    days: { type: 'string', default: '30' },
    'service-config': { type: 'string' },
    'database-url': { type: 'string' },
    'health-history': { type: 'string', default: DEFAULT_HEALTH_HISTORY },
    workarounds: { type: 'string', default: DEFAULT_WORKAROUNDS_LOG },
    'verify-log': { type: 'string', default: DEFAULT_VERIFY_LOG },
    'out-dir': { type: 'string' },
    json: { type: 'boolean', default: false },
  }, OPS_METRICS_USAGE);
  const roomId = values.room;
  if (!roomId) throw usageError('--room is required', OPS_METRICS_USAGE);
  const days = Number(values.days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw usageError(`--days must be a whole number from 1 to ${MAX_DAYS}`, OPS_METRICS_USAGE);
  if (values['service-config']) {
    const config = loadServiceConfigFile(values['service-config']);
    if (config.secrets) loadServiceSecrets({ ...config.secrets, required: [] }, { env });
  }
  const databaseUrl = values['database-url'] ?? env.SIGIL_DATABASE_URL;
  if (!databaseUrl) throw usageError('--database-url, SIGIL_DATABASE_URL or --service-config is required', OPS_METRICS_USAGE);

  const end = now();
  const today = dayStart(end).getTime();
  const start = new Date(today - (days - 1) * DAY_MS);
  const lookback = new Date(today - Math.max(days - 1, STREAK_TARGET_DAYS) * DAY_MS);

  let db = null;
  let databaseError = null;
  let connection;
  try {
    connection = await openDatabase(databaseUrl);
    db = await queryRoomMetrics(connection.query, { roomId, start, end, failuresSince: lookback });
  } catch (error) {
    // The message can hold the connection string, so only the code is shown.
    databaseError = error.code ?? 'error';
  } finally {
    await connection?.close?.().catch(() => {});
  }
  if (!db && !databaseError) throw Object.assign(new Error(`there is no room ${roomId}`), { exitCode: 1 });

  const log = (file, isValid) => ({ ...readJsonl(file, isValid), path: file });
  const report = buildReport({
    roomId, days, start, lookback, end, db, databaseError,
    health: log(values['health-history'], isHealthRecord),
    workarounds: log(values.workarounds, isWorkaroundRecord),
    verify: log(values['verify-log'], isVerifyRecord),
  });
  const snapshot = values['out-dir'] ? writeSnapshot(values['out-dir'], report) : null;
  if (values.json) out(JSON.stringify(report));
  else {
    for (const line of formatReport(report)) out(line);
    if (snapshot) out(`${snapshot.written ? 'Snapshot written' : 'Snapshot kept (database not read)'}: ${snapshot.file}`);
  }
  return db ? 0 : 1;
}

/** `sigil ops workaround`. Appends { at, note } to the workaround log and returns 0. */
export function runOpsWorkaround(argv, { now = () => new Date(), out = console.log } = {}) {
  const values = parse(argv, { note: { type: 'string' }, workarounds: { type: 'string', default: DEFAULT_WORKAROUNDS_LOG } }, OPS_WORKAROUND_USAGE);
  const note = values.note?.trim();
  if (!note) throw usageError('--note needs some text', OPS_WORKAROUND_USAGE);
  const file = values.workarounds;
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  // A hand-edited log may not end in a newline; appending would join two records.
  let existing = '';
  try { existing = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const separator = existing && !existing.endsWith('\n') ? '\n' : '';
  const at = now().toISOString();
  fs.appendFileSync(file, `${separator}${JSON.stringify({ at, note })}\n`);
  out(`workaround recorded at ${at} in ${file}`);
  return 0;
}
