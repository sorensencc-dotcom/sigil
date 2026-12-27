---
title: "Run the node process janitor when the pre-push RAM gate blocks"
author: Chris
date: 2026-12-27
standing: true
id: l-3f9a2c71
scope: repo
status: active
src: claude-session
---

## Watch out
- The pre-push preflight blocks a core-tier push below 2 GB free RAM. A push was blocked at 1.3 GB free; after the janitor ran, free RAM was 4.48 GB and the gate passed.
- In the code: On Windows, run `pwsh -NoProfile -File C:\dev\utilities\node-process-janitor.ps1 -Apply`. It kills orphaned node processes, duplicate singletons and stale test workers older than 30 minutes, and skips Sigil processes unless you pass `-IncludeSigil`. It does not touch `llama-server`; suspend that separately (see the llama-server learning). The janitor is documented in the toolforge `AGENTS.md`.

_From the pre-push gate session, Dec 27._
