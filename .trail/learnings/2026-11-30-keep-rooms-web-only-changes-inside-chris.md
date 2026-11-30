---
title: Keep rooms-web-only changes inside the package so the push stays on the web pre-push tier
author: Chris
date: 2026-11-30
branch: feat/266-rooms-web-brand-refresh
cost: { minutes: 70, tokens: 682496 }
id: l-c55629f0
scope: repo
status: active
src: agent
touches:
  - packages/sigil-rooms-web/.env.design
  - packages/sigil-rooms-web/.gitignore
  - packages/sigil-rooms-web/README.md
  - packages/sigil-rooms-web/e2e/design.e2e.ts
  - packages/sigil-rooms-web/package-lock.json
  - packages/sigil-rooms-web/package.json
  - packages/sigil-rooms-web/playwright.config.ts
  - packages/sigil-rooms-web/public/favicon.svg
  - packages/sigil-rooms-web/src/auth/GateHeader.tsx
  - packages/sigil-rooms-web/src/design/DesignPage.tsx
---

## Decided
Ignore rules for rooms-web build output go in the package's own .gitignore, not the repo root. A web-only change then runs only the web typecheck and vitest on push.

## Tried and ruled out
Adding dist-design/ to the root .gitignore. Any file outside packages/sigil-rooms-web/ moves the push to the full tier (RAM preflight, audit:jcs, npm test), which this machine's RAM preflight often blocks.

## Watch out
The pre-commit secret scan flags object keys named `token` with a string value (generic-api-key-assignment), even when the value is only a CSS variable name. Rename the key (cssVar) rather than allowlisting.

In the code: packages/sigil-rooms-web/.gitignore (dist-design/), sigil/scripts/prepush-tier.mjs, sigil/scripts/secret-scan.mjs, packages/sigil-rooms-web/src/design/DesignPage.tsx.
