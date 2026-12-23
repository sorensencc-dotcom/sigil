---
title: Room history from before the November domain change fails sigil verify in the live database too
author: Chris
date: 2026-12-23
branch: feat/435-stream-disconnect-alerts
id: l-19ff8183
scope: repo
status: active
src: agent
touches:
  - sigil/cli/backup-command.mjs
  - sigil/contracts/v1/transcript-verify.mjs
---

## Decided
59 of 91 entries in room_056dd222 fail `sigil verify` and `sigil backup drill` with ENVELOPE_MISMATCH "signed sender differs from the envelope". The live database gives the same 59, so backup and restore are not the cause. Re-keying Postgres for the domain change renamed `sender.endpoint_id` in the stored envelopes (ep_chief and ep_antigravity gained @rewritelabs.io), while canonical_bytes keep the bare id the sender signed. Only `sender` differs, and all 59 signatures verify over canonical_bytes with the current keys.

## Tried and ruled out
- Blaming the restore: a read-only export and verify of the live room gives the same count.

## Watch out
- verifyRestoredRooms in sigil/cli/backup-command.mjs requires every room to verify, so the drill cannot pass on this database until these entries are handled.
- The renamed rows date from 2026-10-28 to 2026-11-11. Entries signed after the change verify.
- The drill reports only a problem count per room. Export the room and run `sigil verify` to see the codes.
