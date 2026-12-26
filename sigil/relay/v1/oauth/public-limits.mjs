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
    session: { perVisitor: 1_200, total: 30_000 },
  },
  // 600 starts a minute, each held for ten, cannot fill the 10,000-entry store.
  shared: { invite: 10, oauth_provider_subject: 10, oauth_start: 600 },
  perVisitor: { invite: 20, oauth_start: 20 },
  // Unfinished sign-ins one visitor may hold in each in-memory store.
  heldPerVisitor: 50,
});

// Signed-in traffic is counted apart from sign-in traffic, so a flood on the
// sign-in routes cannot shut out people who are already in.
export function createRequestLimiter(limits, { now = Date.now } = {}) {
  let minute = null;
  let totals = {};
  let visitors = new Map();
  return {
    // null when the request is admitted, else the limit that refused it. The
    // visitor's own limit comes first and only admitted requests are counted:
    // a refused visitor uses up nothing shared, and the map never holds more
    // entries than `total` admits.
    refuse(kind, visitor) {
      const current = Math.floor(now() / 60_000);
      if (current !== minute) { minute = current; totals = {}; visitors = new Map(); }
      const key = `${kind}|${visitor}`;
      const own = visitors.get(key) ?? 0;
      if (own >= limits[kind].perVisitor) return 'visitor';
      const total = totals[kind] ?? 0;
      if (total >= limits[kind].total) return 'listener';
      visitors.set(key, own + 1);
      totals[kind] = total + 1;
      return null;
    },
    size: () => visitors.size,
  };
}
