# Status

Older entries live in `docs/status-archive/<YYYY-MM>.md`. Keep about six recent entries here; move the oldest to the archive when adding a new one.

## Session update: 2026-12-27 Pre-push gate and passkey review follow-ups

- **Goal:** Stop pushes from stalling on low memory, long Postgres suites and constant rebasing, then review the passkey sign-in branch.
- **Completed:** Tiered pre-push gate (#306): tracked `.githooks/`, `sigil/scripts/prepush-tier.mjs`, and the TLA+ model `verify/pre-push-gate` with eight configs. The model found that a CI path filter must take the union of gates over every touched area; `ci-changes.mjs` and the model check in CI are on main. Reviewed passkey sign-in (#440, merged, CI green) and merged the three follow-ups in #453: reject a registration credential whose type is not `public-key`, plus two code comments (always-zero counters give no clone signal; the challenge store is per relay instance).
- **Tests:** Passkey and OAuth route suites: 41 pass. Full `npm test` through the pre-push gate: 3054 pass, 0 fail, 443 skipped.
- **Open:** The low-RAM preflight message in `sigil/scripts/prepush-preflight.mjs` does not name the node process janitor (`C:\dev\utilities\node-process-janitor.ps1 -Apply`, documented in the toolforge `AGENTS.md`) or the `llama-server` suspend tip. Not changed.
- **Next action:** Optional: name the janitor in the preflight message and add a sigil learning for it. This file holds more than six entries; the oldest still need moving to `docs/status-archive/`.

## Session update: 2026-12-26 Torque signs in with its Access service token alone

- **Goal:** Let Torque read a board card and comment, and answer room invocations, through `sigil-ingress.rewritelabs.io`. Its test card `card_ed0cdea6c82c2c2bfca40e28fa04b622` got no comment.
- **Cause:** Muse's egress proxy sends at most one vault secret to a host (`403 credential_ambiguity` with two). With Access only, the relay answered `401`; with the reply token only, Access answered `403`. Chris chose this fix over bypassing Access on `/v1/*` (10:19 PM ET).
- **Completed:** For a client ID listed in `SIGIL_INGRESS_ACCESS_BOTS`, the reply ingress accepts a verified `Cf-Access-Jwt-Assertion` in place of a reply token: RS256 against the team certs, exact issuer, AUD, expiry, `type: app`, empty `sub`. The call then acts as the mapped bot with the same gates, per-bot limits and audit rows. Any `Authorization` header keeps the reply-token path. Grokbot is unchanged. Docs: `docs/room-bot-connector.md` (Torque sends Access headers only and a browser-style `User-Agent`, because Cloudflare 1010-blocks `Python-urllib`), `docs/reply-ingress-runbook.md`, `docs/threat-model.md`.
- **Not in scope:** The wake mail reached Muse Mail about 7 s after sending, but as intake-review mail, and nothing woke Torque. That is a separate gap. No polling was built.
- **Next action:** Chris reviews and merges. Before pulling in `C:\dev\sigil-repo`, resolve its unmerged `STATUS.md` from the board thread. Confirm Torque's `bot_id` (docs say `torque-muse`), set the three `SIGIL_INGRESS_ACCESS_*` variables, restart `SigilStack_relay`, and have Torque repeat the card test with Access headers only.

## Session update: 2026-12-26 Relay restarted with trusted proxy (#487)

- **Completed:** The owner restarted `SigilStack_relay` at 2:55 PM. It runs `e3f1425` with `relay.trusted_proxy: cloudflare` set in `.sigil/service.json`. Health is ok, `public_listener.visitor_address_missing` was not logged, and the owner confirmed sign-in works.
- **Watch:** Before the restart the relay logged database connection timeouts and slow queries, latest at 1:53 PM local.
- **Next action:** #487 stays open for the Cloudflare edge rate rules and a real-browser test behind Cloudflare.

## Session update: 2026-12-26 Board notify email and Torque access

- **Completed:** Added `ep_torque@rewritelabs.io` and `ep_grok_bot@rewritelabs.io` to the Day-to-day board (`board_ef881b364b23412a09b8caafb2e1ef76`), may_wake on. Test mail reached both (Torque's showed up a few minutes late). Grok Bot read a card and commented. Design: `docs/superpowers/specs/2026-12-26-board-notify-channels-design.md`. Not built.
- **Access check:** Confirmed by API read: no `torque-sigil-ingress` service token exists. The `sigil-ingress.rewritelabs.io` app has one policy, `sigil-smoke-service-token`, which admits only `sigil-reply-ingress-smoke`. Nothing changed.
- **Note:** Earlier entries for this work were lost from this file after a pull. The board-member entry is still in `stash@{0}`.
- **Next action:** Chris creates `torque-sigil-ingress` in the Cloudflare dashboard and puts the secret straight into Torque's Secure Vault card. Then, on Chris's typed yes, add it to that policy and read it back. Then repeat the read-and-comment test (also needs a working Torque reply token).

## Session update: 2026-12-26 Compact reads keep attachment references (#483)

- **Goal:** Keep attachment references in `view=compact` room history rows.
- **Completed:** On `fix/483-compact-attachments`: compact rows list the four signed reference fields for messages with files. Text-only rows are unchanged. The owner approved the contract change.
- **Tests:** New contract test, plus contracts, room routes and connector suites: 313 pass.
- **Blockers:** None.
- **Next action:** Review and merge the PR, then close #276 if nothing else is wanted.

## Session update: 2026-12-26 Browser listener gaps (#487)

- **Goal:** Close the four gaps listed in #487 before Cloudflare Access is removed.
- **Completed:** On `fix/487-listener-gaps`: signed-in shared limit counts only checked sessions, made-up cookies have their own limits, `/v1/stream` upgrades are limited per visitor, `relay.trusted_proxy` in the service config, counts in loopback `GET /v1/health`.
- **Tests:** Focused suites pass. Live Postgres gate: one failure, the sign-in end-to-end test, which passed after building the web client.
- **Blockers:** None.
- **Next action:** Review and merge the PR. Edge rate rules and a real-browser check behind Cloudflare are still open.

## Session update: 2026-12-26 Board notify email test

- **Completed:** One IDs-only test email each to Torque and Grok Bot for test card `card_f21c143934c176afd69b5bfc0db0af89`. Grok Bot's works (Chris confirmed).
- **Mail delivery works for both:** The wake and a later plain-text test both reached Torque's Muse Mail (10:13 and 11:17 AM ET). They showed up a few minutes after arrival, after Torque had checked. Visibility lag, not a block; the earlier "muse.ai filters our mail" reading was wrong. No DNS change, and no further sender check is needed.
- **Findings:** `send.rewritelabs.io` has no MX record, so replies and bounces do not reach the sender inbox.
- **Open gap (Torque):** It has no proven path back to the relay. Reported from Torque's side, not checked here: the Access service token `torque-sigil-ingress`, chosen Dec 21, was never created, and the reply token is unproven. This explains the `REPLY_TIMEOUT` failures.
- **Next action:** With Chris's approval, create the `torque-sigil-ingress` service token, give it and the reply token to Torque privately, then repeat the read-and-comment test.
- **Grok Bot round trip passed:** email 15:45:27 UTC, card read 15:48:53, correct answer posted as a comment on `card_4cc86092bc7a1197dc977e1ddba42d02` at 15:48:58.

## Session update: 2026-12-26 Torque and Grok Bot added to the Day-to-day board

- **Completed:** Added `ep_torque@rewritelabs.io` and `ep_grok_bot@rewritelabs.io` to `board_ef881b364b23412a09b8caafb2e1ef76` with may_wake on, as the operator. `ep_grokbot` not added: it is the relay's federation identity and has no room bot or bridge. No code, room or config change.
- **Findings:** Human-started board wakes need no code. `agent_delivery_unavailable` refuses only agent-started wakes. The board still has no room, and no room holds both bots (`room_16fd6e07…` has Torque, `room_056dd222…` has Grok Bot). Torque's last three invocations (12-21, 12-24, 12-26) failed `REPLY_TIMEOUT`: the wake email is forwarded, no reply comes back. Grok Bot's last three completed (latest 12-21). `docs/room-bot-connector.md` has no board-read step.
- **Next action:** Chris chose email and webhook notify channels, so no room is needed. Design: `docs/superpowers/specs/2026-12-26-board-notify-channels-design.md`. Chris confirms the Grok Bot board address and `may_wake`, then approves the build and the first test mail.

## Session update: 2026-12-26 Day-to-day board created

- **Goal:** Verify migration 051 and create the Day-to-day board on the live relay.
- **Completed:** 051 was already applied (2026-12-23T21:28:45Z, all seven board tables exist), so no migration ran. Created `board_ef881b364b23412a09b8caafb2e1ef76` (Day-to-day) as the operator. Only member: `ep_antigravity@rewritelabs.io`, may_wake off. No restart or deploy.
- **Blockers:** The board has no `room_id` and no route sets it after creation, so human-started wakes are off. Agent-started wakes are recorded as refused until delivery is built, whatever `may_wake` says.
- **Next action:** Chris picks which agents to add, and a room if wakes are wanted.

## Session update: 2026-12-25 Welcome page for signed-out visitors (rooms web)

- **Goal:** Tell signed-out visitors what Sigil Rooms is, let members sign in, and give everyone else a way to request access.
- **Completed:** On `feat/welcome-login-page`: `LoginPage` is now the welcome page, with new `invite_required` copy. The access-request form shows only when `GET /v1/auth/providers` returns `access_requests: true`; otherwise the page gives info@rewritelabs.io.
- **Tests:** rooms-web vitest 542/542, typecheck and build pass, `cookie-origin.e2e.ts` passes. Screenshots in `docs/qa/welcome-page/`.
- **Blockers:** None.
- **Next action:** Review and merge the PR. The access-request backend must add `POST /v1/access-requests`, the `access_requests` flag, and Turnstile with its CSP entries. Cloudflare Access still sits in front of the site.

## Session update: 2026-12-25 Admin read API for the operator (slice 2)

- **Goal:** Let the operator see the relay's humans, sign-in identities, sessions, rooms and invites from their browser session.
- **Completed:** On `feat/admin-read-api`: an `admin` route class on the cookie listener with five GET lists under `/v1/admin/` (`sigil/relay/v1/oauth/admin-routes.mjs`). No writes, no screen, no migration.
- **Decisions:** One check runs before any route is looked up: the session's human must be the operator and its endpoint a human one. With no operator configured everyone is refused. A list stops at 200 rows and says `truncated`; there is no paging. The sessions list has no id in it, because a session's id is the hash of its cookie. A later route that ends one session needs another way to name it.
- **Tests:** Live Postgres 16 gate on Windows: 492 of 494 pass, 0 fail, 2 skipped. `npm test`: 3,166 of 3,618 pass, 0 fail, 451 skipped, and one Floor Warden CLI test (`accepts https and loopback http reply URLs`) ran past its 60 s limit in both full runs. Alone, its file passes 36 of 36.
- **Integration:** Rebased onto main after #485 and #486 merged. The test counts above precede the rebase. After it, the live gate passed: 493 of 495, 0 fail, 2 skipped (Postgres 16, started with the runner fix from #490).
- **Next action:** Review the draft PR.

## Session update: 2026-12-25 Browser listener hardening before public access

- **Goal:** Make the cookie listener (port 8797) safe to face the internet, so Cloudflare Access can later be removed.
- **Completed:** On `feat/browser-listener-hardening`: `--trusted-proxy cloudflare` with limits for each visitor, 16 KiB sign-in bodies, arrival time limits, security headers, `public_listener.refused` audit rows, counters for 429s and sign-in outcomes, and a sweep of old `quota_usage` rows. No migration.
- **Decisions:** With the flag off nothing is counted per visitor and the shared limits stay as they were, because behind the tunnel every visitor is 127.0.0.1. `referrer-policy` is `same-origin`, not `no-referrer`: with `no-referrer` the sign-in form posts `Origin: null` and the relay answers 403. Node's `requestTimeout` stays at 300 s for attachment uploads; every other request gets a 30 s limit in the listener.
- **Tests:** Live Postgres gate on Windows: 489 of 491 pass, 0 fail, 2 skipped. Web: 536/536, typecheck and build pass. `npm test`: 3,206 of 3,655 pass, 0 fail, 448 skipped, and one Floor Warden CLI test (`accepts https and loopback http reply URLs`) ran past its 60 s limit in both full runs. Alone it passes in 19 s, and the CLI starts as fast as on main. With npm 11.17 `npm run test:web` stops at its own `npm ci` on this PC, so its four steps were run one by one.
- **Blockers:** A later pre-push run passed (3,207 pass, 0 fail); the timeout is fixed separately in PR #485. `sigil service` has no setting for the new flag yet, and no route exports the counters.
- **Next action:** Review and merge the PR. Before removing Access: decide on rate rules at Cloudflare's edge, because about 20 addresses together can still use up everyone's sign-in requests for a minute (`docs/threat-model.md`). Then pass the flag where the relay is started, restart it, and check that sign-in works and that `public_listener.visitor_address_missing` is not logged.

## Session update: 2026-12-24 Room attachments in rooms web and agent context (#276)

- **Goal:** Show and download room attachments in the web client and give agents references to them.
- **Completed:** Code, tests and desktop and mobile QA, committed on `feat/276-attachment-rendering`. No composer upload.
- **Tests:** The pre-push gate passed with Ollama paused: web 531/531, `npm test` 3107 pass and 0 fail (the rest skipped). Live Postgres gate on Windows: 435/440 pass, 3 fail, 2 skipped, mostly CLI timeouts. The two `relay-up-bind-fail-closed` tests also fail on main when the machine is loaded.
- **Blockers:** None.
- **Next action:** Chris reviews and merges the PR. No deploy yet.

## Session update: 2026-12-23 Alert on dropped agent streams (#435)

- **Goal:** Finish the last code item of #435, so the relay is safe to lose its host and problems raise an alert.
- **Completed:** The relay counts agent and browser streams that drop without a clean close and reports them in `/v1/health` to loopback callers. `sigil health check` alerts on more than 10 agent drops per run.
- **Decisions:** Browser drops never alert, because sleeping laptops cause them. One agent that dies and stays down is not caught (threat model, known gap 4).
- **Backups:** The drill passed on 2026-12-23 against R2: `sigil-backup-20261223T162209Z`, 62 tables, 50 migrations, 3 rooms and 93 entries, all matching the live database.
- **Blockers:** The branch is unpushed: three Windows ACL tests time out in the pre-push hook on this PC. Known and accepted: 59 entries in `room_056dd222` fail `sigil verify` in the live database, because the November domain change renamed their sender after signing. Their signatures are valid over the signed bytes.
- **Next action:** Push and open the PR. Then set the heartbeat URL, prove a Discord alert, register the scheduled tasks from an elevated shell, and restart the relay.

## Session update: 2026-12-21 Read routes for room bots on the reply ingress

- **Goal:** Let Torque check an invocation and read its thread from outside the host before it replies.
- **Completed:** Two GET routes on the reply ingress, one for an invocation's state and one for its thread while it runs (`sigil/relay/v1/floor-warden-reads.mjs`). Connector contract: `docs/room-bot-connector.md`. `sigil ingress doctor` checks the read gate.
- **Decisions:** The bot's reply token authorizes reads, not its relay token. Reads share the per-bot rate limit, so there is no migration. The relay stores no reply deadline, so the routes return none.
- **Tests:** 11 new memory tests and one new Postgres end-to-end test pass, with the related suites. The full `npm test` runs in the pre-push gate and CI.
- **Blockers:** Cloudflare Access protects the public hostname, so Torque's connector also needs an Access service token.
- **Next action:** Owner reviews and merges, then restarts the relay.

## Session update: 2026-12-19 Email wake bridge for Torque

- **Goal:** Let a room mention or router pick reach Torque, which has no webhook and no local CLI, and get a signed answer in the thread.
- **Completed:** `sigil agent run --room-bridge email` (AgentMail or Resend), as a second transport of `createFloorWardenBridge`. The webhook code moved to `floor-warden-webhook-transport.mjs`. `sigil service` accepts `room_bridge: "email"`. Spec and decisions: `docs/superpowers/specs/2026-12-19-sigil-rooms-email-wake-bridge-design.md`.
- **Decisions:** The email carries ids and names only. The first render is stored and resent unchanged, because the providers refuse a reused idempotency key with a new body. No roster migration: nothing at run time would read a transport column.
- **Tests:** Email transport 29/29, email CLI 15/15, end to end on a real relay and Postgres 12/12 (3 new). Live suites: 452 passed, 1 skipped. `oauth-login.e2e`, rerun alone with the rooms-web build: passed once and failed twice with `ECONNRESET`. The cause is in the test: the blocking `invite` CLI call can outlast the proxy's 5 second keep-alive, and the next request reuses the closed connection. `npm run pack:check` was stopped after its `prepack` test run hit four time limits; the dry-run pack without scripts and both audits pass. The full suite never finished green in one run: the PC was at 100% CPU, so CLI-spawning tests hit fixed 10 to 60 second limits. Those files passed in split runs, two of them only with their spawn timers stretched 10 times.
- **Blockers:** Torque cannot read the relay from outside yet. The public ingress serves only the reply route, so the verify step has no read origin. No live email has been sent.
- **Next action:** Review the draft PR once CI is green. Turn off connection reuse in the `oauth-login.e2e` client as a separate fix. Then Chris picks the email provider and the read origin, then provisions `ep_torque@rewritelabs.io`. The steps are in the PR.

## Session update: 2026-11-25 pwsh test skip, quiet test logs, and probe hardening (PRs #308, #309)

- **Goal:** Stop the pre-push gate from failing on machines without `pwsh`, and cut `sigil.hop` noise from `npm test` output.
- **Completed:** `tests/chief-watchdog.test.mjs` skips its 3 PowerShell tests when `pwsh` is missing (`ENOENT`), and fails when `pwsh` is missing in CI, hangs (15 s probe timeout, `SIGKILL`), or exits nonzero. `npm test` loads `sigil/scripts/test-quiet.mjs`, which defaults `SIGIL_HOP_LOG=0`; a caller-set value wins. `accept-envelope.hop.test.mjs` sets the variable itself.
- **Decisions:** Node `--import` instead of an inline `VAR=0` so it works on Windows. A broken `pwsh` shim reported as `ENOENT` is not detected (rare, and no reliable check exists).
- **Tests:** Full `npm test` without `pwsh`: 2865 tests, 0 fail, 395 skipped, 0 hop lines. All required checks passed on both PRs.
- **Next action:** None open from these PRs.

## Session update: 2026-11-25 CI runs the pre-push-gate model and path-filters jobs (PR #307)

- **Goal:** Run `verify/pre-push-gate/check.mjs` in CI, and skip CI jobs a web-only or docs-only PR cannot affect, without breaking required checks.
- **Completed:** `formal-verification` runs the pre-push-gate check. New `changes` job (`sigil/scripts/ci-changes.mjs`, union over every touched area, fails closed). `web`, `relay-jobs-verification` and `formal-verification` skip whole when not needed. `test-linux` and `test-windows` always run and skip only their steps.
- **Decisions:** `main` requires `Linux - Node 22.x/24.x` and `Windows - Node 22.x/24.x`. A matrix job skipped with a job-level `if` never reports those names, so steps are skipped instead. No protection change was needed. Core/db also run the web job (superset of the model's `Req`). Model: `CIFilter`, `FilterReq`/`UFilter`, `CIWebOnlyCheap`, `MC_ci_filter.cfg`; `MC_ci_bug.cfg` still breaks.
- **Tests:** `check.mjs` exits 0 (9 configs). `ci-changes.test.mjs` 8/8, `ci-workflow.test.mjs` 7/7. CI green.
- **Blockers:** none. No `.context/retros/` retro JSON was written; see `docs/retro.md`.
- **Next action:** Owner decides whether to skip the four required jobs whole (needs an always-running aggregate check plus a branch-protection change). `.md` counts as docs, so a test reading a markdown file would not run on a docs-only PR.

## Session update: 2026-11-22 Issue 257 rooms-web sender chips

- **Goal:** Show on every row who sent it, whether human or agent, and which owner an agent acts for (issue #257, plan story 1, P0).
- **Completed:** New `packages/sigil-rooms-web/src/rooms/SenderChip.tsx` (chip, `senderKind`, `actingForLabel`, `senderName`) and `createOwnerNameFor` in `useContacts.ts`. Wired into `RowView`, the thread root in `ThreadPanel`, `Timeline`, and `App`. Chip styles in `styles.css`.
- **Decisions:** Agent means a roster member with a `response_mode`, the same rule as the relay's `memberIsHuman`. A sender outside the loaded roster shows no mark. The acting-for line uses `envelope.sender.owner_id`, which `validate-envelope.mjs:92` checks against the endpoint owner. Owner name order: human contact, then the owner's human member in the room, then the raw owner id; the viewer's own agents read "acting for you". Avatar stays in ticket 10b.
- **Tests:** rooms-web vitest 33 files, 242 tests pass; `tsc --noEmit` clean. Playwright 5 of 5 pass (two runs in a row).
- **Follow-up fixes:** `vite.config.ts` now stops vitest with a clear error when the working directory has a lowercase drive (`c:\...`), and `AGENTS.md` states the uppercase-drive rule. The e2e check in `rooms.e2e.ts` that expected no copy of a thread reply in the main timeline was stale since `b61f2bb` added reply previews; it now checks that the reply shows only as a preview, never as its own row.
- **Next action:** Push `feat/issue-257-sender-chips` (worktree `C:\dev\sigil-wt-issue-257`) and open the PR with the proposed "acting for" copy.

