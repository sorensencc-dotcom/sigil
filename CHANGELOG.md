# Changelog

All notable changes to the Sigil governed task relay and connector are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Backups, restore drill and health checks (#435).** `sigil backup create` encrypts a `pg_dump` (custom format) with AES-256-GCM under its own key (`SIGIL_BACKUP_KEY`, refused if it equals a wrap key) and copies it, with a manifest, to a folder (`dir:<path>`, pruned to `--keep`) or an S3-compatible bucket such as R2 (`s3`, SigV4 signed with `node:crypto`, no new dependency). `sigil backup restore` checks the manifest hash and restores only into an empty database. `sigil backup drill` restores into a scratch `*_drill` database, exports and verifies every room, appends a record to `.sigil/backup-drills.jsonl` and drops the scratch database. `sigil health check` checks `/v1/health`, public URLs, new dead letters, the `relay_jobs` backlog and backup age, alerts one webhook (text, Slack or Discord) on change, and pings a heartbeat URL for an outside dead-man's switch. Database tools run from PATH, `--pg-bin`, or inside the Postgres container (`--docker-container`); passwords go through `PGPASSWORD`, never argv. `sigil/scripts/register-backup-tasks.ps1` registers the Windows tasks as the current user with S4U and Highest, never SYSTEM. New docs: `docs/backup-runbook.md`, `docs/threat-model.md`, `SECURITY.md`. No migration.
- **Sign in with Google, and a provider list (#434).** The relay's cookie sign-in now builds its providers from the environment instead of GitHub only: Google is on when `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` are set, GitHub when `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET` are, and `--public-origin` needs at least one (half of a pair stops startup). Google uses OpenID Connect with PKCE (S256) and a nonce: the ID token is verified against Google's keys, `email_verified` must be true, and the identity is keyed on `sub`. `verifyRealIdToken` gains `expectedNonce` and `issuerAliases` (only `accounts.google.com` maps to `https://accounts.google.com`). New unauthenticated `GET /v1/auth/providers` on the cookie listener lists the providers' names and labels; the sign-in and invite pages show one button per provider (GitHub when an older relay does not answer). Targeted invites can pin a Google address: `sigil relay invite create (--self | --human <id>) --provider google --email <address>`, which matches only a verified email, without case, then records the `sub`. That also lets the operator add Google to their existing account without a second human. `sigil relay identity revoke` takes `--provider google` and a new `--human <human_id>`. The startup refusal for a provider issuer in the OIDC allowlist covers Google. Migration `049_invite_email_pin.sql`.
- **Email wake bridge.** `sigil agent run --room-bridge email` wakes a room bot by email, for a bot that has no webhook (Torque). It is the Floor Warden bridge with a second transport, so watermarks, retries, the reply deadline, restart recovery, halts and the signed reply route are shared. The email carries ids and display names only, never message text or the reply token. Providers: AgentMail and Resend, with the API key and both addresses read from environment variables named by `--email-*` flags. New failure reasons: `EMAIL_REJECTED`, `EMAIL_UNREACHABLE` and `EMAIL_WAKE_DISABLED`. `sigil service` accepts `room_bridge: "email"`. No migration. Design: `docs/superpowers/specs/2026-12-19-sigil-rooms-email-wake-bridge-design.md`.

### Fixed
- **AG-UI interrupts go only to the approver (#372).** `POST /v1/ag-ui/runs` used to send every room member a held action's arguments, challenge id and approval URL. It now uses the #338 rule: only the human who would approve the action (the owner of the endpoint that asked for it, signed in as a human, not an agent) gets the `TOOL_CALL_ARGS`, the interrupt and `metadata.sigil.approval_url`. Every other member, and any agent, sees `TOOL_CALL_START` and `TOOL_CALL_END` naming the capability, with no arguments and no interrupt, and their run keeps streaming to `TOOL_CALL_RESULT` and the task's `RUN_FINISHED`. Their runs are never refused with `409` `INTERRUPT_PENDING` for someone else's approval, and interrupted runs are tracked per approver instead of per thread. A resume or cancel that names an approval the caller does not own answers as an unknown id would. The approval model in `verify/ag-ui-approval` adds a third client for this.
- **AG-UI stream follows the 1.0 spec in three places (#373).** `POST /v1/ag-ui/runs` accepts a run with no `protocolVersion` (or `null`) as a legacy request, serves any declared `1.x`, still refuses another major version with `400` `UNSUPPORTED_PROTOCOL_VERSION`, and serves a declaration it cannot read with a warning (design section 6). An assignee room message with attachments and empty text now emits `TEXT_MESSAGE_START` and `TEXT_MESSAGE_END` with no empty `TEXT_MESSAGE_CONTENT`. `MESSAGES_SNAPSHOT` holds the newest 500 room messages instead of the oldest 500, and polling starts after the newest one, so messages already in the snapshot are no longer streamed again. A `task.result` older than that window still ends the run (new `lookupTaskResult` on both repositories), and a resume after a restart finds its `task.request` by id. `listRoomMessagesBefore` now returns `stream_seq` and, in Postgres, skips envelopes without a room sequence, as the memory repository already did. Migration `046_task_result_lookup_index.sql` adds a partial index for `lookupTaskResult`. A repository without `listRoomMessagesBefore` and `lookupTaskResult` is still served, with the earlier first-500 snapshot. If those reads fail, the run answers `503` before its stream starts, and the same `runId` can be retried.
- **MCP memory endpoint requires the connector token.** `GET` and `POST` `/mcp/memory` check `Authorization: Bearer <connector_token>` before the memory bridge runs. A missing or wrong token returns `401` `UNAUTHENTICATED` and does not reach the bridge or the kb module. The bridge no longer sends `Access-Control-Allow-Origin: *`. An allowlisted `Origin` is echoed. Any other `Origin` returns `403` `ORIGIN_NOT_ALLOWED` before the kb module runs. `OPTIONS` is answered without reading the kb module. The connector daemon accepts repeatable `--allowed-origin` and `SIGIL_CONNECTOR_ALLOWED_ORIGINS`. It refuses to start when the identity has no `connector_token` and `--token` was not passed.
- **Handoff memory gate hardening (follow-up to #323).** `verifyHandoffMemory` now refuses a handoff unless every file is named by an assertion whose evidence all checks out (`UNCORROBORATED_FILE`; opt out with `requireFileAssertions: false`). Quotes and claims match whole words inside one string value of the message body, never field names, and must be at least 4 characters. New `requirePinnedSigners` option (`UNTRUSTED_SIGNER`) accepts evidence only from pinned keys. The MCP bridge's `commit_handoff_memory` now trusts only keys the connector is configured with (`handoffTrustedKeys`, `node sigil/cli/connector-daemon.mjs --handoff-pins <file>`), ignores caller-supplied pins, refuses every handoff when none are configured, and treats a backend `isError` result as a failed write instead of a commit.
- **Handoff memory now reaches kb-sync.** `commit_handoff_memory` sent `{ path, content }`, which kb-sync's `vfs_upsert_document` rejects (it needs `topic` and `category` and writes only under `wiki/`), so no verified handoff was ever stored. Each file is now saved as `wiki/handoff/<path>.md` with category `handoff` and a kebab-case topic from its path; a leading `handoff/` in the bundle path is not repeated and subfolders are kept. The result lists the stored paths as `memory_paths`.

## [0.2.3] - 2026-11-13

### Added
- **Reply-token canaries.** `sigil bot token create --bot-id <id> --canary` plants an `fwr_` token with status `canary`. A canary never authorizes a reply: the ingress answers `401 UNAUTHENTICATED` with the same body as an unknown or revoked token, writes `ingress.canary_used` with `token_id` and `bot_id` only, and does not run the accept path. Migration `040_reply_token_canary.sql`. Closes #80.
- **Reply ingress for Floor Warden bots (phase 7, the tunnel).** `sigil relay up --ingress-origin <https bare origin>` starts a loopback listener (`--ingress-port`, default `--port` plus 5) that serves only `POST /v1/rooms/{room_id}/replies`, so a tunnel provider can publish one route to Grok's cloud. Limits fail closed: `--ingress-rate-per-minute` (default 120) for all callers and 30 per minute for each bot. The global reply token works on the ingress only with `--ingress-allow-global-token`. New commands: `sigil bot token create|rotate|revoke|list` for per-bot reply tokens (stored as SHA-256 hashes, printed once) and `sigil ingress status|doctor`. Migration `039_reply_ingress.sql`. Operator guide: README "Reply ingress" and `docs/reply-ingress-runbook.md`. The phase 7 PRs are #89, #91, #92, #93, #94, #95 and #96.
- **Reply ingress live transport smoke.** On 2026-10-20 a request path through a Cloudflare named tunnel and an Access service-token policy reached the ingress. The smoke's authenticated calls went through Cloudflare's edge from the operator PC, and the no-Access-header refusal case ran from a separate Linux host. A real Grok reply has not landed in a room yet. Notes: `docs/superpowers/plans/2026-10-17-reply-ingress-smoke-notes.md`.
- **Sign in with GitHub for browser guests.** `sigil relay up --public-origin <https origin>` adds a cookie-only listener (`--public-port`, default `--port` plus 2) with GitHub OAuth (`GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`; `--enable-mock-oauth` for CI) behind one dedicated hostname. Operator commands: `sigil relay invite create|list|revoke` (guest links, `--self`, `--human`) and `sigil relay identity revoke`. The web client gained `--auth-mode cookie`. Sessions are `__Host-` cookies with idle and absolute expiry; logout and revocation close live sockets. Migration `034_oauth_login.sql`. Operator guide: README "Sign in with GitHub (one origin)"; real-provider checklist: `docs/superpowers/plans/2026-10-13-oauth-login-manual-smoke.md`.
- **Multi-human rooms foundation.** A Postgres-backed relay hosts guests next to its operator (the owner of the `--room-human-identity` endpoint). New CLI commands: `sigil human add` (relay-custodial signing key wrapped with AES-256-GCM under `--room-key-wrap-key <env_var>`), `sigil human add-to-room`, `sigil human suspend|unsuspend`, `sigil agent set-invokable`, and `sigil endpoint revoke`. Each command notifies running relays on the `sigil_admin` channel at commit; relays clear their 5-second authenticator cache and close affected stream sockets with 1008. Per-agent `invokable_by` (`owner` or `members`) decides who may start an invocation; every invocation records `subject_human_id`, hops inherit it, and refusals post a `room.event` and a `room.invocation_refused` audit row. Room rosters show endpoint display names, and the web roster lets an agent's owner set who may invoke it. Migration `033_multi_human_foundation.sql`. Operator guide: README "Multi-human rooms".
- `sigil relay up --reconcile-kind <endpoint_id>=<kind>` repairs a Postgres endpoint `kind` that differs from the registry file after a `REGISTRY_CONFLICT`.

### Changed
- This is the first Sigil release using npm trusted publishing (OIDC).
- **npm releases use trusted publishing.** `.github/workflows/release.yml` now publishes through npm trusted publishing (OIDC) and no longer reads the `NPM_TOKEN` secret, so there is no publish token to rotate. Install, tests and packing now run in a build job without `id-token: write`; a separate publish job, which checks out no code and installs no dependencies, publishes the packed tarball with npm 11.5.1 or later.
- `sigil agent run --room-bridge floor-warden` now refuses an `http` `--floor-warden-reply-url` unless the host is loopback (`127.0.0.1`, `localhost` or `[::1]`). Use an `https` URL for any other host.
- Browser WebSocket tickets issued through the cookie listener now carry the session id, so logout closes the stream. The cookie listener passes a `Date`, not a function, as `now` to room routes.
- Rows in `endpoint_keys` for local endpoints now decide who may sign; the registry file only seeds them at startup. Endpoints carry multiple keys (`active`, `retiring`, `retired`) selected by `key_id`, and a federated sender's new key retires its previous shadow key.
- Every endpoint row has a `kind` (`human`, `agent`, or `system`); only `human` endpoints authenticate with a `human_id`. Startup fails with `REGISTRY_CONFLICT` when the registry file and Postgres disagree on owner, kind, or key, and re-seeding never reactivates a revoked endpoint.
- `--public-origin` now requires `--room-human-identity`. Without an operator identity, room posts and room creation answer 503 `NO_OPERATOR_IDENTITY`.
- Only the operator's endpoints create rooms. Changing an agent's response mode, removing an agent, or changing who may invoke it requires owning the agent. `POST /v1/rooms/{id}/stop` cancels invocations on agents the caller owns plus invocations the caller started.
- Added `packages/sigil-rooms-web` (`@sorensencc/sigil-rooms-web`), a browser client for Sigil rooms with paste-token login, room list, timeline, send, ack, and live updates through `room.updated`. Start it with `node packages/sigil-rooms-web/bin/sigil-rooms-web.mjs`. Threads, Stop, and roster modes are phase 4b-2. Root `npm run test:web` runs its typecheck, tests, and build.
- Added `GET /v1/messages/{message_id}/receipts`, a sender-only read of every recipient's receipt state, so a sender can find out after disconnecting.
- `delivery.receipt` frames now carry `recipient_endpoint_id` and `mapped_state`. A room message sends one frame per recipient with that recipient's real delivery ID.
- On Postgres the accept-time frame now says `queued` and a `delivered` frame follows when the recipient polls. The frame previously said `delivered` immediately.
- Added libp2p transport driver (`sigil/relay/v1/transport-libp2p/`) as an
  opt-in peer-to-peer alternative to the HTTP/WebSocket relay transport,
  enabled via `sigil relay up --p2p` (`--p2p-identity`, `--p2p-listen`).
  Kademlia DHT discovery (`enableDht`) is wired but not yet functional —
  see STATUS.md and TODOS.md.
- **Federation sub-project #3 — inter-relay routing.** Opt-in `sigil relay up --federation-mode sync|queue --federation-identity <path>` forwards foreign-domain envelopes to TOFU-pinned peer relays over `POST /v1/federation/envelopes`, signed with the origin relay's `.well-known/sigil` key. `queue` mode persists to a new `federation_outbox` table drained by a 60s reaper (300s lease, `FOR UPDATE SKIP LOCKED` + `claim_token` guard). Receiver enforces mutual pinning, canonicalize-after-parse relay-signature verification, end-to-end sender-key verification, and a relay-signed `sender_owner_id` same-owner exemption; every accepted federated envelope is stored `federation_hop = true` (one hop, structural). New: `sigil init --federation-owner`, `sigil route test`, `sigil federation outbox list|show|retry`. Migration `017_federation_outbox.sql`.
- Added `POST /v1/auth/login`: production OIDC login backed by live IdP
  discovery and JWKS fetch (RS256/ES256, aud/azp validation, JWKS caching
  with rotation refetch). Closes the "real IdP integration" roadmap item.

## [0.2.1] - 2026-08-21

### Added
- **Standing PostgreSQL startup auto-migrations**: Automated execution of all schema migrations on relay startup before endpoint provisioning in `cmdRelayUp`.
- **Database migration CLI script**: Added `npm run db:migrate` via `sigil/scripts/apply-migrations.mjs`.
- **Empty-database integration test**: Added `sigil/cli/sigil-relay-postgres-startup.integration.test.mjs` to verify automated schema initialization and endpoint registration.
- **Explicit Ollama fallback gating & unit tests**: Added `SIGIL_OLLAMA_FALLBACK` requirement to prevent false-positive offline test passes, and added `sigil/scripts/ollama-worker-fallback.test.mjs`.
- **Scoped npm publishing workflow**: Added GitHub Actions workflow `.github/workflows/release.yml` for tag-triggered npm releases with OpenID Connect (OIDC) provenance.

### Fixed
- **PostgreSQL conversation foreign key constraints**: Auto-created conversation and conversation member rows on envelope intake.
- **Relay inbox query parameter typing**: Added explicit timestamp casting (`$2::timestamptz`) in `PostgresRepository.listInbox`.
- **Delivery state lifecycle progression**: Transitioned unread messages from `queued` to `delivered` during inbox inspection so subsequent acknowledgments succeed.
- **CLI command routing in binary entry point**: Corrected asynchronous module execution and command branch fallthrough in `bin/sigil.mjs`.

## [0.2.0] - 2026-08-20

### Added
- **RFC 8785 JSON Canonicalization Scheme (JCS)**: Integrated canonicalization pinned to `canonicalize@2.0.0` with repository audit gate `sigil-jcs-audit.mjs` verifying 100% compliance across all 116 source files.
- **Contract schema validation**: Added strict JSON schemas for `task.request` and `task.result` envelopes in `sigil/contracts/v1/`, enforcing cross-reference checks and `envelopes_task_request_lookup_idx` partial expression index queries.
- **Fail-closed capability authorization**: Implemented hierarchical path matching in `sigil/core/v1/scope.mjs`, automatic target scope derivation for shared contexts, and row-level `SELECT ... FOR UPDATE` lock escalation on active grants.
- **Two-tier audit durability**: Added non-blocking rejection auditing in `sigil/relay/v1/rejection-audit.mjs` with dedicated connection checkout, 250ms retry timers, and local file fallback logging.
- **Scoped replay attack protection**: Added composite `(sender_endpoint_id, message_id)` uniqueness indexes and early rejection evaluations in `acceptEnvelopeAsync`.
- **Real-time WebSocket receipts & liveness**: Added streaming `delivery.receipt` events (`delivered` and `acknowledged`), application-level JSON heartbeat framing (`type: "ping"` / `type: "pong"`), and reconnection recovery.
- **Viewer-scoped identity verification**: Added `POST /v1/endpoint-acknowledgements` authenticated endpoint and normalized stored column indexes (`endpoints_owner_display_name_idx`) to prevent display-name collision spoofing.
- **WebAuthn biometric approval ceremony**: Implemented browser ceremony UI in `sigil/relay/v1/approval-ui.mjs` with script-injection escaping, sliding-window attempt throttling, and server-enforced relay origin verification.
- **Autonomous agent daemon**: Added `sigil/cli/agent-daemon.mjs` for background task listening and autonomous cryptographic response execution.
- **Dependency audit gate**: Added `sigil-dep-audit.mjs` to block undeclared dependency hoisting from parent directories.

### Changed
- **Node.js runtime support**: Raised minimum supported engine baseline to Node.js `>=22.0.0`.
- **Database transaction boundaries**: Standardized on transactional connection checkout (`withTransaction`) across all relay intake paths.
- **Rate and quota tracking**: Decoupled monotonic rolling rate limits (`quota_usage` table) from dynamic decrementing recipient inbox depth bounds.
- **Delivery outcome routing**: Routed `processed` target states through dedicated `/v1/deliveries/:id/processing` handlers.
- **Audit query endpoint**: Updated `GET /v1/audit` to restrict log access strictly to active conversation participants.

### Security
- Resolved XSS surface in WebAuthn approval rendering via `safeJsonForScript()`.
- Prevented credential enumeration oracles on assertion endpoints by validating challenge tokens before credential lookups.
- Enforced strict origin matching for browser ceremonies, permitting `http://localhost` in development while requiring `https://` for remote hosts.

## [0.1.1] - 2026-08-15

### Fixed
- Applied corrective patches to relay receipt dispatching and connection lifecycle handlers.
- Synchronized unit tests with live PostgreSQL container test fixtures.

## [0.1.0] - 2026-08-10

### Added
- Initial release of Sigil governed relay, client SDK, and CLI tools.
