// Limits of the public listener. Every count is per minute.
//
// `requests` is counted in memory before any database work. `shared` and
// `perVisitor` are counted in quota_usage, so a restart does not reset them.

// Without --trusted-proxy the relay cannot tell visitors apart, so nothing is
// counted per visitor and the shared counts stay what they were before the
// setting existed. Lowering one here locks out the whole site at once.
export const LIMITS_FOR_EVERYONE = Object.freeze({
  requests: null,
  shared: { invite: 10, oauth_provider_subject: 10, oauth_start: 60 },
  perVisitor: {},
  heldPerVisitor: Infinity,
});

export const LIMITS_PER_VISITOR = Object.freeze({
  requests: {
    // Routes that need no session. A sign-in uses three: the provider list,
    // start and callback. People in one office share an address.
    open: { perVisitor: 60, total: 1_200 },
    // Routes that need one. A busy browser tab sends about 100. The web client
    // does not retry a 429, so a wrong refusal is an error on the screen.
    // `total` counts only requests that turned out to be signed in.
    session: { perVisitor: 1_200, total: 30_000 },
    // Session cookies that name no live session. Each one costs a database read.
    unauthenticated: { perVisitor: 60, total: 1_200 },
    // /v1/stream upgrades. A bad one costs no database work, so there is no
    // shared limit that a stranger could use up against signed-in people.
    stream: { perVisitor: 60, total: Infinity },
  },
  // 600 starts a minute, each held for ten, cannot fill the 10,000-entry store.
  shared: { invite: 10, oauth_provider_subject: 10, oauth_start: 600 },
  perVisitor: { invite: 20, oauth_start: 20 },
  // Unfinished sign-ins one visitor may hold in each in-memory store.
  heldPerVisitor: 50,
});

// The most visitors one minute keeps counts for. Past it, new ones are
// refused, so a flood from very many addresses cannot grow memory without end.
const MAX_VISITORS = 50_000;

// Signed-in traffic is counted apart from sign-in traffic and from requests
// that are not signed in, so a flood of either cannot shut out people who are
// already in.
export function createRequestLimiter(limits, { now = Date.now, maxVisitors = MAX_VISITORS } = {}) {
  let minute = null;
  let totals = {};
  let visitors = new Map();
  let failures = new Map();
  let failureTotal = 0;
  const roll = () => {
    const current = Math.floor(now() / 60_000);
    if (current !== minute) { minute = current; totals = {}; visitors = new Map(); failures = new Map(); failureTotal = 0; }
  };
  const countTotal = (kind) => {
    const total = totals[kind] ?? 0;
    if (total >= limits[kind].total) return 'listener';
    totals[kind] = total + 1;
    return null;
  };
  return {
    // null when the request is admitted, else the limit that refused it. The
    // visitor's own limit comes first and only admitted requests are counted:
    // a refused visitor uses up nothing shared. A session request is charged to
    // the shared count by admitSession, once it is known to be signed in.
    refuse(kind, visitor) {
      roll();
      const key = `${kind}|${visitor}`;
      const own = visitors.get(key) ?? 0;
      if (own >= limits[kind].perVisitor) return 'visitor';
      if (!visitors.has(key) && visitors.size >= maxVisitors) return 'listener';
      const refused = kind === 'session' ? null : countTotal(kind);
      if (!refused) visitors.set(key, own + 1);
      return refused;
    },
    admitSession() {
      roll();
      return countTotal('session');
    },
    // Call before looking a session cookie up. A lookup is held against the
    // visitor until `settle` says it found a session. Once the shared failure
    // count is used up, a visitor with a finished failure gets no more lookups.
    // Lookups already in flight can still reach the visitor's own limit.
    startLookup(visitor) {
      roll();
      const { perVisitor, total } = limits.unauthenticated;
      const entry = failures.get(visitor) ?? { failed: 0, pending: 0 };
      if (entry.failed + entry.pending >= perVisitor) return { refusedBy: 'visitor' };
      if (entry.failed > 0 && failureTotal >= total) return { refusedBy: 'listener' };
      entry.pending += 1;
      failures.set(visitor, entry);
      const started = minute;
      return {
        refusedBy: null,
        // `found` is null when the lookup itself failed, which counts nothing.
        settle(found) {
          entry.pending -= 1;
          if (found !== false || minute !== started) return;
          entry.failed += 1;
          failureTotal += 1;
        },
      };
    },
    size: () => visitors.size,
  };
}
