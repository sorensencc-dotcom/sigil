---
title: "The quarantine ENOBUFS issue title is a wrong label from mobile intake, not a Sigil quarantine bug"
author: Chris
date: 2026-12-30
branch: fix/374-quarantine-enobufs
cost: { minutes: 7, tokens: 59071 }
id: l-b10bd91c
scope: repo
status: active
src: agent
touches:
  - sigil/scripts/secret-scan.test.mjs
  - sigil/scripts/secret-scan.mjs
  - sigil/ingress/v1/quarantine.mjs
  - sigil/ingress/v1/local-quarantine-storage.mjs
  - sigil/ingress/v1/quarantine-retention.mjs
---

## Decided
Treat the title of issue #374 (and its closed twin #375) as unreliable. Read the issue body. Sigil attachment quarantine streams chunks with a size cap and spawns no process, so it has no buffer exhaustion path. The only ENOBUFS path found in Sigil was the pre-commit secret scan passing large files unscanned.
In the code: sigil/ingress/v1/quarantine.mjs, sigil/scripts/secret-scan.mjs. The body of #374 asks for a post-quantum crypto audit.
## Tried and ruled out
Looking for the failure in quarantine code. The matching real incident is kb-sync in toolforge (spawnSync nlm ENOBUFS, toolforge issue 142, closed).
## Watch out
Inferred cause: the toolforge intake model picks from a fixed intent list whose first entry is this label, so unrelated cards can get it.
In the code: toolforge scripts/local-small-model-bridge.mjs.
