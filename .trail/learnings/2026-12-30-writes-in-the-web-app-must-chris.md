---
title: "Writes in the web app must fail at once when offline, and must not be reset while still in flight"
author: Chris
date: 2026-12-30
branch: feat/510-board-management-ui
cost: { minutes: 1, tokens: 1558 }
id: l-5373e4c4
scope: repo
status: active
src: agent
touches:
  - docs/qa/board-management/desktop-2-create.png
  - docs/qa/board-management/phone-1-board.png
  - docs/qa/board-management/phone-2-create.png
  - docs/qa/board-management/phone-3-create-error.png
  - packages/sigil-rooms-web/src/styles.css
---

## Decided
Board writes run even when the browser reports offline, so they fail with a message. The default holds them and sends them on reconnect, which left a confirm dialog locked and then deleted by itself. An earlier admin screen had already made the same choice.

## Tried and ruled out
Clearing one write's old error by resetting it whenever another control was used: resetting a write that is still pending detaches it, so a later refusal is never shown. Reset only when it is not pending.

## Watch out
An unread list must not be treated as empty when it guards a write: adding someone who is already a member overwrites their wake permission. The component tests passed with most of this behaviour broken until failure and overlap cases were added.

In the code: `networkMode: 'always'` on mutations in `packages/sigil-rooms-web/src/boards/`; `src/admin/useAdminWrite.ts`; `BoardsPage.failures.spec.tsx`.
