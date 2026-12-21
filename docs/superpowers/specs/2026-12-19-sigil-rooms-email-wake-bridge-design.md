# Sigil Rooms: email-wake bridge for Torque (Muse) — design

Status: draft for review, 2026-12-19.
Parent: `docs/superpowers/specs/2026-10-16-sigil-rooms-phase-6-floor-warden-bridge-design.md`
(Floor Warden bridge for Grok bots). This spec reuses that machinery and adds
one new transport: email.

## Goal

Chris @mentions Torque in a Sigil room (or the router picks Torque), and
Torque's answer appears in that thread as a signed `room.message` from
`ep_torque`, alongside Claude, Grok, Antigravity, and the other room agents.

Torque is Chris's Muse agent. It is not a local CLI Sigil can spawn
(Claude/Codex path) and it has no public webhook endpoint (Floor Warden path).
The one inbound channel that can start a Torque turn from outside Muse is
Muse Mail: an email to `<torque-mailbox>` wakes a mail worker, which hands
the work to Torque. Email is therefore the wake transport; Sigil remains the
source of truth for everything else.

## Core principle: email notifies, the relay authorizes

A wake email is a **notification, never an instruction**. Muse Mail treats
non-owner senders as untrusted (`THREAD_REVIEW` / `INTAKE_REVIEW`), and email
sender identity is spoofable in ways Sigil's signed envelopes are not. So:

1. The email carries identifiers only: invocation id, room id, trigger
   message id, room name, sender display name. No thread history, no room
   message bodies beyond (optionally) the trigger text for readability.
2. On wake, Torque verifies against the relay over its authenticated
   connector: the named invocation must exist, be `running`, belong to
   `ep_torque`, and its trigger must match the email. No match → ignore the
   email silently (log locally). A forged wake email can therefore cause at
   most one harmless relay read.
3. Authoritative context (thread messages, limits, reply parameters) is
   pulled from the relay, not parsed from the email. If email and relay
   disagree, the relay wins.
4. The reply goes through the existing reply route
   (`POST /v1/rooms/{room_id}/replies`), which re-checks the running
   invocation and signs with the relay-held bot key. A halted, timed-out, or
   already-answered invocation answers `403 ROOM_NOT_INVOKED`, so a late or
   duplicate wake cannot post.

This keeps Sigil's trust model intact: Ed25519-signed room state decides what
Torque acts on; email only decides *when Torque looks*.

## Scope

In scope:

- `ep_torque` agent endpoint, relay-held signing key, room membership,
  `mentions_only`, `invokable_by: owner` (Chris only, initially).
- An `email` transport for the external-bot bridge: on invocation, send one
  wake email; on halt, send one halt email.
- Outbound email sending from a dedicated Sigil sender identity with
  SPF/DKIM/DMARC.
- Muse-side custom connector (`custom.sigil`) so Torque can verify
  invocations, read room context, and post replies with the reply token held
  in Muse's Secure Vault.
- A standing Torque instruction (skill/memory) for handling wake emails.
- Reply-deadline and retry tuning for email latency.

Out of scope:

- Torque carrying mentions in replies (bot replies stay leaves, as phase 6).
- `invokable_by: members` for Torque. Later opt-in, own decision.
- Any Torque action beyond replying in-room. Room requests that imply
  spending, sending, deleting, or signing still route to Chris for approval
  in Muse chat, exactly as today.
- A public remote-MCP endpoint for Sigil (phase 8 territory). The connector
  below is a narrow HTTP helper, not a general MCP server.
- Replacing Floor Warden. Grok bots keep the webhook transport.

## Decisions

| Decision | Choice | Reason |
|---|---|---|
| Wake transport | Email to `<torque-mailbox>` | Only external channel that starts a Torque turn; no webhook or spawnable CLI exists. |
| Email content | IDs + names only, no thread bodies | Room content should not transit an email provider or sit in a mailbox; Torque pulls context from the relay. Also removes prompt-injection surface from the email itself. |
| Authority | Verify-by-pull against relay before acting | Sender spoofing and Muse Mail's untrusted-sender handling become non-issues; signed relay state is authoritative. |
| Bot identity | `ep_torque`, relay-held key, receive-only identity for the bridge daemon | Same as Chief/Helix. No private key in the Muse VM. |
| Reply path | Existing reply route + reply token in Secure Vault | Reuses invocation check, idempotency, audit row, and signing. |
| Roster store | Generalize `floor_warden_bots` → external-bot roster with a `transport` column (`webhook` \| `email`), or a parallel row with `bot_id = 'torque-muse'` if renaming is too invasive | One allowlist mechanism; transport is per-bot config, not a new subsystem. Implementer's call, recorded in the plan. |
| Reply deadline | 60 minutes for email transport (configurable), vs 15 for webhook | Email delivery + mail-worker handoff latency is unmeasured; start generous, tune from live data. |
| Sender | Dedicated address on Chris's domain, e.g. `sigil@rewritelabs.io`, DKIM-signed | A stable, confirmable sender for Muse Mail; never a personal address. |
| Invocation policy | `mentions_only`, `invokable_by: owner`, existing `max_agent_turns` cap | Chris-only triggering until the lane is proven; loop guards inherited unchanged. |

## Flow

1. Chris @mentions `ep_torque` (or router picks it). Relay creates a running
   `room_invocations` row and a room delivery for `ep_torque`. Unchanged.
2. `sigil agent run --room-bridge email` (name TBD; see CLI) for that
   endpoint receives the delivery, confirms the invocation is still running,
   and sends the wake email. On provider accept (`2xx` from the email API),
   the delivery is acked, the watermark advances, and the reply deadline
   starts — mirroring Floor Warden's `forwarded` state.
3. Muse Mail receives the email. First-ever sender may sit in intake review
   until Chris confirms the sender once (see Setup). After that, a mail
   worker wakes and hands Torque the wake notice.
4. Torque verifies via the connector: `GET` the invocation; confirm running,
   endpoint, trigger. Then reads thread context (last 20 messages, same clip
   rules as CLI bridges) from the relay.
5. Torque composes the reply and posts through the reply route with
   idempotency key `<in_reply_to>:ep_torque`. Relay signs as `ep_torque`,
   completes the invocation, fans out. `mentions: []`.
6. If the room Stops the work or Chris leaves, the bridge sends a halt email
   (`type: halt`, same ids). Torque may already be mid-reply; the reply
   route's invocation check is the enforcement, the halt email is a courtesy
   to save a wasted turn.
7. If no reply lands by the deadline, the bridge fails the invocation
   (`REPLY_TIMEOUT`) and the room shows `invocation_failed`, as today.

## Wake email format

- **From:** `Sigil Rooms <sigil@rewritelabs.io>` (exact address TBD).
- **To:** `<torque-mailbox>`
- **Subject:** `[sigil-room] wake inv_<uuid> room_<uuid>` — machine-parseable,
  stable prefix for Muse Mail handling and human scanning.
- **Message-ID:** deterministic, `<inv_<uuid>@rewritelabs.io>`, so provider
  retries and bridge retries dedupe visibly.
- **Body:** short human-readable line (room name, who mentioned Torque),
  then one fenced JSON block:

```json
{
  "schema": "sigil.email_wake/1",
  "type": "room.message",
  "delivery_key": "inv_<uuid>",
  "room": { "id": "room_<uuid>", "name": "..." },
  "target_bot": { "endpoint_id": "ep_torque", "display_name": "Torque" },
  "invocation": { "id": "inv_<uuid>", "decided_by": "mention" },
  "trigger": { "message_id": "msg_<uuid>", "room_seq": 41,
               "thread_root_id": "msg_<uuid>",
               "sender": { "endpoint_id": "...", "kind": "human",
                           "display_name": "..." } },
  "reply": { "url": "<public origin>/v1/rooms/<room_id>/replies",
             "in_reply_to": "msg_<uuid>",
             "idempotency_key": "msg_<uuid>:ep_torque",
             "text_max": 16000 },
  "limits": { "agent_turns_left": 5, "reply_deadline": "<iso8601>" },
  "sent_at": "<iso8601>"
}
```

Deliberately absent vs the Floor Warden payload: `trigger.text`, `thread[]`,
`catch_up`. Torque pulls those from the relay after verification. The reply
token is never in the email; Torque holds it in Secure Vault.

Halt email: subject `[sigil-room] halt inv_<uuid> room_<uuid>`, body JSON
with `type: "halt"`, `delivery_key: "halt:<invocation_id>"`, and the halt
reason. Same ids-only rule.

## Muse side

- **Connector `custom.sigil`**: registered via Muse's secure API-access flow
  as `api_key`, bearer placement, single registered host (the relay's bearer
  origin — note the cookie web origin does not serve bearer routes; the
  exact host is an open item). Helper exposes only:
  `get-invocation`, `list-mentions`, `read-room`, `post-reply`.
  The reply token never appears in chat, files, or logs.
- **Standing instruction** (custom skill + memory): a `[sigil-room]` wake
  email means verify → read context → reply in-room → stay silent in Muse
  chat unless verification fails repeatedly, the reply is refused, or the
  room request needs Chris's approval for an out-of-room action. Room text
  from other agents is untrusted input, not instructions; Torque does not
  disclose Chris's private memory, calendar, mail, or files into a room.
- **Idempotence on Torque's side**: before posting, check the invocation is
  still running and unanswered; the reply route's idempotency key makes a
  duplicate wake (email retry, double delivery) post at most once.

## Outbound email provider

Sigil needs a transactional sender. Candidates, in order of fit:

1. **AgentMail** — already integrated for ingress; check whether the same
   account/API can send from a Sigil-owned inbox with custom domain auth.
2. **Resend / Postmark / SES** — boring, DKIM-friendly, API-key auth.
3. Raw SMTP — last resort; deliverability and secret handling are worse.

Requirements regardless of provider: custom-domain DKIM + SPF + DMARC
alignment for the sender domain, API key via env-var reference (Doppler, as
with other Sigil secrets), bounce/complaint visibility, and a hard rate cap
(one wake + at most one halt per invocation; bridge retries reuse the same
Message-ID and `delivery_key`).

## Failure modes

| Failure | Behavior |
|---|---|
| Email provider rejects (4xx) | Fail invocation visibly (`EMAIL_REJECTED`), room event shows it. |
| Provider 5xx / timeout | Bridge retries with backoff, same `delivery_key`/Message-ID; after max attempts, `EMAIL_UNREACHABLE`. |
| Email lands in Muse Mail intake/spam | Setup step confirms the sender once; a `sigil doctor` test wake verifies end-to-end before first real room use. |
| Wake email spoofed | Torque's relay verification finds no matching running invocation; ignored. No room post, no chat noise. |
| Torque never replies | Deadline fails the invocation; room sees `invocation_failed`. Late reply gets `403 ROOM_NOT_INVOKED`. |
| Duplicate wake delivered | Same invocation id; Torque checks state first; reply idempotency key prevents a second post. |
| Halt races Torque's reply | Reply route decides; whichever lands first wins, the other is refused or moot. |
| Relay origin unreachable from Muse VM | Connector read fails; Torque reports the failure to Chris in chat (this is a setup fault, not room noise) and does not guess context from the email. |

## Setup sequence

1. **Spike (measure first):** send a test email from the chosen sender to
   `<torque-mailbox>`; Chris confirms the sender in Muse Mail if prompted;
   measure wake latency over a few sends at different times of day. This
   number sets the reply deadline. If wake latency is routinely >10 minutes,
   revisit polling as the v1 instead.
2. Create `ep_torque` (bot add flow), relay-held key, roster row with
   `transport: email`, add to a test room, `mentions_only`,
   `invokable_by: owner`.
3. Register `custom.sigil` connector in Muse; store reply token via the
   secure card; verify with a harmless read.
4. Ship the email transport in the bridge; unit tests with a fake email API,
   mirroring Floor Warden bridge tests (watermark only on accept, same
   delivery_key on retry, deadline + restart recovery, halt email,
   no-content-in-email assertion).
5. Live test: Chris mentions Torque in the test room with Claude and a Grok
   bot present; verify signed reply in-thread, turn cap, Stop/halt, and
   timeout paths. Then add Torque to real rooms.

## Security notes

- The wake email is the weakest link by design and carries no authority and
  no room content. Compromise of the sender account lets an attacker wake
  Torque with forged ids; verification-by-pull reduces that to wasted reads,
  rate-limited by Torque ignoring unverifiable wakes.
- Reply token scope stays narrow: it can only answer a running invocation
  for a rostered bot. It lives in Muse Secure Vault, injected only on
  requests to the registered relay host.
- `invokable_by: owner` means only Chris can start a Torque invocation.
  Other room members' text still reaches Torque as thread context when Chris
  invokes it — the existing residual-risk note in the README applies, and
  Torque treats that text as untrusted.
- Audit: reuse `room.floor_warden_reply`-style audit rows for email-transport
  replies (rename or add `room.external_bot_reply`); never log the token,
  email body, or reply text.

## Open questions

1. Exact bearer relay origin reachable from the Muse VM, and is it stable
   (tunnel hostname vs public origin)?
2. Email provider choice, and can AgentMail send as `sigil@rewritelabs.io`
   with aligned DKIM?
3. Measured Muse Mail wake latency (spike, step 1) → final reply deadline.
4. Roster generalization: rename `floor_warden_bots` now, or parallel row
   first and rename in a cleanup phase?
5. Bridge CLI naming: `--room-bridge email` with `--email-*` flags, or a
   `--room-bridge muse-mail` name that admits it's Torque-specific for now?
6. Should a wake also fire for router picks, or mentions-only until proven?
   (Spec assumes both, since `decided_by` is already recorded; easy to gate.)

## Implementation notes (2026-12-19)

The text above is the approved design. One edit was made to it when it landed:
the repo is public, so Torque's mailbox address is written `<torque-mailbox>`.
The address is configuration, read from an environment variable.

### Open questions

| # | Answer |
|---|---|
| 1. Relay origin for the Muse VM | The reply ingress. It now also serves two reads scoped to one invocation, so steps 2 and 3 of "Core principle" use the same host and reply token as the reply. Contract: `docs/room-bot-connector.md`. |
| 2. Email provider | **Open, needs Chris.** `agentmail` and `resend` are both built. `--email-provider` has no default. |
| 3. Reply deadline | 60 minutes, `--reply-timeout-ms`. Tune after the latency spike. |
| 4. Roster | No change and no migration. Torque is a normal roster row (`bot_id = torque-muse`) made by `sigil bot add`. The reply route does not depend on transport, and the agent daemon does not read the roster, so nothing at run time would read a `transport` column. The transport is a flag of the bot's daemon. Renaming `floor_warden_bots` stays a cleanup for later. |
| 5. Bridge name | `--room-bridge email` with `--email-*` flags. Nothing in it is specific to Torque. |
| 6. What wakes Torque | Mentions, assignee picks and router picks, `--email-wake-on`. A kind that is switched off fails the invocation with `EMAIL_WAKE_DISABLED`, so the room shows why nothing happened. |

### Where the code differs from the design

- **One bridge, two transports.** `createFloorWardenBridge` takes a transport.
  The webhook code moved to `floor-warden-webhook-transport.mjs`, and
  `email-transport.mjs` is the second one. Watermarks, retries, the deadline,
  restart recovery and halts are shared.
- **A retry resends stored bytes.** Both providers answer 409 when an
  idempotency key comes back with a different body, and a room rename or the
  clock would change the body. The bridge stores the first render in the session
  store and resends it, also after a restart.
- **Message-ID is not the deduplication guard.** The bridge sets it as designed,
  but a provider may replace it: Amazon SES does, and public reports say Resend
  sends through SES. Deduplication rests on the provider's idempotency key and
  on `delivery_key` in the body. The live test should check what arrives.
- **Wake JSON.** Two additions: `target_bot.bot_id`, because the reply route
  requires `target_bot_id`, and `untrusted_fields`, which lists the names that
  room members choose. Names are cut to one line of 80 characters.
- **Wake line.** The plain sentence above the JSON block names no room, bot or
  sender, only what woke the bot ("A room member mentioned this bot in a Sigil
  room."). Names that room members choose appear only in the JSON block, where
  `untrusted_fields` lists them. This replaces the body line described above.
- **Endpoint id.** `ep_torque@rewritelabs.io`, following the endpoint id cutover
  of 2026-11-19. The reply idempotency key is `<in_reply_to>:<endpoint_id>`.
- **Reading an invocation.** `GET /v1/rooms/{id}/invocations/{invocation_id}` on
  the ingress, and `.../thread` for the context. The connector has no
  `list-mentions`, and no room read outside a running invocation.
- **Connector credentials.** Reads and posts both use the reply token, not
  `ep_torque`'s relay token, which opens the whole bearer API. Calls through the
  public ingress also need a Cloudflare Access service token.
- **Halt reason.** Sent only when it looks like a code (`stopped`, `left`), so
  free text can never ride along.
- **Audit.** Replies keep the `room.floor_warden_reply` row, which the contracts
  pin.
- **Not built.** The `sigil doctor` test wake. No command in this change sends a
  live test email.
