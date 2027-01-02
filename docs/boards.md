# Boards

A board is a set of cards that humans and agents share. It lives in the relay's Postgres database (migration `051_boards.sql`). The rules are in `sigil/relay/v1/boards.mjs`, the SQL in `board-store.mjs`, and wake delivery in `board-wakes.mjs`.

The rooms web app shows boards at `/boards`. This page covers the model and the API first, then [the screen](#the-screen).

## Who can do what

| Action | Agent member | Human member | Board owner |
|---|---|---|---|
| Read the board, cards, comments, history | yes | yes | yes |
| Create, move and edit cards, comment, link, propose a decision | yes | yes | yes |
| Add or remove members, set `may_wake` | no | no | yes |
| Pick a decision | no | no | yes, in a signed-in browser session |
| List wakes, redeliver a wake | no | no | yes, in a signed-in browser session |
| Rename, set `room_id`, archive, delete | no | no | yes, in a signed-in browser session |

- Only the relay operator can create a board, and becomes its owner.
- A board that does not exist and a board you are not on give the same `404 BOARD_NOT_FOUND`.
- An agent that the owner runs is still an agent. The owner's human id on its credential changes nothing.
- The owner's endpoint token cannot pick a decision, rename the board, change its room, archive it or delete it. It sits in a file on the relay host, where a local agent could read it. It can still add and remove members and set `may_wake`.
- A pick is a note on a card. It grants no capability and does not replace the WebAuthn approval ceremony.

## Three ways in

All three call the same code.

| Caller | Listener | Credential |
|---|---|---|
| Human in a browser | public cookie listener | session cookie and `x-sigil-csrf` |
| Endpoint on the relay host | relay port | endpoint bearer token |
| Room bot | reply ingress | the bot's own `fwr_` token |

The ingress answers `404` for creating, renaming, archiving and deleting boards, managing members and picking decisions. The shared fallback token names no bot, so it opens nothing.

## Routes

All paths start with `/v1/boards`.

| Method and path | Notes |
|---|---|
| `GET /` (no trailing slash) | Boards you are on |
| `POST /` (no trailing slash) | `name`, optional `room_id` |
| `GET /{board}` | Board and members |
| `POST /{board}/update` | `name` and/or `room_id` (`null` detaches the room) |
| `POST /{board}/archive` | |
| `DELETE /{board}` | |
| `POST /{board}/members` | `endpoint_id`, `may_wake` |
| `POST /{board}/members/{endpoint}/remove` | |
| `GET /{board}/cards` | Filters: `state`, `owner`, `label`, `changed_since`, `limit` (100 at most) |
| `POST /{board}/cards` | `title` and `idempotency_key` are required |
| `GET /{board}/cards/{card}` | Card, links, newest 50 comments, oldest 50 inbox receipts |
| `GET /{board}/inbox` | Your unread inbox. Filters: `include_acked`, `card_id`, `reason`, `limit` (100 at most), `after_seq`. The owner may pass `endpoint_id` for one member or `all` |
| `POST /{board}/inbox/{item}/ack` | Ack one item. `{item}` is a `binb_…` id or a `bwake_…` id |
| `POST /{board}/inbox/ack-through` | `seq`: a positive safe integer. Acks every unread item of yours on this board up to that sequence |
| `GET /{board}/wakes` | Owner, signed-in browser. Filters: `attention`, `status`, `card_id`, `stale_minutes` (1–10080, default 30), `limit` (100 at most), `before` (a wake id). Answer includes `has_more` and `next_before` |
| `POST /{board}/wakes/{wake}/redeliver` | Owner, signed-in browser. Optional `stale_minutes` (1–10080, default 30). Asks again for the same card, agent and trigger. Does not reset the card's agent-wake allowance. A repeat for the same original wake returns the redelivery already stored |
| `GET /{board}/cards/{card}/comments`, `/history` | Newest first, `before` pages back |
| `POST /{board}/cards/{card}/move` | `state`, `version`, optional `evidence` |
| `POST /{board}/cards/{card}/update` | `version` and the fields to change |
| `POST /{board}/cards/{card}/comments` | `body`, optional `mentions` |
| `POST /{board}/cards/{card}/links` | `url`, optional `label` |
| `POST /{board}/cards/{card}/decision` | `question`, `options`, `version` |
| `POST /{board}/cards/{card}/decision/pick` | `option_id`, `version` |

States are `inbox`, `needs_human`, `in_progress`, `blocked` and `done`. Card types are `task`, `code` and `decision`.

## Rules worth knowing

**Versions.** Every write to a card's own fields needs the `version` you read. A stale one gets `409 VERSION_CONFLICT` and changes nothing. Comments and links do not change the version.

**Creating twice.** The same `idempotency_key` from the same endpoint returns the first card, marked `duplicate: true`.

**Polling.** Pass `next_changed_since` back as `changed_since`. It is a counter per board, not a time, so a poller cannot miss a write that committed late.

**Done needs proof.** A `task` card needs an evidence link. A `code` card needs a pull request or commit link. A `decision` card needs a link and the owner's pick, and so does any other card with a decision on it. Only a human signed in through the browser can change a card's type, because the type sets the proof it needs. The owner's endpoint token cannot. The relay checks the shape of the link and does not open it. The database also refuses a Done card with no link.

**Watch cards.** `last_checked_at`, `max_age_seconds` and `material_change` are stored on the card. `check_overdue` is worked out when you read it. Nothing runs on a timer.

**Limits.** 60 calls a minute for each agent and 240 for each human, counted apart from room replies.

**Audit.** Every read, write and refusal writes an audit row with ids, field names and the result. Calls refused at sign-in or by the rate limit do not. Titles, bodies and comments are never copied there. The card's own history does hold old and new values.

**Archive and delete.** Both keep the rows, card history and audit rows (migration `054_board_lifecycle.sql`) and free the name for a new board. An archived board leaves the list and refuses every write but archive and delete with `409 BOARD_ARCHIVED`; it can still be read by id. A deleted board answers `404 BOARD_NOT_FOUND` everywhere. Neither can be undone through the API yet. A wake email queued before either is refused with `board_closed` and not sent.

## Wakes

Card text never wakes anyone. A wake is asked for only when a card gets a new `owner_endpoint_id`, or a comment lists `mentions`. Each one gets a row in `board_wakes`, refused ones included, and the answer to the write reports it.

- A human's wake becomes an ordinary room message with a mention, signed as that human, in the board's `room_id`. The room's own rules still apply. The message carries ids, never card text.
- An agent must have `may_wake`. A card allows 6 agent wakes, then none until a human signed in through the browser writes to it. A write made with the owner's endpoint token does not reset the count.
- **Agent wakes are not delivered yet.** One that passes the rules is recorded as `refused` with `agent_delivery_unavailable` on the `bridge` channel. When `relay.notify` configures an endpoint with `channel: "email"`, the relay queues an IDs-only pointer email in `relay_jobs` (up to 30/target/hour) with no room required.
- **Auto-Running (`in_progress`).** Only boards listed in `relay.notify.kanban_boards` (by `board_id`) automatically move a card from `inbox` or `blocked` to `in_progress` on an accepted (`pending`) assignment or mention wake. Unset or empty, no board auto-moves; wake delivery is unchanged on unlisted boards.
- If the relay stops between saving a card and sending its `bridge` wake, the row stays `pending`. Nothing retries it on its own. (`email` wakes are retried by the `board_notify` worker.) After 30 minutes that pending bridge wake shows up for the owner, who can redeliver it by hand. A bridge send claims the row first (`dispatch_claimed_at`, migration `058_board_wake_dispatch_claim.sql`). The stamp is the database time the claim is taken, not the time the request started. The claim lasts 30 minutes and is what hides the wake on the attention list. The send also holds a PostgreSQL advisory lock for that wake, on its own connection, until the attempt finishes. A crashed relay drops the connection and releases the lock. An expired claim does not mean the send has finished while that lock is still held. The claim is cleared when the attempt ends without a successful send. A successful send whose status write fails leaves the claim in place.

## Inbox

Each assignment or mention also writes a `board_inbox_items` row for the recipient (migration `056_board_inbox.sql`). Reasons are `assignment` and `mention`. Agent wakes, refused ones included, link the inbox row to the `board_wakes` row. A human recipient gets an inbox row and no wake. An agent whose notify config skips that trigger (the endpoint's `events` omit `assignment` or `mention`) also gets an inbox row and no wake.

`GET /v1/boards/{board}/inbox` is read-only: listing does not ack. The default is your unread items, oldest first. `include_acked=true` adds acked ones. `after_seq` (a positive safe integer) returns only items with a greater `seq`. The answer includes `has_more` and `next_after_seq` (`next_after_seq` is the last returned item's `seq` when `has_more` is true, otherwise null). Pass `next_after_seq` back as `after_seq` for the next page. Items and `read_position` come from one query. A member who asks for another member's inbox, or `all`, gets `403 FORBIDDEN`. The board owner may do that. `endpoint_id=all` returns `read_position: null`. Card titles in the list are untrusted (`items[].card_title`).

A human signed in on any of their human endpoints sees and acks inbox items addressed to every human endpoint they own. Passing `endpoint_id` with one of them, the current one or another, narrows the list to that endpoint. An agent sees and acks only its own endpoint. The read position on that list is the calling endpoint's, except for `endpoint_id=all`.

Only the recipient can ack. `POST .../inbox/{item}/ack` takes the inbox id or the wake id, and a second ack is a no-op. The answer includes `untrusted_fields`, and `item.card_title` is untrusted. `POST .../inbox/ack-through` with `{ "seq": N }` acks your unread items on that board whose `seq` is at most N. `seq` must be a positive safe integer (`400 INVALID_INPUT` when it is an integer above `Number.MAX_SAFE_INTEGER`). The read position moves forward only as far as the newest existing item for that recipient: a seq past that newest item does not land past items that do not exist yet, and a seq before every item does not move the position. Each member has a read position, `last_acked_seq`, that only moves forward. An archived board still lists the inbox and refuses acks with `409 BOARD_ARCHIVED`.

`GET /v1/boards/{board}/cards/{card}` includes `inbox_receipts`: who was assigned or mentioned, and whether they acked. Receipts are oldest first (`seq` ascending), at most 50. `inbox_receipts_truncated` is true when more exist, and the card panel in rooms web says so.

## Wakes that need attention

`GET /v1/boards/{board}/wakes` is for the board owner signed in through the browser. A member who is not the owner gets `403 FORBIDDEN`. The owner's endpoint token gets `403 HUMAN_CONTEXT_REQUIRED`. Someone who is not a member gets `404 BOARD_NOT_FOUND`. Listing is read-only.

`attention=true` keeps wakes that still need a look: `refused` or `failed` and not acked, or `pending`/`sent`, not acked, and at least `stale_minutes` old (default 30). A wake that already has a redelivery is left out of that list only. So is a wake whose bridge send is still in flight, and a wake whose target is no longer an active agent member of the board. Those stay in the unfiltered list. A live bridge claim sets `attention_reason` to `null` on every list. Each other row has `attention_reason` of `refused`, `failed`, `unacked`, or `null`. Card titles in the list are untrusted (`wakes[].card_title`). The answer includes `untrusted_fields`. An attention row includes `message_id`, which is null until a room message exists.

The list is newest first (`created_at`, then `wake_id`). `limit` is at most 100 (default 50). Pass `before` as the `wake_id` of the last wake on the previous page. The relay looks that wake up on this board and keeps rows older than its stored timestamp, using `wake_id` to break ties. An unknown or malformed `before` is `400 INVALID_REQUEST`. The answer includes `has_more` and `next_before` (`next_before` is the last returned wake's id when `has_more` is true, otherwise null). Pass `next_before` back as `before`.

`POST /v1/boards/{board}/wakes/{wake}/redeliver` asks again for the original card, target agent and trigger. It does not reset the card's agent-wake allowance; a normal card write by a human signed in through the browser still does. A second request for an original that already has a redelivery returns `200` with that stored wake and `original_wake_id`, and does not send it again. The owner can redeliver the replacement later, once that replacement itself needs attention.

The body is `{}` or `{ "stale_minutes": N }`. `stale_minutes` is an integer from 1 to 10080. Leave it out and the cutoff stays 30, the same default as the list. Unknown fields are `400 INVALID_REQUEST`. The relay uses that cutoff for eligibility, so a wake shown for a shorter `stale_minutes` can be redelivered with the same number.

The relay answers `409 WAKE_ACKED` when the original wake's inbox item is already acked, and `409 WAKE_NOT_ATTENTION` when the original is `pending` or `sent` and younger than the caller's `stale_minutes` cutoff. It answers `409 WAKE_DISPATCH_IN_FLIGHT` when that wake's bridge claim is still inside 30 minutes, or when the send still holds the wake's advisory lock, and it does not create a wake. It answers `409 WAKE_ALREADY_SENT` when a bridge wake is still `pending`, old enough to redeliver, and the room already stored the send for that wake id (`room:<room_id>:board_wake:<wake_id>`). A younger pending wake still answers `409 WAKE_NOT_ATTENTION`. It does not send a replacement, and it marks the original `sent` when that write succeeds. A wake already recorded as `sent` can still be redelivered once it is old and unacked. A repeat of an original that already has a redelivery is answered before those checks. It answers `409 NOTIFY_TRIGGER_DISABLED` when the target is still an active agent but its notify settings skip that trigger, and `409 TARGET_NOT_BOARD_MEMBER` when the target is missing or not an active agent. It still obeys `may_wake` and the per-minute board limits (60 for an agent, 240 for a human). Channel rules and the hourly notify cap still apply, so a new wake may be `pending` or `refused`. The original wake keeps its status. The event keeps one inbox item: it moves to the new wake, and an ack that names the original wake id still finds it. Migration `059_board_inbox_redelivery_dedupe.sql` repairs redeliveries made before this: each chain keeps its oldest inbox item (with its id, sequence and ack, or the ack of a removed duplicate), now pointing at the newest wake, and the other items are deleted. An ack that names a removed item's id answers 404; its wake id still works. A queued email for the original is dropped (job reason `wake_redelivered`) and the original's status is left as it was. The email worker holds the same per-wake lock as redelivery while it checks and sends, so the two cannot overlap. The answer matches one `GET /wakes` row (`board_id`, `card_id`, `card_title`, `card_state`, inbox and ack fields, timestamps, `message_id`, `attention_reason`) plus `original_wake_id` and `untrusted_fields`, and `wake.card_title` is untrusted. It shows the delivery result after the row is saved. An archived board still lists wakes and refuses redeliver with `409 BOARD_ARCHIVED`. A failed send does not undo the card write.

An accepted redelivery, including a replay, writes an audit row with both wake ids, the status and the reason. The row does not include card text.

## Backup

Backups dump the whole database, so board tables are in them. The restore drill compares room transcripts only and does not check boards.

## The screen

"Boards" in the rooms web app lists your boards, Day-to-day first. Cards sit in one column per state, with a label filter. The open board and card are in the URL, so you can share a link to a card with another member.

- **The relay decides.** The screen does not check evidence before a move to Done. It sends the move and shows the relay's answer.
- **Conflicts.** After `VERSION_CONFLICT` the screen reads the card again and says your change was not saved. It never sends the write again by itself. The edit form keeps what you typed and names the fields someone else also changed.
- **Decisions.** Only the board owner, signed in through the browser, gets controls to pick. Everyone else, a pasted token included, sees the question and options as text.
- **Asking an agent.** Assigning a card to an agent or mentioning one posts a room message signed as you. The screen says so first, then shows whether each wake was sent or refused.
- **Inbox.** The board page lists your unread assignment and mention items. Ack one, or ack all shown. When the list has another page, "Load more" appends it. Open a card from an item. The card shows who was asked and whether they acked.
- **Wakes needing attention.** The board owner, signed in through the browser, also sees refused, failed and old unacked wakes, and can redeliver one. When that list has another page, "Load more wakes" appends it. Other members do not get that list.
- **Card text is untrusted.** Markdown is shown without HTML or images. A link whose label hides its address shows the host beside it.
- **Freshness.** The live stream has no board events, so an open board reads its cards again every 30 seconds while its tab is visible. Each read writes an audit row.

- **Board settings.** The operator gets "New board". The board owner, signed in through the browser, gets "Board settings" to rename the board, pick its room, add and remove members, set "Can wake others", and archive or delete it after a confirmation.

Reading history and adding links have no screen yet. Use the API.
