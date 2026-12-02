---
title: "Room attachments store file bytes in Postgres, not disk or object storage"
author: Chris
date: 2026-12-02
branch: docs/276-attachments-design
cost: { minutes: 1, tokens: 1049 }
id: l-256664d4
scope: repo
status: active
src: agent
touches:
  - docs/superpowers/specs/2026-12-02-sigil-rooms-attachments-design.md
---

## Decided
Room attachment bytes go in Postgres (one bytea row per file), with 5 MB per file, 3 files per message and 100 MB per room. Allowlist PNG, JPEG, WebP, GIF, PDF, sniffed from magic bytes. No malware scan in v1. Bytes live as long as the room. Decided by Chris, 2026-12-02, for issue 276.

## Tried and ruled out
- Local disk on the relay: simpler reads, but needs its own backup and cleanup plumbing.
- Object storage: scales best, but adds a dependency and credentials for a v1 with a 5 MB cap.
- Images only: smallest attack surface, but the issue asks for files too.
- A pluggable scan hook: extra scope and a dependency; the allowlist, nosniff and forced download cover v1.

## Watch out
Older verifiers reject the unknown attachments field in a room message. Ship the schema change to every verifier before any client sends one. Revisit object storage if the per-file cap goes above about 10 MB.

In the code:
- docs/superpowers/specs/2026-12-02-sigil-rooms-attachments-design.md (PR 356)
- sigil/contracts/v1/room-message-schema.mjs (the schema that gains attachments)
