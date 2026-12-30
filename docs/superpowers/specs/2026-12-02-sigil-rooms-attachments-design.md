# Sigil rooms: image and file attachments (#276)

Status: design, decisions approved 2026-12-02 (Chris). Docs only; no code ships with this PR.

## Problem

Rooms carry text only. `sigil/contracts/v1/room-message-schema.mjs` accepts `text`, `thread_root_id`, and `mentions`, and requires a non-empty `text`. `POST /v1/rooms/:id/messages` reads a JSON body capped at 64 KiB (`room-routes.mjs:82`). The relay has no upload, storage, or retrieval path for room files.

## Decisions

Approved 2026-12-02:

| Question | Decision |
|---|---|
| Storage | Postgres `bytea`, one row per attachment. No new infrastructure. Revisit object storage if the per-file cap rises above about 10 MB. |
| Media types | Allowlist: PNG, JPEG, WebP, GIF, PDF. The relay sniffs magic bytes. It ignores the declared type and the filename. SVG and HTML are rejected. |
| Limits | 5 MB per file, 3 files per message, 100 MB per room. |
| Malware scanning | None in v1. Mitigations: allowlist, `X-Content-Type-Options: nosniff`, forced download. |
| Retention | Bytes live as long as the room. Room delete or archive removes them. |

## Contract

`room.message` gains an optional `attachments` array. Each entry is `{attachment_id, media_type, bytes, sha256}`. No bytes and no filename enter the signed envelope.

- `text` stays required for messages without attachments. With one or more attachments, `text` may be empty.
- `attachments` holds at most 3 entries, each field typed and bounded. `media_type` must be in the allowlist and `bytes` at most 5 MB.
- `sha256` is the lowercase hex digest the relay computed at upload.
- Existing text-only messages and history validate unchanged.
- **Compatibility:** a verifier that predates this change rejects the unknown `attachments` field. Ship the schema change to every verifier before any client sends attachments.

## Relay

### Upload

`POST /v1/rooms/:id/attachments`, bearer-authenticated, current room membership required.

1. Reject early on `content-length` above 5 MB, and enforce the cap again while streaming.
2. Read the body as a raw stream. The declared `content-type` is a hint only.
3. Sniff magic bytes. Reject any type outside the allowlist with `415`.
4. Compute sha256 while streaming.
5. Check the room total. Reject with `413` when the upload would pass 100 MB.
6. Insert the row with state `pending`, owner `human_id`, and `created_at`. Return `{attachment_id, media_type, bytes, sha256}`.

A `pending` row is unreachable by other members. A reaper deletes `pending` rows older than 1 hour that no signed message references.

### Send

On `POST /v1/rooms/:id/messages` the relay checks every `attachment_id`: it exists, is `pending`, belongs to the sender in this room, and matches the signed `media_type`, `bytes`, and `sha256`. It flips each to `attached` in the same transaction as the message insert. A failed check rejects the message.

### Retrieval

`GET /v1/rooms/:id/attachments/:aid`, bearer-authenticated. The relay checks current room membership on every request, so a removed member loses access at once. Response headers: `cache-control: no-store`, `x-content-type-options: nosniff`, `content-disposition: attachment`, the sniffed `content-type`. A non-member and a missing row both return `404`. There are no public or bearer-only URLs.

Participating agents fetch through the same route with their endpoint identity. The invocation context carries the `{attachment_id, media_type, bytes, sha256}` references, never bytes. Clients and agents recompute sha256 and compare before use.

## Web client

- Composer: attach button and drop target. Show each pending file with name, size, and a remove control.
- Show upload failure, rejected type, and over-limit errors inline, per file.
- Upload on select, send on submit. Disable Send while an upload runs.
- Render images from a blob fetched with the bearer, after the digest check. Render other files as a download row. Never set an `<img>` or link `href` to a bearer-less URL.
- Tampering: a digest mismatch shows a failed-verification state and offers no open action.

## Failure modes

| Failure | Handling |
|---|---|
| Orphaned upload (user never sends) | `pending` reaper at 1 hour. |
| Member removed mid-upload | Send step rechecks membership and rejects. |
| Claimed type differs from bytes | Sniffed type wins; mismatch with the signed `media_type` rejects the send. |
| Room hits 100 MB | `413`; the composer names the limit. |
| Byte tampering in storage | Digest check on the client and agent fails closed. |

## Tests to write first

Contract:
- accepts 1 to 3 valid attachments, empty `text` with an attachment, and old text-only bodies;
- rejects a fourth attachment, an unknown media type, an oversized `bytes`, a malformed `sha256`, and extra fields on an entry.

Relay:
- upload rejects over 5 MB, a non-allowlisted sniffed type, a spoofed content-type, and a non-member;
- room total enforces 100 MB;
- send rejects another user's attachment, a digest mismatch, and a cross-room id;
- retrieval returns `404` to non-members and removed members, and sets the required headers;
- the reaper removes only unreferenced `pending` rows;
- room delete removes attachment rows.

Web:
- pending file shows, upload failure shows, send with and without text;
- a tampered download fails the digest check and shows no open action;
- no attachment URL is reachable without the bearer.

Agent context:
- invocation context lists references and no bytes.

## Quotas (added December 2026)

Per room, counting attached files and unexpired pending ones:

| Limit | Default | Environment variable on the relay | Over it |
|---|---|---|---|
| Room total | 100 MB | `SIGIL_ATTACHMENT_ROOM_MAX_BYTES` | `413 ROOM_ATTACHMENTS_FULL` |
| One human, all endpoints | 50 MB | `SIGIL_ATTACHMENT_USER_MAX_BYTES` | `413 USER_ATTACHMENTS_FULL` |
| One human, pending only | 30 MB | `SIGIL_ATTACHMENT_USER_PENDING_MAX_BYTES` | `413 ATTACHMENT_PENDING_LIMIT` |
| Pending lifetime | 3600000 ms | `SIGIL_ATTACHMENT_PENDING_TTL_MS` | upload expires |

- Attached bytes last as long as the room, so the per-human total is half the room, not a smaller share.
- 30 MB pending is two full messages of 3 x 5 MB.
- An upload purges the room's expired pending rows under the room lock before it counts, so expiry does not wait for the reaper, and an uncounted upload can no longer be claimed.
- `DELETE /v1/rooms/{room_id}/attachments/{attachment_id}` discards a pending upload. Only its uploading endpoint may call it. The composer calls it on Remove.
- Sending an upload that is gone answers `400 ATTACHMENT_NOT_FOUND` with a message to attach the file again. The relay keeps no record of deleted uploads, so it does not tell expired from removed.
- Not covered: a draft the browser drops without Remove (reload, closed tab) holds quota until it expires.

## Out of scope

Malware scanning, in-browser preview of PDFs, voice, object storage, and attachment search.
