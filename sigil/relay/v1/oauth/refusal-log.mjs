// Counts what the public listener refused, and how sign-ins ended.
//
// A refusal becomes an audit row, but a flood of refusals must not become a
// flood of rows: there is one row per visitor, reason and minute, with a
// count. Rows are written on their own, never inside the login transaction,
// whose rollback would take them with it. A crash loses the current minute.
import { writeRejectionAudit } from '../rejection-audit.mjs';

// Without --trusted-proxy no visitor is known, and past `maxKeys` they are no
// longer told apart.
const UNKNOWN_VISITOR = 'ip:unknown';
const OTHER_VISITORS = 'ip:other';
const AUDITED_OUTCOMES = new Set(['invite_required', 'invite_expired']);

export function createRefusalLog({ repository, metrics = null, logger = null, now = () => new Date(), windowMs = 60_000, maxKeys = 50 } = {}) {
  let tallies = new Map();
  let since = null;
  let timer = null;

  const count = (visitor, reason) => {
    if (!timer) {
      since = now();
      timer = setTimeout(() => void flush(), windowMs);
      timer.unref();
    }
    let subject = visitor ?? UNKNOWN_VISITOR;
    if (!tallies.has(`${subject}|${reason}`) && tallies.size >= maxKeys) subject = OTHER_VISITORS;
    const key = `${subject}|${reason}`;
    tallies.set(key, { subject, reason, count: (tallies.get(key)?.count ?? 0) + 1 });
  };

  // Writes the rows for the open minute. Never rejects.
  async function flush() {
    clearTimeout(timer);
    timer = null;
    const closed = [...tallies.values()];
    const from = since;
    tallies = new Map();
    await Promise.all(closed.map((tally) => writeRejectionAudit({
      repository,
      event: {
        eventType: 'public_listener.refused', subjectId: tally.subject, outcome: 'rejected', reason: tally.reason,
        payload: { count: tally.count, since: from.toISOString() }, now: now(),
      },
      fallbackLog: { append: () => logger?.error?.({ event: 'public_listener.refusal_audit_failed', subject: tally.subject, reason: tally.reason, count: tally.count }) },
    })));
  }

  // For shutdown: a database that is down must not hold up the exit.
  async function close(limitMs = 2_000) {
    let timeLimit;
    await Promise.race([flush(), new Promise((resolve) => { timeLimit = setTimeout(resolve, limitMs); })]);
    clearTimeout(timeLimit);
  }

  return {
    // `limit` names the limit that refused, from a fixed set in the code.
    rateLimited(visitor, limit) {
      metrics?.increment('sigil_public_rate_limited_total', 1, { limit });
      count(visitor, 'RATE_LIMITED');
    },
    flowCap(visitor) { count(visitor, 'FLOW_CAP'); },
    // `method` is a configured provider's name or 'passkey', never request text.
    signIn(visitor, method, outcome) {
      metrics?.increment('sigil_sign_in_total', 1, { method, outcome });
      if (AUDITED_OUTCOMES.has(outcome)) count(visitor, outcome);
    },
    flush,
    close,
  };
}
