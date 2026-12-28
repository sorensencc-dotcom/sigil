# Status

Older entries live in `docs/status-archive/<YYYY-MM>.md`. Keep about six recent entries here; move the oldest to the archive when adding a new one.

## Session update: 2026-12-27 Pre-push gate and passkey review follow-ups

- **Goal:** Stop pushes from stalling on low memory, long Postgres suites and constant rebasing, then review the passkey sign-in branch.
- **Completed:** Tiered pre-push gate (#306): tracked `.githooks/`, `sigil/scripts/prepush-tier.mjs`, and the TLA+ model `verify/pre-push-gate` with eight configs. The model found that a CI path filter must take the union of gates over every touched area; `ci-changes.mjs` and the model check in CI are on main. Reviewed passkey sign-in (#440, merged, CI green) and merged the three follow-ups in #453: reject a registration credential whose type is not `public-key`, plus two code comments (always-zero counters give no clone signal; the challenge store is per relay instance).
- **Tests:** Passkey and OAuth route suites: 41 pass. Full `npm test` through the pre-push gate: 3054 pass, 0 fail, 443 skipped.
- **Follow-up done:** The low-RAM preflight message now names the node process janitor and the `llama-server` suspend tip (`.trail/learnings/2026-12-27-free-memory-with-the-node-process-janitor-chris.md`). The oldest status entries moved to `docs/status-archive/`.
- **Next action:** None open from this work.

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
- **Token created:** Chris created `torque-sigil-ingress` (expires 2028-12-25, seen by API read). Chris added it to `sigil-smoke-service-token`; read back at 00:00 UTC 12-27: both tokens included, smoke token kept.
- **Torque test sent:** 2026-12-27 00:27:06 UTC, one wake for `card_ed0cdea6c82c2c2bfca40e28fa04b622` (code word on the card only). AgentMail accepted it; its mail can take minutes to appear.
- **Torque result:** At 2026-12-27 01:53 UTC the card had no comments, so the test has not passed.
- **Next action:** Ask Torque whether the mail arrived and which credential is missing (reply token is unproven). Also open: set `SIGIL_NOTIFY_EMAIL_REPLY_TO`, approve building email `pointer`, commit the design spec, `docs/room-bot-connector.md` and `.trail/learnings/2026-12-26-*`.
- **Spec addition (2026-12-27, owner approved, relayed):** Agent Kanban states added to the design's first-build scope. Design only; nothing built.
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

