// Issue #435: `sigil health check`, meant to run every few minutes from the
// host's scheduler. It checks the relay's /v1/health, optional public URLs,
// new dead letters, the relay_jobs backlog, dropped agent streams and the age
// of the last backup.
//
// Alerts go to one webhook (plain text for ntfy-style services, or Slack or
// Discord JSON) when a check starts failing, again every --realert-minutes
// while it stays failing, and once when it recovers. A state file keeps that
// from repeating every run. When every check passes it pings a heartbeat URL,
// so an outside dead-man's-switch service (healthchecks.io or similar) raises
// the alarm when this machine, its network or the scheduler stops altogether:
// the one failure a check running on the host cannot report itself.
//
// Each run also appends { at, ok, failing } to a history file (issue #433), the
// record that outage minutes are counted from.
//
// Webhook and heartbeat URLs are secrets; they are read from environment
// variables named by flags, and never printed.
import { parseArgs } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { loadServiceConfigFile } from './service-config.mjs';
import { loadServiceSecrets } from './service-runner.mjs';
import { writeFileAtomicSync } from '../relay/v1/atomic-write.mjs';
import { DEFAULT_STATUS_FILE } from './backup-command.mjs';
import { isExactLoopbackHost } from '../contracts/v1/loopback-host.mjs';

export const HEALTH_USAGE = `usage: sigil health check [--service-config path] [--relay-url url] [--database-url url] [--public-url url]...
  [--backup-status path] [--max-backup-age-hours 36] [--max-job-backlog 50] [--max-job-age-minutes 15]
  [--max-stream-disconnects 10]
  [--alert-webhook-env SIGIL_ALERT_WEBHOOK_URL] [--alert-format text|slack|discord] [--heartbeat-url-env SIGIL_HEARTBEAT_URL]
  [--state path] [--history path] [--realert-minutes 60] [--json]
Exit 0: every check passed. Exit 1: at least one check failed. Exit 2: usage.`;

export const DEFAULT_HEALTH_STATE = path.join('.sigil', 'health-state.json');
// Written beside the state file unless --history names another path.
export const HEALTH_HISTORY_NAME = 'health-history.jsonl';
const DEFAULT_RELAY_PORT = 8791;
const REQUEST_TIMEOUT_MS = 8000;

function usageError(message) {
  return Object.assign(new Error(`${message}\n${HEALTH_USAGE}`), { exitCode: 2 });
}

function positiveNumber(value, fallback, flag) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw usageError(`${flag} must be a positive number`);
  return n;
}

function secretUrl(env, name, label) {
  const raw = env[name];
  if (!raw) return null;
  let url;
  try { url = new URL(raw); } catch { throw usageError(`${label} in ${name} is not a URL`); }
  if (url.protocol !== 'https:' && !isExactLoopbackHost(url.hostname)) throw usageError(`${label} in ${name} must use https`);
  return url.toString();
}

async function timedFetch(fetchImpl, url, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  timer.unref?.();
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal, redirect: init.redirect ?? 'manual' });
  } finally {
    clearTimeout(timer);
  }
}

const describeError = (error) => (error.name === 'AbortError' ? 'timed out' : (error.cause?.code ?? error.code ?? 'unreachable'));

export async function checkRelayHealth(relayUrl, { fetchImpl = globalThis.fetch } = {}) {
  try {
    const response = await timedFetch(fetchImpl, new URL('/v1/health', relayUrl).toString());
    let body = {};
    try { body = await response.json(); } catch { /* not json */ }
    if (response.status === 200 && body.status === 'ok') return { name: 'relay_health', ok: true, detail: body.db ? `ok, database ${body.db}` : 'ok', streams: body.streams };
    return { name: 'relay_health', ok: false, detail: `HTTP ${response.status}${body.db ? `, database ${body.db}` : ''}`, streams: body.streams };
  } catch (error) {
    return { name: 'relay_health', ok: false, detail: `relay ${describeError(error)}` };
  }
}

export async function checkPublicUrl(url, index, { fetchImpl = globalThis.fetch } = {}) {
  const name = `public_url_${index + 1}`;
  try {
    const response = await timedFetch(fetchImpl, url, { method: 'GET' });
    // A sign-in redirect or an access page still proves the site and tunnel answer.
    if (response.status < 500) return { name, ok: true, detail: `HTTP ${response.status}` };
    return { name, ok: false, detail: `HTTP ${response.status}` };
  } catch (error) {
    return { name, ok: false, detail: describeError(error) };
  }
}

/** Database checks. `query(sql, params)` returns { rows }. */
export async function checkDatabase(query, { since, now, maxJobBacklog, maxJobAgeMinutes }) {
  const results = [];
  const deadDeliveries = Number((await query(
    `SELECT count(*)::int AS n FROM deliveries WHERE state = 'dead_letter' AND updated_at > $1`, [since],
  )).rows[0].n);
  results.push({ name: 'dead_letter_deliveries', ok: deadDeliveries === 0, detail: deadDeliveries ? `${deadDeliveries} new dead-letter deliveries` : 'none new' });
  const deadJobs = Number((await query(
    `SELECT count(*)::int AS n FROM relay_jobs WHERE state = 'dead_letter' AND updated_at > $1`, [since],
  )).rows[0].n);
  results.push({ name: 'dead_letter_jobs', ok: deadJobs === 0, detail: deadJobs ? `${deadJobs} new dead-letter relay jobs` : 'none new' });
  const backlog = (await query(
    `SELECT count(*)::int AS n, min(created_at) AS oldest FROM relay_jobs WHERE state IN ('pending', 'processing')`, [],
  )).rows[0];
  const count = Number(backlog.n);
  const ageMinutes = backlog.oldest ? Math.floor((now.getTime() - new Date(backlog.oldest).getTime()) / 60000) : 0;
  const ok = count <= maxJobBacklog && ageMinutes <= maxJobAgeMinutes;
  results.push({ name: 'relay_job_backlog', ok, detail: count ? `${count} open, oldest ${ageMinutes} min` : 'empty' });
  return results;
}

/**
 * Agent streams dropped since the last run. The relay reports totals since it
 * started, so a changed `since` means a restart and the total is the delta.
 * Null when the relay reports none (it is down, or older than this check).
 */
export function checkStreamDisconnects(current, previous, { max }) {
  if (!current) return null;
  const name = 'stream_disconnects';
  if (!previous) return { name, ok: true, detail: 'baseline recorded' };
  const dropped = current.since === previous.since ? current.agent - previous.agent : current.agent;
  return { name, ok: dropped <= max, detail: `${dropped} since the last run` };
}

export function checkBackupStatus(statusPath, { now, maxAgeHours, required, readFile = (p) => fs.readFileSync(p, 'utf8') }) {
  let status;
  try { status = JSON.parse(readFile(statusPath)); } catch (error) {
    if (!required && error.code === 'ENOENT') return null;
    return { name: 'backup_age', ok: false, detail: 'no backup status file' };
  }
  if (!status.last_success_at) return { name: 'backup_age', ok: false, detail: 'no successful backup recorded' };
  const hours = (now.getTime() - new Date(status.last_success_at).getTime()) / 3_600_000;
  if (hours > maxAgeHours) return { name: 'backup_age', ok: false, detail: `last good backup ${Math.floor(hours)} h ago` };
  const failedSince = status.last_failure_at && status.last_failure_at > status.last_success_at;
  const retried = Number.isInteger(status.retries) && status.retries > 0 ? `, after ${status.retries} dropped database connection(s)` : '';
  return { name: 'backup_age', ok: !failedSince, detail: failedSince ? 'the latest backup run failed' : `last good backup ${Math.floor(hours)} h ago${retried}` };
}

const LABELS = {
  relay_health: 'Relay health',
  dead_letter_deliveries: 'Dead-letter deliveries',
  dead_letter_jobs: 'Dead-letter relay jobs',
  relay_job_backlog: 'Relay job backlog',
  stream_disconnects: 'Agent stream disconnects',
  backup_age: 'Backups',
  database: 'Database checks',
};
const labelFor = (name) => LABELS[name] ?? name.replace(/^public_url_/, 'Public URL ');

/** Decides which alert lines to send and the next state. Pure. */
export function planAlerts(results, previous = {}, { now, realertMinutes }) {
  const failing = {};
  const lines = [];
  const before = previous.failing ?? {};
  for (const result of results) {
    if (result.ok) {
      if (before[result.name]) lines.push(`RESOLVED ${labelFor(result.name)}: ${result.detail}`);
      continue;
    }
    const prior = before[result.name];
    const due = !prior || (now.getTime() - new Date(prior.last_alert_at).getTime()) >= realertMinutes * 60000;
    failing[result.name] = { since: prior?.since ?? now.toISOString(), last_alert_at: due ? now.toISOString() : prior.last_alert_at };
    if (due) lines.push(`${prior ? 'STILL FAILING' : 'FAILING'} ${labelFor(result.name)}: ${result.detail}`);
  }
  return { lines, state: { last_run_at: now.toISOString(), failing } };
}

export function alertRequest(lines, format) {
  const text = `Sigil health check\n${lines.join('\n')}`;
  if (format === 'slack') return { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) };
  if (format === 'discord') return { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: text }) };
  return { headers: { 'content-type': 'text/plain; charset=utf-8', title: 'Sigil health check' }, body: lines.join('\n') };
}

/** Appends one history line. Never throws: the history must not cost an alert or change the exit code. */
export function appendHealthHistory(historyPath, results, { now }) {
  const failing = results.filter((r) => !r.ok).map((r) => r.name);
  try {
    fs.mkdirSync(path.dirname(historyPath), { recursive: true });
    fs.appendFileSync(historyPath, `${JSON.stringify({ at: now.toISOString(), ok: failing.length === 0, failing })}\n`);
    return 'recorded';
  } catch (error) {
    return `failed (${error.code ?? 'error'})`;
  }
}

async function defaultQueryFactory(databaseUrl) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5000 });
  return { query: (sql, params) => pool.query(sql, params), close: () => pool.end() };
}

export async function runHealthCheck(argv, { env = process.env, now = () => new Date(), fetchImpl = globalThis.fetch, openDatabase = defaultQueryFactory, out = console.log } = {}) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        'service-config': { type: 'string' },
        'relay-url': { type: 'string' },
        'database-url': { type: 'string' },
        'public-url': { type: 'string', multiple: true },
        'backup-status': { type: 'string' },
        'max-backup-age-hours': { type: 'string' },
        'max-job-backlog': { type: 'string' },
        'max-job-age-minutes': { type: 'string' },
        'max-stream-disconnects': { type: 'string' },
        'alert-webhook-env': { type: 'string' },
        'alert-format': { type: 'string' },
        'heartbeat-url-env': { type: 'string' },
        state: { type: 'string' },
        history: { type: 'string' },
        'realert-minutes': { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    }));
  } catch (error) {
    throw usageError(error.message);
  }
  let relayPort = DEFAULT_RELAY_PORT;
  if (values['service-config']) {
    const config = loadServiceConfigFile(values['service-config']);
    if (config.secrets) loadServiceSecrets({ ...config.secrets, required: [] }, { env });
    if (Number.isInteger(config.relay?.port)) relayPort = config.relay.port;
  }
  const format = values['alert-format'] ?? env.SIGIL_ALERT_FORMAT ?? 'text';
  if (!['text', 'slack', 'discord'].includes(format)) throw usageError('--alert-format must be text, slack or discord');
  const webhookUrl = secretUrl(env, values['alert-webhook-env'] ?? 'SIGIL_ALERT_WEBHOOK_URL', 'alert webhook');
  const heartbeatUrl = secretUrl(env, values['heartbeat-url-env'] ?? 'SIGIL_HEARTBEAT_URL', 'heartbeat URL');
  const relayUrl = values['relay-url'] ?? `http://127.0.0.1:${relayPort}`;
  const databaseUrl = values['database-url'] ?? env.SIGIL_DATABASE_URL;
  const publicUrls = values['public-url'] ?? (env.SIGIL_HEALTH_PUBLIC_URLS ? env.SIGIL_HEALTH_PUBLIC_URLS.split(',').map((s) => s.trim()).filter(Boolean) : []);
  const statePath = values.state ?? DEFAULT_HEALTH_STATE;
  const historyPath = values.history ?? path.join(path.dirname(statePath), HEALTH_HISTORY_NAME);
  const realertMinutes = positiveNumber(values['realert-minutes'], 60, '--realert-minutes');
  const maxJobBacklog = positiveNumber(values['max-job-backlog'], 50, '--max-job-backlog');
  const maxJobAgeMinutes = positiveNumber(values['max-job-age-minutes'], 15, '--max-job-age-minutes');
  const maxStreamDisconnects = positiveNumber(values['max-stream-disconnects'], 10, '--max-stream-disconnects');
  const maxBackupAgeHours = positiveNumber(values['max-backup-age-hours'], 36, '--max-backup-age-hours');

  const at = now();
  let previous = {};
  try { previous = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { /* first run */ }
  const since = previous.last_run_at ? new Date(previous.last_run_at) : new Date(at.getTime() - 60 * 60000);

  const { streams, ...relayHealth } = await checkRelayHealth(relayUrl, { fetchImpl });
  const results = [relayHealth];
  const streamCheck = checkStreamDisconnects(streams, previous.streams, { max: maxStreamDisconnects });
  if (streamCheck) results.push(streamCheck);
  for (const [index, url] of publicUrls.entries()) results.push(await checkPublicUrl(url, index, { fetchImpl }));
  if (databaseUrl) {
    let db;
    try {
      db = await openDatabase(databaseUrl);
      results.push(...await checkDatabase(db.query, { since, now: at, maxJobBacklog, maxJobAgeMinutes }));
    } catch (error) {
      results.push({ name: 'database', ok: false, detail: `could not run database checks (${error.code ?? 'error'})` });
    } finally {
      await db?.close?.().catch(() => {});
    }
  }
  const backup = checkBackupStatus(values['backup-status'] ?? DEFAULT_STATUS_FILE, { now: at, maxAgeHours: maxBackupAgeHours, required: Boolean(values['backup-status']) });
  if (backup) results.push(backup);
  // Before any alert is sent, so a lost alert or an interrupted run still leaves its line.
  const history = appendHealthHistory(historyPath, results, { now: at });

  const plan = planAlerts(results, previous, { now: at, realertMinutes });
  const delivery = { alert: plan.lines.length ? (webhookUrl ? 'pending' : 'no webhook set') : 'none', heartbeat: 'skipped' };
  if (plan.lines.length && webhookUrl) {
    try {
      const response = await timedFetch(fetchImpl, webhookUrl, { method: 'POST', ...alertRequest(plan.lines, format), redirect: 'follow' });
      delivery.alert = response.ok ? 'sent' : `failed (HTTP ${response.status})`;
    } catch (error) {
      delivery.alert = `failed (${describeError(error)})`;
    }
  }
  const allOk = results.every((r) => r.ok);
  if (allOk && heartbeatUrl) {
    try {
      const response = await timedFetch(fetchImpl, heartbeatUrl, { method: 'GET', redirect: 'follow' });
      delivery.heartbeat = response.ok ? 'sent' : `failed (HTTP ${response.status})`;
    } catch (error) {
      delivery.heartbeat = `failed (${describeError(error)})`;
    }
  }
  // When an alert could not be delivered, keep the old state: the next run
  // looks at the same window again and retries the same alert.
  const alertLost = plan.lines.length && webhookUrl && delivery.alert !== 'sent';
  if (!alertLost) {
    fs.mkdirSync(path.dirname(path.resolve(statePath)), { recursive: true });
    writeFileAtomicSync(statePath, `${JSON.stringify({ ...plan.state, streams: streams ?? previous.streams }, null, 2)}\n`);
  }

  if (values.json) out(JSON.stringify({ ok: allOk, checks: results, alert: delivery.alert, heartbeat: delivery.heartbeat, history }));
  else {
    for (const r of results) out(`${r.ok ? 'ok  ' : 'FAIL'} ${labelFor(r.name)}: ${r.detail}`);
    if (history !== 'recorded') out(`history: ${history}`);
    out(`alert: ${delivery.alert}; heartbeat: ${delivery.heartbeat}`);
  }
  return allOk ? 0 : 1;
}
