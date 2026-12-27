# Sigil threat model

Issue #435. This document covers a single-host Sigil stack: the relay, its
Postgres database, the rooms web client, agent daemons and bridges on one
machine, with one public hostname for browsers (the cookie listener) and,
optionally, one for the reply ingress, both through an outbound tunnel. It
names what is worth protecting, who might attack it, what the code does today,
and what it does not do yet. The code on `main` wins where this document and
the code disagree; please fix the document when you find one.

How to report a problem: `SECURITY.md`.

## Assets

| Asset | Where it lives | Protection today |
| --- | --- | --- |
| Endpoint signing keys (agents, relay system, room human, federation) | Identity files under `.sigil/`, Ed25519 private key as PEM | Written with file mode 0600 (`sigil/cli/identity.mjs`); on Windows the user profile's ACLs apply. Not encrypted at rest. |
| Human and bot signing keys held by the relay | Postgres, wrapped with AES-256-GCM, AAD bound to endpoint and key id (`sigil/relay/v1/key-wrap.mjs`) | The wrap keys come from environment variables or the OS credential store (`cred:` references), never argv. Human messages are signed only through `signForEndpoint`, which refuses any endpoint but its own. |
| Wrap keys (`SIGIL_ROOM_KEY_WRAP_KEY`, `SIGIL_ROOM_BOT_KEY_WRAP_KEY`) and the backup key | Env files, user environment or credential store on the host | Never logged (`sigil service run` logs names only). Kept out of backups. |
| Browser session cookies | `__Host-sigil_session`: `Secure; HttpOnly; SameSite=Lax; Path=/` (`sigil/relay/v1/oauth/cookies.mjs`) | Stored as SHA-256 hashes. 7-day absolute expiry plus idle expiry. Logout, `sigil relay identity revoke` and `human suspend` revoke them and close live sockets. The operator's cookie also reads the admin lists (`GET /v1/admin/*`), so a stolen one shows every person, sign-in, session, room, room member and invite on the relay, but no token, session id or passkey id. Admin writes require a passkey session issued within the last five minutes. A stolen operator cookie in that window can change access, including issuing invites. The check uses the original sign-in time and does not prompt for a new assertion per request. |
| Reply tokens (Floor Warden and email bots) | Postgres as SHA-256 hashes, printed once | Per-bot tokens with expiry and rotation; canary tokens record misuse; per-ingress and per-bot rate limits. A token also reads its own bot's invocations, and a bounded part of the thread while one runs (`docs/room-bot-connector.md`); each read is audited. It also reads and writes cards on boards its bot belongs to (`docs/boards.md`), so a leaked token exposes those boards. |
| Connector token (`/mcp/memory`) | `connector_token` in the connector identity file | Required as a bearer header on every memory request; cross-origin access only for an allowlist. |
| Stream tickets | Process memory, SHA-256 keyed | Single-use, 60-second lifetime, capped per endpoint, gone on relay restart. They appear in `/v1/stream` URLs, so a proxy must not log those URLs. |
| Room content and envelopes | Postgres, plaintext | Every envelope is signed Ed25519 over its JCS form; `sigil room export` plus `sigil verify` checks a room offline. No content analytics (`docs/audits/2026-11-24-no-content-analytics.md`). |
| Approval decisions | WebAuthn ceremony and the capability risk gate | `APPROVAL_REQUIRED` and `DENIED` stay distinct and a denial is terminal (`docs/contracts/sigil-helix-authority-contract-v1.md`). Approval pages show held details only to the approver. AG-UI is a read-only projection. |
| Backups | Encrypted files in a folder or S3-compatible bucket (`docs/backup-runbook.md`) | AES-256-GCM with a key separate from the wrap keys; manifest hash checked before restore; restore only into an empty database. |

## Attackers considered

### Anyone who can reach the sign-in page

A person or program without an account that can reach the public hostname.

- **Can:** load the web client, see which sign-in providers are on, start
  sign-ins, try invite tokens and passkeys, and send a lot of requests.
- **Stopped by:** a first sign-in needs a single-use invite, and everything
  after it needs a session. An invite the operator pinned to an email address
  is redeemed only by the Google account with that verified address; a leaked
  link is refused for every other account without being used up. With `--trusted-proxy cloudflare` each visitor (one
  IPv4 address or one IPv6 /64) has their own request limit, counted in memory
  before any database work, and their own share of sign-in starts and invite
  attempts. A visitor who is refused uses up nothing that others need
  (`sigil/relay/v1/oauth/public-limits.mjs`). Sign-in and form requests carry at
  most 16 KiB. Requests must arrive within 30 seconds, or 5 minutes for a
  signed-in attachment upload. Refusals are audited as
  `public_listener.refused`, one row per visitor, reason and minute, under a
  keyed hash of the address; the address itself is not stored. The shared limit
  for signed-in routes counts only requests whose session checks out. Session
  cookies that name no live session have their own limits, and once the shared
  one is used up, only an address with no such failure in that minute gets a
  cookie looked up. `/v1/stream` upgrades are limited per visitor.
  `GET /v1/health` on this host shows the refusal and sign-in counts.
- **Gaps:** without `--trusted-proxy` the relay cannot tell visitors apart, so
  one person can use up the 60 sign-in starts a minute that everyone shares.
  With it, many addresses together can still reach the limits for the whole
  listener and keep others out for the rest of that minute. 20 visitors at
  their own limit fill the routes that need no session. Each new address can
  still cost database reads with made-up cookies, up to 60 if it sends them all
  at once, even after the shared limit is used up. The listener keeps counts
  for at most 50,000 pairs of address and route kind a minute (routes that need
  no session, routes that need one, and `/v1/stream` upgrades each count once
  per address), so about 17,000 addresses that use all three can fill it. After
  that, any address and route kind not yet counted is refused for the rest of
  that minute. A home IPv6 connection
  with a /56 has 256 /64 networks, so one person may be enough. Rate rules at the proxy's edge can stop that and
  are not part of Sigil. There is no CAPTCHA.

### An invited guest

A person who signed in through an invite and joined some rooms.

- **Can:** read and post in their rooms, invoke agents whose owner allows
  members to (`invokable_by`), see the roster.
- **Stopped by:** room membership checks on every room route; agents default to
  owner-only invocation; a guest cannot approve another owner's held action;
  suspension and revocation take effect on running relays within seconds.
- **Gaps:** a guest can copy anything they can read; there is no per-message
  access control inside a room.

### Another owner's bot

An agent or Floor Warden bot owned by someone else, added to a shared room.

- **Can:** post signed messages in that room, receive deliveries addressed to
  it, read its own running invocation's thread and reply through the
  ingress with its own reply token.
- **Stopped by:** envelope signatures bind every message to its endpoint key;
  per-bot reply tokens and rate limits; `invokable_by` decides who may start
  it; a bot's relay-held key is usable only for that bot.
- **Gaps:** a bot sees the room history it is given, and what it does with it
  outside Sigil is up to its owner.

### A compromised or prompt-injected agent

An agent whose instructions were changed by text in a room, a web page or a
file, or whose host was taken over.

- **Can:** do anything its own endpoint is allowed to do: post in its rooms,
  call capabilities granted to it, read deliveries sent to it.
- **Stopped by:** capability grants fail closed (no implicit grants or widened
  scopes); capabilities registered with the `high` risk tier need a human WebAuthn
  approval (`sigil/relay/v1/capability-risk-gate.mjs`), and an agent
  cannot complete that ceremony; CLI workers run behind the six-rule sandbox in
  `sigil/scripts/worker-sandbox.mjs` (no secret reads, no unapproved egress, no
  escalation); `human suspend` and `endpoint revoke` cut it off.
- **Gaps:** capabilities below the `high` tier run without a human in the loop
  by design;
  the sandbox classifies commands and is not an OS-level jail.

### The tunnel and proxy in front of the relay

The provider that terminates TLS for the public hostnames (for example
Cloudflare Tunnel and Access).

- **Can:** see every request and response on the public hostnames in plain
  text, including session cookies and room content, and drop or delay traffic.
- **Stopped by:** only allowlisted routes reach the cookie listener
  (`matchPublicRoute`); the reply ingress serves one reply
  write, two invocation-scoped reads, and the board routes for boards the bot
  belongs to, never a whole room, a decision pick or a member change; the main bearer
  port and the stream port bind to loopback and are never tunneled; no route
  trusts a forwarded header to decide who may sign in or what they may do. The
  one exception is signed: for a bot listed in `SIGIL_INGRESS_ACCESS_BOTS`, the
  reply ingress accepts Cloudflare Access's `Cf-Access-Jwt-Assertion` in place
  of a reply token, after checking its RS256 signature against the team's keys
  and its issuer, audience, expiry and service-token client ID. It never reads
  the raw `CF-Access-Client-Id`. This is independent of `--trusted-proxy`, which
  only reads `CF-Connecting-IP` on the cookie listener: a local process can set
  any header on a loopback listener, but cannot sign an assertion.
  With `--trusted-proxy cloudflare` the cookie listener reads the visitor's
  address from `CF-Connecting-IP`, only to limit and count requests, and only
  while it listens on 127.0.0.1.
- **Gaps:** this is a trusted party. Pick a provider you are willing to trust
  with room content, and do not log `/v1/stream` URLs. With `--trusted-proxy`
  on, anything on this host that connects to the cookie listener can claim any
  visitor address, so let only `cloudflared` connect to it. A bot that signs in
  with its Access service token alone is only as safe as that token and the
  Access policy: Cloudflare, not the relay, checks the secret. Anyone who can
  read a valid assertion off the tunnel can replay it until its `exp`, as with
  a stolen reply token. Disabling the bot (`sigil bot disable`) ends it at once;
  deleting the service token in Cloudflare does not end assertions already
  issued.

### Malware or another person on the host

Code running as the operator, or someone with the operator's login.

- **Can:** read identity files, the database, env files and the environment of
  running services, which together hold every key above. This is full
  compromise.
- **Stopped by:** nothing in Sigil can stop it once it runs as the operator.
  Limits on the damage: backups are encrypted with a key that the relay does not
  need to run, so a stolen backup copy alone is not enough; keys can be rotated
  and endpoints revoked from a clean host.
- **Gaps:** no hardware-backed key storage; no encryption at rest for the
  database or identity files beyond the OS; S4U scheduled tasks and services
  run with the operator's rights.

### Losing the host

Disk failure, theft, a wiped machine.

- **Covered by:** nightly encrypted backups off the host, a monthly restore
  drill that exports and verifies every room, health checks with an outside
  heartbeat (`docs/backup-runbook.md`).
- **Gaps:** up to 24 hours of rooms can be lost (the backup runs nightly);
  identity files and wrap keys must be restored from wherever the operator keeps
  them; there is no second relay to fail over to.

## Known gaps

1. **Single host.** The relay, database and keys share one machine; its
   compromise is total and its loss means downtime until a restore.
2. **Secrets at rest.** Identity files and the database are not encrypted
   beyond the OS. Wrap keys live on the same host as the wrapped keys.
3. **Backup point.** Nightly backups allow up to a day of loss. Continuous WAL
   archiving would shrink this and is not set up.
4. **A single silent agent is not reported.** Health checks alert when agent
   streams drop often, not when one agent stops and never comes back.
5. **Trusted tunnel.** The TLS-terminating provider sees public traffic in
   plain text.
6. **Room content is plaintext to the relay.** There is no end-to-end
   encryption between members; the relay operator can read every room.
